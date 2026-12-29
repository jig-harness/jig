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

export const DEFAULT_SECONDS = 6;

/** 95th-percentile slow hosted runner factor across 100 jobs (20 green `main`
 * runs, 2026-12-28 to 2026-12-29); aim is no part above 110 s there. */
export const SLOW_RUNNER_FACTOR = 1.39;
export const SLOW_RUNNER_TARGET_SECONDS = 110;

/** Unbiased median seconds per file across 20 green `main` runs of `gates`
 * (11 to 20 hosted observations per file, 2026-12-28 to 2026-12-29), normalized
 * to a 1.0x median runner. Split files share their parent's time by the hosted
 * ratio observed on run 52381043399 (`measurement-portions` 50/50;
 * `jira-keys-matrix`/`jira-keys` 68/32). Unmeasured files default to
 * `DEFAULT_SECONDS`. */
export const SECONDS: Readonly<Record<string, number>> = {
  "measurement-charges": 75,
  "jira-listing": 74,
  "spend-cap": 60,
  "jira-sick-site": 59,
  "measurement-scope": 59,
  "jira-keys-matrix": 58,
  "measurement-retention": 58,
  outbound: 57,
  "measurement-day-pages": 56,
  "measurement-portions": 52,
  "measurement-portions-expiry": 52,
  "approval-reads": 46,
  "returned-dispatch": 45,
  result: 44,
  "measurement-lineage": 42,
  clock: 32,
  "merged-hold-inbox": 31,
  quarantine: 31,
  "measurement-old-work": 30,
  "standing-waits": 29,
  "jira-keys": 28,
  recovery: 28,
  admission: 21,
  "prelaunch-base-move": 21,
  "run-out": 21,
  "effect-outcomes": 20,
  inventory: 16,
  "older-base-moves": 15,
  "owner-duty": 15,
  "stop-follows": 15,
  "viewer-groups": 15,
  "older-base-rounds": 12,
  shutdown: 12,
  "gathered-reads": 11,
  "sent-text": 11,
  "source-reads": 10,
  "gathered-crash": 9,
  "round-waits": 9,
  lapse: 8,
  reply: 8,
  "source-items": 8,
  "source-replay": 8,
  "checkpoint-timing": 7,
  "measurement-upkeep": 7,
  measurement: 6,
  "asked-retries": 5,
  "ended-work": 5,
  handover: 5,
  "jira-sign-in": 5,
  adapter: 4,
  "closed-pulls": 4,
  failures: 4,
  "gathered-waiting": 4,
  "host-day": 4,
  partitions: 4,
  "source-instance": 4,
  "disk-flush": 3,
  "feed-admitted": 3,
  source: 3,
  "source-links": 2,
  "consume-reads": 1,
  "first-start": 1,
  "report-trim-reads": 1,
};

const shortNameOf = (file: string) =>
  basename(file, ".test.ts").replace("hub-storage-", "");

export const hasMeasuredSeconds = (file: string) =>
  Object.hasOwn(SECONDS, shortNameOf(file));

export const secondsOf = (file: string) =>
  SECONDS[shortNameOf(file)] ?? DEFAULT_SECONDS;

/** After #5473 and #5277 rebalanced the PostgreSQL shards, Part 5's median
 * speed across 20 green `main` runs is 1.02x (matching Parts 2-4), so every
 * part deals with weight 1 by default. */
export const defaultPartMultiplier = (_partNumber: number): number => 1;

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
  filesOf("tools/design/hub-storage*.test.ts"),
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
