/** Freezes the chosen cases of one procedure: the evidence its readers find in each, with what a manifest says of it. */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import type { CaseSnapshot, CheckRunner } from "../contract.ts";
import {
  testOwnershipReader,
  validationPlanReader,
} from "../pilot/routing-readers.ts";
import { settingBehaviorReader } from "../pilot/settings-behavior.ts";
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

/** Freeze one case. Evidence that may not leave this machine is left out, and the case stays as an incomplete one. */
async function freezeCase(
  { study, token, readers, policy }: Freezer,
  { instance, context }: Subject,
  { case: name, base, head, scope }: Chosen,
): Promise<Outcome<CaseSnapshot, "evidence">> {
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
  const built = await buildSnapshot(about, source, readers, policy);
  if (built.ok) return built;
  const { code, reason } = built.failure;
  const again =
    code === "unsafe-evidence"
      ? await buildSnapshot(about, source, silenced(readers, reason), policy)
      : built;
  return again.ok
    ? again
    : failed("evidence", `${name}: ${again.failure.reason}`, again.failure);
}

/** Freeze `cases` in their order. The first that this host cannot freeze ends it: git failed, or an extra control is no comparison, which says nothing of the procedure. */
export async function freezeCases(
  freezer: Freezer,
  subject: Subject,
  cases: readonly Chosen[],
): Promise<Outcome<CaseSnapshot[], "evidence">> {
  const snapshots: CaseSnapshot[] = [];
  for (const one of cases) {
    const frozen = await freezeCase(freezer, subject, one);
    if (!frozen.ok) return frozen;
    snapshots.push(frozen.value);
  }
  return ok(snapshots);
}
