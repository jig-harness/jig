/** Draws every procedure's cases from a study's range. It reads the object store and runs nothing of it. */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import type { ResolvedProcedure } from "../resolve/types.ts";
import {
  type Change,
  changeAt,
  firstParentChanges,
  type Source,
} from "./commits.ts";
import {
  areasAt,
  type ExaminedChange,
  examineChanges,
  type Subject,
} from "./examine.ts";
import { type Examined, type Selection, selectCases } from "./select.ts";
import type { Known, Study } from "./study-file.ts";

type Chooses<T> = Promise<Outcome<T, "range" | "selection">>;

export const sourceOf = ({ git_dir, repository }: Study): Source => ({
  gitDir: git_dir,
  repository,
});

/** What selects the changes of a resolved procedure. */
export const subjectOf = ({ id, requested }: ResolvedProcedure): Subject => ({
  instance: id,
  paths: requested.executableSettings.selection.paths,
  context: requested.executableSettings.context,
});

/** A change as one procedure sees it. */
function seenBy(instance: string) {
  return ({ of, names: _names, ...change }: ExaminedChange): Examined[] => {
    const eligibility = of.get(instance);
    return eligibility === undefined ? [] : [{ ...change, eligibility }];
  };
}

/** The study's extra controls for one procedure, which lie outside the range. */
async function extraControls(
  source: Source,
  { controls }: Known,
  subject: Subject,
  archive: unknown,
): Chooses<Examined[]> {
  const changes: Change[] = [];
  for (const { base, head } of controls) {
    const change = await changeAt(source, head);
    if (!change.ok) return change;
    if (change.value.base !== base)
      return failed(
        "selection",
        `the control ${head} of ${subject.instance} is not compared with its first parent, ${change.value.base}`,
      );
    changes.push(change.value);
  }
  const examined = await examineChanges(source, changes, [subject], archive);
  return ok(
    examined
      .flatMap(seenBy(subject.instance))
      .filter(({ eligibility }) => eligibility.state !== "excluded"),
  );
}

const nothingKnown = (instance: string): Known => ({
  instance,
  incidents: [],
  clean: [],
  controls: [],
});

/** The cases of each of `subjects`, in the order they will run, and why every other change is none. */
export async function chooseCases(
  study: Study,
  subjects: readonly Subject[],
  archive: unknown,
): Chooses<Selection[]> {
  const source = sourceOf(study);
  const listed = await firstParentChanges(source, study.range);
  if (!listed.ok) return listed;
  const examined = await examineChanges(
    source,
    listed.value,
    subjects,
    archive,
  );
  let areasOf = (_head: string): string => "";
  const end = examined.at(-1);
  // Only an incident is compared by its areas, so nothing else needs the catalog.
  if (
    end !== undefined &&
    study.known.some(({ incidents }) => incidents.length > 0)
  ) {
    const areas = await areasAt(source, end, examined);
    if (!areas.ok) return areas;
    areasOf = areas.value;
  }
  const selections: Selection[] = [];
  for (const subject of subjects) {
    const { instance } = subject;
    const known =
      study.known.find((one) => one.instance === instance) ??
      nothingKnown(instance);
    const controls = await extraControls(source, known, subject, archive);
    if (!controls.ok) return controls;
    const { seed, sample, development, exclude } = study;
    const selected = selectCases({
      instance,
      seed,
      sample,
      changes: examined.flatMap(seenBy(instance)),
      development,
      known,
      exclude,
      controls: controls.value,
      areasOf,
    });
    if (!selected.ok) return selected;
    selections.push(selected.value);
  }
  return ok(selections);
}
