import { scriptArgs } from "../skill-script.ts";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  parseRoutingModels,
  subagentModelCell,
  workBatchModelCell,
} from "../../../../plugin/shared/pickup/routing.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

describe("subagent and batch routing", () => {
  const stages = { work_batch: { models: { codex: { standard: "sol" } } } };

  it("uses the batch's standard cell only when the stage is declared", () => {
    expect(workBatchModelCell({ routing: { stages } }, "codex")?.model).toBe(
      "sol",
    );
    expect(
      workBatchModelCell({ routing: { stages } }, "claude-code")?.model,
    ).toBe("sonnet");
    expect(
      workBatchModelCell({ routing: { stages } }, "other"),
    ).toBeUndefined();
    expect(workBatchModelCell({ routing: {} }, "codex")).toBeUndefined();
  });

  it("resolves role models before stage, all-stage and runtime tier defaults", () => {
    const routing = {
      stages: { work_batch: { models: { codex: { standard: "terra" } } } },
      models: { codex: { standard: "sol" } },
      subagents: {
        scout: { codex: "luna" },
        review_standard: { codex: "standard", "claude-code": "standard" },
      },
    };
    expect(
      subagentModelCell({ routing }, "codex", "scout", "work_batch")?.model,
    ).toBe("luna");
    expect(
      subagentModelCell({ routing }, "codex", "review_standard", "work_batch")
        ?.model,
    ).toBe("terra");
    expect(
      subagentModelCell({ routing }, "codex", "review_standard", "pickup")
        ?.model,
    ).toBe("sol");
    expect(
      subagentModelCell({ routing }, "claude-code", "review_standard")?.model,
    ).toBe("sonnet");
    expect(
      subagentModelCell({ routing }, "codex", "ci_repair", "work_batch"),
    ).toBeUndefined();
  });

  it("keeps diagnostic field paths separate from human-readable source labels", () => {
    const defaultCell = subagentModelCell(
      { routing: { subagents: { ci_repair: { "claude-code": "standard" } } } },
      "claude-code",
      "ci_repair",
      "rearm",
    );
    expect(defaultCell).toEqual({
      model: "sonnet",
      field: "routing.models.claude-code.standard",
      source: "the default for claude-code",
      stage: false,
    });

    const legacyCell = subagentModelCell(
      {
        routing: {
          models: { codex: { strategic: "sol" } },
          subagents: { ci_repair: { codex: "complex" } },
        },
      },
      "codex",
      "ci_repair",
    );
    expect(legacyCell).toEqual({
      model: "sol",
      field: "routing.models.codex.complex",
      source: "routing.models.codex.strategic",
      stage: false,
    });

    const driveStageCell = subagentModelCell(
      {
        routing: {
          stages: {
            drive: { models: { "claude-code": { standard: "opus" } } },
          },
          subagents: { ci_repair: { "claude-code": "standard" } },
        },
      },
      "claude-code",
      "ci_repair",
      "rearm",
    );
    expect(driveStageCell).toEqual({
      model: "opus",
      field: "routing.stages.rearm.models.claude-code.standard",
      source: "routing.stages.drive.models.claude-code.standard",
      stage: true,
    });

    const directCell = subagentModelCell(
      { routing: { subagents: { scout: { codex: "luna" } } } },
      "codex",
      "scout",
    );
    expect(directCell).toEqual({
      model: "luna",
      field: "routing.subagents.scout.codex",
      source: "routing.subagents.scout.codex",
      stage: false,
    });
  });

  it("reports an explicitly selected tier without a model for the runtime", () => {
    const routing = { subagents: { ci_repair: { other: "standard" } } };
    expect(() => subagentModelCell({ routing }, "other", "ci_repair")).toThrow(
      "routing.subagents.ci_repair.other",
    );
  });

  it("validates all role models while loading the routing table", () => {
    expect(() =>
      parseRoutingModels({
        routing: { subagents: { ci_repair: { codex: "unclassified" } } },
      }),
    ).toThrow("routing.subagents.ci_repair.codex");
    expect(() =>
      parseRoutingModels({
        routing: { subagents: { ci_repair: { codex: "luna" } } },
      }),
    ).toThrow("Scout");
  });

  it("refuses a stage argument for work_batch", () => {
    const result = spawnSync(
      "bun",
      [...scriptArgs("do-item/resolve-role"), "work_batch", "codex", "pickup"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Usage: resolve-role.ts");
  });
});
describe("ci_repair role policy", () => {
  const SCRIPT = scriptArgs("do-item/resolve-role");
  const GIT_ENV = {
    PATH: process.env.PATH ?? "",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
  };
  let dir: string;
  let repo: string;

  function git(...args: string[]): ReturnType<typeof Bun.spawnSync> {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env: GIT_ENV });
    expectSpawnExit(
      {
        exitCode: result.exitCode,
        stdout: result.stdout ?? null,
        stderr: result.stderr ?? null,
      },
      0,
      `git ${args[0]}`,
    );
    return result;
  }

  /** Commit `yaml` as the repository's configuration and name the commit. */
  function commit(yaml: string): string {
    mkdirSync(join(repo, ".config"), { recursive: true });
    writeFileSync(join(repo, ".config/jig.yaml"), yaml);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "c");
    return (git("rev-parse", "HEAD").stdout ?? "").toString().trim();
  }

  /**
   * A child environment without this process's own drive context (the tests
   * may run inside one), so only the variables each case sets reach the
   * script.
   */
  function childEnv(extra: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
      if (
        value !== undefined &&
        !key.startsWith("DRIVE_PR_") &&
        key !== "JIG_OVERLAY" &&
        key !== "JIG_CONSUMER_ROOT"
      )
        env[key] = value;
    return {
      ...env,
      JIG_CONSUMER_ROOT: repo,
      JIG_USER_LAYER: "off",
      ...extra,
    };
  }

  function resolveRole(
    role: string,
    runtime: string,
    extra: Record<string, string>,
  ): ReturnType<typeof Bun.spawnSync> {
    return Bun.spawnSync(
      [process.execPath, "--no-env-file", ...SCRIPT, role, runtime],
      { cwd: repo, env: childEnv(extra) },
    );
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "resolve-role-"));
    repo = join(dir, `repo-${Math.random()}`);
    mkdirSync(repo);
    git("init", "-q");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("resolves the ci_repair role from the trusted base snapshot, never the checkout", () => {
    const base = commit(
      "routing:\n  subagents:\n    ci_repair:\n      codex: standard\n",
    );
    commit("routing:\n  subagents:\n    ci_repair:\n      codex: complex\n");
    const result = resolveRole("ci_repair", "codex", {
      DRIVE_PR_POLICY_BASE: base,
    });
    expectSpawnExit(
      {
        exitCode: result.exitCode,
        stdout: result.stdout ?? null,
        stderr: result.stderr ?? null,
      },
      0,
      "resolve-role ci_repair from the base",
    );
    expect((result.stdout ?? "").toString().trim()).toBe(
      JSON.stringify({ model: "gpt-6.1-terra" }),
    );
  });

  it.each([
    ["scout", "sonnet"],
    ["ci_repair", "opus"],
  ])(
    "outputs the alias for an open %s Agent-tool model field",
    (role, model) => {
      const base = commit(
        `routing:\n  subagents:\n    ${role}:\n      claude-code: ${model}\n`,
      );
      const result = resolveRole(role, "claude-code", {
        DRIVE_PR_POLICY_BASE: base,
      });
      expectSpawnExit(
        {
          ...result,
          stdout: result.stdout ?? null,
          stderr: result.stderr ?? null,
        },
        0,
      );
      expect(JSON.parse(String(result.stdout))).toEqual({ model });
    },
  );

  it("fails closed when the driver's trusted base is unreadable", () => {
    commit("routing:\n  subagents:\n    ci_repair:\n      codex: complex\n");
    const result = resolveRole("ci_repair", "codex", {
      DRIVE_PR_POLICY_BASE: "",
      DRIVE_PR_POLICY_BASE_UNREADABLE: "1",
    });
    expectSpawnExit(
      {
        exitCode: result.exitCode,
        stdout: result.stdout ?? null,
        stderr: result.stderr ?? null,
      },
      1,
      "resolve-role ci_repair fails closed",
    );
    expect((result.stderr ?? "").toString()).toContain(
      "the base branch's configuration cannot be read",
    );
  });

  it("keeps every other role on the working tree inside a driver", () => {
    commit("routing:\n  subagents:\n    scout:\n      codex: standard\n");
    const base = commit("routing: {}\n");
    writeFileSync(
      join(repo, ".config/jig.yaml"),
      "routing:\n  subagents:\n    scout:\n      codex: luna\n",
    );
    const result = resolveRole("scout", "codex", {
      DRIVE_PR_POLICY_BASE: base,
    });
    expectSpawnExit(
      {
        exitCode: result.exitCode,
        stdout: result.stdout ?? null,
        stderr: result.stderr ?? null,
      },
      0,
      "resolve-role scout from the working tree",
    );
    expect((result.stdout ?? "").toString().trim()).toBe(
      JSON.stringify({ model: "gpt-6-luna" }),
    );
  });
});
