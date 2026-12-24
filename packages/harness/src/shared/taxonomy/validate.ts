/**
 * Check one issue's labels against the repository's label taxonomy.
 *
 * Errors (the label set may not be written):
 *   - an empty label, or one with whitespace around its name (the tracker
 *     adapter resolves names exactly, so a set is checked as it is written);
 *   - a label the taxonomy does not define (not a type, group label, flag,
 *     closed category label, or slug of an open category);
 *   - an open category's label whose slug does not match its pattern;
 *   - no type, or more than one;
 *   - more than one label of a group, or none of a required group (unless
 *     the issue carries a flag the group's `not_required_on` lists);
 *   - none of a required category, with the same exemption;
 *   - a category's or flag's `requires` or `requires_one_of` unmet (a facet
 *     without its umbrella, a choice the set carries none of);
 *   - a flag's `requires_category` unmet (a flag without any of its facets);
 *   - more labels of a category than its `max`.
 * Warnings (the label set may be written):
 *   - no label of a `recommended` category;
 *   - a label of a `field_only` category: the taxonomy knows it, but its
 *     value is set on the tracker field after filing, so it is listed in
 *     `fieldOnly` and left out of `labels`, the set a filing writes.
 *
 * Given the issue's facets, the type, the size and the priority are checked
 * as the facets they are (plugin/skills/file-issue/README.md):
 * the type a taxonomy type, the size a label of the `size` group, the
 * priority 1 (urgent) to 4 (low), each required (no size on an issue the
 * size group's `not_required_on` exempts); a type or size label among the
 * labels is an error, since the tracker writes those facets themselves, and
 * a `requires` or `requires_one_of` naming the issue's type or size is met
 * by that facet.
 *
 * Given the issue's own tracker type, an issue whose type the repository
 * reads as an epic (`issue_tracker.labels.epic_types`) is checked as if it
 * carried the epic label: a `requires` naming that label is met, and a group
 * `not_required_on` it is not required.
 */
import {
  type EpicRecognition,
  isEpic,
} from "../../../../../plugin/shared/tracker-labels.ts";
import type {
  LabelCategory,
  LabelGroup,
  Taxonomy,
} from "../../../../../plugin/shared/taxonomy/taxonomy.ts";

/** The group the size facet's values come from. */
export const SIZE_GROUP = "size";

/** An issue's facets, where the label set is checked beside them. */
export interface IssueFacetInput {
  type?: string | null;
  /** 0 (none), then 1 (urgent) to 4 (low). */
  priority?: number;
  size?: string | null;
}

/** An issue's own tracker type, and the types that make an issue an epic. */
export interface IssueTypeInput {
  /** The tracker's issue type (`Epic`), `null` when it has none. */
  nativeType: string | null;
  epics: EpicRecognition;
}

/**
 * The family maps have no prototype, so a family whose id is an
 * `Object.prototype` name (`__proto__`, `constructor`) reads as absent until
 * one of its labels is added.
 */
export interface ParsedLabels {
  types: string[];
  /** Group id → its labels on the issue. */
  groups: Record<string, string[]>;
  /** Category id → its labels on the issue. */
  categories: Record<string, string[]>;
  flags: string[];
  unknown: string[];
}

export interface Validation {
  valid: boolean;
  /** The labels to write: the checked set without its `fieldOnly` labels. */
  labels: string[];
  /**
   * The labels of `field_only` categories: values set on the tracker field
   * after filing, never written as labels.
   */
  fieldOnly: string[];
  errors: string[];
  warnings: string[];
  parsed: ParsedLabels;
  /** What the issue lacks: `type`, `priority`, `size`, or a required group's id. */
  missing: string[];
}

/** The category whose prefix `label` begins with; prefixes never nest. */
function categoryOf(
  label: string,
  categories: LabelCategory[],
): LabelCategory | undefined {
  return categories.find((c) => label.startsWith(c.prefix));
}

