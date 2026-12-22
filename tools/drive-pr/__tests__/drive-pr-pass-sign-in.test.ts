/**
 * drive-pr suite: a pass refused its account's sign-in is the account's
 * fault, not the pull request's. A conflict-resolution pass that meets it is
 * not charged to the repair budget and does not stop the drive as a manual
 * conflict repair; the drive parks (`QUOTA_PARKED`) with the refusal in its
 * park, re-armable once the account is signed in again or on another
 * account. A review pass that meets it parks the same way.
 */

import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QUOTA_PARKED_EXIT } from "../../../packages/harness/src/skills/drive-pr/drive.ts";

import {
  DORMANT_ARM,
  scratchClean,
  writeFixture,
  useDrivePrSuite,
  type Fixture,
} from "./drive-pr-harness.ts";
import { spawnDriveIn } from "./drive-loop-harness.ts";
import { readState } from "./state-rows.ts";
import { loginEnv } from "./drive-pr-pickup-fixtures.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

useDrivePrSuite();

const CONFLICTING: Fixture = {
  threads: [],
  checkRuns: [DORMANT_ARM],
  mergeable: "CONFLICTING",
  mergeStateStatus: "DIRTY",
};

/**
 * A stand-in `claude` whose sign-in is refused: it records the vendor's
 * authentication error under the session id it was given, as Claude Code
 * does before its first call fails, and exits 1. With `afterWork` it first
 * records a model turn; with `pastWork` that turn is timestamped an hour
 * before the pass was spawned, as a deliberately resumed session's earlier
 * invocation would be. With `recovered` the model turn comes AFTER the
 * refused sign-in: the retry succeeded, and the pass stops later for an
 * unrelated reason.
 */
function refusedClaude(
  dir: string,
  afterWork = false,
  pastWork = false,
  recovered = false,
): string {
  const stub = join(dir, "claude");
  const workLine = `JSON.stringify({ type: 'assistant', cwd: process.cwd(), timestamp: ${
    pastWork
      ? "new Date(Date.now() - 3_600_000).toISOString()"
      : "new Date().toISOString()"
  }, sessionId: sid, message: { role: 'assistant', content: [{ type: 'text', text: 'Merging the base.' }] } })`;
  const out = recovered
    ? `[JSON.stringify(record), ${workLine}]`
    : `[...lines, JSON.stringify(record)]`;
  writeFakeProgram(
    stub,
    [
      "#!/usr/bin/env bun",
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { randomUUID } from 'node:crypto';",
      "const argv = process.argv.slice(2);",
      "const i = argv.indexOf('--session-id');",
      "const sid = i >= 0 && i + 1 < argv.length ? argv[i + 1] : randomUUID();",
      "const lines = [];",
      ...(afterWork ? [`lines.push(${workLine});`] : []),
      "const record = {",
      "  type: 'assistant',",
      "  cwd: process.cwd(),",
      "  timestamp: new Date().toISOString(),",
      "  error: 'authentication_failed',",
      "  isApiErrorMessage: true,",
      "  apiErrorStatus: 401,",
      "  sessionId: sid,",
      "  message: { content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 OAuth session expired and could not be refreshed' }] },",
      "};",
      "writeFileSync(",
      "  join(process.env.DRIVE_PR_TEST_PROJ_DIR, sid + '.jsonl'),",
      `  ${out}.join('\\n') + '\\n',`,
      ");",
      "process.stderr.write('PASS_TASK=' + (process.env.DRIVE_PR_ROUND_TASK ?? 'review') + '\\n');",
      "process.exit(1);",
    ].join("\n"),
  );
  return stub;
}

interface Drive {
  dir: string;
  stateDir: string;
}

