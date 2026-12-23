/**
 * The labels a deferred finding is filed with: the `followup` role's label,
 * and a label of each other group the repository's label taxonomy requires
 * that can be derived with certainty. The filing check inside `createIssue`
 * (`do-item`'s `facets/complete.ts`) refuses an issue lacking one, so a group
 * left underived keeps the entry in the pull request's `## Deferred` section
 * for a person, naming the group.
 *
 * A group's label is derived the way `/jig:file-issue` derives labels: from
 * the tracker projection (`tracker.labels`) of the change-area catalog's seed
 * areas, the areas whose own globs match the file the finding is on, never
 * the areas they imply. Only a review thread is on a file; a summary finding
 * names none. A group is filled only when those areas carry exactly one of its
 * labels: none, or two that disagree, is no certainty, and nothing is guessed.
 * Labels are compared ignoring case, and the taxonomy's spelling is filed.
 * The size group is the size facet's, as the filing check reads it. A
 * required category is filled with each of its labels those areas carry,
 * since an issue may carry several.
 *
 * A required family those areas carry no label of is still filed when they
 * carry a flag its `not_required_on` lists: the flag is filed with the entry,
 * and the filing carries no label of the family. A label derived beside a
 * family's own — a category's or a flag's prerequisites — brings
 * the labels it requires that the areas carry, while one the areas do not
 * carry is reported, never guessed. The labels an entry already has are
 * checked for the same prerequisites before they are filed alone, and an
 * unmet choice of theirs is filled from the areas as a filed label's is,
 * while the search for a label combination is bounded and says so when it
 * stops before every one. No set is returned, and no family filled, with
 * two labels of one group: the conflict is reported as the filing check
 * reports it, never filed or left for a batch to fail on.
 */
import { listed } from "../../../shared/tracker/facets/complete.ts";
import {
  areasOf,
  type ChangeAreaCatalog,
  loadCatalogFile,
} from "../../../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import { changeAreasCatalogPath } from "../../../../../../plugin/shared/drive/overlay.ts";
import type {
  LabelCategory,
  LabelGroup,
  Taxonomy,
} from "../../../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  inCategory,
  labelLimitErrors,
  missingRequired,
  SIZE_GROUP,
  labelPrerequisiteErrors,
} from "../../../shared/taxonomy/validate.ts";

/** What a group's label is derived from: the catalog, or why there is none. */
export type CatalogSource =
  | { catalog: ChangeAreaCatalog }
  | { catalog: null; why: string };

/** The required groups and categories, the size group aside, an issue carrying only `label` has no label of. */
export function unfilledGroups(
  label: string,
  taxonomy: Taxonomy | null,
): string[] {
  return taxonomy === null
    ? []
    : missingRequired([label], taxonomy, [SIZE_GROUP]);
}

/** The file a finding is on, or why it is on none. */
export type FindingFile = { path: string } | { none: string };

/**
 * How much of the search for a label combination one derivation may spend.
 * The counter covers every queue step across all its alternatives, so an
 * unsatisfiable set of choices costs the bound, not a step per combination.
 */
interface SearchBudget {
  steps: number;
  exhausted: boolean;
}

/** The bound on a derivation's search for projected alternatives. */
const SEARCH_STEPS = 2000;

/** What a bounded search says when it stopped before every combination. */
const searchNote = () =>
  `the search for projected alternatives stopped at its bound of ${SEARCH_STEPS} steps, so a label combination beyond it was not tried`;

/**
 * Whether `labels` carry a `requires_one_of` no member meets: a choice the
 * finding's areas may still supply, so a caller reads the thread's file for
 * the projection. An unmet `requires` is not one: it is reported, never
 * resolved from the areas.
 */
