/** dispatch receipts: the prune's memory does not grow with the receipts the retention holds. */
import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { newRunId, type TickReceipt, writeReceipt } from "../receipts.ts";
import { isoOf, parseMs } from "../../shared/time.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A completed receipt of `day` naming `repo`, carrying about a megabyte of small records, as a busy host's receipts do. */
function large(day: string, repo = "/a"): TickReceipt {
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
        path: repo,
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

/**
 * The peak resident memory of a process that prunes a directory of `count`
 * large receipts, and how many it removed. `past` puts them all past the
 * retention, each naming `/a`; `inside` puts them inside it, beside one old
 * receipt naming a repository no newer one names, so the prune reads every
 * receipt the retention holds.
 */
function prunePeak(count: number, where: "past" | "inside"): number {
  const dir = mkdtempSync(join(tmpdir(), "jig-receipt-prune-"));
  roots.push(dir);
  const month = where === "past" ? "01" : "05";
  for (let n = 0; n < count; n++)
    writeReceipt(
      large(`2026-${month}-${String(1 + (n % 28)).padStart(2, "0")}`),
      dir,
    );
  if (where === "inside") writeReceipt(large("2026-01-01", "/retired"), dir);
  const receipts = join(import.meta.dir, "..", "receipts.ts");
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { pruneReceipts } = await import(${JSON.stringify(receipts)});
       const removed = pruneReceipts(${parseMs("2026-06-01T00:00:00Z")}, ${JSON.stringify(dir)}, 40);
       console.log(JSON.stringify({ removed: removed.length, peak: process.resourceUsage().maxRSS }));`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(
    result,
    0,
    `prune of ${count} receipts ${where} the retention`,
  );
  const { removed, peak } = JSON.parse(result.stdout.toString()) as {
    removed: number;
    peak: number;
  };
  // Past the retention the newest naming `/a` is kept and the rest removed;
  // inside it nothing may go, and the old receipt is the latest naming `/retired`.
  expect(removed).toBe(where === "past" ? count - 1 : 0);
  return peak;
}

// Compared with the smaller directory, so the unit and the runtime's own
// size cancel out. The collector lets some garbage gather before its first
// pass, so the larger run may peak somewhat higher, but not in proportion to
// the receipts: holding every parsed receipt at once takes about five times
// as much at the larger size.
it.each(["past", "inside"] as const)(
  "prunes ten times the receipts %s the retention in about the same memory",
  (where) => {
    const small = prunePeak(20, where);
    const large = prunePeak(200, where);
    expect(large).toBeLessThan(2 * small);
  },
  120_000,
);