/** A family's labels on the issue; none when the map has no entry for it. */
const of = (map: Record<string, string[]>, key: string) =>
  Object.hasOwn(map, key) ? (map[key] as string[]) : [];

const add = (map: Record<string, string[]>, key: string, label: string) => {
  map[key] = [...of(map, key), label];
};

/** Sort each label into its family; `errors` gets a bad open-category slug. */
function parse(labels: string[], taxonomy: Taxonomy, errors: string[]) {
  const parsed: ParsedLabels = {
    types: [],
    groups: Object.create(null),
    categories: Object.create(null),
    flags: [],
    unknown: [],
  };
  const flags = new Set(taxonomy.flags.map((f) => f.id));
  for (const label of labels) {
    const group = taxonomy.groups.find((g) => g.labels.includes(label));
    const category = categoryOf(label, taxonomy.categories);
    if (taxonomy.types.includes(label)) parsed.types.push(label);
    else if (group) add(parsed.groups, group.id, label);
    else if (flags.has(label)) parsed.flags.push(label);
    else if (category?.labels.includes(label))
      add(parsed.categories, category.id, label);
    else if (category?.open) {
      const slug = label.slice(category.prefix.length);
      if (slug && category.open.test(slug))
        add(parsed.categories, category.id, label);
      else
        errors.push(
          `'${label}' is not a valid '${category.prefix}' label: its slug must match ${category.open.source}`,
        );
    } else parsed.unknown.push(label);
  }
  return parsed;
}

/**
 * Whether the taxonomy defines `label`: a type, a group label, a flag, a
 * closed category label, or an open category's label whose slug matches.
 */
export function declaresLabel(taxonomy: Taxonomy, label: string): boolean {
  const errors: string[] = [];
  return (
    parse([label], taxonomy, errors).unknown.length === 0 && errors.length === 0
  );
}

/** The labels the issue lacks of `required`. */
const lacking = (present: Set<string>, required: string[]) =>
  required.filter((label) => !present.has(label));

const quoted = (labels: string[]) => labels.map((l) => `'${l}'`).join(", ");

/** Unknown labels, and the one-type rule. */
function typeErrors(parsed: ParsedLabels, taxonomy: Taxonomy): string[] {
  const errors: string[] = [];
  const { unknown, types } = parsed;
  if (unknown.length)
    errors.push(
      `unknown label${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")} (not in the taxonomy)`,
    );
  if (types.length === 0)
    errors.push(`no type label (one of: ${taxonomy.types.join(", ")})`);
  else if (types.length > 1)
    errors.push(`more than one type label: ${types.join(", ")} (pick one)`);
  return errors;
}

/** Whether an issue carrying `present` must carry a label (or value) of `family`, a group or a category. */
export function familyRequired(
  family: Pick<LabelGroup, "required" | "notRequiredOn">,
  present: ReadonlySet<string>,
): boolean {
  return family.required && !family.notRequiredOn.some((f) => present.has(f));
}

/** Whether `label` is one of `category`'s: listed, or matching its `open:` pattern. */
export function inCategory(label: string, category: LabelCategory): boolean {
  if (category.labels.includes(label)) return true;
  const slug = label.slice(category.prefix.length);
  return (
    category.open !== null &&
    label.startsWith(category.prefix) &&
    slug !== "" &&
    category.open.test(slug)
  );
}

/**
 * The required groups, other than `skipGroups`, and categories an issue
 * carrying `labels` has no label of. Whether a family is asked of the issue
 * (`not_required_on`) is read from `askedOf`, by default the same labels.
 */
