/**
 * drive-pr suite: a pass is on record before its agent starts, so a driver
 * killed at any step never lets a second agent run beside the first, and
 * never leaves a lock that refuses once the pass is gone.
 */
import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { runDriveIn } from "./drive-loop-harness.ts";
import { useDrivePrSuite, writeFixture } from "./drive-pr-harness.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";
import {
  agentCommand,
  agentRuns,
  killDriverAt,
  livingAgents,
  PASS_STEPS,
  startAgain,
  startHidden,
} from "./pass-record-fixtures.ts";
import { lockRow } from "./state-rows.ts";

useDrivePrSuite();

const WORK = { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] };
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    writeFileSync(join(dir, "release"), "");
    while (livingAgents(dir).length > 0) await Bun.sleep(20);
  }
});

function fixture(name: string) {
  const tree = trackedTree(name);
  const { dir, stateDir } = writeFixture(WORK, tree);
  dirs.push(dir);
  return { dir, stateDir, tree };
}

/** The killed driver counted a round: the second is left for the next start. */
const drive = (command: string[]) => [
  "--no-head-sync",
  "--max-rounds",
  "2",
  "--",
  ...command,
];

it.skipIf(process.platform !== "linux").each(PASS_STEPS)(
  "a driver killed %s: no second agent beside a living one, and the next start goes on by itself",
  async (step) => {
    const at = fixture(`record-${PASS_STEPS.indexOf(step)}`);
    // The pass that ends leaves a marked helper: work of it still runs.
    const args = drive(agentCommand(at.dir, step === "while it ends"));
    await killDriverAt(step, at, args);
    const ran = agentRuns(at.dir).length;
    const living = livingAgents(at.dir).length;
    const nothing =
      step === "before the record" || step === "between record and start";
    expect(living).toBe(nothing ? 0 : 1);
    if (living > 0) {
      const row = lockRow(at.stateDir, "pr-drive-999");
      for (const flags of [[], ["--take-over"]]) {
        const next = await runDriveIn(
          at.dir,
          at.stateDir,
          [...flags, ...args],
          at.tree,
        );
        expect(agentRuns(at.dir).slice(ran)).toEqual([]);
        expectSpawnExit({ ...next, stdout: null }, 11);
        if (flags.length === 0)
          expect(next.stderr).toMatch(/lock retains an unwitnessed pass/);
      }
      expect(lockRow(at.stateDir, "pr-drive-999")?.token).toBe(row?.token);
    }
    writeFileSync(join(at.dir, "release"), "");
    while (livingAgents(at.dir).length > 0) await Bun.sleep(20);
    const last = await startAgain(at, args);
    expect(last.stderr).not.toContain("unwitnessed pass");
    const later = agentRuns(at.dir).slice(ran);
    expect(later.length).toBeGreaterThan(0);
    // A helper writes its own living parent down; nothing older may live.
    const own = new Set(later.map((run) => run.pid));
    expect(
      later.flatMap((run) => run.beside).filter((p) => !own.has(p)),
    ).toEqual([]);
    expect(lockRow(at.stateDir, "pr-drive-999")).toBeNull();
  },
  120_000,
);

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "a start after a kill refuses over a process it cannot read, and goes on without it",
  async () => {
    const at = fixture("record-hidden");
    const args = drive(agentCommand(at.dir));
    await killDriverAt("between record and start", at, args);
    writeFileSync(join(at.dir, "release"), "");
    const hidden = await startHidden();
    try {
      const next = await runDriveIn(at.dir, at.stateDir, args, at.tree);
      expectSpawnExit({ ...next, stdout: null }, 11);
      expect(next.stderr).toContain(`pid ${hidden.pid} (`);
      expect(agentRuns(at.dir)).toEqual([]);
      const last = await startAgain(at, args);
      expect(last.stderr).not.toContain("unwitnessed pass");
      expect(agentRuns(at.dir).length).toBeGreaterThan(0);
      expect(lockRow(at.stateDir, "pr-drive-999")).toBeNull();
    } finally {
      hidden.kill("SIGKILL");
      await hidden.exited;
    }
  },
  120_000,
);
