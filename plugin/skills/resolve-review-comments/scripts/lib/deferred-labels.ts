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
 * taxonomy spells it. With no taxonomy, or none of its required groups
 * unfilled, `label` alone, and the catalog is not read.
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
  const missing = taxonomy === null ? [] : lackedBy(initial, taxonomy, type);
  if (taxonomy === null || missing.length === 0) return { labels: initial };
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
  for (;;) {
    const remaining = lackedBy(labels, taxonomy, type);
    if (remaining.length === 0) break;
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
    if (fillable === undefined)
      return {
        why: plans.flatMap((p) => ("why" in p ? [p.why] : [])).join("; "),
      };
    labels.push(...fillable);
  }
  const errors = labelPrerequisiteErrors(labels, taxonomy, type);
  return errors.length === 0 ? { labels } : { why: errors.join("; ") };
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
  return { labels: [...found, ...required] };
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
