/**
 * `gc:last-run` reads the newest receipt: a failed run names its reason and
 * the failed runs in a row it ends, capped the way `dispatch:last-run` caps
 * them, and a run that stopped before it finished never reads as an older
 * successful one.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  lastRunCheck,
  lastRunOf,
} from "../../../../packages/harness/src/gc/last-run.ts";
import {
  receiptPaths,
  writeReceipt,
} from "../../../../packages/harness/src/gc/receipts.ts";
import type { Receipt } from "../../../../packages/harness/src/gc/types.ts";

/** One run's receipt, started at `startedAt` and passing unless overridden. */
function run(startedAt: string, overrides: Partial<Receipt> = {}): Receipt {
  return {
    version: 1,
    runId: `${startedAt.replace(/:/g, "-")}-1-${crypto.randomUUID()}`,
    startedAt,
    finishedAt: startedAt,
    collect: false,
    completed: true,
    kinds: [],
    resources: [],
    exitStatus: 0,
    ...overrides,
  };
}

/** A failed run with `reason`, as a run that planned nothing or failed a collection records it. */
function failed(startedAt: string, reason: string): Receipt {
  return run(startedAt, {
    exitStatus: 1,
    failure: { code: "unreadable", reason },
  });
}

/** A day's start, `offset` days after 2026-11-01, as a receipt's `startedAt`. */
const day = (offset: number) =>
  new Date(Date.UTC(2026, 10, 1 + offset)).toISOString();

const root = () => mkdtempSync(join(tmpdir(), "gc-last-run-"));

/** Writes `receipts`, oldest first, and returns the last run the receipts record. */
function lastOf(receipts: Receipt[], at: string) {
  for (const receipt of receipts) writeReceipt(receipt, at);
  return lastRunOf(receiptPaths(at));
}

/** A file where a receipt is expected, holding no receipt. */
function unreadable(at: string, startedAt: string): void {
  const path = join(
    at,
    startedAt.slice(0, 10),
    `${startedAt.replace(/:/g, "-")}-1-0.json`,
  );
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{ not a receipt");
}

test("the last run names its receipt's failure reason", () => {
  const at = root();
  const last = lastOf(
    [run(day(0)), failed(day(1), "the machine file does not read")],
    at,
  );
  expect(last).toMatchObject({
    reason: "the machine file does not read",
    failing: { runs: 1, since: day(1), capped: false },
  });
  const check = lastRunCheck("gc", last);
  expect(check.status).toBe("fail");
  expect(check.detail).toContain("the machine file does not read");
  // One failed run is already the outcome; there is no streak to name.
  expect(check.detail).not.toContain("in a row");
});

test("a failed last run names the failed runs in a row before it, and since when", () => {
  const at = root();
  const last = lastOf(
    [
      run(day(0)),
      failed(day(1), "first"),
      failed(day(2), "second"),
      failed(day(3), "third"),
    ],
    at,
  );
  expect(last?.failing).toEqual({
    runs: 3,
    since: day(1),
    capped: false,
  });
  expect(lastRunCheck("gc", last).detail).toContain(
    `3 runs in a row have failed, since ${day(1)}`,
  );
});

test("a passing run before the failures ends the run of failed runs", () => {
  const at = root();
  const last = lastOf(
    [
      failed(day(0), "before the pass"),
      run(day(1)),
      failed(day(2), "after the pass"),
    ],
    at,
  );
  expect(last?.failing).toEqual({
    runs: 1,
    since: day(2),
    capped: false,
  });
});

test("the read stops at its limit and the run is at least that long", () => {
  const at = root();
  const last = lastOf(
    Array.from({ length: 101 }, (_, index) =>
      failed(day(index), "still failing"),
    ),
    at,
  );
  expect(last?.failing?.runs).toBe(100);
  expect(last?.failing?.capped).toBe(true);
  expect(lastRunCheck("gc", last).detail).toContain(
    "at least 100 runs in a row have failed",
  );
});

test("a receipt that does not read inside the run of failures makes it at least as long", () => {
  const at = root();
  lastOf([failed(day(0), "first")], at);
  unreadable(at, day(1));
  writeReceipt(failed(day(2), "second"), at);
  writeReceipt(failed(day(3), "third"), at);
  const last = lastRunOf(receiptPaths(at));
  expect(last?.failing).toEqual({
    runs: 2,
    since: day(2),
    capped: true,
  });
  expect(lastRunCheck("gc", last).detail).toContain(
    "at least 2 runs in a row have failed",
  );
});

test("a run that stopped before it finished reads as that run, not as an older success", () => {
  const at = root();
  const last = lastOf(
    [run(day(0)), run(day(1), { completed: false, exitStatus: 1 })],
    at,
  );
  expect(last).toMatchObject({ startedAt: day(1), completed: false });
  const check = lastRunCheck("gc", last);
  expect(check.status).toBe("fail");
  expect(check.detail).toContain("did not complete");
});

test("a receipt that does not read is no evidence of a run, and the newest that reads is the last", () => {
  const at = root();
  lastOf([run(day(0))], at);
  unreadable(at, day(1));
  const last = lastRunOf(receiptPaths(at));
  expect(last?.startedAt).toBe(day(0));
  expect(lastRunCheck("gc", last).status).toBe("pass");
});

test("the last run is unknown when newer unreadable receipts spend the read limit", () => {
  const at = root();
  writeReceipt(run(day(0)), at);
  for (let index = 1; index < 100; index++) unreadable(at, day(index));
  expect(lastRunCheck("gc", lastRunOf(receiptPaths(at))).status).toBe("pass");

  unreadable(at, day(100));
  const paths = receiptPaths(at);
  const last = lastRunOf(paths);
  expect(last).toMatchObject({ unread: 100, path: paths.at(-1) });
  expect(lastRunCheck("gc", last)).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("the last run is unknown"),
  });
});

test("a completed run with exit 0 passes without a run of failures", () => {
  const at = root();
  const last = lastOf([run(day(0))], at);
  expect(last?.failing).toBeUndefined();
  expect(lastRunCheck("gc", last)).toMatchObject({
    status: "pass",
    detail: `${last?.runId}, exit 0`,
  });
});

test("no receipt yet skips the check", () => {
  expect(lastRunOf([])).toBeNull();
  expect(lastRunCheck("gc", null)).toMatchObject({
    status: "skip",
    detail: "no receipt yet",
  });
});
