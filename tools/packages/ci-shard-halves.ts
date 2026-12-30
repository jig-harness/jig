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

/** Seconds of each file on a hosted runner, its own start-up included:
 * 2026-12-28 `main` medians for unsplit files, shared 3-worker estimates from
 * `hub-postgres-storage-plan.ts` for the numbered storage-test parts, and hosted
 * medians / case sums for the split walkthroughs. The files of `first-run` and
 * `repair-rounds` have the medians of the `main` runs 52857671522, 52861659061,
 * 52869071258, 52872601663 and 52878250771. A half runs whole files, so
 * a file that nears the single-file cap is split over a shared fixture. */
const fileSeconds: Readonly<Record<string, number>> = {
  "tools/packages/first-run.test.ts": 62,
  "tools/packages/first-run-kills.test.ts": 54,
  "tools/packages/first-run-waits.test.ts": 50,
  "tools/packages/first-run-outages.test.ts": 73,
  "tools/packages/first-run-held.test.ts": 65,
  "tools/packages/first-run-recovery.test.ts": 65,
  "tools/packages/first-run-recovery-changes.test.ts": 54,
  "tools/packages/first-run-owners.test.ts": 17,
  "tools/packages/first-run-full-disk.test.ts": 32,
  "tools/packages/first-run-full-disk-controls.test.ts": 39,
  "tools/packages/repair-rounds.test.ts": 66,
  "tools/packages/repair-rounds-browser.test.ts": 60,
  "tools/packages/repair-rounds-lapse.test.ts": 72,
  "tools/packages/repair-rounds-kills.test.ts": 54,
  "tools/packages/repair-rounds-conflicts.test.ts": 41,
  "tools/packages/repair-rounds-base.test.ts": 60,
  "tools/packages/repair-base.test.ts": 40,
  "tools/packages/repair-base-held.test.ts": 64,
  "tools/packages/repair-base-refusals.test.ts": 59,
  "tools/packages/repair-base-kills.test.ts": 75,
  "tools/packages/repair-base-kills-once-pushed.test.ts": 70,
  "tools/packages/repair-base-survives.test.ts": 61,
  "tools/packages/after-merge.test.ts": 73,
  "tools/packages/after-merge-kills.test.ts": 57,
  "tools/packages/after-merge-queue.test.ts": 74,
  "tools/packages/after-merge-stops.test.ts": 64,
  "tools/packages/after-merge-limits.test.ts": 56,
  "tools/packages/followup-kept.test.ts": 60,
  "tools/packages/followup-kept-postgres.test.ts": 65,
  "tools/packages/followup-kept-refusals.test.ts": 58,
  "tools/packages/followup-kept-refusals-postgres.test.ts": 69,
  "tools/packages/followup-kept-kills.test.ts": 57,
  "tools/packages/followup-kept-kills-postgres.test.ts": 50,
  // Normalized median from main runs 52799138075, 52796770750 and 52794637833.
  "tools/packages/host-outage.test.ts": 35,
  "tools/packages/host-outage-kept.test.ts": 71,
  "tools/packages/hub-program.test.ts": 31,
  "tools/packages/hub-first-start.test.ts": 29,
  "tools/packages/hub-pause-program-postgres.test.ts": 45,
  "tools/packages/hub-start-wait.test.ts": 63,
  "tools/packages/hub-start-wait-fence.test.ts": 64,
  "tools/packages/hub-sources-program.test.ts": 44,
  "tools/packages/hub-sources-burst-program.test.ts": 54,
  "tools/packages/hub-connector-program.test.ts": 28,
  "tools/packages/hub-dispatch-program.test.ts": 10,
  "tools/packages/hub-shipped-routes.test.ts": 3,
  "tools/packages/hub-restore-bindings.test.ts": 4,
  "tools/packages/hub-takeover-program.test.ts": 41,
  "tools/packages/hub-takeover-followup-program.test.ts": 57,
  "tools/packages/hub-takeover-rivals-program.test.ts": 38,
  "tools/packages/hub-merge-readiness.test.ts": 13,
  "tools/packages/hub-retry.test.ts": 18,
  "tools/packages/hub-stop-flushes-postgres.test.ts": 29,
  "tools/packages/hub-viewer-rows.test.ts": 3,
  "tools/packages/dispatcher-host-refusal.test.ts": 47,
  "tools/packages/hub-head-changes.test.ts": 2,
  "tools/packages/hub-topics-schema.test.ts": 7,
  // Divide the original 40-second estimate across the two files by case timings.
  "tools/packages/hub-topic-people.test.ts": 17,
  "tools/packages/hub-topic-people-evidence.test.ts": 23,
  // `hub-topic-token` has the median of those five runs. The others ran hosted
  // once, in run 52880466367; where a file changed after it, by the ratio of
  // both versions side by side on one machine.
  "tools/packages/hub-topic-token.test.ts": 18,
  "tools/packages/hub-topic-access.test.ts": 16,
  "tools/packages/hub-topic-between.test.ts": 30,
  "tools/packages/hub-topic-cli.test.ts": 23,
  "tools/packages/hub-topic-own.test.ts": 10,
  "tools/packages/hub-topic-stops.test.ts": 13,
  "tools/packages/hub-topic-writes.test.ts": 39,
  "tools/packages/hub-postgres-store.test.ts": 28,
  "tools/packages/hub-postgres-store-breaks.test.ts": 60,
  "tools/packages/hub-postgres-recovery.test.ts": 54,
  ...storagePartEstimatedSeconds,
  "tools/packages/hub-postgres-storage-parts.test.ts": 1,
  "tools/packages/hub-postgres-model-performance.test.ts": 34,
  "tools/packages/hub-postgres-request-reason.test.ts": 21,
  "tools/packages/hub-postgres-program.test.ts": 20,
  "tools/packages/hub-postgres-schema.test.ts": 16,
  "tools/packages/hub-postgres-transfer.test.ts": 13,
  "tools/packages/hub-postgres-unsigned-reply.test.ts": 9,
  "tools/packages/hub-postgres-dialect.test.ts": 2,
  "tools/packages/hub-postgres-redo.test.ts": 4,
  "tools/packages/postgres-own-databases.test.ts": 1,
  "tools/packages/agent-question.test.ts": 24,
  "tools/packages/recovery-log/hub-start.test.ts": 48,
  "tools/packages/recovery-log/postgres-checkpoint.test.ts": 6,
  "tools/packages/recovery-log/multi-evidence.test.ts": 9,
};
/** What a file counts for that nobody measured. */
const UNMEASURED_SECONDS = 30;

