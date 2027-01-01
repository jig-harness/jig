// Scope: the pure timing table and part-dealing plan for the Hub storage tests'
// second run on PostgreSQL. Kept free of `bun:test` and `@jig/protocol` imports
// so CI shard validation (`ci-shards.ts --check`) and half balancing
// (`ci-shard-halves.ts`) share the exact same estimates without a build step.
import { basename, join } from "node:path";

const root = join(import.meta.dir, "../..");

export const PART_FILE_RE = /\/hub-postgres-storage-(\d+)\.test\.ts$/;

export const filesOf = (pattern: string) =>
  [...new Bun.Glob(pattern).scanSync(root)].sort((a, b) => (a < b ? -1 : 1));

/** Discovers numbered storage-part wrapper files and sorts them numerically. */
export function discoverPartFiles(
  files: readonly string[] = filesOf(
    "tools/packages/hub-postgres-storage-*.test.ts",
  ),
): string[] {
  return files
    .map((file) => [file, PART_FILE_RE.exec(file)] as const)
    .filter(
      (pair): pair is readonly [string, RegExpExecArray] => pair[1] !== null,
    )
    .sort(([, a], [, b]) => Number(a[1]) - Number(b[1]))
    .map(([file]) => file);
}

export const storagePartFiles: readonly string[] = discoverPartFiles();

/** The hosted runner has four cores, and two halves of a shard at once. */
export const TOGETHER = 3;

/** Fixed, careful estimate for a storage test file without a measured entry in
 * `SECONDS`, so a newly added storage test is dealt to a part without turning
 * `main` red solely because nobody measured it yet. */
export const DEFAULT_SECONDS = 30;

/** 95th-percentile slow hosted runner factor across 100 jobs (20 green `main`
 * runs, 2026-12-28 to 2026-12-29). Target 130 s at 1.39x still ends within the
 * 160 s limit at 1.7x (130 / 1.39 * 1.7 = 159.0 s <= 160 s); the slowest
 * runner seen on `main` (part 2 of `e38ffd641b`) reached 1.56x. */
export const SLOW_RUNNER_FACTOR = 1.39;
export const SLOW_RUNNER_TARGET_SECONDS = 130;

/** Median seconds per file on a 1.0x runner from green main runs
 * 52799138075, 52796770750 and 52794637833. Observations are normalized
 * against the other files in each part. Only the newest run has the current
 * ended-waits and kept-purge sources. Split files share their parent median
 * in proportion to their measured PostgreSQL 18 runtimes.
 * `held-back`, `held-back-stops`, `held-back-changes` and `held-back-one-more`
 * scaled from a 3-worker PostgreSQL 18 run beside `measurement-retention`,
 * `measurement-scope` and `jira-sick-site` (factor 176 / 43.7 = 4.03x).
 * `kept-removal`, `pull-purge`, `purged-totals` and `whole-purge` from local
 * runs beside `kept-runs`, `measurement-retention`, `older-base-conflict` and
 * `closing-unread` on 2026-12-30.
 * `change-record` and `change-removal` use the median of green main runs
 * 53066862686, 53065341510, 53056872904 and 53032720860. Each sample is
 * divided by the ratio of observed to expected seconds for its measured peers.
 * `damaged-work` from a local run of 28 seconds, `damaged-row` from runs of 20
 * to 21 seconds and `damaged-live` from a run of 9 seconds, at 3.3x, on
 * 2027-01-01.
 * The two SQLite-only files retain one second of startup. */
