/** dispatch receipts: the prune's memory does not grow with the receipts the retention holds. */
import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { newRunId, type TickReceipt, writeReceipt } from "../receipts.ts";
import { isoOf } from "../../shared/time.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A completed receipt of `day` naming `/a`, carrying about a megabyte of small records, as a busy host's receipts do. */
function large(day: string): TickReceipt {
  const at = Temporal.Instant.from(`${day}T10:00:00Z`);
  const records = Array.from({ length: 6000 }, (_, n) => ({
    key: `#${n}`,
    title: `item ${n} of a busy repository`,
    labels: ["area:dispatch", "type:bug"],
    state: "open",
  }));
  return {
    version: 1,
    runId: newRunId(at),
    startedAt: isoOf(at),
    finishedAt: isoOf(at),
    completed: true,
    apply: false,
    exitStatus: 0,
    repos: [
      {
        path: "/a",
        slug: null,
        refused: null,
        section: null,
        followupSince: isoOf(at),
        records,
        actions: [],
        running: [],
        unplaced: [],
        launches: [],
        notifications: [],
        quiet: [],
      } as unknown as TickReceipt["repos"][number],
    ],
  };
}

/** The peak resident memory of a process that prunes a directory of `count` large receipts, all past the retention. */
function prunePeak(count: number): number {
  const dir = mkdtempSync(join(tmpdir(), "jig-receipt-prune-"));
  roots.push(dir);
  for (let n = 0; n < count; n++)
    writeReceipt(
      large(`2026-01-${String(1 + (n % 28)).padStart(2, "0")}`),
      dir,
    );
  const receipts = join(import.meta.dir, "..", "receipts.ts");
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { pruneReceipts } = await import(${JSON.stringify(receipts)});
       const removed = pruneReceipts(Date.parse("2026-06-01T00:00:00Z"), ${JSON.stringify(dir)});
       console.log(JSON.stringify({ removed: removed.length, peak: process.resourceUsage().maxRSS }));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(result, 0, `prune of ${count} receipts`);
  const { removed, peak } = JSON.parse(result.stdout.toString()) as {
    removed: number;
    peak: number;
  };
  // Every receipt names the same repository: the newest is kept, the rest removed.
  expect(removed).toBe(count - 1);
  return peak;
}

it("prunes ten times the receipts in about the same memory", () => {
  const small = prunePeak(20);
  const large = prunePeak(200);
  // Compared with the smaller directory, so the unit and the runtime's own
  // size cancel out. The collector lets some garbage gather before its
  // first pass, so the larger run may peak somewhat higher, never with the
  // receipts' count: holding every parsed receipt took about five times as much.
  expect(large).toBeLessThan(2 * small);
}, 120_000);