export function missingRequired(
  labels: ReadonlyArray<string>,
  taxonomy: Taxonomy,
  skipGroups: ReadonlyArray<string> = [],
  askedOf: ReadonlyArray<string> = labels,
): string[] {
  const present = new Set(labels);
  const context = new Set(askedOf);
  const lacked = (
    family: LabelGroup | LabelCategory,
    carried: boolean,
  ): boolean => familyRequired(family, context) && !carried;
  return [
    ...taxonomy.groups.filter(
      (g) =>
        !skipGroups.includes(g.id) &&
        lacked(
          g,
          g.labels.some((l) => present.has(l)),
        ),
    ),
    ...taxonomy.categories.filter((c) =>
      lacked(
        c,
        labels.some((l) => inCategory(l, c)),
      ),
    ),
  ].map((f) => f.id);
}

function groupOverfill(group: LabelGroup, found: string[]): string[] {
  return found.length > 1
    ? [
        `more than one label of group '${group.id}': ${found.join(", ")} (pick one)`,
      ]
    : [];
}

function categoryOverfill(category: LabelCategory, found: string[]): string[] {
  return category.max !== null && found.length > category.max
    ? [
        `${found.length} labels of category '${category.id}', more than its max ${category.max}`,
      ]
    : [];
}

/** Overfilled groups and categories exceeding `max` in `labels`. */
export function labelLimitErrors(
  labels: string[],
  taxonomy: Taxonomy,
): string[] {
  const unique = [...new Set(labels.filter((l) => l.trim() === l && l))];
  const parsed = parse(unique, taxonomy, []);
  return [
    ...taxonomy.groups.flatMap((group) =>
      groupOverfill(group, of(parsed.groups, group.id)),
    ),
    ...taxonomy.categories.flatMap((category) =>
      categoryOverfill(category, of(parsed.categories, category.id)),
    ),
  ];
}

/** At most one label of each group, and one of each required group. */
function groupErrors(
  parsed: ParsedLabels,
  taxonomy: Taxonomy,
  present: ReadonlySet<string>,
  skip: ReadonlyArray<string>,
): string[] {
  return taxonomy.groups.flatMap((group) => {
    if (skip.includes(group.id)) return [];
    const found = of(parsed.groups, group.id);
    if (found.length > 1) return groupOverfill(group, found);
    if (found.length === 0 && familyRequired(group, present))
      return [
        `no label of required group '${group.id}' (one of: ${group.labels.join(", ")})`,
      ];
    return [];
  });
}

/**
 * A type or size checked as a facet: none of its labels among the labels,
 * its value one of `values`, and present where `required`.
 */
function listFacet(
  found: { errors: string[]; missing: string[] },
  facet: "type" | "size",
  value: string | null,
  rule: { labels: string[]; values: string[]; required: boolean },
): void {
  for (const l of rule.labels)
    found.errors.push(
      `'${l}' is a ${facet}: give it as the issue's ${facet} (${facet}: ${l}), not as a label`,
    );
  if (value === null) {
    if (!rule.required) return;
    found.missing.push(facet);
    found.errors.push(`no ${facet} (one of: ${rule.values.join(", ")})`);
  } else if (!rule.values.includes(value))
    found.errors.push(
      `'${value}' is not a ${facet} of the taxonomy (${rule.values.join(", ")})`,
    );
}

/**
 * The type, size and priority checked as facets: each a value of its
 * facet, given as the facet and never as a label, and present.
 */
function facetErrors(
  facets: IssueFacetInput,
  parsed: ParsedLabels,
  taxonomy: Taxonomy,
  present: ReadonlySet<string>,
  unavailable: readonly string[],
): { errors: string[]; missing: string[] } {
  const found = { errors: [] as string[], missing: [] as string[] };
  const group = taxonomy.groups.find((g) => g.id === SIZE_GROUP);
  listFacet(found, "type", facets.type ?? null, {
    labels: parsed.types,
    values: taxonomy.types,
    required: !unavailable.includes("type"),
  });
  if (group !== undefined)
    listFacet(found, "size", facets.size ?? null, {
      labels: of(parsed.groups, SIZE_GROUP),
      values: group.labels,
      required: familyRequired(group, present) && !unavailable.includes("size"),
    });
  const priority = facets.priority ?? 0;
  if (priority === 0 && !unavailable.includes("priority")) {
    found.missing.push("priority");
    found.errors.push(
      "no priority (1 urgent, 2 high, 3 medium or 4 low): an issue without one is unranked, not low",
    );
  } else if (
    priority !== 0 &&
    (!Number.isInteger(priority) || priority < 1 || priority > 4)
  )
    found.errors.push(`priority ${priority} is not 1 (urgent) to 4 (low)`);
  const { errors, missing } = found;
  return { errors, missing };
}