async function driveRefused(
  fixture: Fixture | Drive,
  env: Record<string, string> = {},
  afterWork = false,
  pastWork = false,
  recovered = false,
): Promise<{ stderr: string; exitCode: number } & Drive> {
  const { dir, stateDir } =
    "dir" in fixture ? fixture : writeFixture(fixture, scratchClean.dir);
  const projects = join(dir, "claude-projects");
  mkdirSync(join(projects, "proj"), { recursive: true });
  const proc = spawnDriveIn(
    dir,
    stateDir,
    [
      "--no-head-sync",
      "--max-rounds",
      "2",
      "--",
      refusedClaude(dir, afterWork, pastWork, recovered),
      "--pr-999",
    ],
    scratchClean.dir,
    {
      env: {
        ...loginEnv("signed-out@example.invalid"),
        DRIVE_PR_CLAUDE_PROJECTS_DIR: projects,
        DRIVE_PR_TEST_PROJ_DIR: join(projects, "proj"),
        ...env,
      },
      stdout: "ignore",
    },
  );
  const [stderr, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stderr, exitCode, dir, stateDir };
}

describe("a pass refused its account's sign-in", () => {
  it("parks a conflict-resolution pass's drive on the account, uncharged, instead of stopping for a manual repair", async () => {
    const { stderr, exitCode, stateDir } = await driveRefused(CONFLICTING, {
      DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
    });
    expectSpawnExit({ exitCode, stdout: null, stderr }, QUOTA_PARKED_EXIT);
    expect(stderr).toContain("PASS_TASK=conflict-resolve");
    expect(stderr).toContain(
      "the conflict-resolve pass was refused its account's sign-in.",
    );
    expect(stderr).toContain(
      "The pass did no work, so it is not charged to the repair budget.",
    );
    expect(stderr).toContain("The wall belongs to signed-out@example.invalid");
    expect(stderr).not.toContain("the conflict-resolution pass failed");
    expect(stderr).not.toContain(
      "has nothing left that the drive can work — stopping",
    );
    // Only the recognised phrase reaches the log, never the vendor's message.
    expect(stderr).toContain("(Failed to authenticate)");
    expect(stderr).not.toContain("could not be refreshed");
    const saved = readState(stateDir, "999") as {
      quotaPark: { window: string; resetAt: string | null };
    };
    expect(saved.quotaPark).toMatchObject({
      window: "unauthorized",
      resetAt: null,
    });
  });

  it("leaves a refusal after the pass's first model turn an ordinary failed conflict pass, whose stop settles the tree", async () => {
    const { stderr, exitCode, stateDir } = await driveRefused(
      CONFLICTING,
      { DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1" },
      true,
    );
    expectSpawnExit({ exitCode, stdout: null, stderr }, 9);
    expect(stderr).toContain("PASS_TASK=conflict-resolve");
    expect(stderr).toContain("the conflict-resolution pass failed");
    expect(stderr).not.toContain("refused its account's sign-in");
    const saved = readState(stateDir, "999") as { quotaPark: unknown };
    expect(saved.quotaPark).toBeNull();
  });

  it("leaves a refusal the pass retried past an ordinary failed conflict pass, though the scan met the refusal first", async () => {
    // The transcript holds the refused sign-in first and this pass's own
    // model turn after it — the retry succeeded — before the pass stops
    // for an unrelated reason. The startup reading is settled over the
    // whole transcript, so the refusal the scan selected while the pass
    // still read as un-started is stale: the repair is charged and the
    // stop settles the tree, not a sign-in park that releases the repair
    // uncharged while the pass may have changed it.
    const { stderr, exitCode, stateDir } = await driveRefused(
      CONFLICTING,
      { DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1" },
      false,
      false,
      true,
    );
    expectSpawnExit({ exitCode, stdout: null, stderr }, 9);
    expect(stderr).toContain("PASS_TASK=conflict-resolve");
    expect(stderr).toContain("the conflict-resolution pass failed");
    expect(stderr).not.toContain("refused its account's sign-in");
    expect(stderr).not.toContain("not charged to the repair budget");
    const saved = readState(stateDir, "999") as { quotaPark: unknown };
    expect(saved.quotaPark).toBeNull();
  });

  it("leaves a provider's credential refused after the first model turn an ordinary failed conflict pass", async () => {
    const { stderr, exitCode, stateDir } = await driveRefused(
      CONFLICTING,
      {
        DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
        JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
      },
      true,
    );
    expectSpawnExit({ exitCode, stdout: null, stderr }, 9);
    expect(stderr).toContain("the conflict-resolution pass failed");
    expect(stderr).not.toContain("not charged to the repair budget");
    const saved = readState(stateDir, "999") as { quotaPark: unknown };
    expect(saved.quotaPark).toBeNull();
  });

  it("leaves a provider's credential refused after a review pass's first model turn an ordinary failed pass, not a sign-in park", async () => {
    const { stderr, exitCode, stateDir } = await driveRefused(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      { JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab" },
      true,
    );
    expectSpawnExit({ exitCode, stdout: null, stderr }, 1);
    expect(stderr).toContain("pass failed on round 1");
    expect(stderr).not.toContain("refused its account's sign-in");
    const saved = readState(stateDir, "999") as { quotaPark: unknown };
    expect(saved.quotaPark).toBeNull();
  });

  it("parks a pass refused at its startup whose resumed session carries the earlier invocation's turns", async () => {
    // The work turn the stub records is timestamped an hour before the
    // pass was spawned, as the transcript of a deliberately resumed
    // session holds the earlier invocation's turns: it must not read as
    // this pass's work, or the startup refusal is charged as an
    // after-work failure.
    const { stderr, exitCode, stateDir } = await driveRefused(
      CONFLICTING,
      { DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1" },
      true,
      true,
    );
    expectSpawnExit({ exitCode, stdout: null, stderr }, QUOTA_PARKED_EXIT);
    expect(stderr).toContain(
      "the conflict-resolve pass was refused its account's sign-in.",
    );
    expect(stderr).toContain(
      "The pass did no work, so it is not charged to the repair budget.",
    );
    const saved = readState(stateDir, "999") as {
      quotaPark: { window: string };
    };
    expect(saved.quotaPark.window).toBe("unauthorized");
  });

  it("parks an OpenCode pass refused its credential at startup, uncharged", async () => {
    const { dir, stateDir } = writeFixture(CONFLICTING, scratchClean.dir);
    const agent = join(dir, "opencode");
    writeFileSync(
      agent,
      [
        "#!/bin/sh",
        `printf '%s\\n' '${JSON.stringify({
          type: "error",
          error: { type: "provider.auth" },
        })}'`,
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );
    const proc = spawnDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--keep-draft", "--", agent, "999"],
      scratchClean.dir,
      {
        env: {
          JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab",
          DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
        },
        stdout: "ignore",
      },
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expectSpawnExit({ exitCode, stdout: null, stderr }, QUOTA_PARKED_EXIT);
    expect(stderr).toContain(
      "the conflict-resolve pass was refused its account's sign-in.",
    );
    expect(stderr).toContain(
      "The pass did no work, so it is not charged to the repair budget.",
    );
    const saved = readState(stateDir, "999") as {
      quotaPark: { window: string };
    };
    expect(saved.quotaPark.window).toBe("unauthorized");
  }, 60_000);

  it("parks a review pass's drive the same way", async () => {
    const { stderr, exitCode, stateDir } = await driveRefused({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    });
    expectSpawnExit({ exitCode, stdout: null, stderr }, QUOTA_PARKED_EXIT);
    expect(stderr).toContain("PASS_TASK=review");
    expect(stderr).toContain("was refused its account's sign-in.");
    expect(stderr).toContain("Sign that account in again, then re-arm");
    const saved = readState(stateDir, "999") as {
      quotaPark: { window: string };
    };
    expect(saved.quotaPark.window).toBe("unauthorized");
  });

  it("admits a re-arm on the same account, which parks again if it is still signed out", async () => {
    const first = await driveRefused({
      threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
    });
    expectSpawnExit({ ...first, stdout: null }, QUOTA_PARKED_EXIT);
    const again = await driveRefused(first);
    expectSpawnExit({ ...again, stdout: null }, QUOTA_PARKED_EXIT);
    expect(again.stderr).toContain(
      "was parked on its account's refused sign-in; driving on",
    );
    expect(again.stderr).not.toContain("refusing to re-arm");
    expect(again.stderr).toContain("PASS_TASK=review");
  });
});
