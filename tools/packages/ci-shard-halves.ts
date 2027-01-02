import {
  type PackageShard,
  type ShardPhase,
  shardOfUnnamed,
} from "./ci-shards-manifest.ts";
import {
  PART_FILE_RE,
  storagePartEstimatedSeconds,
} from "./hub-postgres-storage-plan.ts";

type PackageHalves = [ShardPhase[], ShardPhase[]];

export function withDiscoveredPackageTests(
  shards: readonly PackageShard[],
  discoveredFiles: readonly string[],
): PackageShard[] {
  const explicit = new Set(
    shards.flatMap((shard) => shard.phases.flatMap((phase) => phase.files)),
  );
  const unnamed = discoveredFiles.filter((file) => !explicit.has(file));
  return shards.map((shard) => {
    const added = unnamed.filter((file) => shardOfUnnamed(file) === shard.name);
    if (added.length === 0) return shard;
    const [first, ...rest] = shard.phases;
    return {
      ...shard,
      phases: first
        ? [{ ...first, files: [...first.files, ...added] }, ...rest]
        : [{ kind: "walkthrough", files: added }],
    };
  });
}

/** Per-file medians from the ten latest green main pushes read December 31,
 * 2026, through run 52914044088. New files use the samples where
 * they were present. Split estimates charge each file its original setup.
 * The new topic files use their planning estimates. */
