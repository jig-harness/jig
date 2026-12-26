import {
  type PackageShard,
  type ShardPhase,
  shardOfUnnamed,
} from "./ci-shards-manifest.ts";

type PackageHalves = [ShardPhase[], ShardPhase[]];

export function withDiscoveredPackageTests(
  shards: readonly PackageShard[],
  discovered: readonly string[],
): readonly PackageShard[] {
  const declared = new Set(
    shards.flatMap((shard) => shard.phases.flatMap((phase) => phase.files)),
  );
  const files = discovered.filter((file) => !declared.has(file));
  return shards.map((shard) => {
    const own = files.filter((file) => shardOfUnnamed(file) === shard.name);
    return own.length > 0
      ? {
          ...shard,
          phases: [...shard.phases, { kind: "walkthrough", files: own }],
        }
      : shard;
  });
}

/** Seconds of each file on a hosted runner, its own start-up included. A half
 * runs whole files, so a file that nears the time one test file may take is
 * split: its cases move to more files over one shared fixture. */
const fileSeconds: Readonly<Record<string, number>> = {
  "tools/packages/first-run.test.ts": 62,
  "tools/packages/first-run-kills.test.ts": 51,
  "tools/packages/first-run-waits.test.ts": 48,
  "tools/packages/first-run-outages.test.ts": 65,
  "tools/packages/first-run-held.test.ts": 45,
  "tools/packages/first-run-recovery.test.ts": 68,
  "tools/packages/first-run-recovery-changes.test.ts": 54,
  "tools/packages/first-run-owners.test.ts": 24,
  "tools/packages/repair-rounds.test.ts": 71,
  "tools/packages/repair-rounds-browser.test.ts": 66,
  "tools/packages/repair-rounds-lapse.test.ts": 73,
  "tools/packages/repair-rounds-kills.test.ts": 59,
  "tools/packages/repair-rounds-conflicts.test.ts": 50,
  "tools/packages/repair-rounds-base.test.ts": 66,
  "tools/packages/repair-base.test.ts": 52,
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
  "tools/packages/host-outage.test.ts": 62,
  "tools/packages/host-outage-kept.test.ts": 71,
  "tools/packages/hub-program.test.ts": 40,
  "tools/packages/hub-sources-program.test.ts": 44,
  "tools/packages/hub-sources-burst-program.test.ts": 54,
  "tools/packages/hub-connector-program.test.ts": 28,
  "tools/packages/hub-dispatch-program.test.ts": 11,
  "tools/packages/hub-shipped-routes.test.ts": 3,
  "tools/packages/hub-restore-bindings.test.ts": 4,
  "tools/packages/hub-takeover-program.test.ts": 41,
  "tools/packages/hub-takeover-rivals-program.test.ts": 38,
  "tools/packages/hub-merge-readiness.test.ts": 14,
  "tools/packages/hub-retry.test.ts": 28,
  "tools/packages/hub-stop-flushes-postgres.test.ts": 29,
  "tools/packages/hub-viewer-rows.test.ts": 3,
  "tools/packages/hub-head-changes.test.ts": 3,
  "tools/packages/hub-postgres-store.test.ts": 30,
  "tools/packages/hub-postgres-store-breaks.test.ts": 68,
  "tools/packages/hub-postgres-recovery.test.ts": 28,
  "tools/packages/hub-postgres-recovery-sessions.test.ts": 36,
  "tools/packages/hub-postgres-storage-1.test.ts": 75,
  "tools/packages/hub-postgres-storage-2.test.ts": 49,
  "tools/packages/hub-postgres-storage-3.test.ts": 62,
  "tools/packages/hub-postgres-storage-4.test.ts": 61,
  "tools/packages/hub-postgres-storage-5.test.ts": 36,
  "tools/packages/hub-postgres-storage-parts.test.ts": 1,
  "tools/packages/hub-postgres-program.test.ts": 26,
  "tools/packages/hub-postgres-schema.test.ts": 17,
  "tools/packages/hub-postgres-transfer.test.ts": 13,
  "tools/packages/hub-postgres-dialect.test.ts": 3,
  "tools/packages/hub-postgres-redo.test.ts": 6,
  "tools/packages/postgres-own-databases.test.ts": 1,
  "tools/packages/agent-question.test.ts": 26,
  "tools/packages/recovery-log/hub-start.test.ts": 9,
  "tools/packages/recovery-log/hub-start-long-log.test.ts": 54,
  "tools/packages/recovery-log/postgres-checkpoint.test.ts": 6,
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

/** Two halves of whole files that take about the same time: the slowest file
 * first, and each to the half that has less so far. */
export function planPackageHalves(
  phases: readonly ShardPhase[],
): PackageHalves {
  const halves: PackageHalves = [[], []];
  const seconds: [number, number] = [0, 0];
  const runs = phases
    .flatMap((phase) => phase.files.map((file) => ({ phase, file })))
    .map((run) => ({ ...run, seconds: packageTestSeconds([run.file]) }))
    .sort((left, right) => right.seconds - left.seconds);
  for (const run of runs) {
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
          `${file}: the package half changed its phase or required cases`,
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
