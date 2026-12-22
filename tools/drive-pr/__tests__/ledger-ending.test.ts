/**
 * What a drive that ends leaves behind, on the paths besides a returned exit
 * whose write lands: a stop whose ledger could not be written, published by
 * the next recovery with its exit; and a signal, which publishes the stop
 * itself, within its bound, unless a person's stop or a successor speaks for
 * the drive.
 */
import { describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { delimiter, join } from "node:path";
import { labelForge } from "./state-labels-forge.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { SCRIPTS } from "../../../plugin/shared/__tests__/ledger-forge-fixtures.ts";
import {
  readDriverRecord,
  writeDriverRecord,
} from "../../../packages/harness/src/skills/drive-pr/lib/ledger-stop.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import { cloneId } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-mirror.ts";
import { recordPersonStop } from "../../../packages/harness/src/skills/drive-pr/lib/state/person-stop.ts";
import {
  HELD_CI,
  type Stage,
  deadPid,
  driverOf,
  drives,
  holdCi,
  ledgerOf,
  plantLock,
  stage,
} from "./ledger-stop-fixtures.ts";
import { removeLock } from "./state-rows.ts";

const module = (...path: string[]) =>
  JSON.stringify(join(SCRIPTS, "lib", ...path));

/** A running drive of this host: its ledger, its lock and its driver record, held by `pid`. */
function driving(pid = process.pid): Stage {
  const s = stage();
  plantLock(s, pid);
  recordDriver(s, pid);
  return s;
}

/** Write that drive's driver record; one of the same run keeps the exit it holds. */
function recordDriver(
  s: Stage,
  pid: number,
  ended: { released?: true } = {},
): void {
  writeDriverRecord(s.leaf, "999", {
    worktree: s.forge.repo,
    started: s.started,
    pid,
    host: hostname(),
    ...ended,
  });
}

/** Run `body` as `s`'s driver, its settlement open and the runtime in scope. */
async function asDriver(
  s: Stage,
  body: string,
  env: Record<string, string> = {},
  recheck = "undefined",
) {
  const code = `const fs = await import("node:fs");
const forge = ${JSON.stringify(s.forge.dir)};
const until = async (what, met) => { const end = Date.now() + 20_000; while (!met()) { if (Date.now() > end) throw new Error("never: " + what); await Bun.sleep(5); } };
const waiting = () => fs.existsSync(forge + "/patch-waiting");
const { ledgerSettlement } = await import(${module("driver", "ledger-settlement.ts")});
const { driverRuntime } = await import(${module("driver", "runtime.ts")});
const { beginShutdown } = await import(${JSON.stringify(join(SCRIPTS, "../../../../../plugin/shared/cleanup.ts"))});
const held = [{ dir: "held-lock" }];
const settlement = ledgerSettlement("999", held, false, ${recheck});
${body}
process.exit(0);`;
  const proc = Bun.spawn([process.execPath, "-e", code], {
    cwd: s.forge.repo,
    env: {
      ...s.forge.env,
      ...env,
      DRIVE_PR_STATE_DIR: s.leaf,
      DRIVE_PR_LEDGER_DRIVER: JSON.stringify({
        actor: s.actor,
        clone: cloneId(s.leaf),
        login: "drive-bot",
        started: s.started,
        floor: 0,
        claim: null,
        beats: true,
      }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("a stop whose ledger could not be written", () => {
  for (const exit of [1, 9])
    it(`keeps exit ${exit} on the host, and the next recovery publishes it`, async () => {
      const s = driving();
      const refused = join(s.forge.dir, "fail-patch");
      writeFileSync(refused, "");
      const r = await asDriver(s, `await settlement.done(${exit});`);
      expectSpawnExit(r, 0);
      expect(driverOf(s)?.state).toBe("running");
      // The driver exits and releases its lock; the forge answers again.
      rmSync(refused);
      removeLock(s.leaf, "pr-drive-999");
      recordDriver(s, await deadPid(), { released: true });
      expectSpawnExit(await drives(s, ["--doctor"]), 0);
      expect(driverOf(s)).toMatchObject({ state: "stopped", exit });
    }, 60_000);
});

describe("a drive that keeps its locks while it holds CI", () => {
  for (const [how, body, cause] of [
    ["returns", "held.length = 0; await settlement.done(18);", "18"],
    [
      "is signalled",
      "beginShutdown(); await driverRuntime.settleOnSignal(false);",
      "unknown",
    ],
  ] as const)
    it(`leaves the reason and release command on its running ledger when it ${how}`, async () => {
      const s = driving();
      holdCi(s);
      const overlay = join(s.forge.dir, "overlay.yaml");
      writeFileSync(
        overlay,
        "ci:\n  hold_label: ci:hold\n  required_checks: [build]\n",
      );
      const r = await asDriver(s, body, { JIG_OVERLAY: overlay });
      expectSpawnExit(r, 0);
      expect(driverOf(s)).toMatchObject({
        state: "running",
        retained: expect.stringContaining("may still act"),
      });
      expect(ledgerOf(s)?.events?.at(-1)).toMatchObject({
        kind: "stop",
        cause,
        ciHold: {
          reason: expect.stringContaining("could not be witnessed"),
          ...HELD_CI,
        },
      });
      const comment = s.forge.comments()[0]?.body ?? "";
      expect(comment).toContain("CI hold kept: a pass whose termination");
      expect(comment).toContain(
        `\`jig skill drive-pr ci-hold release 999 --expect-head ${HELD_CI.head} --expect-transition LE_1\``,
      );
      expect(comment).toContain(
        '(or replace `jig` with `bun --no-env-file --config="PLUGIN_DIR/runtime/bunfig.toml" "PLUGIN_DIR/runtime/standalone-harness.ts" --` and replace `PLUGIN_DIR` with the plugin directory)',
      );
      expect(comment).not.toContain("&lt;");
      expect(comment).not.toContain(SCRIPTS);
      expect(ledgerOf(s)?.events?.at(-1)?.ciHold).not.toHaveProperty("command");
    }, 60_000);

  it("publishes the retained warning when saving the CI hold throws", async () => {
    const s = driving();
    holdCi(s);
    const overlay = join(s.forge.dir, "overlay.yaml");
    writeFileSync(
      overlay,
      "ci:\n  hold_label: ci:hold\n  required_checks: [build]\n",
    );
    const r = await asDriver(
      s,
      `
const { spyOn } = await import("bun:test");
spyOn(await import(${module("driver", "rearm.ts")}), "recordDriveEvent")
  .mockRejectedValue(new Error("cannot save the stop"));
held.length = 0;
await settlement.done(18);`,
      { JIG_OVERLAY: overlay },
    );
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain("cannot save the stop");
    expect(driverOf(s)?.retained).toContain("may still act");
  }, 60_000);
});

describe("a drive a signal ends", () => {
  it("publishes its stop, naming no exit, although no other command may start", async () => {
    const s = driving();
    const r = await asDriver(
      s,
      `beginShutdown(); await driverRuntime.settleOnSignal(true);`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)?.state).toBe("stopped");
    expect(driverOf(s)?.exit).toBeUndefined();
  }, 60_000);

  it("says its locks are kept when its pass was not seen to end", async () => {
    const s = driving();
    const r = await asDriver(
      s,
      `beginShutdown(); await driverRuntime.settleOnSignal(false);`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)).toMatchObject({
      state: "running",
      retained: expect.stringContaining("may still act"),
    });
  }, 60_000);

  it("still publishes the retained ledger when its local record cannot be updated", async () => {
    const s = driving();
    const { db } = driveDb(s.leaf);
    db.run(
      "CREATE TRIGGER block_driver_update BEFORE UPDATE ON driver_records BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    );
    db.close();
    const r = await asDriver(
      s,
      `beginShutdown(); await driverRuntime.settleOnSignal(false);`,
    );
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain(
      "retained decision could not be saved on this host",
    );
    expect(driverOf(s)).toMatchObject({
      state: "running",
      retained: expect.stringContaining("may still act"),
    });
  }, 60_000);

  it("says neither place saved the retained decision when the ledger write fails too", async () => {
    const s = stage({ beatSeconds: 180 });
    plantLock(s, process.pid);
    recordDriver(s, process.pid);
    const { db } = driveDb(s.leaf);
    db.run(
      "CREATE TRIGGER block_driver_update BEFORE UPDATE ON driver_records BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    );
    db.close();
    writeFileSync(join(s.forge.dir, "fail-patch"), "");
    const r = await asDriver(
      s,
      `beginShutdown(); await driverRuntime.settleOnSignal(false);
const { readDriverRecord } = await import(${module("ledger-stop.ts")});
console.log("RETAINED " + JSON.stringify(readDriverRecord(process.env.DRIVE_PR_STATE_DIR, "999")?.retained));`,
    );
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain(
      "retained decision could not be saved on this host",
    );
    expect(r.stderr).toContain("saved neither on this host nor on the ledger");
    expect(r.stderr).not.toContain("kept for the next --stop or --doctor");
    expect(driverOf(s)).toMatchObject({ state: "running", beatSeconds: 180 });
    expect(driverOf(s)).not.toHaveProperty("retained");
    expect(r.stdout).toContain("RETAINED undefined");
  }, 60_000);

  it("says so too when the drive had given its locks up before the signal", async () => {
    const s = driving();
    const r = await asDriver(
      s,
      `held.length = 0; beginShutdown(); await driverRuntime.settleOnSignal(true);`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)).toMatchObject({
      state: "running",
      retained: expect.stringContaining("may still act"),
    });
  }, 60_000);

  it("keeps saying so when the surviving pass writes the ledger again", async () => {
    const s = driving();
    const r = await asDriver(
      s,
      `await driverRuntime.settleOnSignal(false);
const { runDriveState } = await import(${module("state", "client.ts")});
console.log("HANDOFF " + (await runDriveState(["handoff", "999"], { stderr: "inherit" })).code);`,
    );
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain("HANDOFF 0");
    expect(s.forge.calls().filter((c) => c.includes("PATCH"))).toHaveLength(2);
    expect(driverOf(s)).toMatchObject({
      state: "running",
      retained: expect.stringContaining("may still act"),
    });
    expect(driverOf(s)).not.toHaveProperty("beatSeconds");
  }, 60_000);

  it("publishes its own stop when a signal cuts off a stop being written", async () => {
    const s = driving();
    writeFileSync(join(s.forge.dir, "pause-patch"), "");
    const r = await asDriver(
      s,
      `const { cancelTrackedProcesses } = await import(${JSON.stringify(join(SCRIPTS, "../../../../../plugin/shared/proc.ts"))});
void settlement.done(8);
await until("the stop's write", waiting);
beginShutdown();
await cancelTrackedProcesses();
fs.rmSync(forge + "/pause-patch");
await driverRuntime.settleOnSignal(true);`,
    );
    expectSpawnExit(r, 0);
    expect(r.stderr).not.toContain("may still name this driver running");
    expect(driverOf(s)?.state).toBe("stopped");
    expect(driverOf(s)?.exit).toBeUndefined();
  }, 60_000);

  it("keeps its retained decision for the next recovery when its ledger write does not land", async () => {
    const s = stage({ beatSeconds: 180 });
    plantLock(s, process.pid);
    recordDriver(s, process.pid);
    writeFileSync(join(s.forge.dir, "fail-patch"), "");
    const r = await asDriver(
      s,
      `held.length = 0; beginShutdown(); await driverRuntime.settleOnSignal(true);`,
    );
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain("kept for the next --stop or --doctor");
    expect(driverOf(s)).toMatchObject({ state: "running", beatSeconds: 180 });
    expect(readDriverRecord(s.leaf, "999")?.retained).toContain(
      "may still act",
    );
    rmSync(join(s.forge.dir, "fail-patch"));
    expectSpawnExit(await drives(s, ["--doctor"]), 0);
    expect(driverOf(s)).toMatchObject({
      state: "running",
      retained: expect.stringContaining("may still act"),
    });
    expect(driverOf(s)).not.toHaveProperty("beatSeconds");
  }, 60_000);

  it("keeps its stop over a running ledger written beside it or after it", async () => {
    const s = driving();
    const r = await asDriver(
      s,
      `const { runDriveState } = await import(${module("state", "client.ts")});
const handoff = () => runDriveState(["handoff", "999"], { stderr: "inherit" });
await handoff();
const beside = handoff();
beginShutdown();
await driverRuntime.settleOnSignal(true);
await beside;
await (await import(${JSON.stringify(join(SCRIPTS, "../../../../../plugin/shared/cleanup.ts"))})).duringShutdown(handoff);`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)?.state).toBe("stopped");
    expect(r.stderr).toContain("the ledger says this driver stopped");
    expect(r.stderr).not.toContain("may still name this driver running");
  }, 60_000);

  it("says its locks are kept when the signal also cancelled the write of a stop", async () => {
    const s = driving();
    writeFileSync(join(s.forge.dir, "pause-patch"), "");
    const r = await asDriver(
      s,
      `const { cancelTrackedProcesses } = await import(${JSON.stringify(join(SCRIPTS, "../../../../../plugin/shared/proc.ts"))});
void settlement.done(8);
await until("the stop's write", waiting);
beginShutdown();
await cancelTrackedProcesses();
fs.rmSync(forge + "/pause-patch");
await driverRuntime.settleOnSignal(false);`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)).toMatchObject({
      state: "running",
      retained: expect.stringContaining("may still act"),
    });
  }, 60_000);

  it("is settled by the signal alone, whatever exit the interrupted drive returns", async () => {
    const s = driving();
    const r = await asDriver(
      s,
      `driverRuntime.driverShuttingDown = true;
beginShutdown();
void settlement.done(8);
await driverRuntime.settleOnSignal(true);`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)?.state).toBe("stopped");
    expect(driverOf(s)?.exit).toBeUndefined();
  }, 60_000);

  it("publishes its stop while a converged drive is still settling", async () => {
    const s = driving();
    writeFileSync(join(s.forge.dir, "pause-patch"), "");
    const r = await asDriver(
      s,
      `void settlement.done(0);
await until("the converged stop's first write", waiting);
beginShutdown();
fs.rmSync(forge + "/pause-patch");
await driverRuntime.settleOnSignal(true);`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)?.state).toBe("stopped");
    expect(driverOf(s)?.exit).toBeUndefined();
  }, 60_000);

  it("publishes its stop when signalled while recording the converged CI park", async () => {
    const s = driving();
    const head = "a".repeat(40);
    const gh = Bun.which("gh", { PATH: s.forge.env.PATH ?? "" });
    if (gh === null) throw new Error("the fake forge's gh is not on PATH");
    const labels = labelForge(s.forge.dir, gh, [], head);
    const r = await asDriver(
      s,
      `const { openStore } = await import(${module("state", "store.ts")});
await (await openStore("999")).update((state) => ({...state, verifiedSha: "${head}"}));
const { installStopControls } = await import(${module("driver", "lifecycle.ts")});
const { registerCleanup } = await import(${JSON.stringify(join(SCRIPTS, "../../../../../plugin/shared/cleanup.ts"))});
installStopControls(held);
registerCleanup(() => console.log("HELD " + held.length));
void settlement.done(0);
await until("the park's state lock", () => fs.existsSync(forge + "/park-locked"));
delete process.env.DRIVE_PR_UPDATE_TEST_DELAY;
delete process.env.DRIVE_PR_UPDATE_TEST_SIGNAL;
process.kill(process.pid, "SIGTERM");
await new Promise(() => {});`,
      { PATH: `${labels.bin}${delimiter}${s.forge.env.PATH}` },
      `async () => {
        process.env.DRIVE_PR_UPDATE_TEST_DELAY = "2";
        process.env.DRIVE_PR_UPDATE_TEST_SIGNAL = forge + "/park-locked";
        return {kind: "park", reason: "CI unsettled", labelCaused: false};
      }`,
    );
    expectSpawnExit(r, 143);
    expect(r.stdout).toContain("HELD 1");
    expect(driverOf(s)?.state).toBe("stopped");
  }, 60_000);

  it("publishes its stop, and keeps its locks to release, through a second signal", async () => {
    const s = driving();
    writeFileSync(join(s.forge.dir, "pause-patch"), "");
    const r = await asDriver(
      s,
      `const { installStopControls } = await import(${module("driver", "lifecycle.ts")});
const { registerCleanup } = await import(${JSON.stringify(join(SCRIPTS, "../../../../../plugin/shared/cleanup.ts"))});
installStopControls(held);
registerCleanup(() => console.log("HELD " + held.length));
process.kill(process.pid, "SIGTERM");
await until("the last write", waiting);
fs.rmSync(forge + "/patch-waiting");
process.kill(process.pid, "SIGTERM");
await until("the write tried again", waiting);
fs.rmSync(forge + "/pause-patch");
await new Promise(() => {});`,
    );
    expectSpawnExit(r, 143);
    expect(r.stdout).toContain("HELD 1");
    expect(driverOf(s)?.state).toBe("stopped");
  }, 60_000);

  it("leaves a person's stop to the command that sent it", async () => {
    const s = driving();
    const record = {
      worktree: s.forge.repo,
      started: s.started,
      pid: process.pid,
      host: hostname(),
    };
    expect(recordPersonStop(s.leaf, "999", record, "maintenance")).toBe(true);
    const r = await asDriver(
      s,
      `beginShutdown(); await driverRuntime.settleOnSignal(true);`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)?.state).toBe("running");
    expect(s.forge.calls().filter((c) => c.includes("PATCH"))).toEqual([]);
  }, 60_000);

  it("writes nothing once another clone has the drive", async () => {
    const s = driving();
    const r = await asDriver(
      s,
      `driverRuntime.displaced = true; beginShutdown(); await driverRuntime.settleOnSignal(true); console.log("EXIT " + (await settlement.done(8)));`,
    );
    expectSpawnExit(r, 0);
    expect(driverOf(s)?.state).toBe("running");
    expect(s.forge.calls().filter((c) => c.includes("PATCH"))).toEqual([]);
  }, 60_000);
});