export function unmetChoice(
  labels: string[],
  taxonomy: Taxonomy,
  type?: string,
): boolean {
  const present = new Set(type === undefined ? labels : [...labels, type]);
  const carries = (choices: string[]) =>
    choices.some((label) => present.has(label));
  return (
    taxonomy.flags.some(
      (flag) =>
        present.has(flag.id) &&
        flag.requiresOneOf.length > 0 &&
        !carries(flag.requiresOneOf),
    ) ||
    taxonomy.categories.some(
      (category) =>
        category.requiresOneOf.length > 0 &&
        labels.some((l) => inCategory(l, category)) &&
        !carries(category.requiresOneOf),
    )
  );
}

/** The seed areas' labels as a projection over the finding's `path`. */
function projectionOf(
  path: string,
  areas: string[],
  catalog: ChangeAreaCatalog,
): AreaProjection {
  const areaLabels = areas.flatMap((id) => {
    const area = catalog.get(id);
    return area === undefined ? [] : [...area.trackerLabels, ...area.flags];
  });
  return {
    areaLabels,
    folded: new Set(areaLabels.map((l) => l.toLowerCase())),
    path,
    location: `${path} (${listed(areas)})`,
  };
}

/**
 * The labels an entry on `file` is filed with, or why a person files it:
 * `label`, then the one label the file's seed areas carry of each required
 * group `label` leaves unfilled, compared ignoring case and spelt as the
 * taxonomy spells it — or a flag the areas carry that lifts the group's
 * requirement, with what that flag requires beside it. With no taxonomy,
 * `label` alone; with none of its required groups unfilled, the same labels
 * once each of them meets its own prerequisites — or, where one carries an
 * unmet choice, those labels with whatever alternative the areas supply —
 * and the catalog is not read when the labels settle as they stand.
 */
export function entryLabels(
  label: string,
  file: FindingFile,
  taxonomy: Taxonomy | null,
  catalog: () => CatalogSource,
  present: string[] = [],
  type?: string,
): { labels: string[] } | { why: string } {
  const initial = [...new Set([label, ...present])];
  if (taxonomy === null) return { labels: initial };
  const missing = lackedBy(initial, taxonomy, type);
  if (missing.length === 0)
    return choseFromAreas(initial, file, taxonomy, catalog, type);
  const lacks = `it lacks ${article(missing[0])} ${listed(missing)} label`;
  if ("none" in file)
    return {
      why: `${lacks}, which is derived only from the file a review thread is on: ${file.none}`,
    };
  const { path } = file;
  const source = catalog();
  if (source.catalog === null) return { why: `${lacks}: ${source.why}` };
  const areas = areasOf(path, source.catalog);
  if (areas.length === 0)
    return {
      why: `${lacks}: no area of the change-area catalog covers ${path}`,
    };
  const projection = projectionOf(path, areas, source.catalog);
  const labels = initial;
  const search: SearchBudget = { steps: 0, exhausted: false };
  const filled = fillFamilies(labels, taxonomy, type, projection, search);
  if (filled !== null) return filled;
  return settledWithBound(labels, taxonomy, type, search);
}

/**
 * The entry's own labels when no family is missing: as they stand when each
 * of them meets its prerequisites — the catalog is not read — or, where one
 * carries an unmet choice, with whatever alternative the areas supply. An
 * unmet `requires` is reported, never resolved from the areas; so is a
 * choice the areas carry none of.
 */
function choseFromAreas(
  initial: string[],
  file: FindingFile,
  taxonomy: Taxonomy,
  catalog: () => CatalogSource,
  type: string | undefined,
): { labels: string[] } | { why: string } {
  const settled = settledLabels(initial, taxonomy, type);
  if ("labels" in settled) return settled;
  if (!unmetChoice(initial, taxonomy, type)) return settled;
  if ("none" in file) return settled;
  const source = catalog();
  if (source.catalog === null) return settled;
  const areas = areasOf(file.path, source.catalog);
  if (areas.length === 0) return settled;
  const search: SearchBudget = { steps: 0, exhausted: false };
  const added = carriedPrerequisites(
    [],
    taxonomy,
    new Set(type === undefined ? initial : [...initial, type]),
    projectionOf(file.path, areas, source.catalog),
    search,
  );
  const resettle = settledLabels([...initial, ...added], taxonomy, type);
  if ("labels" in resettle) return resettle;
  return "why" in resettle && search.exhausted
    ? { why: `${settled.why}; ${searchNote()}` }
    : settled;
}

