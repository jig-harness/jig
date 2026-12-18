/** Freezes the chosen cases of one procedure: the evidence its readers find in each, with what a manifest says of it. */
import {
  failed,
  ok,
  type Failure,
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
    return await buildSnapshot(about, source, readers, policy, signal);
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

/** Freeze `cases`, preserving their order and returning the first failure in that order. */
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
  const results = new Array<
    Outcome<FrozenCase, "evidence" | "inference" | "isolation" | "stopped">
  >(cases.length);
  const local = new AbortController();
  const onAbort = () => local.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= cases.length) return;
      const one = cases[index];
      if (one === undefined) return;
      if (signal?.aborted) {
        results[index] = failed(
          "stopped",
          "the study was stopped before every case was frozen",
        );
        return;
      }
      if (local.signal.aborted) return;
      const made = await freezeCase(freezer, subject, one, local.signal);
      results[index] = made;
      if (!made.ok) local.abort();
    }
  };
  try {
    const workers = Math.min(FREEZE_CONCURRENCY, cases.length);
    await Promise.all(Array.from({ length: workers }, worker));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  let firstFailure:
    | {
        ok: false;
        failure: Failure<"evidence" | "inference" | "isolation" | "stopped">;
      }
    | undefined;
  const frozen: FrozenCase[] = [];
  for (const made of results) {
    if (made === undefined) continue;
    if (!made.ok) {
      if (signal?.aborted) return made;
      if (made.failure.code !== "stopped") {
        firstFailure = made;
        break;
      }
      firstFailure ??= made;
      continue;
    }
    frozen.push(made.value);
  }
  if (firstFailure !== undefined) return firstFailure;
  if (frozen.length !== cases.length)
    return failed(
      "stopped",
      "the study was stopped before every case was frozen",
    );
  return ok(frozen);
}