/**
 * The labels of the field-only categories, and a warning for each such
 * category present saying where its values go instead.
 */
function fieldOnlyLabels(parsed: ParsedLabels, categories: LabelCategory[]) {
  const present = categories
    .filter((c) => c.fieldOnly)
    .map((c) => ({ id: c.id, found: of(parsed.categories, c.id) }))
    .filter((c) => c.found.length);
  return {
    labels: present.flatMap((c) => c.found),
    warnings: present.map(({ id, found }) => {
      const many = found.length > 1;
      return `${quoted(found)} ${many ? "are values" : "is a value"} of field-only category '${id}': set ${many ? "them" : "it"} on the tracker field after filing, not as ${many ? "labels" : "a label"} (left out of the labels to write)`;
    }),
  };
}

/** An unmet choice is reported independently of any all-of prerequisites. */
function oneOfError(
  found: string[],
  choices: string[],
  present: ReadonlySet<string>,
): string[] {
  if (
    !found.length ||
    !choices.length ||
    choices.some((label) => present.has(label))
  )
    return [];
  const many = found.length > 1;
  return [
    `${quoted(found)} require${many ? "" : "s"} one of ${quoted(choices)} beside ${many ? "them" : "it"}`,
  ];
}

/** A category's `requires`, `required` and `max` (errors), and `recommended` (warnings). */
function categoryChecks(
  category: LabelCategory,
  found: string[],
  present: Set<string>,
) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const missing = found.length ? lacking(present, category.requires) : [];
  if (missing.length) {
    const many = found.length > 1;
    errors.push(
      `${found.join(", ")} require${many ? "" : "s"} ${quoted(missing)} beside ${many ? "them" : "it"} (category '${category.id}')`,
    );
  }
  errors.push(
    ...oneOfError(found, category.requiresOneOf, present).map(
      (error) => `${error} (category '${category.id}')`,
    ),
  );
  errors.push(...categoryOverfill(category, found));
  if (found.length === 0) {
    const absent = absentCategory(category, present);
    errors.push(...absent.errors);
    warnings.push(...absent.warnings);
  }
  return { errors, warnings };
}

/** A category the issue has no label of: an error where required, else a warning where recommended. */
function absentCategory(
  category: LabelCategory,
  present: ReadonlySet<string>,
): { errors: string[]; warnings: string[] } {
  const named = `'${category.id}' (labels beginning '${category.prefix}')`;
  if (familyRequired(category, present))
    return {
      errors: [`no label of required category ${named}`],
      warnings: [],
    };
  return {
    errors: [],
    warnings: category.recommended
      ? [`no label of category ${named}; consider adding one`]
      : [],
  };
}

/** Each present flag's `requires` and `requires_category`. */
function flagErrors(
  parsed: ParsedLabels,
  taxonomy: Taxonomy,
  present: Set<string>,
): string[] {
  return taxonomy.flags
    .filter((flag) => present.has(flag.id))
    .flatMap((flag) => {
      const missing = lacking(present, flag.requires);
      const errors = missing.length
        ? [`'${flag.id}' requires ${quoted(missing)} beside it`]
        : [];
      errors.push(...oneOfError([flag.id], flag.requiresOneOf, present));
      for (const id of flag.requiresCategory)
        if (!of(parsed.categories, id).length) {
          const prefix = taxonomy.categories.find((c) => c.id === id)?.prefix;
          errors.push(
            `'${flag.id}' requires at least one label of category '${id}' (${prefix}…) beside it`,
          );
        }
      return errors;
    });
}

