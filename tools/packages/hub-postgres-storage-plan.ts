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

/** Unbiased median seconds per file across 20 green `main` runs of `gates`
 * (11 to 20 hosted observations per file, 2026-12-28 to 2026-12-29), normalized
 * to a 1.0x median runner. Split files share their parent's time by the hosted
 * ratio observed on run 52381043399 (`measurement-portions` 50/50;
 * `jira-keys-matrix`/`jira-keys` 68/32). `closing-unread` comes from 6
 * completed hosted runs (2026-12-28 to 2026-12-29); `older-base-conflict` from
 * hosted run 52469311966 on 2026-12-29, normalized to a 1.0x median runner;
 * `held-back`, `held-back-stops`, `held-back-changes` and `held-back-one-more`
 * scaled from a 3-worker PostgreSQL 18 run beside `measurement-retention`,
 * `measurement-scope` and `jira-sick-site` (factor 176 / 43.7 = 4.03x).
 * `claim-facts`, `claim-purge` and `claim-values` are scaled from local runs beside
 * `measurement-retention` on 2026-12-29. `kept-runs` and `kept-runs-purge` have
 * their times of hosted run 52637110351 (86.3 s and 83.5 s), normalized by the
 * other files of their parts (1.31x and 1.05x) and scaled to their later form by
 * local runs beside the earlier one on 2026-12-30 (0.89 and 0.77). `review-answers` and
 * `review-answers-purge` are scaled from local runs beside `kept-runs` and
 * `measurement-retention` on 2026-12-30, `ended-waits` and `kept-purge` from local
 * runs beside `claim-purge` on the same day. `jira-claim` (6 green `main` runs,
 * 52612641340-52624884391), `held-dispatch` (5 green `main` runs,
 * 52615403232-52624884391), and `teams` (12 hosted runs after `c652f51d1`,
 * 52595366729-52624884391 and 52605922613) are 1.0x normalized medians from
 * 2026-12-29.
 * `jira-stop` and `jira-stop-full-list` share their parent's hosted time from
 * job 162700568928 on 2026-12-29 (115.3 s, normalized to 1.0x) by their 50/50
 * PostgreSQL split. `topics` is scaled from a local PostgreSQL 18 run beside
 * `source-links`, `source` and `source-instance`. Unmeasured files default to `DEFAULT_SECONDS`. */
export const SECONDS: Readonly<Record<string, number>> = {
  "jira-awaited": 90,
  "claim-purge": 84,
  "measurement-charges": 75,
  "jira-listing": 74,
  "held-back": 71,
  "jira-awaited-links": 70,
  "jira-claim": 70,
  "held-back-changes": 66,
  "held-back-stops": 66,
  "held-dispatch": 66,
  "claim-values": 62,
  "kept-runs-purge": 62,
  "spend-cap": 60,
  "kept-runs": 59,
  "jira-sick-site": 59,
  "measurement-scope": 59,
  "jira-keys-matrix": 58,
  "jira-stop-full-list": 58,
  "measurement-retention": 58,
  "ended-waits": 58,
  "jira-stop": 57,
  outbound: 57,
  "measurement-day-pages": 56,
  "measurement-portions": 52,
  "measurement-portions-expiry": 52,
  "claim-facts": 48,
  "approval-reads": 46,
  "returned-dispatch": 45,
  result: 44,
  "measurement-lineage": 42,
  teams: 40,
  "held-back-one-more": 39,
  "older-base-conflict": 39,
  payer: 37,
  clock: 32,
  "closing-unread": 31,
  "merged-hold-inbox": 31,
  quarantine: 31,
  "measurement-old-work": 30,
  "standing-waits": 29,
  "jira-keys": 28,
  "review-answers": 28,
  recovery: 28,
  "kept-purge": 23,
  admission: 21,
  "prelaunch-base-move": 21,
  "run-out": 21,
  "effect-outcomes": 20,
  "hub-working-set": 20,
  inventory: 16,
  "older-base-moves": 15,
  "owner-duty": 15,
  "review-answers-purge": 15,
  "stop-follows": 15,
  "viewer-groups": 15,
  "hub-export-usage": 13,
  "older-base-rounds": 12,
  shutdown: 12,
  "gathered-reads": 11,
  "sent-text": 11,
  "source-reads": 10,
  "gathered-crash": 9,
  "round-waits": 9,
  "viewer-working-set": 9,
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
  topics: 3,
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

/** Parts 7 through 10 run sequentially in one half of `hub-storage` so two
 * 3-worker storage runs never contend on a 4-core runner, while Parts 1
 * through 6 and Part 11 run in the other storage-carrying shards (`repair-base`
 * runs Parts 2 and 6 sequentially in one half, `program` Parts 4 and 11).
 * Weighting Parts 7+ at 1.25 keeps the combined storage halves of `hub-storage`
 * and `program` under the 300 s cap while keeping every part within the 130 s
 * slow-runner target (1.39x) and 160 s limit (1.7x). */
export const defaultPartMultiplier = (partNumber: number): number =>
  partNumber >= 7 ? 1.25 : 1;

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
