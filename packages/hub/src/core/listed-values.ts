// Scope: the values that a repository's own configuration lists for the type,
// size, areas and priority of its issues. A label or a native type is free
// text, so a record that outlives it keeps a value only if it stands here, and
// then in the configuration's spelling.

const LISTED_FIELDS = ["type", "size", "area", "priority"] as const;
export type ListedField = (typeof LISTED_FIELDS)[number];
/** Of each field, the listed values by their folded text. */
export type ListedValues = Readonly<
  Record<ListedField, ReadonlyMap<string, string>>
>;

const PRIORITY_VALUES = ["urgent", "high", "medium", "low"] as const;

const fold = (value: string) => value.trim().toLowerCase();

const PREFIXED = /^(type|size|area|priority)(?::{1,2}|\/)\s*(\S.*)$/is;

/** The field and the value that a label such as `size:m` or `area/hub` states. */
export function labelledValue(
  label: string,
): { readonly field: ListedField; readonly value: string } | undefined {
  const [, name = "", value] = PREFIXED.exec(label.trim()) ?? [];
  const field = LISTED_FIELDS.find((each) => each === name.toLowerCase());
  return field && value ? { field, value } : undefined;
}

/** The listed spelling of a value, or undefined when it isn't listed. */
export const listedValue = (
  listed: ListedValues,
  field: ListedField,
  value: string,
) => listed[field].get(fold(value));

type Section = Readonly<Record<string, unknown>>;

const section = (value: unknown): Section =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Section)
    : {};

/** The names in a value: itself, a list, or the lists of a map. */
function names(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "number") return [String(value)];
  return Array.isArray(value) ? value.flatMap(names) : [];
}

/** The keys of a map, and every name that it gives them. */
const entries = (value: unknown) =>
  Object.entries(section(value)).flatMap(([key, given]) => [
    key,
    ...names(given),
  ]);

/** What `.config/jig.yaml` lists. A part of it that says something else lists
 * nothing: nobody is refused over it here. */
export function listedValuesOf(config: unknown): ListedValues {
  const { issue_tracker, review, work_batch, do_item } = section(config);
  const tracker = section(issue_tracker);
  const labels = section(tracker.labels);
  const taxonomy = section(section(review).taxonomy);
  const facets = section(tracker.facets);
  const facet = (name: string) => {
    const entry = section(facets[name]);
    return [...entries(entry.values), ...entries(entry.labels)];
  };
  const github = section(tracker.github);
  const jira = section(tracker.jira);
  const priorities = [
    facets.priority,
    github.priority_labels,
    jira.priorities,
  ].some((given) => Object.keys(section(given)).length > 0);
  const found: Record<ListedField, readonly string[]> = {
    type: [
      ...entries(tracker.types),
      ...names(taxonomy.types),
      ...facet("type"),
      ...names(labels.bug),
      ...names(labels.epic_types),
    ],
    size: [
      ...names(work_batch && section(work_batch).sizes),
      ...names(taxonomy.sizes),
      ...facet("size"),
      ...names(labels.batch_sizes),
    ],
    // These labels name the area that an issue belongs to.
    area: Object.keys(
      section(section(section(do_item).agents).codearea_areas),
    ).filter((label) => labelledValue(label)?.field === "area"),
    // A priority that such a map leaves out keeps its own name.
    priority: priorities
      ? [
          ...PRIORITY_VALUES,
          ...facet("priority"),
          ...entries(github.priority_labels),
          ...entries(jira.priorities),
        ]
      : [],
  };
  const byText = (field: ListedField) => {
    const listed = new Map<string, string>();
    for (const name of found[field]) {
      const stated = labelledValue(name);
      const value = (stated?.field === field ? stated.value : name).trim();
      if (value && !listed.has(fold(value))) listed.set(fold(value), value);
    }
    return listed;
  };
  return {
    type: byText("type"),
    size: byText("size"),
    area: byText("area"),
    priority: byText("priority"),
  };
}