/**
 * `labels` settled, with the search's bound named when it stopped before
 * every combination of alternatives.
 */
function settledWithBound(
  labels: string[],
  taxonomy: Taxonomy,
  type: string | undefined,
  search: SearchBudget,
): { labels: string[] } | { why: string } {
  const settled = settledLabels(labels, taxonomy, type);
  return "why" in settled && search.exhausted
    ? { why: `${settled.why}; ${searchNote()}` }
    : settled;
}

/**
 * Fills, in `labels`, each required family the projection supplies a label
 * of — or a flag that lifts one's requirement — until none is left, or why
 * none of the families still missing is derivable, or the shared search
 * budget is spent and the still-missing family is reported beside the bound.
 * `labels` is filled in place; `null` says every family is filled.
 */
function fillFamilies(
  labels: string[],
  taxonomy: Taxonomy,
  type: string | undefined,
  projection: AreaProjection,
  search: SearchBudget,
): { why: string } | null {
  for (;;) {
    const remaining = lackedBy(labels, taxonomy, type);
    if (remaining.length === 0) return null;
    // The budget is shared with every family's derivation: once it is
    // spent, a family's derivation returns what it filed so far — nothing,
    // when its seed was never reached — and filing that repeats with the
    // same missing family forever instead of reporting the bound.
    if (search.exhausted)
      return { why: `${lackingOf(remaining[0])}; ${searchNote()}` };
    const pass = familyPass(
      labels,
      remaining,
      taxonomy,
      type,
      projection,
      search,
    );
    if ("why" in pass) return pass;
    labels.push(...pass.file);
  }
}

/**
 * What one pass over the still-missing families files beside `labels`: the
 * first candidate that settles, or a flag that lifts a missing family's
 * requirement when no family's own label is derivable. A pass that files
 * nothing says why — the search's bound when its budget is spent, the
 * families' own reasons when it is not.
 */
function familyPass(
  labels: string[],
  remaining: string[],
  taxonomy: Taxonomy,
  type: string | undefined,
  projection: AreaProjection,
  search: SearchBudget,
): { file: string[] } | { why: string } {
  const present = new Set(type === undefined ? labels : [...labels, type]);
  const plans = remaining.map((id) =>
    deriveFamily(id, taxonomy, present, projection, search),
  );
  const candidates = plans.flatMap((plan) =>
    "labels" in plan ? [plan.labels] : [],
  );
  const fillable =
    candidates.find((candidate) =>
      settlesBeside(labels, candidate, taxonomy, type),
    ) ?? candidates[0];
  // Filling another family may supply a prerequisite or lift a requirement.
  if (fillable === undefined) {
    // No family's own label is derivable: a projected flag that lifts one
    // of their requirements is still a filing the areas supply.
    const lift = liftedBy(remaining, taxonomy, present, projection);
    return lift === undefined
      ? { why: planWhys(plans) }
      : {
          file: carriedPrerequisites(
            [lift],
            taxonomy,
            present,
            projection,
            search,
          ),
        };
  }
  // A pass that files no label repeats with the same missing family and
  // the same plans; a derivation that filed nothing is that pass.
  return fillable.length === 0
    ? { why: unfiledWhy(remaining, plans, search) }
    : { file: fillable };
}

/** `it lacks <family> label`, the complaint an unfilled family opens with. */
const lackingOf = (id: string | undefined): string =>
  `it lacks ${article(id)} ${id} label`;

/** The reasons the derivations that produced no candidate give. */
const planWhys = (plans: ({ labels: string[] } | { why: string })[]): string =>
  plans.flatMap((p) => ("why" in p ? [p.why] : [])).join("; ");

/**
 * Why a pass that filed nothing stops: the search's bound when its budget
 * is spent, the families' own reasons — or the lacking itself — when it is
 * not.
 */
