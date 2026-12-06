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
 * checked for the same prerequisites before they are filed alone.
 */
import { listed } from "../../../do-item/scripts/lib/tracker/facets/complete.ts";
import {
  areasOf,
  type ChangeAreaCatalog,
  loadCatalogFile,
} from "../../../drive-pr/scripts/lib/change-areas-catalog.ts";
import { changeAreasCatalogPath } from "../../../drive-pr/scripts/lib/overlay.ts";
import type {
  LabelCategory,
  LabelGroup,
  Taxonomy,
} from "../../../file-issue/scripts/lib/taxonomy.ts";
import {
  inCategory,
  missingRequired,
  SIZE_GROUP,
  labelPrerequisiteErrors,
} from "../../../file-issue/scripts/lib/validate.ts";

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
 * The labels an entry on `file` is filed with, or why a person files it:
 * `label`, then the one label the file's seed areas carry of each required
 * group `label` leaves unfilled, compared ignoring case and spelt as the
 * taxonomy spells it — or a flag the areas carry that lifts the group's
 * requirement, with what that flag requires beside it. With no taxonomy,
 * `label` alone; with none of its required groups unfilled, the same labels
 * once each of them meets its own prerequisites, and the catalog is not
 * read either way.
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
  if (missing.length === 0) return settledLabels(initial, taxonomy, type);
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
  const areaLabels = areas.flatMap((id) => {
    const area = source.catalog.get(id);
    return area === undefined ? [] : [...area.trackerLabels, ...area.flags];
  });
  const projection = {
    areaLabels,
    folded: new Set(areaLabels.map((l) => l.toLowerCase())),
    path,
    location: `${path} (${listed(areas)})`,
  };
  const labels = initial;
  const filled = fillFamilies(labels, taxonomy, type, projection);
  if (filled !== null) return filled;
  return settledLabels(labels, taxonomy, type);
}

/**
 * Fills, in `labels`, each required family the projection supplies a label
 * of — or a flag that lifts one's requirement — until none is left, or why
 * none of the families still missing is derivable. `labels` is filled in
 * place; `null` says every family is filled.
 */
function fillFamilies(
  labels: string[],
  taxonomy: Taxonomy,
  type: string | undefined,
  projection: AreaProjection,
): { why: string } | null {
  for (;;) {
    const remaining = lackedBy(labels, taxonomy, type);
    if (remaining.length === 0) return null;
    const present = new Set(type === undefined ? labels : [...labels, type]);
    const plans = remaining.map((id) =>
      deriveFamily(id, taxonomy, present, projection),
    );
    const candidates = plans.flatMap((plan) =>
      "labels" in plan ? [plan.labels] : [],
    );
    const fillable =
      candidates.find(
        (candidate) =>
          labelPrerequisiteErrors([...labels, ...candidate], taxonomy, type)
            .length === 0,
      ) ?? candidates[0];
    // Filling another family may supply a prerequisite or lift a requirement.
    if (fillable === undefined) {
      // No family's own label is derivable: a projected flag that lifts one
      // of their requirements is still a filing the areas supply.
      const lift = liftedBy(remaining, taxonomy, present, projection);
      if (lift !== undefined) {
        labels.push(
          ...carriedPrerequisites([lift], taxonomy, present, projection),
        );
        continue;
      }
      return {
        why: plans.flatMap((p) => ("why" in p ? [p.why] : [])).join("; "),
      };
    }
    labels.push(...fillable);
  }
}

/**
 * `labels` when each of them meets its own prerequisites, or why one does
 * not: the check an entry's own labels are held to before they are filed
 * alone, and a derived set after its families are filled.
 */
export function settledLabels(
  labels: string[],
  taxonomy: Taxonomy,
  type?: string,
): { labels: string[] } | { why: string } {
  const errors = labelPrerequisiteErrors(labels, taxonomy, type);
  return errors.length === 0 ? { labels } : { why: errors.join("; ") };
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
  return { labels: carriedPrerequisites(found, taxonomy, present, projection) };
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

/**
 * The labels to file beside what the filing already carries: `seeds`, then
 * what each of them requires that the areas carry — a flag's `requires` and
 * the labels of each of its `requires_category`, a category label's
 * `requires`, and an available alternative from `requires_one_of` — until a
 * pass adds none. The filing check reports any unmet prerequisites.
 */
function carriedPrerequisites(
  seeds: string[],
  taxonomy: Taxonomy,
  present: ReadonlySet<string>,
  projection: AreaProjection,
): string[] {
  const compatible = (labels: ReadonlySet<string>) =>
    taxonomy.groups.every(
      (group) => group.labels.filter((l) => labels.has(l)).length < 2,
    );
  const collect = (queue: string[], filed: string[]): string[] => {
    while (queue.length > 0) {
      const label = queue.shift();
      if (label === undefined) break;
      if (present.has(label) || filed.includes(label)) continue;
      if (!projection.folded.has(label.toLowerCase())) continue;
      filed.push(label);
      const { required, choices } = projectedPrerequisites(
        label,
        taxonomy,
        projection,
      );
      queue.push(...required);
      const available = new Set([...present, ...filed, ...queue]);
      if (choices.some((choice) => available.has(choice))) continue;
      const projected = choices.filter(
        (choice) =>
          !taxonomy.types.includes(choice) &&
          projection.folded.has(choice.toLowerCase()) &&
          compatible(new Set([...available, choice])),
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
      const candidate = collect([...queue, choice], [...filed]);
      first ??= candidate;
      const proposed = new Set([...present, ...candidate]);
      if (
        compatible(proposed) &&
        !labelPrerequisiteErrors([...proposed], taxonomy).length
      )
        return candidate;
    }
    return first ?? filed;
  };
  return collect([...seeds], []);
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
