import {
  type PackageShard,
  type ShardPhase,
  shardOfUnnamed,
} from "./ci-shards-manifest.ts";

interface CaseSelection {
  readonly names: readonly string[];
  readonly include: boolean;
}

export interface PackageTestBatch extends ShardPhase {
  readonly selection?: CaseSelection;
}

type PackageHalves = [PackageTestBatch[], PackageTestBatch[]];

// Medians from hosted package runs, summed by case: #4289, and for
// repair-rounds and after-merge the runs of 2026-12-23 and 2026-12-24. The
// kept follow-up has the times of its two green runs of 2026-12-27, and the
// full disk those of its first one, of 2026-12-28.
// A new case in a split file belongs to the complement of the named cases.
const splitFiles: Readonly<
  Record<
    string,
    {
      readonly names: readonly string[];
      readonly seconds: readonly [number, number];
    }
  >
> = {
  "tools/packages/followup-kept.test.ts": {
    names: [
      "a result whose evidence cannot be read waits for the request budget and lands once, also when the Hub dies meanwhile (PostgreSQL)",
      "a result lands once when gh takes one second a call, and when the Hub is silent for twelve seconds (PostgreSQL)",
      "two results that wait on one host at the same time land once each (PostgreSQL)",
      "a result whose evidence changed while unread, during the look, or while the Hub is silent is refused (PostgreSQL)",
      "a follow-up whose host is killed on the last try gets it once more, and not for ever (PostgreSQL)",
    ],
    seconds: [174, 157],
  },
  "tools/packages/repair-base.test.ts": {
    names: [
      "review repair with a recorded base SHA: advance",
      "a conflict never launches an agent for a stale offer",
      "a conflict never launches an agent for a base advance during admission",
      "a token that is lost during admission ends its own attempt and not the host",
      "a round waits when the live policy newly protects its file during the agent run",
      "a round waits when the live policy newly protects its file after push admission",
      "a repair against an advancing base pushes once when killed before reservation",
      "a repair against an advancing base pushes once when killed after consume",
      "a repair against an advancing base pushes once when killed before reconciliation",
      "a round killed at every step after its agent pushes, replies and resolves once (reserve)",
      "a round whose branch moved during a restart pushes nothing and says why: before the Hub had the result",
    ],
    seconds: [240, 213],
  },
  "tools/packages/first-run.test.ts": {
    names: [
      "take an issue from dispatch to one draft pull request, and then the next issue",
      "recover an approved attempt after SIGKILL before the Hub heard of the draft",
      "recover an approved attempt after SIGKILL with the branch replaced",
      "recover an approved attempt after SIGKILL with a hold",
      "outlive every token while a timer renews them, and wait when none does",
    ],
    seconds: [248, 248],
  },
  "tools/packages/first-run-full-disk.test.ts": {
    names: [
      "a finished result waits out a full disk, whichever write it refuses, and is published once",
    ],
    seconds: [146, 60],
  },
  "tools/packages/repair-rounds.test.ts": {
    names: [
      "Chromium approves installed repair rounds and refuses a moved head",
      "answer a review and repair the checks, one bounded round after the other",
      "a conflict merge against an older base starts another round when the base still conflicts",
      "repair the original base after changing the setting and refuse a retargeted pull",
    ],
    seconds: [292, 292],
  },
  "tools/packages/after-merge.test.ts": {
    names: [
      "settle five queued merges through one host slot",
      "write nothing twice when the host dies, and nothing after a stop or a revert",
      "a follow-up killed at every step after its agent files, comments and closes once (reserve)",
      "a follow-up killed at every step after its agent files, comments and closes once (consume)",
    ],
    seconds: [234, 180],
  },
};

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

function fileBatch(phase: ShardPhase, file: string): PackageTestBatch {
  return {
    kind: phase.kind,
    files: [file],
    requiredCases: { [file]: phase.requiredCases?.[file] ?? [] },
  };
}

/** Bun receives complementary patterns and reports the filtered cases as skipped. */
export function packageCasePattern(selection: CaseSelection): RegExp {
  const names = selection.names.map((name) => RegExp.escape(name)).join("|");
  return new RegExp(
    selection.include ? `^(?:${names})$` : `^(?!(?:${names})$)`,
  );
}

function splitBatch(
  batch: PackageTestBatch,
  selection: CaseSelection,
): PackageTestBatch {
  const file = batch.files[0] as string;
  const pattern = packageCasePattern(selection);
  const required = (batch.requiredCases?.[file] ?? []).filter((name) =>
    pattern.test(name),
  );
  return {
    ...batch,
    selection,
    requiredCases: { [file]: selection.include ? selection.names : required },
  };
}