const fileSeconds: Readonly<Record<string, number>> = {
  "tools/packages/after-merge-approval.test.ts": 48.5,
  "tools/packages/after-merge-base.test.ts": 39.48,
  "tools/packages/after-merge-kills.test.ts": 53.54,
  "tools/packages/after-merge-limits.test.ts": 56.77,
  "tools/packages/after-merge-queue.test.ts": 68.07,
  "tools/packages/after-merge-stops.test.ts": 59.01,
  "tools/packages/after-merge.test.ts": 56.38,
  "tools/packages/agent-question.test.ts": 23.44,
  "tools/packages/dashboard-decision-retry-browser.test.ts": 56.56,
  "tools/packages/dashboard-topics-browser.test.ts": 18,
  "tools/packages/dispatcher-host-refusal.test.ts": 71.16,
  "tools/packages/first-run-answer-kills.test.ts": 65,
  "tools/packages/first-run-full-disk-controls.test.ts": 30.77,
  "tools/packages/first-run-full-disk.test.ts": 35.11,
  "tools/packages/first-run-held.test.ts": 65.71,
  "tools/packages/first-run-kills.test.ts": 54.59,
  "tools/packages/first-run-outages.test.ts": 88.81,
  "tools/packages/first-run-owners.test.ts": 16.92,
  "tools/packages/first-run-recovery-changes.test.ts": 59.37,
  "tools/packages/first-run-recovery.test.ts": 63.69,
  "tools/packages/first-run-waits.test.ts": 49.52,
  "tools/packages/first-run.test.ts": 62.92,
  "tools/packages/followup-kept-kills-postgres.test.ts": 54.85,
  "tools/packages/followup-kept-kills.test.ts": 74.61,
  "tools/packages/followup-kept-postgres.test.ts": 75.18,
  "tools/packages/followup-kept-refusals-postgres.test.ts": 81.87,
  "tools/packages/followup-kept-refusals.test.ts": 65.52,
  "tools/packages/followup-kept.test.ts": 57.07,
  "tools/packages/host-outage-kept.test.ts": 78.77,
  "tools/packages/host-outage.test.ts": 52.07,
  "tools/packages/hub-connector-program.test.ts": 28.42,
  "tools/packages/hub-decision-answers.test.ts": 33,
  "tools/packages/hub-decision-between.test.ts": 12,
  "tools/packages/hub-decision-list.test.ts": 15,
  "tools/packages/hub-dispatch-program.test.ts": 10.85,
  "tools/packages/hub-first-start.test.ts": 33.7,
  "tools/packages/hub-head-changes.test.ts": 3.18,
  "tools/packages/hub-merge-readiness.test.ts": 13.28,
  "tools/packages/hub-pause-program-postgres.test.ts": 73.19,
  "tools/packages/hub-postgres-dialect.test.ts": 3.24,
  "tools/packages/hub-postgres-model-performance.test.ts": 23.91,
  "tools/packages/hub-postgres-program.test.ts": 59.19,
  "tools/packages/hub-postgres-recovery.test.ts": 77.03,
  "tools/packages/hub-postgres-redo.test.ts": 6.26,
  "tools/packages/hub-postgres-request-reason.test.ts": 24.88,
  "tools/packages/hub-postgres-schema.test.ts": 22.27,
  "tools/packages/hub-postgres-storage-parts.test.ts": 1.55,
  "tools/packages/hub-postgres-store-breaks.test.ts": 68.24,
  "tools/packages/hub-postgres-store.test.ts": 32.48,
  "tools/packages/hub-postgres-transfer.test.ts": 17.31,
  "tools/packages/hub-postgres-unsigned-reply.test.ts": 10.75,
  "tools/packages/hub-program.test.ts": 54.69,
  "tools/packages/hub-restore-bindings.test.ts": 4.64,
  "tools/packages/hub-retry.test.ts": 19.54,
  "tools/packages/hub-shipped-routes.test.ts": 3.18,
  "tools/packages/hub-sources-burst-program.test.ts": 47.54,
  "tools/packages/hub-sources-program.test.ts": 52.39,
  "tools/packages/hub-start-wait-fence.test.ts": 46.9,
  "tools/packages/hub-start-wait-lock.test.ts": 23.23,
  "tools/packages/hub-start-wait.test.ts": 66.78,
  "tools/packages/hub-stop-flushes-postgres.test.ts": 41.75,
  "tools/packages/hub-takeover-followup-program.test.ts": 44.09,
  "tools/packages/hub-takeover-program.test.ts": 34.09,
  "tools/packages/hub-takeover-rivals-program.test.ts": 32.45,
  "tools/packages/hub-topic-access.test.ts": 15.04,
  "tools/packages/hub-topic-between.test.ts": 35.33,
  "tools/packages/hub-topic-cli.test.ts": 23.38,
  "tools/packages/hub-topic-newer.test.ts": 16,
  "tools/packages/hub-topic-notices.test.ts": 35,
  "tools/packages/hub-topic-own.test.ts": 13.39,
  "tools/packages/hub-topic-page-reads.test.ts": 1,
  "tools/packages/hub-topic-page.test.ts": 38,
  "tools/packages/hub-topic-people-evidence.test.ts": 44.98,
  "tools/packages/hub-topic-people.test.ts": 74.32,
  "tools/packages/hub-topic-reports-shown.test.ts": 23,
  "tools/packages/hub-topic-reports.test.ts": 32,
  "tools/packages/hub-topic-stops.test.ts": 16.26,
  "tools/packages/hub-topic-token.test.ts": 17.29,
  "tools/packages/hub-topic-wait-between.test.ts": 33,
  "tools/packages/hub-topic-wait-cli.test.ts": 27,
  "tools/packages/hub-topic-wait.test.ts": 53,
  "tools/packages/hub-topic-writes.test.ts": 43.91,
  "tools/packages/hub-topics-schema.test.ts": 10.25,
  "tools/packages/hub-viewer-rows.test.ts": 3.13,
  // The median of four local runs with both database backends was 7.4 s.
  "tools/packages/hub-web-push-restart.test.ts": 9,
  "tools/packages/postgres-own-databases.test.ts": 0.26,
  "tools/packages/recovery-log/hub-start.test.ts": 73.56,
  "tools/packages/recovery-log/multi-evidence.test.ts": 17.15,
  "tools/packages/recovery-log/postgres-checkpoint.test.ts": 6.61,
  "tools/packages/repair-base-held.test.ts": 46.91,
  "tools/packages/repair-base-kills-after-consume.test.ts": 53.25,
  "tools/packages/repair-base-kills-once-pushed.test.ts": 62,
  "tools/packages/repair-base-kills.test.ts": 49.84,
  "tools/packages/repair-base-moved.test.ts": 55.29,
  "tools/packages/repair-base-refusals.test.ts": 40.53,
  "tools/packages/repair-base-survives.test.ts": 78.66,
  "tools/packages/repair-base.test.ts": 41.49,
  "tools/packages/repair-rounds-base.test.ts": 60.85,
  "tools/packages/repair-rounds-browser.test.ts": 64.88,
  "tools/packages/repair-rounds-conflicts.test.ts": 46.49,
  "tools/packages/repair-rounds-kills.test.ts": 57,
  "tools/packages/repair-rounds-lapse.test.ts": 73.29,
  "tools/packages/repair-rounds.test.ts": 69.29,
};

/** Hosted medians for the three-worker storage wrappers, paired with the
 * estimates for the part layout used to plan those charges. */
const storagePartMeasurements: Readonly<
  Record<string, readonly [median: number, baseline: number]>
> = {
  "tools/packages/hub-postgres-storage-1.test.ts": [92.84, 76],
  "tools/packages/hub-postgres-storage-2.test.ts": [115.58, 74],
  "tools/packages/hub-postgres-storage-3.test.ts": [92.73, 74],
  "tools/packages/hub-postgres-storage-4.test.ts": [77.59, 75],
  "tools/packages/hub-postgres-storage-5.test.ts": [100.36, 73],
  "tools/packages/hub-postgres-storage-6.test.ts": [107.73, 73],
  "tools/packages/hub-postgres-storage-7.test.ts": [96.15, 76],
  "tools/packages/hub-postgres-storage-8.test.ts": [85.65, 73],
  "tools/packages/hub-postgres-storage-9.test.ts": [89.88, 73],
  "tools/packages/hub-postgres-storage-10.test.ts": [93.33, 72],
  "tools/packages/hub-postgres-storage-11.test.ts": [79.22, 75],
  "tools/packages/hub-postgres-storage-12.test.ts": [128.88, 75],
  "tools/packages/hub-postgres-storage-13.test.ts": [95.76, 74],
};