const unfiledWhy = (
  remaining: string[],
  plans: ({ labels: string[] } | { why: string })[],
  search: SearchBudget,
): string => {
  const lacking = lackingOf(remaining[0]);
  return search.exhausted
    ? `${lacking}; ${searchNote()}`
    : planWhys(plans) || lacking;
};

/**
 * Whether filing `candidate` beside `labels` leaves every group
 * single-valued and every prerequisite met: the same complete-set check the
 * settled labels are held to, applied before a candidate is chosen.
 */
function settlesBeside(
  labels: string[],
  candidate: string[],
  taxonomy: Taxonomy,
  type: string | undefined,
): boolean {
  const both = [...labels, ...candidate];
  return (
    groupConflictOf(both, taxonomy) === undefined &&
    labelPrerequisiteErrors(both, taxonomy, type).length === 0
  );
}

/**
 * `labels` when each of them meets its own prerequisites and no group
 * carries two of them, or why one does not: the check an entry's own labels
 * are held to before they are filed alone, and a derived set after its
 * families are filled. The group check is the filing check's own, so a
 * derived set that overfills a group is reported here — never returned for
 * a caller to file or create a batch with.
 */
export function settledLabels(
  labels: string[],
  taxonomy: Taxonomy,
  type?: string,
): { labels: string[] } | { why: string } {
  const conflict = groupConflictOf(labels, taxonomy);
  if (conflict !== undefined) return { why: conflict };
  const errors = labelPrerequisiteErrors(labels, taxonomy, type);
  return errors.length === 0 ? { labels } : { why: errors.join("; ") };
}

/** A group or category-max conflict among a batch's combined labels, if any. */
export function batchLabelConflict(
  labels: string[],
  taxonomy: Taxonomy,
): string | undefined {
  const conflict = labelLimitErrors(labels, taxonomy)[0];
  return conflict === undefined
    ? undefined
    : `Batch labels contradict the taxonomy: ${conflict}`;
}

/**
 * The group a set of labels overfills, or none, spelt as the filing check
 * spells it: every complete set this module returns is held to the same
 * single-valued groups an issue's labels are.
 */
function groupConflictOf(
  labels: string[],
  taxonomy: Taxonomy,
): string | undefined {
  for (const group of taxonomy.groups) {
    const found = group.labels.filter((l) =>
      labels.some((x) => x.toLowerCase() === l.toLowerCase()),
    );
    if (found.length > 1)
      return `more than one label of group '${group.id}': ${found.join(", ")} (pick one)`;
  }
  return undefined;
}

/**
 * A projected flag whose filing lifts one of `remaining`'s requirements:
 * the fallback for a family the areas carry no label of.
 */
function liftedBy(
  remaining: string[],
  taxonomy: Taxonomy,
  present: ReadonlySet<string>,
  projection: AreaProjection,
): string | undefined {
  const family = (id: string) =>
    taxonomy.groups.find((g) => g.id === id) ??
    taxonomy.categories.find((c) => c.id === id);
  return remaining
    .map((id) => exemptingFlag(family(id), taxonomy, projection))
    .find((flag) => flag !== undefined && !present.has(flag));
}

interface AreaProjection {
  areaLabels: string[];
  folded: ReadonlySet<string>;
  path: string;
  location: string;
}

function deriveFamily(
  id: string,
  taxonomy: Taxonomy,
  present: ReadonlySet<string>,
  projection: AreaProjection,
  search: SearchBudget,
): { labels: string[] } | { why: string } {
  const group = taxonomy.groups.find((g) => g.id === id);
  const category = taxonomy.categories.find((c) => c.id === id);
  const found = carried(
    group,
    category,
    projection.areaLabels,
    projection.folded,
  );
  const lacking = `it lacks ${article(id)} ${id} label`;
  if (found.length === 0)
    return {
      why: `${lacking}: no area covering ${projection.location} carries one`,
    };
  if (group && found.length > 1)
    return {
      why: `${lacking}: the areas covering ${projection.path} carry more than one (${listed(found)})`,
    };
  const required = (category?.requires ?? []).filter(
    (l) => !present.has(l) && !found.includes(l),
  );
  const unmet = required.find((l) => !projection.folded.has(l.toLowerCase()));
  if (unmet !== undefined)
    return {
      why: `${lacking}: it requires '${unmet}' beside it, which no area covering ${projection.location} carries`,
    };
  return {
    labels: carriedPrerequisites(found, taxonomy, present, projection, search),
  };
}

