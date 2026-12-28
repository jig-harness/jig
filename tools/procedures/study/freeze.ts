/** Freezes the chosen cases of one procedure: the evidence its readers find in each, with what a manifest says of it. */
import {
  Defect,
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import type {
  CaseInput,
  CaseSnapshot,
  CheckRunner,
  IncompleteReason,
} from "../contract.ts";
import {
  testOwnershipReader,
  validationPlanReader,
} from "../pilot/routing-readers.ts";
import { settingBehaviorReader } from "../pilot/settings-behavior.ts";
import { AuthorityChanged } from "../run.ts";
import { configurationReferenceReader } from "../pilot/settings-reference.ts";
import { workflowScopeReader } from "../pilot/workflow-reader.ts";
import { changedPathsReader, type EvidenceReader } from "../readers.ts";
import type { SanitizePolicy } from "../sanitize.ts";
import { buildSnapshot } from "../snapshot.ts";
import { sourceOf } from "./choose.ts";
import type { Subject } from "./examine.ts";
import type { Chosen } from "./select.ts";
import type { Study } from "./study-file.ts";

/** What every case of a study is frozen with. */
export interface Freezer {
  study: Study;
  /** What the cases are frozen under (`tokenOf`). */
  token: string;
  readers: readonly EvidenceReader[];
  policy: SanitizePolicy;
}

/** Every reader a procedure of the pilot may require. */
export const studyReaders = (
  runner: CheckRunner,
  archive: unknown,
): EvidenceReader[] => [
  changedPathsReader,
  testOwnershipReader,
  validationPlanReader,
  workflowScopeReader({ archive }),
  configurationReferenceReader(),
  settingBehaviorReader(runner),
];

/** Readers that give nothing but the reason. */
const silenced = (
  readers: readonly EvidenceReader[],
  gap: string,
): EvidenceReader[] =>
  readers.map(({ name, version }) => ({
    name,
    version,
    read: async () => ({ coverage: "unavailable", gap }),
  }));

/** A frozen case, with why it is no complete case even when its evidence is whole. */
export interface FrozenCase {
  snapshot: CaseSnapshot;
  /** Why it is neither checked nor sent; `null` when it is both. */
  incomplete: Failure<IncompleteReason> | null;
}

/** Build the snapshot of one case, or stop when the caller's signal ends the evidence collection. */
async function snapshotOf(
  about: CaseInput,
  source: { gitDir: string; repository: string },
  readers: readonly EvidenceReader[],
  policy: SanitizePolicy,
  signal?: AbortSignal,
): Promise<
  Outcome<
    CaseSnapshot,
    | "invalid"
    | "unreadable"
    | "unsafe-evidence"
    | "inference"
    | "isolation"
    | "stopped"
  >
> {
  try {
    const built = await buildSnapshot(about, source, readers, policy, signal);
    if (!built.ok && signal?.aborted)
      return failed("stopped", "the evidence collection was stopped");
    return built;
  } catch (error) {
    if (signal?.aborted)
      return failed("stopped", "the evidence collection was stopped");
    if (error instanceof AuthorityChanged)
      return failed(
        error.failure.code === "not-confined" ? "isolation" : "inference",
        `${error.failure.code}: ${error.failure.reason}`,
      );
    throw error;
  }
}

/** Freeze one case. Evidence that may not leave this machine is left out, and the case stays as an incomplete one. */
async function freezeCase(
  { study, token, readers, policy }: Freezer,
  { instance, context }: Subject,
  { case: name, base, head, scope, eligibility }: Chosen,
  signal?: AbortSignal,
): Promise<
  Outcome<FrozenCase, "evidence" | "inference" | "isolation" | "stopped">
> {
  const about = {
    study: token,
    instance,
    case: name,
    repository: study.repository,
    base,
    head,
    scope,
    observedAt: study.observed_at,
    required: [...context],
  };
  const source = sourceOf(study);
  const built = await snapshotOf(about, source, readers, policy, signal);
  if (!built.ok && built.failure.code === "stopped")
    return failed("stopped", `${name}: ${built.failure.reason}`);
  const again: typeof built = built.ok
    ? built
    : built.failure.code === "unsafe-evidence"
      ? await snapshotOf(
          about,
          source,
          silenced(readers, built.failure.reason),
          policy,
          signal,
        )
      : built;
  if (!again.ok) {
    const { code, reason } = again.failure;
    return code === "stopped"
      ? failed("stopped", `${name}: ${reason}`)
      : code === "inference" || code === "isolation"
        ? failed(code, `${name}: ${reason}`, again.failure)
        : failed("evidence", `${name}: ${reason}`, again.failure);
  }
  if (signal?.aborted)
    return failed("stopped", `${name}: the evidence collection was stopped`);
  return ok({
    snapshot: again.value,
    incomplete:
      eligibility === "unknown"
        ? {
            code: "unknown-selection",
            reason:
              "the change's selection eligibility could not be read, so the case stays incomplete",
          }
        : null,
  });
}

/** How many independent cases are frozen concurrently. */
const FREEZE_CONCURRENCY = 4;

/**
 * Run `worker` for each index from 0 to `total - 1`, `limit` at a time. Every
 * started worker is awaited; outcomes and thrown errors stay at the item's
 * index, and the first outcome `stop` accepts stops further launches.
 */
export async function runWorkers<T>(
  limit: number,
  total: number,
  worker: (index: number) => Promise<T>,
  stop: (outcome: PromiseSettledResult<T>) => boolean = () => false,
): Promise<(PromiseSettledResult<T> | undefined)[]> {
  const count = Math.min(limit, total);
  const outcomes = new Array<PromiseSettledResult<T> | undefined>(total);
  let next = 0;
  let stopped = false;
  await Promise.all(
    Array.from({ length: count }, async () => {
      for (;;) {
        if (stopped) return;
        const index = next++;
        if (index >= total) return;
        let outcome: PromiseSettledResult<T>;
        try {
          outcome = { status: "fulfilled", value: await worker(index) };
        } catch (error) {
          outcome = { status: "rejected", reason: error };
        }
        outcomes[index] = outcome;
        if (stop(outcome)) stopped = true;
      }
    }),
  );
  return outcomes;
}

/** Freeze `cases` concurrently, preserving their order and returning the first failure in that order. */
export async function freezeCases(
  freezer: Freezer,
  subject: Subject,
  cases: readonly Chosen[],
  signal?: AbortSignal,
): Promise<
  Outcome<FrozenCase[], "evidence" | "inference" | "isolation" | "stopped">
> {
  if (cases.length === 0) return ok([]);
  if (signal?.aborted)
    return failed(
      "stopped",
      "the study was stopped before every case was frozen",
    );
  const outcomes = await runWorkers(
    FREEZE_CONCURRENCY,
    cases.length,
    (index) => {
      const one = cases[index];
      if (one === undefined) throw new Defect("case index out of range");
      if (signal?.aborted)
        return Promise.resolve(
          failed(
            "stopped",
            "the study was stopped before every case was frozen",
          ),
        );
      return freezeCase(freezer, subject, one, signal);
    },
    (outcome) =>
      outcome.status === "rejected" ||
      (outcome.status === "fulfilled" && !outcome.value.ok),
  );
  const frozen: FrozenCase[] = [];
  for (const outcome of outcomes) {
    if (outcome === undefined) continue;
    if (outcome.status === "rejected") throw outcome.reason;
    if (!outcome.value.ok) return outcome.value;
    frozen.push(outcome.value.value);
  }
  if (frozen.length !== cases.length)
    return failed(
      "stopped",
      "the study was stopped before every case was frozen",
    );
  return ok(frozen);
}