export const SECONDS: Readonly<Record<string, number>> = {
  "damaged-work": 92,
  "jira-claim": 76,
  "measurement-charges": 72,
  "change-record": 72,
  "held-back": 71,
  "damaged-row": 70,
  "jira-listing": 69,
  "jira-stop-full-list": 68,
  "held-back-changes": 66,
  "held-back-stops": 66,
  "ended-waits": 64,
  outbound: 62,
  "change-removal": 61,
  "held-dispatch": 61,
  "jira-keys-matrix": 61,
  "measurement-scope": 60,
  "spend-cap": 60,
  "measurement-retention": 59,
  "claim-values": 58,
  "measurement-portions": 57,
  "kept-runs-purge": 53,
  "jira-stop": 52,
  "kept-runs": 52,
  "jira-awaited": 51,
  "jira-sick-site": 51,
  payer: 51,
  "claim-facts": 49,
  teams: 47,
  "jira-awaited-history": 46,
  "measurement-day-pages": 46,
  "measurement-portions-expiry": 46,
  "approval-reads": 45,
  "claim-purge": 45,
  result: 44,
  "returned-dispatch": 44,
  "merged-hold-inbox": 41,
  "claim-purge-rows": 40,
  "jira-awaited-links": 40,
  "measurement-lineage": 40,
  "held-back-one-more": 39,
  "review-answers": 39,
  "purged-totals": 39,
  "older-base-conflict": 38,
  "kept-purge": 36.2,
  quarantine: 34,
  "closing-unread": 33,
  "jira-awaited-recovery": 33,
  "kept-removal": 33,
  clock: 32,
  "damaged-live": 30,
  "jira-keys": 29,
  "measurement-old-work": 29,
  "standing-waits": 27,
  "pull-purge": 27,
  recovery: 26,
  admission: 23,
  "hub-working-set": 22,
  "prelaunch-base-move": 22,
  "run-out": 22,
  "review-answers-purge": 21,
  "effect-outcomes": 18,
  "older-base-moves": 16,
  inventory: 15,
  "viewer-groups": 15,
  "hub-export-usage": 14,
  "stop-follows": 14,
  "gathered-reads": 13,
  "owner-duty": 13,
  shutdown: 13,
  "older-base-rounds": 12,
  "sent-text": 11,
  "whole-purge": 10,
  "gathered-crash": 9,
  "round-waits": 9,
  "source-items": 9,
  "viewer-working-set": 9,
  "source-reads": 8,
  "source-replay": 8,
  "checkpoint-timing": 7,
  lapse: 7,
  "measurement-upkeep": 7,
  reply: 7,
  handover: 6,
  measurement: 6,
  "asked-retries": 5,
  "ended-work": 5,
  "jira-sign-in": 5,
  adapter: 4,
  "closed-pulls": 4,
  "gathered-waiting": 4,
  partitions: 4,
  source: 4,
  "source-instance": 4,
  topics: 4,
  "disk-flush": 3,
  failures: 3,
  "host-day": 3,
  "feed-admitted": 2,
  "source-links": 2,
  "consume-reads": 1,
  "first-start": 1,
  "report-trim-reads": 1,
};

const shortNameOf = (file: string) =>
  basename(file, ".test.ts").replace(/^hub-storage-/, "");

export const hasMeasuredSeconds = (
  file: string,
  table: Readonly<Record<string, number>> = SECONDS,
) => Object.hasOwn(table, shortNameOf(file));

export const secondsOf = (
  file: string,
  table: Readonly<Record<string, number>> = SECONDS,
): number => {
  const name = shortNameOf(file);
  return Object.hasOwn(table, name)
    ? (table[name] ?? DEFAULT_SECONDS)
    : DEFAULT_SECONDS;
};

export interface StoragePartsValidation {
  readonly problems: readonly string[];
  readonly unmeasured: readonly string[];
}

function checkPartFiles(
  part: readonly string[],
  partNumber: number,
  tracked: ReadonlySet<string>,
  seen: Map<string, number>,
  problems: string[],
): void {
  if (part.length === 0) {
    problems.push(`storage part ${partNumber} is empty`);
    return;
  }
  for (const file of part) {
    if (!tracked.has(file)) {
      problems.push(`storage part ${partNumber} names missing file: ${file}`);
    }
    const firstPart = seen.get(file);
    if (firstPart !== undefined) {
      problems.push(
        `${file} appears in multiple storage parts (${firstPart} and ${partNumber})`,
      );
    } else {
      seen.set(file, partNumber);
    }
  }
}

