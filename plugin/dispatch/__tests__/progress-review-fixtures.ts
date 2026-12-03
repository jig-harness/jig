/** Builders for the progress review's tests. */
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { SnapshotItem } from "../../shared/priorities/snapshot.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { DEFAULT_REVIEW_POLICY } from "../lib/progress-review-config.ts";
import type { DigestInput } from "../lib/progress-review-digest.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";

export const HOUR = 3_600_000;
export const THRESHOLD = DEFAULT_REVIEW_POLICY.noMovementMs;
/** One hour into a no-movement bucket, so an hour later is the same bucket. */
export const T0 =
  Math.floor(parseMs("2026-11-18T08:00:00Z") / THRESHOLD) * THRESHOLD + HOUR;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fresh state directory, removed after the test. */
export function freshRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-progress-review-"));
  dirs.push(dir);
  return dir;
}

/** A fresh state database in a temporary directory. */
export function freshDb(): Database {
  return stateDb(freshRoot());
}

/** The review enabled, every 6 hours, with the default policy. */
export const DEFAULT_PROGRESS_REVIEW_FOR_TESTS = {
  enabled: true,
  everyMs: 6 * 3_600_000,
  policy: DEFAULT_REVIEW_POLICY,
};

export function snapshotItem(
  key: string,
  over: Partial<SnapshotItem> = {},
): SnapshotItem {
  return {
    scope: "acme/widgets",
    key,
    title: `item ${key}`,
    priority: 3,
    type: "feature",
    state: "ready",
    isEpic: false,
    parent: null,
    children: [],
    blockers: [],
    assigned: true,
    labels: [],
    excluded: null,
    gaps: [],
    ...over,
  };
}

/** A review input at `nowMs` over `items`, every source whole unless `over` says otherwise. */
export function reviewInput(
  nowMs: number,
  items: SnapshotItem[],
  over: Partial<Omit<DigestInput, "previous">> = {},
): Omit<DigestInput, "previous"> {
  const readAt = isoFromMs(nowMs);
  return {
    repo: "acme/widgets",
    nowMs,
    policy: DEFAULT_REVIEW_POLICY,
    tracker: { items, readAt, complete: true, population: "repository" },
    priorities: { revision: 1, complete: true, readAt },
    ranking: { inputHash: "rank-1", readAt },
    launches: { complete: true, readAt, lastByItem: {} },
    outcomeLog: { complete: true, readAt, lastSeq: 7 },
    needs: { complete: true, readAt, rows: [] },
    epics: null,
    ...over,
  };
}