/**
 * The taxonomy-spelt flag of `family`'s `not_required_on` that the areas
 * carry: filing it lifts the family's requirement. A type listed there is
 * the entry's own facet, already beside the labels `lackedBy` reads.
 */
function exemptingFlag(
  family: { notRequiredOn: string[] } | undefined,
  taxonomy: Taxonomy,
  projection: AreaProjection,
): string | undefined {
  if (family === undefined) return undefined;
  for (const id of family.notRequiredOn) {
    const flag = taxonomy.flags.find((f) => f.id === id);
    if (flag !== undefined && projection.folded.has(flag.id.toLowerCase()))
      return flag.id;
  }
  return undefined;
}

/** Whether `labels` carry at most one label of every group. */
function singleValued(
  taxonomy: Taxonomy,
  labels: ReadonlySet<string>,
): boolean {
  return taxonomy.groups.every(
    (group) => group.labels.filter((l) => labels.has(l)).length < 2,
  );
}

/**
 * Files `label` with what it requires that the areas carry: dropped when the
 * filing already carries it or the areas do not, its `requires` and the
 * labels of its `requires_category` queued.
 */
function fileLabel(
  label: string,
  filed: string[],
  queue: string[],
  taxonomy: Taxonomy,
  projection: AreaProjection,
): void {
  if (filed.includes(label)) return;
  if (!projection.folded.has(label.toLowerCase())) return;
  filed.push(label);
  const { required } = projectedPrerequisites(label, taxonomy, projection);
  queue.push(...required);
}

/**
 * The alternatives of `label`'s unmet one-of that the areas carry and that
 * keep every group single-valued: none when a choice is already available —
 * a type among them met by the type facet the caller added to the present
 * labels — or the areas carry none.
 */
function projectedChoices(
  label: string,
  available: ReadonlySet<string>,
  taxonomy: Taxonomy,
  projection: AreaProjection,
): string[] {
  const { choices } = projectedPrerequisites(label, taxonomy, projection);
  if (choices.some((choice) => available.has(choice))) return [];
  return choices.filter(
    (choice) =>
      !taxonomy.types.includes(choice) &&
      projection.folded.has(choice.toLowerCase()) &&
      singleValued(taxonomy, new Set([...available, choice])),
  );
}

/**
 * The labels to file beside what the filing already carries: `seeds`, then
 * what each of them requires that the areas carry — a flag's `requires` and
 * the labels of each of its `requires_category`, a category label's
 * `requires`, and an available alternative from `requires_one_of` — until a
 * pass adds none. A label the filing already carries is filed no second
 * time, but an unmet choice of its own is filled from the areas as a filed
 * label's is; its `requires` stay reported rather than resolved. The filing
 * check reports any unmet prerequisites. The search over alternatives is
 * bounded: past `SEARCH_STEPS` it stops and the caller's report says so.
 */
