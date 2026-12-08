/**
 * The trusted policy source for a CI-repair delegation
 * (`shared/ci-repair-policy.ts`): the repository layer from the base
 * branch's commit inside a driver, the host layers above it, fail-closed
 * when the driver's lookup failed, and the working tree outside a driver.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { ciRepairPolicySource } from "../ci-repair-policy.ts";

let dir: string;
let repo: string;

const GIT_ENV = {
  PATH: process.env.PATH ?? "",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
};

/** A session environment without the ambient drive's own variables. */
const env = (
  extra: Record<string, string | undefined>,
): Record<string, string | undefined> => ({
  PATH: process.env.PATH ?? "",
  JIG_HOME: process.env.JIG_HOME,
  JIG_USER_LAYER: "off",
  JIG_CONSUMER_ROOT: repo,
  ...extra,
});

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
function commit(yaml: string | undefined): string {
  mkdirSync(join(repo, ".config"), { recursive: true });
  const path = join(repo, ".config/jig.yaml");
  if (yaml === undefined) rmSync(path, { force: true });
  else writeFileSync(path, yaml);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "c");
  return (git("rev-parse", "HEAD").stdout ?? "").toString().trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ci-repair-policy-"));
  repo = join(dir, `repo-${Math.random()}`);
  mkdirSync(join(repo, ".config"), { recursive: true });
  git("init", "-q");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("CI-repair policy source", () => {
  it("reads the working tree outside a driver", () => {
    writeFileSync(
      join(repo, ".config/jig.yaml"),
      "ci:\n  repair_skill: checkout-repair\n",
    );
    expect(ciRepairPolicySource(env({}))).toEqual({ from: "working-tree" });
  });

  it("fails closed when the driver could not read its base", () => {
    writeFileSync(
      join(repo, ".config/jig.yaml"),
      "ci:\n  repair_skill: checkout-repair\n",
    );
    expect(
      ciRepairPolicySource(
        env({
          DRIVE_PR_POLICY_BASE: "",
          DRIVE_PR_POLICY_BASE_UNREADABLE: "1",
        }),
      ),
    ).toEqual({
      from: "unreadable",
      branch: "base",
      reason: "no base-branch snapshot is available",
    });
  });

  it("reads the trusted base snapshot with the host layers over it, never the checkout", () => {
    const base = commit("ci:\n  repair_skill: base-repair\n");
    writeFileSync(
      join(repo, ".config/jig.yaml"),
      "ci:\n  repair_skill: checkout-repair\n",
    );
    const overlay = join(dir, "overlay.yaml");
    writeFileSync(overlay, "ci:\n  repair_skill: overlay-repair\n");
    const trusted = ciRepairPolicySource(
      env({ DRIVE_PR_POLICY_BASE: base, JIG_OVERLAY: overlay }),
    );
    expect(trusted).toEqual({
      from: "trusted",
      values: { ci: { repair_skill: "base-repair" } },
    });
    expect(
      ciRepairPolicySource(
        env({
          DRIVE_PR_POLICY_BASE: base,
          JIG__CI__REPAIR_SKILL: "host-repair",
        }),
      ),
    ).toEqual({
      from: "trusted",
      values: { ci: { repair_skill: "host-repair" } },
    });
  });

  it("reads a base with no configuration of its own as an empty snapshot", () => {
    const base = commit(undefined);
    expect(ciRepairPolicySource(env({ DRIVE_PR_POLICY_BASE: base }))).toEqual({
      from: "trusted",
      values: {},
    });
  });

  it("uses the integration bound for a stacked pull request, and fails closed when it cannot be read", () => {
    const base = commit("ci:\n  repair_skill: lower-repair\n");
    const bound = commit("ci:\n  repair_skill: integration-repair\n");
    writeFileSync(
      join(repo, ".config/jig.yaml"),
      "ci:\n  repair_skill: checkout-repair\n",
    );
    expect(
      ciRepairPolicySource(
        env({ DRIVE_PR_POLICY_BASE: base, DRIVE_PR_POLICY_BOUND: bound }),
      ),
    ).toEqual({
      from: "trusted",
      values: { ci: { repair_skill: "integration-repair" } },
    });
    const unreadable = ciRepairPolicySource(
      env({
        DRIVE_PR_POLICY_BASE: base,
        DRIVE_PR_POLICY_BOUND: "not-a-commit",
      }),
    );
    expect(unreadable).toMatchObject({
      from: "unreadable",
      branch: "integration",
    });
    expect(unreadable.from === "unreadable" ? unreadable.reason : "").toContain(
      "$DRIVE_PR_POLICY_BOUND is not a commit id",
    );
  });
});
