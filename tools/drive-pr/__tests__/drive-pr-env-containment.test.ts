/**
 * Containment probe: a drive-pr script run with the test preload's defaults
 * writes its state, handoff and mailbox under the per-process temp scope,
 * never the real home or the checkout's `.context/`. A test's own explicit
 * drive directories still take precedence over those defaults.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import {
  SCRIPTS,
  gitCleanEnv,
  makeScratchRepo,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

const SCOPED = [
  ["DRIVE_PR_STATE_DIR", "drive-pr-state"],
  ["DRIVE_PR_HANDOFF_DIR", "drive-pr-handoff"],
  ["DRIVE_PR_MAILBOX_DIR", "drive-pr-mailbox"],
] as const;

function contained(scope: string, value: string): boolean {
  const rel = relative(scope, value);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function run(
  script: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
) {
  return Bun.spawnSync(scriptArgv(join(SCRIPTS, script), ...args), {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("drive-pr test environment containment", () => {
  it("the test preload scopes state, handoff and mailbox under the temp scope", () => {
    const scope = process.env.JIG_TEST_TMPDIR;
    expect(scope).toBeString();
    for (const [name, dir] of SCOPED) {
      const value = process.env[name];
      expect(value).toBeString();
      expect(isAbsolute(value as string)).toBe(true);
      expect(contained(scope as string, value as string)).toBe(true);
      expect(value).toBe(join(scope as string, dir));
    }
  });

  it("a default drive-state run keeps state and handoff out of the home and checkout", () => {
    const repo = makeScratchRepo("env-containment-state");
    const home = mkdtempSync(join(tmpdir(), "env-containment-home-"));
    const pr = "987654321";
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      DRIVE_PR_SESSION: String(process.pid),
      DRIVE_PR_SESSION_STARTED: "",
    };
    const state = run(
      "drive-state.ts",
      ["phase", pr, "--set", "triage"],
      repo.dir,
      env,
    );
    expectSpawnExit(state, 0);
    // Before the preload this probe wrote `pr-drive-<pr>.md` into the
    // checkout's `.context/` and the database into the real home.
    expect(existsSync(join(repo.dir, ".context", `pr-drive-${pr}.md`))).toBe(
      false,
    );
    expect(existsSync(join(home, ".local", "state", "jig", "drive-pr"))).toBe(
      false,
    );
    expect(env.DRIVE_PR_HANDOFF_DIR).toBeString();
    expect(
      existsSync(join(env.DRIVE_PR_HANDOFF_DIR as string, `pr-drive-${pr}.md`)),
    ).toBe(true);
    expect(env.DRIVE_PR_STATE_DIR).toBeString();
    expect(existsSync(env.DRIVE_PR_STATE_DIR as string)).toBe(true);
  });

  it("a default mailbox send writes under the temp scope, not the checkout", () => {
    const repo = makeScratchRepo("env-containment-mailbox");
    const body = `env-containment-${process.pid}`;
    const pr = "987654322";
    const env: Record<string, string | undefined> = { ...process.env };
    const send = run(
      "mailbox.ts",
      ["send", pr, "--from", "test", "--kind", "note", "--body", body],
      repo.dir,
      env,
    );
    expectSpawnExit(send, 0);
    expect(existsSync(join(repo.dir, ".context", "drive-mailbox"))).toBe(false);
    expect(env.DRIVE_PR_MAILBOX_DIR).toBeString();
    expect(
      readFileSync(
        join(env.DRIVE_PR_MAILBOX_DIR as string, "inbox.jsonl"),
        "utf8",
      ),
    ).toContain(body);
  });

  it("a test's own drive directories still take precedence over the preload", () => {
    const repo = makeScratchRepo("env-containment-override");
    const home = mkdtempSync(join(tmpdir(), "env-containment-custom-"));
    const pr = "987654323";
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      DRIVE_PR_STATE_DIR: join(home, "state"),
      DRIVE_PR_HANDOFF_DIR: join(home, "handoff"),
      DRIVE_PR_MAILBOX_DIR: join(home, "mailbox"),
      DRIVE_PR_SESSION: String(process.pid),
      DRIVE_PR_SESSION_STARTED: "",
    };
    const state = run(
      "drive-state.ts",
      ["phase", pr, "--set", "triage"],
      repo.dir,
      env,
    );
    expectSpawnExit(state, 0);
    expect(existsSync(join(home, "handoff", `pr-drive-${pr}.md`))).toBe(true);
    expect(existsSync(join(home, "state"))).toBe(true);
    const send = run(
      "mailbox.ts",
      ["send", pr, "--from", "test", "--kind", "note", "--body", "override"],
      repo.dir,
      env,
    );
    expectSpawnExit(send, 0);
    expect(readdirSync(join(home, "mailbox"))).toContain("inbox.jsonl");
    expect(existsSync(join(repo.dir, ".context"))).toBe(false);
  });

  it("gitCleanEnv carries the preloaded handoff and mailbox scope only", () => {
    const scope = process.env.JIG_TEST_TMPDIR;
    expect(scope).toBeString();
    const env = gitCleanEnv();
    expect(env.DRIVE_PR_HANDOFF_DIR).toBe(
      join(scope as string, "drive-pr-handoff"),
    );
    expect(env.DRIVE_PR_MAILBOX_DIR).toBe(
      join(scope as string, "drive-pr-mailbox"),
    );
    expect(env.DRIVE_PR_STATE_DIR).toBeUndefined();
    expect(env.DRIVE_PR_SESSION).toBeUndefined();
  });
});