function staleSecondsProblems(
  files: readonly string[],
  table: Readonly<Record<string, number>>,
): string[] {
  const presentNames = new Set(files.map(shortNameOf));
  return Object.keys(table)
    .sort((a, b) => a.localeCompare(b))
    .filter((name) => !presentNames.has(name))
    .map((name) => `SECONDS entry "${name}" has no matching storage test file`);
}

/** Validates that `parts` cover `files` exactly once with no empty parts, no
 * missing files, and no stale entries in `table`. Unmeasured files are
 * reported separately so they stay green at `DEFAULT_SECONDS`. */
export function validateStorageParts(
  files: readonly string[],
  parts: readonly (readonly string[])[],
  table: Readonly<Record<string, number>> = SECONDS,
): StoragePartsValidation {
  const problems: string[] = [];
  const tracked = new Set(files);
  const seen = new Map<string, number>();

  for (const [index, part] of parts.entries()) {
    checkPartFiles(part, index + 1, tracked, seen, problems);
  }
  for (const file of files) {
    if (!seen.has(file)) problems.push(`${file} is in no storage part`);
  }
  problems.push(...staleSecondsProblems(files, table));

  const unmeasured = files.filter((file) => !hasMeasuredSeconds(file, table));
  return { problems, unmeasured };
}

/** Formats a diagnostic line naming unmeasured storage files counted at
 * `DEFAULT_SECONDS`, or empty when every file is measured. */
export function formatUnmeasuredNotice(unmeasured: readonly string[]): string {
  if (unmeasured.length === 0) return "";
  return `unmeasured storage test files (counted at ${DEFAULT_SECONDS} s each; add hosted times to SECONDS in tools/packages/hub-postgres-storage-plan.ts): ${unmeasured.join(", ")}`;
}

/** Reserve time for the walkthroughs alongside Parts 7 through 10 in hub-storage. */
export const defaultPartMultiplier = (partNumber: number): number =>
  partNumber >= 7 && partNumber <= 10 ? 1.01 : 1;

/** Deals the longest files first, weighted by any per-part multiplier. */
export function dealt(
  files: readonly string[],
  count: number,
  options?: {
    readonly expected?: (file: string) => number;
    readonly multiplier?: (partNumber: number) => number;
  },
): string[][] {
  const expected = options?.expected ?? secondsOf;
  const multiplier = options?.multiplier ?? defaultPartMultiplier;
  const parts = Array.from({ length: count }, (): string[] => []);
  const seconds = parts.map(() => 0);
  for (const file of files.toSorted((a, b) => expected(b) - expected(a))) {
    const least = seconds.indexOf(Math.min(...seconds));
    parts[least]?.push(file);
    seconds[least] =
      (seconds[least] ?? 0) + expected(file) * multiplier(least + 1);
  }
  return parts;
}

/** Longest greedy worker lane for a part's ordered files, scaled by `factor`. */
export function estimatedPartWallSeconds(
  files: readonly string[],
  options?: {
    readonly expected?: (file: string) => number;
    readonly together?: number;
    readonly factor?: number;
  },
): number {
  const expected = options?.expected ?? secondsOf;
  const together = options?.together ?? TOGETHER;
  const factor = options?.factor ?? 1;
  const lanes = Array.from({ length: together }, () => 0);
  for (const file of files) {
    const earliest = lanes.indexOf(Math.min(...lanes));
    lanes[earliest] = (lanes[earliest] ?? 0) + expected(file);
  }
  return Math.max(0, ...lanes) * factor;
}

export const storageParts: readonly (readonly string[])[] = dealt(
  [
    ...filesOf("tools/design/hub-storage*.test.ts"),
    // Whole Hubs on PostgreSQL, over their real listeners.
    "tools/packages/hub-working-set.test.ts",
    "tools/packages/hub-export-usage.test.ts",
  ],
  storagePartFiles.length,
);

/** Estimated median-runner wall seconds for each storage-part wrapper file,
 * shared directly with `ci-shard-halves.ts`. */
export const storagePartEstimatedSeconds: Readonly<Record<string, number>> =
  Object.fromEntries(
    storagePartFiles.map((file, index) => [
      file,
      Math.ceil(estimatedPartWallSeconds(storageParts[index] ?? [])),
    ]),
  );