function carriedPrerequisites(
  seeds: string[],
  taxonomy: Taxonomy,
  present: ReadonlySet<string>,
  projection: AreaProjection,
  search: SearchBudget,
): string[] {
  const collect = (queue: string[], filed: string[]): string[] => {
    while (queue.length > 0) {
      if (++search.steps > SEARCH_STEPS) {
        search.exhausted = true;
        return filed;
      }
      const label = queue.shift();
      if (label === undefined) break;
      // A label the filing already carries is not filed again; only an
      // unmet choice of its own is looked for in the areas.
      if (!present.has(label))
        fileLabel(label, filed, queue, taxonomy, projection);
      const projected = projectedChoices(
        label,
        new Set([...present, ...filed, ...queue]),
        taxonomy,
        projection,
      );
      if (projected.length < 2) {
        queue.push(...projected);
        continue;
      }
      return choosePrerequisites(projected, queue, filed);
    }
    return filed;
  };
  // Try a choice's full closure, retaining a diagnostic if none works.
  const choosePrerequisites = (
    choices: string[],
    queue: string[],
    filed: string[],
  ) => {
    let first: string[] | undefined;
    for (const choice of choices) {
      if (search.exhausted) break;
      const candidate = collect([...queue, choice], [...filed]);
      first ??= candidate;
      const proposed = new Set([...present, ...candidate]);
      if (
        singleValued(taxonomy, proposed) &&
        !labelPrerequisiteErrors([...proposed], taxonomy).length
      )
        return candidate;
    }
    return first ?? filed;
  };
  return collect([...seeds, ...present], []);
}

/** The applicable prerequisites and the required labels the areas supply. */
function projectedPrerequisites(
  label: string,
  taxonomy: Taxonomy,
  projection: AreaProjection,
): { required: string[]; choices: string[] } {
  const flag = taxonomy.flags.find((f) => f.id === label);
  const family = flag ?? taxonomy.categories.find((c) => inCategory(label, c));
  const required = (family?.requires ?? []).filter((l) =>
    projection.folded.has(l.toLowerCase()),
  );
  for (const id of flag?.requiresCategory ?? []) {
    const category = taxonomy.categories.find((c) => c.id === id);
    required.push(...projectedOf(category, projection.areaLabels));
  }
  return { required, choices: family?.requiresOneOf ?? [] };
}

/**
 * The required groups and categories, the size group aside, an issue carrying
 * `labels` has no label of; `type`, which is filed as a facet and not as a
 * label, can lift one by `not_required_on`.
 */
export function lackedBy(
  labels: string[],
  taxonomy: Taxonomy,
  type?: string,
): string[] {
  return missingRequired(
    labels,
    taxonomy,
    [SIZE_GROUP],
    type === undefined ? labels : [...labels, type],
  );
}

const article = (id: string | undefined): string =>
  /^[aeiou]/i.test(id ?? "") ? "an" : "a";

/** The labels of the group, or else of the category, that the areas carry. */
function carried(
  group: LabelGroup | undefined,
  category: LabelCategory | undefined,
  areaLabels: string[],
  projected: ReadonlySet<string>,
): string[] {
  return group
    ? group.labels.filter((l) => projected.has(l.toLowerCase()))
    : projectedOf(category, areaLabels);
}

/**
 * The labels of `category` that `areas` carry, spelt as the taxonomy lists
 * them; an open category's other labels take its prefix's spelling.
 */
function projectedOf(
  category: LabelCategory | undefined,
  areaLabels: string[],
): string[] {
  if (category === undefined) return [];
  const spelt = areaLabels
    .map(
      (l) =>
        category.labels.find((c) => c.toLowerCase() === l.toLowerCase()) ??
        respelt(l, category.prefix),
    )
    .filter((l) => inCategory(l, category));
  return [...new Set(spelt)];
}

/** `label` with `prefix` as the taxonomy spells it, where it begins with it. */
const respelt = (label: string, prefix: string): string =>
  label.toLowerCase().startsWith(prefix.toLowerCase())
    ? prefix + label.slice(prefix.length)
    : label;

/** The consumer's change-area catalog (`drive.change_areas_catalog`), or why none is read. */
export function configuredCatalog(): CatalogSource {
  let path: string | undefined;
  try {
    path = changeAreasCatalogPath();
  } catch (err) {
    return { catalog: null, why: message(err) };
  }
  if (path === undefined)
    return {
      catalog: null,
      why: "the repository sets no change-area catalog (drive.change_areas_catalog)",
    };
  try {
    return { catalog: loadCatalogFile(path) };
  } catch (err) {
    return {
      catalog: null,
      why: `the change-area catalog cannot be used; repair it, then run again: ${message(err)}`,
    };
  }
}

const message = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);
