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
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { SCRIPTS } from "../../../shared/__tests__/ledger-forge-fixtures.ts";
import { writeDriverRecord } from "../scripts/lib/ledger-stop.ts";
import { cloneId } from "../scripts/lib/state/ledger-mirror.ts";
import { recordPersonStop } from "../scripts/lib/state/person-stop.ts";
import {
  type Stage,
  deadPid,
  driverOf,
  drives,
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
async function asDriver(s: Stage, body: string) {
  const code = `const { ledgerSettlement } = await import(${module("driver", "ledger-settlement.ts")});
const { driverRuntime } = await import(${module("driver", "runtime.ts")});
const { beginShutdown } = await import(${JSON.stringify(join(SCRIPTS, "../../../shared/cleanup.ts"))});
const settlement = ledgerSettlement("999", [{ dir: "held-lock" }]);
${body}
process.exit(0);`;
  const proc = Bun.spawn([process.execPath, "-e", code], {
    cwd: s.forge.repo,
    env: {
      ...s.forge.env,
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