/** What a file counts for that nobody measured. */
const UNMEASURED_SECONDS = 30;

function packageFileSeconds(file: string): number {
  const estimate = storagePartEstimatedSeconds[file];
  const measurement = storagePartMeasurements[file];
  if (measurement) {
    const [median, baseline] = measurement;
    // Keep the measured charge and add growth in the current part.
    return median + Math.max(0, (estimate ?? baseline) - baseline);
  }
  return fileSeconds[file] ?? estimate ?? UNMEASURED_SECONDS;
}

export const packageTestSeconds = (files: readonly string[]) =>
  files.reduce((sum, file) => sum + packageFileSeconds(file), 0);

/** Puts one file into the phase of its kind in a half. */
function addFile(half: ShardPhase[], phase: ShardPhase, file: string) {
  const at = half.findIndex(({ kind }) => kind === phase.kind);
  const group = half[at];
  const grown = {
    kind: phase.kind,
    files: [...(group?.files ?? []), file],
    requiredCases: {
      ...group?.requiredCases,
      [file]: phase.requiredCases?.[file] ?? [],
    },
  };
  if (group) half[at] = grown;
  else half.push(grown);
}

/** These cases can fill a large connection pool. A shard's halves share one
 * PostgreSQL server, so the two topic-person files and multi-evidence take
 * turns in the same half. */
const sameHalf = new Set([
  "tools/packages/hub-topic-people.test.ts",
  "tools/packages/hub-topic-people-evidence.test.ts",
  "tools/packages/recovery-log/multi-evidence.test.ts",
]);

/** A shard's storage parts stay in one half. Deal the remaining files or
 * groups largest first to whichever half has less work. */
export function planPackageHalves(
  phases: readonly ShardPhase[],
): PackageHalves {
  const halves: PackageHalves = [[], []];
  const seconds: [number, number] = [0, 0];
  const runs = phases
    .flatMap((phase) => phase.files.map((file) => ({ phase, file })))
    .map((run) => ({ ...run, seconds: packageTestSeconds([run.file]) }))
    .sort((left, right) => right.seconds - left.seconds);
  const topicRuns: typeof runs = [];
  const groups: { runs: typeof runs; seconds: number }[] = [];
  for (const run of runs) {
    if (PART_FILE_RE.test(run.file)) {
      addFile(halves[0], run.phase, run.file);
      seconds[0] += run.seconds;
    } else if (sameHalf.has(run.file)) {
      topicRuns.push(run);
    } else {
      groups.push({ runs: [run], seconds: run.seconds });
    }
  }
  if (topicRuns.length > 0) {
    groups.push({
      runs: topicRuns,
      seconds: packageTestSeconds(topicRuns.map(({ file }) => file)),
    });
  }
  groups.sort((left, right) => right.seconds - left.seconds);
  for (const group of groups) {
    const half = seconds[0] <= seconds[1] ? 0 : 1;
    for (const run of group.runs) addFile(halves[half], run.phase, run.file);
    seconds[half] += group.seconds;
  }
  return halves;
}

export function validatePackageHalves(
  phases: readonly ShardPhase[],
  halves: readonly (readonly ShardPhase[])[],
): string[] {
  const problems: string[] = [];
  const expected = new Map(
    phases.flatMap((phase) =>
      phase.files.map((file) => [file, phase] as const),
    ),
  );
  const batches = halves.flat();
  for (const [file, phase] of expected) {
    const runs = batches.flatMap((batch) =>
      batch.files.filter((candidate) => candidate === file).map(() => batch),
    );
    if (runs.length === 0) problems.push(`${file}: is in no package half`);
    if (runs.length > 1)
      problems.push(
        `${file}: package halves do not cover the file exactly once`,
      );
    for (const batch of runs) {
      if (!preservesPhase(file, phase, batch))
        problems.push(
          `${file}: package half does not preserve phase ${phase.kind} or its required cases`,
        );
    }
  }
  for (const file of batches.flatMap((batch) => batch.files)) {
    if (!expected.has(file))
      problems.push(`${file}: unexpected file in a package half`);
  }
  return problems;
}

function preservesPhase(
  file: string,
  phase: ShardPhase,
  batch: ShardPhase,
): boolean {
  const expected = phase.requiredCases?.[file] ?? [];
  const actual = batch.requiredCases?.[file] ?? [];
  return (
    phase.kind === batch.kind &&
    expected.length === actual.length &&
    expected.every((name, index) => name === actual[index])
  );
}
