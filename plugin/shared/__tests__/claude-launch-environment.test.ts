/**
 * The environment a Claude Code launch runs with: the process environment
 * with each settings layer's `env` block over it, and the model a family
 * alias is given under it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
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

  it("reads a linked worktree's local settings from its main checkout, except on Windows", () => {
    const dir = scratch();
    const main = join(dir, "main");
    const tree = join(dir, "tree");
    mkdirSync(join(main, ".git", "worktrees", "tree"), { recursive: true });
    settings(
      tree,
      ".git",
      `gitdir: ${join(main, ".git", "worktrees", "tree")}\n`,
    );
    const local = (platform: string) =>
      claudeSettingsFiles(
        tree,
        { CLAUDE_CONFIG_DIR: "/conf" },
        platform,
        dir,
      )?.[2];
    expect(local("linux")).toBe(join(main, ".claude", "settings.local.json"));
    expect(local("win32")).toBe(join(tree, ".claude", "settings.local.json"));
  });

  it("applies managed drop-ins after managed-settings.json, alphabetically, skipping hidden and non-JSON files", () => {
    const managed = scratch();
    for (const name of ["20-b.json", "10-a.json", ".off.json", "notes.txt"])
      settings(managed, join("managed-settings.d", name), "{}");
    expect(
      claudeSettingsFiles(
        "/work",
        { CLAUDE_CONFIG_DIR: "/conf" },
        "linux",
        managed,
      )?.slice(3),
    ).toEqual([
      join(managed, "managed-settings.json"),
      join(managed, "managed-settings.d", "10-a.json"),
      join(managed, "managed-settings.d", "20-b.json"),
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

  it("follows a provider switch set only in a managed drop-in", () => {
    const dir = scratch();
    settings(
      dir,
      join("managed", "managed-settings.d", "50-provider.json"),
      JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }),
    );
    const files = claudeSettingsFiles(
      join(dir, "work"),
      { CLAUDE_CONFIG_DIR: join(dir, "conf") },
      "linux",
      join(dir, "managed"),
    );
    const env = claudeLaunchEnvironment(join(dir, "work"), {}, files);
    expect(runtimeModel("claude-code", "opus", env)).toBe("opus");
  });

  it("reads the settings again once a settings file changes", () => {
    const dir = scratch();
    mkdirSync(join(dir, "conf"));
    const families = join(import.meta.dir, "..", "model-families.ts");
    const script = `
      import { writeFileSync, mkdirSync } from "node:fs";
      import { runtimeModel } from ${JSON.stringify(families)};
      const before = runtimeModel("claude-code", "opus");
      mkdirSync(".claude");
      writeFileSync(".claude/settings.json", JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: "1" } }));
      console.log(before, runtimeModel("claude-code", "opus"));
    `;
    const env: Record<string, string | undefined> = { ...process.env };
    for (const name of Object.keys(env))
      if (/^(CLAUDE_CODE_USE_|ANTHROPIC_DEFAULT_)/.test(name)) delete env[name];
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: dir,
      env: { ...env, CLAUDE_CONFIG_DIR: join(dir, "conf") },
    });
    expectSpawnExit(child, 0, "runtimeModel child");
    expect(child.stdout.toString().trim()).toBe("claude-opus-5-5 opus");
  });

  it("keeps the alias when the launch environment cannot be read", () => {
    expect(runtimeModel("claude-code", "opus", null)).toBe("opus");
    expect(runtimeModel("codex", "sol", null)).toBe("gpt-6.2-sol");
  });
});