// Whole-file medians from the ten green `main` runs of 2026-12-27.
// Unknown files start at 30 seconds.
const fileSeconds: Readonly<Record<string, number>> = {
  "tools/packages/first-run-owners.test.ts": 34,
  "tools/packages/host-outage.test.ts": 165,
  "tools/packages/hub-program.test.ts": 28,
  "tools/packages/hub-first-start.test.ts": 26,
  "tools/packages/hub-pause-program.test.ts": 58,
  "tools/packages/hub-start-wait.test.ts": 81,
  "tools/packages/hub-stop-flushes.test.ts": 60,
  "tools/packages/hub-viewer-rows.test.ts": 2,
  "tools/packages/hub-sources-program.test.ts": 107,
  "tools/packages/hub-connector-program.test.ts": 28,
  "tools/packages/hub-dispatch-program.test.ts": 7,
  "tools/packages/hub-shipped-routes.test.ts": 2,
  "tools/packages/hub-restore-bindings.test.ts": 4,
  "tools/packages/hub-takeover-program.test.ts": 170,
  "tools/packages/hub-merge-readiness.test.ts": 12,
  "tools/packages/hub-retry.test.ts": 14,
  "tools/packages/dispatcher-host-refusal.test.ts": 47,
  "tools/packages/hub-postgres-store.test.ts": 126,
  "tools/packages/hub-postgres-schema.test.ts": 16,
  "tools/packages/hub-head-changes.test.ts": 2,
  "tools/packages/hub-postgres-storage-1.test.ts": 102,
  "tools/packages/hub-postgres-storage-2.test.ts": 57,
  "tools/packages/hub-postgres-storage-3.test.ts": 100,
  "tools/packages/hub-postgres-storage-4.test.ts": 71,
  "tools/packages/hub-postgres-storage-5.test.ts": 102,
  "tools/packages/hub-postgres-storage-parts.test.ts": 1,
  "tools/packages/hub-postgres-recovery.test.ts": 54,
  "tools/packages/hub-postgres-program.test.ts": 20,
  "tools/packages/hub-postgres-transfer.test.ts": 13,
  "tools/packages/hub-postgres-unsigned-reply.test.ts": 9,
  "tools/packages/hub-postgres-dialect.test.ts": 2,
  "tools/packages/hub-postgres-redo.test.ts": 4,
  "tools/packages/postgres-own-databases.test.ts": 1,
  "tools/packages/agent-question.test.ts": 22,
  "tools/packages/recovery-log/hub-start.test.ts": 48,
  "tools/packages/recovery-log/postgres-checkpoint.test.ts": 5,
};

export function planPackageHalves(
  phases: readonly ShardPhase[],
): PackageHalves {
  const halves: PackageHalves = [[], []];
  const seconds = [0, 0] as [number, number];
  const whole: { batch: PackageTestBatch; seconds: number }[] = [];
  for (const phase of phases) {
    for (const file of phase.files) {
      const batch = fileBatch(phase, file);
      const split = splitFiles[file];
      if (split) {
        const { names, seconds: timing } = split;
        halves[0].push(splitBatch(batch, { names, include: true }));
        halves[1].push(splitBatch(batch, { names, include: false }));
        seconds[0] += timing[0];
        seconds[1] += timing[1];
      } else {
        whole.push({ batch, seconds: fileSeconds[file] ?? 30 });
      }
    }
  }
  for (const task of whole.sort(
    (left, right) => right.seconds - left.seconds,
  )) {
    const half = seconds[0] <= seconds[1] ? 0 : 1;
    halves[half].push(task.batch);
    seconds[half] += task.seconds;
  }
  return [groupWholeFiles(halves[0]), groupWholeFiles(halves[1])];
}

function groupWholeFiles(
  batches: readonly PackageTestBatch[],
): PackageTestBatch[] {
  const whole = new Map<ShardPhase["kind"], PackageTestBatch>();
  const split = batches.filter((batch) => batch.selection);
  for (const batch of batches) {
    if (batch.selection) continue;
    const group = whole.get(batch.kind);
    whole.set(
      batch.kind,
      group
        ? {
            kind: batch.kind,
            files: [...group.files, ...batch.files],
            requiredCases: { ...group.requiredCases, ...batch.requiredCases },
          }
        : batch,
    );
  }
  return [...split, ...whole.values()];
}

export function validatePackageHalves(
  phases: readonly ShardPhase[],
  halves: readonly (readonly PackageTestBatch[])[],
): string[] {
  const problems: string[] = [];
  const expected = new Map(
    phases.flatMap((phase) =>
      phase.files.map((file) => [file, phase] as const),
    ),
  );
  for (const [file, phase] of expected) {
    const byHalf = halves.map((half) =>
      half.flatMap((batch) =>
        batch.files.filter((candidate) => candidate === file).map(() => batch),
      ),
    );
    const runs = byHalf.flat();
    if (runs.length === 0) problems.push(`${file}: is in no package half`);
    else if (
      byHalf.some((half) => half.length > 1) ||
      !validBatchCoverage(runs)
    )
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
  for (const file of halves.flat().flatMap((batch) => batch.files)) {
    if (!expected.has(file))
      problems.push(`${file}: unexpected file in a package half`);
  }
  return problems;
}

function validBatchCoverage(runs: readonly PackageTestBatch[]): boolean {
  if (runs.length === 1) return runs[0]?.selection === undefined;
  const first = runs[0]?.selection;
  const second = runs[1]?.selection;
  return (
    runs.length === 2 &&
    first !== undefined &&
    second !== undefined &&
    first.names.length > 0 &&
    first.include !== second.include &&
    first.names.length === second.names.length &&
    first.names.every((name, index) => name === second.names[index])
  );
}

function preservesPhase(
  file: string,
  phase: ShardPhase,
  batch: PackageTestBatch,
): boolean {
  if (phase.kind !== batch.kind) return false;
  const original = phase.requiredCases?.[file] ?? [];
  const selection = batch.selection;
  const required = selection?.include ? selection.names : original;
  const pattern = selection && packageCasePattern(selection);
  const expected = pattern
    ? required.filter((name) => pattern.test(name))
    : required;
  const actual = batch.requiredCases?.[file] ?? [];
  return (
    expected.length === actual.length &&
    expected.every((name, index) => name === actual[index])
  );
}
