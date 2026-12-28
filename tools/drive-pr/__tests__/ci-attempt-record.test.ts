/**
 * drive-pr suite: `recordUnheldRepairAfterPush` and `stampHeldAfterPush`
 * (`ci-attempt-record.ts`) — the ledger event for a landed unheld repair push.
 * A state store that refuses to record it surfaces as `false`: the push the
 * event describes already landed, so a caller that swallowed the refusal would
 * leave the ledger without the repair record the pull request says it keeps.
 * The success path is held end-to-end by the finish-round fixtures
 * (`ci-hold-skipped-newest.test.ts` asserting the recorded `ciActions`).
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  gitCleanEnv,
  makeScratchRepo,
  SCRIPTS,
  tmpRoot,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

let sequence = 0;

/**
 * Run `recordUnheldRepairAfterPush` in a subprocess for the given hold
 * outcome, with `stateEnv` added to the environment, and read back
 * `report.ciRepairRecorded`: `true` once recorded, `false` when refused by the
 * state store, or `undefined` when no unheld repair event was owed.
 */
async function unheldRepairRecorded(
  ciHoldOutcome: string,
  stateEnv: Record<string, string | undefined>,
): Promise<{ recorded: boolean | undefined; stderr: string }> {
  const probeDir = join(tmpRoot, `ci-attempt-record-${++sequence}`);
  mkdirSync(probeDir, { recursive: true });
  const script = join(probeDir, "probe.ts");
  writeFileSync(
    script,
    [
      `import { recordUnheldRepairAfterPush } from ${JSON.stringify(join(SCRIPTS, "lib", "driver", "ci-attempt-record.ts"))};`,
      `const report: Record<string, unknown> = { ciHoldOutcome: ${JSON.stringify(ciHoldOutcome)}, head: ${JSON.stringify("a".repeat(40))} };`,
      `await recordUnheldRepairAfterPush('999', report as never);`,
      `console.log(JSON.stringify({ recorded: report.ciRepairRecorded ?? null }));`,
    ].join("\n"),
  );
  const r = Bun.spawnSync([process.execPath, script], {
    cwd: makeScratchRepo(`ci-attempt-record-tree-${++sequence}`).dir,
    env: { ...gitCleanEnv(), ...stateEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0);
  const parsed = JSON.parse(r.stdout.toString()) as {
    recorded: boolean | null;
  };
  return {
    recorded: parsed.recorded ?? undefined,
    stderr: r.stderr.toString(),
  };
}

describe("recording a landed unheld repair", () => {
  it("surfaces a state store that refuses the event, with the failure it printed", async () => {
    // The state directory is a FILE: every store the command opens fails on
    // it, which is the state-store failure whose propagation is the contract.
    const stateAsFile = join(
      tmpRoot,
      `ci-attempt-record-refused-${++sequence}`,
    );
    writeFileSync(stateAsFile, "not a directory");
    const out = await unheldRepairRecorded("required-check-failed", {
      DRIVE_PR_STATE_DIR: stateAsFile,
    });
    expect(out.recorded).toBe(false);
    expect(out.stderr).toContain(
      "Could not record the CI repair in the ledger",
    );
  });

  it("records the event against a state store that answers", async () => {
    const stateDir = join(tmpRoot, `ci-attempt-record-ok-${++sequence}`);
    mkdirSync(stateDir, { recursive: true });
    const out = await unheldRepairRecorded("required-check-failed", {
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
      JIG__dispatch__person: "maintainer",
    });
    expect(out.recorded).toBe(true);
  });

  it("owes no event for a push the hold did not refuse", async () => {
    const out = await unheldRepairRecorded("added", {
      DRIVE_PR_STATE_DIR: join(tmpRoot, `ci-attempt-record-held-${++sequence}`),
    });
    expect(out.recorded).toBeUndefined();
  });

  it("recovers a transient record-event failure atomically inside stamp-held --unheld-ci-repair without duplicating", async () => {
    const stateDir = join(tmpRoot, `ci-attempt-stamp-retry-${++sequence}`);
    mkdirSync(stateDir, { recursive: true });
    const head = "b".repeat(40);
    const tree = makeScratchRepo(`ci-attempt-stamp-tree-${++sequence}`).dir;
    const env = {
      ...gitCleanEnv(),
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
      JIG__dispatch__person: "maintainer",
    };
    const stampArgs = [
      process.execPath,
      join(SCRIPTS, "drive-state.ts"),
      "stamp-held",
      "999",
      "--sha",
      head,
      "--unheld-ci-repair",
    ];
    const first = Bun.spawnSync(stampArgs, {
      cwd: tree,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(first, 0);
    // Calling it a second time for the same head stays idempotent.
    const second = Bun.spawnSync(stampArgs, {
      cwd: tree,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(second, 0);
    const get = Bun.spawnSync(
      [process.execPath, join(SCRIPTS, "drive-state.ts"), "get", "999"],
      { cwd: tree, env, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(get, 0);
    const state = JSON.parse(get.stdout.toString()) as {
      ciActions?: Array<{ action: string; detail: string }>;
    };
    expect(state.ciActions).toEqual([
      expect.objectContaining({
        action: "repair",
        detail: `required-check-failed: pushed ${head} without the CI hold`,
      }),
    ]);
  });

  it("retries atomically through stamp-held after a transient failure and reports ciRepairRecorded accurately", async () => {
    const stateDir = join(tmpRoot, `ci-attempt-handoff-${++sequence}`);
    mkdirSync(stateDir, { recursive: true });
    const head = "c".repeat(40);
    const probeDir = join(tmpRoot, `ci-attempt-handoff-probe-${++sequence}`);
    mkdirSync(probeDir, { recursive: true });
    const script = join(probeDir, "probe.ts");
    writeFileSync(
      script,
      [
        `import { recordUnheldRepairAfterPush, stampHeldAfterPush } from ${JSON.stringify(join(SCRIPTS, "lib", "driver", "ci-attempt-record.ts"))};`,
        `import { runDriveState } from ${JSON.stringify(join(SCRIPTS, "lib", "state", "client.ts"))};`,
        `const report: Record<string, unknown> = { pr: 999, head: ${JSON.stringify(head)}, state: "FINISHED", reason: "", pushed: true, ciHoldOutcome: "required-check-failed", stamped: false, headSynced: false, items: [] };`,
        // Simulate a transient record-event failure immediately after push.
        `let calls: string[][] = [];`,
        `await recordUnheldRepairAfterPush("999", report as never, async (args) => { calls.push(args); return { code: 1, stdout: "", stderr: "transient lock busy" }; });`,
        `const afterInitialFail = report.ciRepairRecorded;`,
        // Now stamp-held runs against the real state store and must pass --unheld-ci-repair.
        `const stampRes = await stampHeldAfterPush("999", report as never, 60, async (args, opts) => { calls.push(args); return runDriveState(args, opts); });`,
        // Also verify persistent failure leaves ciRepairRecorded === false.
        `const failedReport: Record<string, unknown> = { pr: 999, head: ${JSON.stringify("d".repeat(40))}, state: "STAMP_FAILED", reason: "", pushed: true, ciHoldOutcome: "required-check-failed", stamped: false, headSynced: false, items: [] };`,
        `await recordUnheldRepairAfterPush("999", failedReport as never, async () => ({ code: 1, stdout: "", stderr: "unavailable" }));`,
        `await stampHeldAfterPush("999", failedReport as never, 60, async () => ({ code: 1, stdout: "", stderr: "still unavailable" }));`,
        `console.log(JSON.stringify({ calls, afterInitialFail, afterStamp: report.ciRepairRecorded, stampCode: stampRes.code, persistentRecorded: failedReport.ciRepairRecorded }));`,
      ].join("\n"),
    );
    const tree = makeScratchRepo(`ci-attempt-handoff-tree-${++sequence}`).dir;
    const env = {
      ...gitCleanEnv(),
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
      JIG__dispatch__person: "maintainer",
    };
    const r = Bun.spawnSync([process.execPath, script], {
      cwd: tree,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(r, 0);
    const out = JSON.parse(r.stdout.toString()) as {
      calls: string[][];
      afterInitialFail: boolean;
      afterStamp: boolean;
      stampCode: number;
      persistentRecorded: boolean;
    };
    expect(out.afterInitialFail).toBe(false);
    expect(out.stampCode).toBe(0);
    expect(out.afterStamp).toBe(true);
    expect(out.persistentRecorded).toBe(false);
    expect(out.calls[1]).toEqual([
      "stamp-held",
      "999",
      "--sha",
      head,
      "--unheld-ci-repair",
    ]);
    const get = Bun.spawnSync(
      [process.execPath, join(SCRIPTS, "drive-state.ts"), "get", "999"],
      { cwd: tree, env, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(get, 0);
    const state = JSON.parse(get.stdout.toString()) as {
      ciActions?: Array<{ action: string; detail: string }>;
    };
    expect(state.ciActions).toEqual([
      expect.objectContaining({
        action: "repair",
        detail: `required-check-failed: pushed ${head} without the CI hold`,
      }),
    ]);
  });

  it("reports missing unheld CI repair in finish-round plain-text emit when ciRepairRecorded is false", async () => {
    const probeDir = join(tmpRoot, `ci-attempt-emit-${++sequence}`);
    mkdirSync(probeDir, { recursive: true });
    const script = join(probeDir, "probe.ts");
    writeFileSync(
      script,
      [
        `import { emit } from ${JSON.stringify(join(SCRIPTS, "lib", "finish-round-report.ts"))};`,
        `emit({ pr: 999, head: ${JSON.stringify("e".repeat(40))}, state: "STAMP_FAILED", reason: "stamp failed", pushed: true, ciHoldOutcome: "required-check-failed", ciRepairRecorded: false, stamped: false, headSynced: false, items: [] }, false);`,
      ].join("\n"),
    );
    const r = Bun.spawnSync([process.execPath, script], {
      cwd: makeScratchRepo(`ci-attempt-emit-tree-${++sequence}`).dir,
      env: gitCleanEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(r, 0);
    expect(r.stdout.toString()).toContain("ciRepairRecorded: false");
  });
});

describe("when diagnosis receipts fill ciActions", () => {
  it("fails record-event and keeps ciRepairRecorded false while still stamping held items", async () => {
    const stateDir = join(tmpRoot, `ci-attempt-full-${++sequence}`);
    mkdirSync(stateDir, { recursive: true });
    const tree = makeScratchRepo(`ci-attempt-full-tree-${++sequence}`).dir;
    const env = {
      ...gitCleanEnv(),
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
      JIG__dispatch__person: "maintainer",
    };
    const runStateCli = (...args: string[]) =>
      Bun.spawnSync(
        [process.execPath, join(SCRIPTS, "drive-state.ts"), ...args],
        {
          cwd: tree,
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );

    // Record a held thread first so we can verify stamp-held still stamps it.
    const ladderOk = runStateCli("get", "999");
    expectSpawnExit(ladderOk, 0);
    const initialState = JSON.parse(ladderOk.stdout.toString()) as Record<
      string,
      unknown
    >;
    expect(Array.isArray(initialState.ciActions ?? [])).toBe(true);

    // Fill all 10 slots with distinct diagnosis receipts.
    for (let i = 0; i < 10; i++) {
      const diagHead = i.toString(16).padStart(40, "0");
      const r = Bun.spawnSync(
        [
          process.execPath,
          join(SCRIPTS, "drive-state.ts"),
          "record-event",
          "999",
        ],
        {
          cwd: tree,
          env,
          stdin: Buffer.from(
            JSON.stringify({
              kind: "ci",
              cause: `repair: diagnosis: head ${diagHead}: issue #${i}`,
            }),
          ),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(r, 0);
    }

    const repairedHead = "f".repeat(40);
    const recordRes = Bun.spawnSync(
      [
        process.execPath,
        join(SCRIPTS, "drive-state.ts"),
        "record-event",
        "999",
      ],
      {
        cwd: tree,
        env,
        stdin: Buffer.from(
          JSON.stringify({
            kind: "ci",
            cause: `repair: required-check-failed: pushed ${repairedHead} without the CI hold`,
          }),
        ),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(recordRes, 1);
    expect(recordRes.stderr.toString()).toContain("diagnosis receipts");

    // Hold an unconfirmed thread so stamp-held has a real hold to stamp.
    const holdRes = runStateCli(
      "hold",
      "999",
      "--key",
      "PRRT_full_test",
      "--kind",
      "thread",
      "--outcome",
      "accepted",
      "--comment-url",
      "https://example.test/comment/1",
      "--unconfirmed",
    );
    expectSpawnExit(holdRes, 0);

    // Run recordUnheldRepairAfterPush + stampHeldAfterPush against the real store.
    const probeDir = join(tmpRoot, `ci-attempt-full-probe-${++sequence}`);
    mkdirSync(probeDir, { recursive: true });
    const script = join(probeDir, "probe.ts");
    writeFileSync(
      script,
      [
        `import { recordUnheldRepairAfterPush, stampHeldAfterPush } from ${JSON.stringify(join(SCRIPTS, "lib", "driver", "ci-attempt-record.ts"))};`,
        `const report: Record<string, unknown> = { pr: 999, head: ${JSON.stringify(repairedHead)}, state: "FINISHED", reason: "", pushed: true, ciHoldOutcome: "required-check-failed", stamped: false, headSynced: false, items: [] };`,
        `await recordUnheldRepairAfterPush("999", report as never);`,
        `const afterInitial = report.ciRepairRecorded;`,
        `const stampRes = await stampHeldAfterPush("999", report as never, 60);`,
        // A stamp-held exit 0 without explicit confirmation must not claim success.
        `const unconfirmed: Record<string, unknown> = { pr: 999, head: ${JSON.stringify(repairedHead)}, state: "FINISHED", reason: "", pushed: true, ciHoldOutcome: "required-check-failed", ciRepairRecorded: false, stamped: false, headSynced: false, items: [] };`,
        `await stampHeldAfterPush("999", unconfirmed as never, 60, async () => ({ code: 0, stdout: "", stderr: "" }));`,
        `console.log(JSON.stringify({ afterInitial, stampCode: stampRes.code, stampStdout: stampRes.stdout, afterStamp: report.ciRepairRecorded, unconfirmedRecorded: unconfirmed.ciRepairRecorded }));`,
      ].join("\n"),
    );
    const probe = Bun.spawnSync([process.execPath, script], {
      cwd: tree,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(probe, 0);
    const out = JSON.parse(probe.stdout.toString()) as {
      afterInitial: boolean;
      stampCode: number;
      stampStdout: string;
      afterStamp: boolean;
      unconfirmedRecorded: boolean;
    };
    expect(out.afterInitial).toBe(false);
    expect(out.stampCode).toBe(0);
    expect(out.stampStdout.trim()).toBe("ciRepairRecorded=false");
    expect(out.afterStamp).toBe(false);
    expect(out.unconfirmedRecorded).toBe(false);

    // Held item was still stamped, and all 10 diagnosis receipts survived.
    const after = runStateCli("get", "999");
    expectSpawnExit(after, 0);
    const state = JSON.parse(after.stdout.toString()) as {
      ciActions: Array<{ detail: string }>;
      held: Array<{ key: string; verifiedSha?: string }>;
    };
    expect(state.ciActions).toHaveLength(10);
    expect(
      state.ciActions.every((a) => a.detail.startsWith("diagnosis: head ")),
    ).toBe(true);
    expect(state.held).toEqual([
      expect.objectContaining({
        key: "PRRT_full_test",
        verifiedSha: repairedHead,
      }),
    ]);
  });
});
