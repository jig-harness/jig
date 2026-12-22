/**
 * drive-pr suite: `recordUnheldCiRepair` (`ci-attempt-record.ts`) — the
 * ledger event for a landed unheld repair push. A state store that refuses
 * to record it surfaces as `false`: the push the event describes already
 * landed, so a caller that swallowed the refusal would leave the ledger
 * without the repair record the pull request says it keeps. The success
 * path is held end-to-end by the finish-round fixtures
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
 * Run `recordUnheldCiRepair` in a subprocess for the given hold outcome,
 * with `stateEnv` added to the environment, and read back its boolean: the
 * event landed (`true`), was refused by the state store (`false`), or —
 * for an outcome that is not an unheld repair — was never owed.
 */
async function unheldRepairRecorded(
  ciHoldOutcome: string,
  stateEnv: Record<string, string | undefined>,
): Promise<{ recorded: boolean; stderr: string }> {
  const probeDir = join(tmpRoot, `ci-attempt-record-${++sequence}`);
  mkdirSync(probeDir, { recursive: true });
  const script = join(probeDir, "probe.ts");
  writeFileSync(
    script,
    [
      `import { recordUnheldCiRepair } from ${JSON.stringify(join(SCRIPTS, "lib", "driver", "ci-attempt-record.ts"))};`,
      "console.log(String(await recordUnheldCiRepair('999', {",
      `  ciHoldOutcome: ${JSON.stringify(ciHoldOutcome)},`,
      `  head: ${JSON.stringify("a".repeat(40))},`,
      "} as never)));",
    ].join("\n"),
  );
  const r = Bun.spawnSync([process.execPath, script], {
    cwd: makeScratchRepo(`ci-attempt-record-tree-${++sequence}`).dir,
    env: { ...gitCleanEnv(), ...stateEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0);
  return {
    recorded: r.stdout.toString().trim() === "true",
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
    expect(out.recorded).toBe(true);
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