export const packageTestSeconds = (files: readonly string[]) =>
  files.reduce(
    (sum, file) => sum + (fileSeconds[file] ?? UNMEASURED_SECONDS),
    0,
  );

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

/** Two halves of whole files that take about the same time: any storage-part
 * files (`hub-postgres-storage-<number>`) stay in one half so two 3-worker
 * runs never contend on a 4-core runner, and the remaining files go largest
 * first to whichever half has less so far. */
export function planPackageHalves(
  phases: readonly ShardPhase[],
): PackageHalves {
  const halves: PackageHalves = [[], []];
  const seconds: [number, number] = [0, 0];
  const runs = phases
    .flatMap((phase) => phase.files.map((file) => ({ phase, file })))
    .map((run) => ({ ...run, seconds: packageTestSeconds([run.file]) }))
    .sort((left, right) => right.seconds - left.seconds);
  const storageRuns = runs.filter(({ file }) => PART_FILE_RE.test(file));
  const otherRuns = runs.filter(({ file }) => !PART_FILE_RE.test(file));
  for (const run of storageRuns) {
    addFile(halves[0], run.phase, run.file);
    seconds[0] += run.seconds;
  }
  for (const run of otherRuns) {
    const half = seconds[0] <= seconds[1] ? 0 : 1;
    addFile(halves[half], run.phase, run.file);
    seconds[half] += run.seconds;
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