/** The unmet prerequisites of labels already chosen for a filing. */
export function labelPrerequisiteErrors(
  labels: string[],
  taxonomy: Taxonomy,
  type?: string,
): string[] {
  const parsed = parse(labels, taxonomy, []);
  const present = new Set(labels);
  if (type !== undefined) present.add(type);
  return [
    ...taxonomy.categories.flatMap((category) => {
      const found = of(parsed.categories, category.id);
      return found.length === 0
        ? []
        : categoryChecks(category, found, present).errors;
    }),
    ...flagErrors(parsed, taxonomy, present),
  ];
}

/**
 * The labels the rules read as present: the issue's own, and the epic label
 * where its tracker type makes it an epic.
 */
function presentLabels(labels: string[], typed?: IssueTypeInput): Set<string> {
  const present = new Set(labels);
  if (
    typed &&
    isEpic({ labels: [], nativeType: typed.nativeType }, typed.epics)
  )
    present.add(typed.epics.epic);
  return present;
}

/**
 * Whether `labels` is a label set the taxonomy allows on one issue; given
 * `facets`, with the type, size and priority checked as facets; given
 * `typed`, with an epic issue type standing for the epic label.
 */
export function validateLabels(
  input: string[],
  taxonomy: Taxonomy,
  facets?: IssueFacetInput,
  typed?: IssueTypeInput,
  unavailable: readonly string[] = [],
): Validation {
  const errors: string[] = [];
  if (input.some((l) => !l.trim()))
    errors.push("an empty label (every label needs a name)");
  const padded = input.filter((l) => l.trim() && l.trim() !== l);
  if (padded.length)
    errors.push(
      `whitespace around ${quoted(padded)} (write the exact name: ${quoted(padded.map((l) => l.trim()))})`,
    );
  const labels = [...new Set(input.filter((l) => l.trim() === l && l))];
  const warnings: string[] = [];
  const parsed = parse(labels, taxonomy, errors);
  const present = presentLabels(labels, typed);
  // The type and size facets stand for their own labels — the tracker writes
  // each itself, so a label input may not carry one — meeting a prerequisite
  // that names it and lifting a group not required on that type whether or
  // not the tracker marks the issue as an epic.
  if (facets?.type) present.add(facets.type);
  if (facets?.size) present.add(facets.size);
  const missing: string[] = [];
  if (facets === undefined) {
    errors.push(...typeErrors(parsed, taxonomy));
    if (parsed.types.length === 0) missing.push("type");
  } else {
    if (parsed.unknown.length)
      errors.push(
        `unknown label${parsed.unknown.length > 1 ? "s" : ""}: ${parsed.unknown.join(", ")} (not in the taxonomy)`,
      );
    const checked = facetErrors(facets, parsed, taxonomy, present, unavailable);
    errors.push(...checked.errors);
    missing.push(...checked.missing);
  }
  const skip = facets === undefined ? [] : [SIZE_GROUP];
  errors.push(...groupErrors(parsed, taxonomy, present, skip));
  missing.push(...missingRequired([...present], taxonomy, skip));
  for (const category of taxonomy.categories) {
    const checks = categoryChecks(
      category,
      of(parsed.categories, category.id),
      present,
    );
    errors.push(...checks.errors);
    warnings.push(...checks.warnings);
  }
  errors.push(...flagErrors(parsed, taxonomy, present));
  const fieldOnly = fieldOnlyLabels(parsed, taxonomy.categories);
  warnings.push(...fieldOnly.warnings);
  return {
    valid: errors.length === 0,
    labels: labels.filter((l) => !fieldOnly.labels.includes(l)),
    fieldOnly: fieldOnly.labels,
    errors,
    warnings,
    parsed,
    missing,
  };
}
