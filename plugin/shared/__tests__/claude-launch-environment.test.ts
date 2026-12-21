/**
 * The environment a Claude Code launch runs with: the process environment
 * with each settings layer's `env` block over it, and the model a family
 * alias is given under it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeLaunchEnvironment,
  claudeSettingsFiles,
} from "../claude-launch-environment.ts";
import { runtimeModel } from "../model-families.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "claude-launch-env-"));
  dirs.push(dir);
  return dir;
}

function settings(dir: string, name: string, content: string): string {
  const file = join(dir, name);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  return file;
}

describe("claudeSettingsFiles", () => {
  it("names the user, project, local and managed layers, lowest first", () => {
    expect(
      claudeSettingsFiles("/work", { CLAUDE_CONFIG_DIR: "/conf" }, "linux"),
    ).toEqual([
      "/conf/settings.json",
      "/work/.claude/settings.json",
      "/work/.claude/settings.local.json",
      "/etc/claude-code/managed-settings.json",
    ]);
  });
});

describe("claudeLaunchEnvironment", () => {
  it("applies each layer's env block over the process environment, the later layer winning", () => {
    const dir = scratch();
    const user = settings(
      dir,
      "user.json",
      JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1", A: "user" } }),
    );
    const project = settings(
      dir,
      "project.json",
      JSON.stringify({
        env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "p-opus", A: "project" },
      }),
    );
    const env = claudeLaunchEnvironment(dir, { A: "process", B: "kept" }, [
      user,
      project,
      join(dir, "missing.json"),
    ]);
    expect(env).toEqual({
      A: "project",
      B: "kept",
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "p-opus",
    });
  });

  it.each([
    ["not JSON", "{"],
    ["an env that is not an object", JSON.stringify({ env: ["x"] })],
    ["an env value that is not a string", JSON.stringify({ env: { A: 1 } })],
  ])("cannot say what a launch sees when a layer holds %s", (_what, text) => {
    const dir = scratch();
    expect(
      claudeLaunchEnvironment(dir, {}, [settings(dir, "s.json", text)]),
    ).toBeNull();
  });
});

describe("the model a launch is given", () => {
  it("follows a provider switch set only in a settings layer", () => {
    const dir = scratch();
    const file = settings(
      dir,
      "s.json",
      JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: "1" } }),
    );
    const env = claudeLaunchEnvironment(dir, {}, [file]);
    expect(runtimeModel("claude-code", "opus", env)).toBe("opus");
  });

  it("keeps the alias when the launch environment cannot be read", () => {
    expect(runtimeModel("claude-code", "opus", null)).toBe("opus");
    expect(runtimeModel("codex", "sol", null)).toBe("gpt-6.2-sol");
  });
});
