/**
 * Whether the tracker labels a repository configures exist in its label
 * taxonomy (M9's `label-taxonomy.yaml`), and whether the configuration's
 * copies of the taxonomy's key sets still equal it.
 *
 * The taxonomy is the file `issue_tracker.taxonomy` names, the one the
 * `file-issue` skill validates labels against. Without that field it is
 * found: a tracked `label-taxonomy.yaml` (or `.yml`) outside examples and
 * vendored code. A repository without one has nothing to check here; the
 * criteria score the absent practice, and the schema's path check reports a
 * configured file that does not exist.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, posix } from "node:path";
import { isMapping } from "../../../../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import {
  facetsOf,
  parseTrackerConfig,
  type TrackerConfig,
} from "../../../../../../plugin/shared/tracker/config.ts";
import {
  type FacetEntries,
  type Facets,
  usable,
} from "../../../../../../plugin/shared/tracker/facets/config.ts";
import {
  FACETS,
  type Facet,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { fold } from "../../../../../../plugin/shared/tracker/facets/values.ts";
import { load } from "../../../../../../plugin/shared/yaml.ts";
import {
  taxonomyAt,
  taxonomySetting,
} from "../../../../../../plugin/shared/taxonomy/config.ts";
import {
  compileOpenPattern,
  lintTaxonomyFile,
} from "../../../../../../plugin/shared/taxonomy/taxonomy.ts";
import { declaresLabel } from "../../../shared/taxonomy/validate.ts";
import { probedFiles } from "./criteria.ts";
import { at, type Finding } from "./schema.ts";

const TAXONOMY_NAMES = new Set(["label-taxonomy.yaml", "label-taxonomy.yml"]);

/**
 * Label roles naming one label, and roles naming a list of them; the labels
 * `issue_tracker.types` lists for each work type are checked as a list role's
 * are. A role's older field under `review.taxonomy` declares it too. The
 * routing raise lists are checked apart, as do-item's pickup checks them
 * (`raiseFindings`).
 * Size labels (`batch_sizes`) are checked only against a taxonomy that
 * declares groups, where a size group can hold them, and `pattern_prefix`
 * never, because it is a prefix, not a label.
 */
const SINGLE_ROLES = ["epic", "hitl", "manual_ops", "followup"];
const LIST_ROLES = ["bug", "extractable_tails"];
const LEGACY_FIELDS: Record<string, string> = {
  epic: "review.taxonomy.epic_label",
  followup: "review.taxonomy.provenance_label",
};

interface Taxonomy {
  types: Set<string>;
  flags: Set<string>;
  /** Every group label and closed category label, by full name. */
  labels: Set<string>;
  /** The group labels alone: the only labels a size can be. */
  groupLabels: Set<string>;
  /** Each declared group id to its own label ids. */
  groups: Map<string, Set<string>>;
  /** The categories, each with its id, prefix, open pattern (`null` = closed), and whether it is field-only. */
  categories: {
    id: string;
    prefix: string;
    open: RegExp | null;
    fieldOnly: boolean;
  }[];
  hasGroups: boolean;
}

/** The taxonomy cannot establish the vocabulary: why, for the finding. */
function unreadable(reason: string): never {
  throw new Error(reason);
}

/**
 * The ids of a section's entries: a list of mappings, each with an `id`. A
 * section of any other shape cannot establish the vocabulary, so it throws
 * rather than reading as empty; `types` must also be non-empty.
 *
 * An id is read exactly as the label-taxonomy lint reads it (`taxonomyEntry`
 * in `plugin/shared/taxonomy/taxonomy.ts`): a string, trimmed, and not empty.
 * A YAML number
 * or boolean (`id: 1`, `id: true`) is not a name, so the lint rejects the file
 * and this check leaves it unchecked rather than accepting it.
 */
function ids(section: unknown, name: string, required = false) {
  if (!required && (section === undefined || section === null))
    return new Set<string>();
  if (!Array.isArray(section) || (required && !section.length))
    unreadable(`'${name}' is not a non-empty list`);
  return new Set(
    section.map((entry) => {
      const id = isMapping(entry) ? entry.id : undefined;
      const text = typeof id === "string" ? id.trim() : "";
      if (!text) unreadable(`a '${name}' entry has no single id`);
      return text;
    }),
  );
}

/** The entries of an optional section of families (`groups`, `categories`). */
function families(parsed: Record<string, unknown>, name: string) {
  const section = parsed[name];
  if (section === undefined || section === null) return [];
  if (!Array.isArray(section) || !section.every(isMapping))
    unreadable(`'${name}' is not a list of mappings`);
  return section;
}

/**
 * A category's `open:` pattern, compiled as the label validator compiles it
 * (against the whole slug); `null` for a closed category.
 */
function openPattern(value: unknown, prefix: string): RegExp | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim())
    unreadable(`category '${prefix}' has an 'open:' that is not a pattern`);
  try {
    return compileOpenPattern(value);
  } catch {
    return unreadable(
      `category '${prefix}' has an 'open:' that does not compile`,
    );
  }
}

function parseGroups(groups: Record<string, unknown>[]) {
  const groupLabels = new Set<string>();
  const groupedLabels = new Map<string, Set<string>>();
  for (const group of groups) {
    const groupId = typeof group.id === "string" ? group.id.trim() : "";
    if (groupId && groupedLabels.has(groupId))
      unreadable(`duplicate group id '${groupId}'`);
    const members = groupId ? new Set<string>() : null;
    if (members) groupedLabels.set(groupId, members);
    for (const id of ids(group.labels, "groups.labels")) {
      groupLabels.add(id);
      members?.add(id);
    }
  }
  return { groupLabels, groups: groupedLabels };
}

function parseTaxonomy(root: string, path: string): Taxonomy {
  const parsed: unknown = load(readFileSync(taxonomyAt(root, path), "utf8"));
  if (!isMapping(parsed)) unreadable("it is not a mapping");
  const groups = families(parsed, "groups");
  const categories = families(parsed, "categories");
  const { groupLabels, groups: groupedLabels } = parseGroups(groups);
  const labels = new Set<string>(groupLabels);
  const prefixed: Taxonomy["categories"] = [];
  for (const category of categories) {
    const prefix = typeof category.prefix === "string" ? category.prefix : "";
    if (!prefix) unreadable("a category has no prefix");
    const id =
      typeof category.id === "string" && category.id.trim() !== ""
        ? category.id.trim()
        : prefix;
    prefixed.push({
      id,
      prefix,
      open: openPattern(category.open, prefix),
      fieldOnly: category.field_only === true,
    });
    for (const id of ids(category.labels, "categories.labels"))
      labels.add(`${prefix}${id}`);
  }
  return {
    types: ids(parsed.types, "types", true),
    flags: ids(parsed.flags, "flags"),
    labels,
    groupLabels,
    groups: groupedLabels,
    categories: prefixed,
    hasGroups: groups.length > 0,
  };
}

const known = (label: string, taxonomy: Taxonomy) =>
  taxonomy.types.has(label) ||
  taxonomy.flags.has(label) ||
  taxonomy.labels.has(label);

/**
 * Whether `taxonomy` declares `label`, by the filing validator's rule
 * (`declaresLabel`): a type, flag, group label, closed category label, or an
 * open category's label whose non-empty slug matches its pattern.
 */
function declared(label: string, taxonomy: Taxonomy): boolean {
  if (known(label, taxonomy)) return true;
  const category = taxonomy.categories.find((c) => label.startsWith(c.prefix));
  if (!category) return false;
  const slug = label.slice(category.prefix.length);
  return slug !== "" && (category.open?.test(slug) ?? false);
}

/** String values from a single string or string list; other shapes yield none. */
function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/** Whether `label` is `<flag>:<facet>` for a declared flag (non-empty facet, no surrounding whitespace or second colon). */
function isFlagFacet(label: string, flags: ReadonlySet<string>): boolean {
  for (const flag of flags) {
    if (!label.startsWith(`${flag}:`)) continue;
    const facet = label.slice(flag.length + 1);
    if (facet !== "" && facet.trim() === facet && !facet.includes(":"))
      return true;
  }
  return false;
}

/** Whether `label` is `<group>:<member>` for a declared group and one of its labels. */
function isGroupPrefixed(
  label: string,
  groups: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  for (const [id, members] of groups) {
    if (label.startsWith(`${id}:`) && members.has(label.slice(id.length + 1)))
      return true;
  }
  return false;
}

function addMappedTypeLabels(
  labels: Record<string, unknown>,
  types: ReadonlySet<string>,
  out: Set<string>,
): void {
  const foldedTypes = new Set([...types].map(fold));
  for (const [key, value] of Object.entries(labels)) {
    if (!foldedTypes.has(fold(key))) continue;
    for (const label of stringValues(value))
      if (label !== "" && label.trim() === label) out.add(label);
  }
}

/** Extra type labels declared by a `store: label` entry in `issue_tracker.facets.type`. */
function typeFacetLabels(
  config: Record<string, unknown>,
  taxonomy: Taxonomy,
): Set<string> {
  const entry = at(config, "issue_tracker.facets.type");
  if (!isMapping(entry) || entry.store !== "label") return new Set();
  const out = new Set<string>();
  if (typeof entry.prefix === "string" && entry.prefix.trim() !== "")
    for (const type of taxonomy.types) out.add(`${entry.prefix}${type}`);
  if (isMapping(entry.labels))
    addMappedTypeLabels(entry.labels, taxonomy.types, out);
  return out;
}

/**
 * A label passes when the taxonomy defines it (a type, flag, group label or
 * closed category label), or when it is a qualified form of a defined label:
 * a facet `<flag>:<facet>` of a defined flag (with a non-empty facet, no
 * surrounding whitespace and no second colon), `type:<type>` for a defined
 * type, `<group>:<label>` for a label of that declared group, or a type label
 * explicitly declared by `issue_tracker.facets.type` (`store: label`).
 * Comparisons are case-sensitive, matching `declared`, `batch_sizes`, and
 * `validateLabels` so spelling drift is surfaced even where a consumer folds
 * case. A label carrying a category's prefix is that category's alone: it
 * passes only as one of its closed labels or, for an open category, as a slug
 * its pattern matches.
 */
function defined(
  label: string,
  taxonomy: Taxonomy,
  typeLabels: ReadonlySet<string>,
): boolean {
  if (declared(label, taxonomy)) return true;
  if (taxonomy.categories.some((c) => label.startsWith(c.prefix))) return false;
  if (typeLabels.has(label)) return true;
  if (label.startsWith("type:") && taxonomy.types.has(label.slice(5)))
    return true;
  return (
    isFlagFacet(label, taxonomy.flags) ||
    isGroupPrefixed(label, taxonomy.groups)
  );
}

/** The labels the repository's own file names in one field; defaults are not the repository's choice. */
function configuredLabels(config: Record<string, unknown>, field: string) {
  return stringValues(at(config, field));
}

/** Every configuration field naming a role's labels. */
const roleFields = (role: string) =>
  [`issue_tracker.labels.${role}`, LEGACY_FIELDS[role]].filter(
    (f): f is string => f !== undefined,
  );

/**
 * The routing raise lists the repository's file declares; `flags: catalog`
 * names the catalog's flags, not a label, so it has nothing to check here.
 */
function raiseFields(config: Record<string, unknown>): string[] {
  return ["routing.raise.flags", "routing.raise.sizes"].filter((field) =>
    Array.isArray(at(config, field)),
  );
}

/** The label lint's reading of `file`, or why the file could not be read. */
function lintedTaxonomy(
  file: string,
): ReturnType<typeof lintTaxonomyFile> | string {
  try {
    return lintTaxonomyFile(file);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * The raise labels do-item's pickup refuses. The pickup reads the taxonomy
 * at `issue_tracker.taxonomy`, or `label-taxonomy.yaml` at the root, never a
 * discovered one, so the check reads that file too: a taxonomy found
 * elsewhere does not bind the pickup, and a second one found beside it does
 * not stop the pickup checking. It checks the labels against the taxonomy
 * the label lint accepts, with the label validator's own rule
 * (`declaresLabel`), which is narrower than `defined` above. A taxonomy its
 * lint refuses leaves the pickup nothing to check against, and so the audit
 * reports the lists unchecked rather than judging them by another rule. A
 * malformed `issue_tracker.taxonomy` is the schema check's to report, and
 * one that cannot be read at all, which the pickup refuses, is reported
 * here rather than ending the report.
 */
function raiseFindings(
  config: Record<string, unknown>,
  root: string,
): Finding[] {
  const fields = raiseFields(config);
  if (!fields.length) return [];
  const setting = at(config, "issue_tracker.taxonomy");
  if (
    setting !== undefined &&
    setting !== null &&
    (typeof setting !== "string" || setting.trim() === "")
  )
    return [];
  const path = taxonomySetting(config);
  const file = taxonomyAt(root, path);
  if (!existsSync(file)) return [];
  const linted = lintedTaxonomy(file);
  if (typeof linted === "string")
    return [
      {
        id: "unchecked:routing.raise",
        severity: "warning",
        message: `${path} could not be read (${linted}), so ${fields.join(" and ")} are unchecked and do-item refuses to pick up work`,
      },
    ];
  const taxonomy = linted.taxonomy;
  if (taxonomy === null)
    return [
      {
        id: "unchecked:routing.raise",
        severity: "info",
        message: `${path} does not pass the label lint, so ${fields.join(" and ")} are unchecked, as do-item leaves them`,
      },
    ];
  return fields.flatMap((field) => {
    const unknown = configuredLabels(config, field).filter(
      (label) => !declaresLabel(taxonomy, label),
    );
    return unknown.length
      ? [
          {
            id: `taxonomy:${field}`,
            severity: "warning" as const,
            message: `${field} names ${unknown.join(", ")}, which ${path} does not declare, so do-item refuses to pick up work`,
          },
        ]
      : [];
  });
}

/** Every `issue_tracker.types.<type>` field the repository's file sets. */
function typeFields(config: Record<string, unknown>): string[] {
  const types = at(config, "issue_tracker.types");
  return isMapping(types)
    ? Object.keys(types).map((type) => `issue_tracker.types.${type}`)
    : [];
}

function labelFindings(
  config: Record<string, unknown>,
  taxonomy: Taxonomy,
  path: string,
): Finding[] {
  const finding = (field: string, unknown: string[], what: string) =>
    unknown.length
      ? [
          {
            id: `taxonomy:${field}`,
            severity: "warning" as const,
            message: `${field} names ${unknown.join(", ")}, which ${path} does not define as ${what}`,
          },
        ]
      : [];
  const typeLabels = typeFacetLabels(config, taxonomy);
  const roleChecks = [
    ...[...SINGLE_ROLES, ...LIST_ROLES].flatMap(roleFields),
    ...typeFields(config),
  ].flatMap((field) =>
    finding(
      field,
      configuredLabels(config, field).filter(
        (label) => !defined(label, taxonomy, typeLabels),
      ),
      "a label",
    ),
  );
  if (!taxonomy.hasGroups) return roleChecks;
  const sizes = roleFields("batch_sizes").flatMap((field) =>
    finding(
      field,
      configuredLabels(config, field).filter(
        (label) => !taxonomy.groupLabels.has(label),
      ),
      "a group label",
    ),
  );
  return [...roleChecks, ...sizes];
}

/**
 * A copy of a key set kept outside its source drifts silently, so the copy
 * must equal the source exactly: a subset check would miss a type added to
 * the taxonomy alone.
 */
function typeCopyFindings(
  config: Record<string, unknown>,
  taxonomy: Taxonomy,
  path: string,
): Finding[] {
  const copy = at(config, "review.taxonomy.types");
  if (!Array.isArray(copy)) return [];
  const configured = new Set(copy.filter((t) => typeof t === "string"));
  const onlyConfig = [...configured].filter((t) => !taxonomy.types.has(t));
  const onlyTaxonomy = [...taxonomy.types].filter((t) => !configured.has(t));
  if (!onlyConfig.length && !onlyTaxonomy.length) return [];
  const sides = [
    onlyConfig.length ? `not in ${path}: ${onlyConfig.join(", ")}` : "",
    onlyTaxonomy.length
      ? `missing from the configuration: ${onlyTaxonomy.join(", ")}`
      : "",
  ].filter(Boolean);
  return [
    {
      id: "taxonomy:review.taxonomy.types",
      severity: "warning",
      message: `review.taxonomy.types differs from the types in ${path} (${sides.join("; ")})`,
    },
  ];
}

/** The taxonomy with every label folded, to compare as the rule matchers compare labels. */
function foldedTaxonomy(taxonomy: Taxonomy): Taxonomy {
  const folded = (labels: Set<string>) => new Set([...labels].map(fold));
  return {
    ...taxonomy,
    types: folded(taxonomy.types),
    flags: folded(taxonomy.flags),
    labels: folded(taxonomy.labels),
    groupLabels: folded(taxonomy.groupLabels),
    categories: taxonomy.categories.map((c) => ({
      ...c,
      prefix: c.prefix.toLowerCase(),
      open: c.open && new RegExp(c.open.source, "i"),
    })),
  };
}

/**
 * The labels `do_item.agents.labels` routes to agents, against the taxonomy.
 *
 * A key may be any tracker label, so it passes when the taxonomy declares it
 * anywhere. The reverse is asked only of a repository that routes by the
 * taxonomy's agent family (the category whose prefix is `agent:`, else the
 * one whose id is `agent`), which a key carrying the family's prefix shows:
 * each closed label of the family must then be routed, here or to an area by
 * `do_item.agents.codearea_areas`. Labels compare as routing compares them,
 * ignoring case and surrounding white space.
 *
 * `do_item.agents.catalog` is not checked: its keys are the change-area
 * catalog's `agent` values, not labels. A field of the wrong shape is the
 * schema check's to report.
 */
function agentLabelFindings(
  config: Record<string, unknown>,
  taxonomy: Taxonomy,
  path: string,
): Finding[] {
  const keys = (field: string) => {
    const value = at(config, field);
    return isMapping(value) ? Object.keys(value) : [];
  };
  const configured = keys("do_item.agents.labels");
  const vocabulary = foldedTaxonomy(taxonomy);
  const undeclared = configured.filter(
    (label) =>
      !declared(label.trim(), taxonomy) && !declared(fold(label), vocabulary),
  );
  const family =
    taxonomy.categories.find((c) => fold(c.prefix) === "agent:") ??
    taxonomy.categories.find((c) => fold(c.id) === "agent");
  const routesByFamily =
    family !== undefined &&
    configured.some((label) => fold(label).startsWith(fold(family.prefix)));
  const routed = new Set(
    [...configured, ...keys("do_item.agents.codearea_areas")].map(fold),
  );
  const unrouted = routesByFamily
    ? [...taxonomy.labels].filter(
        (label) =>
          !taxonomy.groupLabels.has(label) &&
          label.startsWith(family.prefix) &&
          !routed.has(fold(label)),
      )
    : [];
  if (!undeclared.length && !unrouted.length) return [];
  const sides = [
    undeclared.length ? `not in ${path}: ${undeclared.join(", ")}` : "",
    unrouted.length
      ? `agent labels missing from do_item.agents.labels: ${unrouted.join(", ")}`
      : "",
  ].filter(Boolean);
  return [
    {
      id: "taxonomy:do_item.agents.labels",
      severity: "warning",
      message: `do_item.agents.labels differs from the labels in ${path} (${sides.join("; ")})`,
    },
  ];
}

/** Exact field-store match for a configured Jira `field_labels` key (no case-folding). */
function exactFieldStoreFacet(
  fieldName: string,
  entries: FacetEntries,
  facets: Facets | null,
): Facet | null {
  for (const f of FACETS) {
    if (facets !== null) {
      const slot = facets[f];
      if (usable(slot) && slot.store === "field" && slot.field === fieldName)
        return f;
    } else if (entries[f]?.store === "field" && entries[f]?.field === fieldName)
      return f;
  }
  return null;
}

/**
 * Whether a configured Jira `field_labels` key provably keeps an issue facet
 * offline. Only exact key matches and exact native system field ids (`priority`,
 * `issuetype`) are decided offline; case-only or display-name matches wait for
 * live verification because `fieldsNamed` gives precedence only to exact ids.
 */
function offlineFacetOfJiraField(
  fieldName: string,
  entries: FacetEntries,
  facets: Facets | null,
): Facet | null {
  const stored = exactFieldStoreFacet(fieldName, entries, facets);
  if (stored !== null) return stored;
  const prioStore =
    facets?.priority.store ?? entries.priority?.store ?? "native";
  if (fieldName === "priority" && prioStore === "native") return "priority";
  const typeSlot =
    facets !== null && usable(facets.type) ? facets.type : undefined;
  const typeStore = typeSlot?.store ?? entries.type?.store ?? "label";
  if (fieldName === "issuetype" && typeStore === "native") return "type";
  return null;
}

/**
 * Offline findings for `field_only: true` taxonomy categories: every one must
 * have a non-facet tracker field mapped to its prefix, or `validate-labels
 * --check-tracker` refuses every filing.
 */
function fieldOnlyFindings(
  config: Record<string, unknown>,
  taxonomy: Taxonomy,
  root: string,
  file: string,
  path: string,
): Finding[] {
  const fieldOnly = taxonomy.categories.filter((c) => c.fieldOnly);
  if (fieldOnly.length === 0) return [];
  let tracker: TrackerConfig;
  try {
    tracker = parseTrackerConfig(config);
  } catch (err) {
    swallow(
      err,
      "tracker configuration errors are reported by skillValidation",
    );
    return [];
  }
  if (tracker.adapter !== "jira")
    return fieldOnly.map((c) => ({
      id: `taxonomy:field_only:${c.id}`,
      severity: "warning",
      message: `category '${c.id}' in ${path} is 'field_only: true', but the ${tracker.adapter} adapter has no tracker field read as labels behind '${c.prefix}', so validate-labels --check-tracker refuses filings; drop 'field_only'`,
    }));
  let facets: Facets | null = null;
  try {
    facets = facetsOf({ ...tracker, taxonomy: file }, root);
  } catch (err) {
    swallow(err, "facet configuration errors are reported by skillValidation");
  }
  const byPrefix = new Map<string, string>();
  for (const [name, prefix] of Object.entries(tracker.jira.fieldLabels))
    byPrefix.set(prefix, name);
  return fieldOnly.flatMap((c): Finding[] => {
    const fieldName = byPrefix.get(c.prefix);
    if (fieldName === undefined)
      return [
        {
          id: `taxonomy:field_only:${c.id}`,
          severity: "warning",
          message: `category '${c.id}' in ${path} is 'field_only: true', but issue_tracker.jira.field_labels maps no field to the prefix '${c.prefix}', so validate-labels --check-tracker refuses filings; map a non-facet field to '${c.prefix}' or drop 'field_only'`,
        },
      ];
    const facet = offlineFacetOfJiraField(fieldName, tracker.facets, facets);
    if (facet !== null)
      return [
        {
          id: `taxonomy:field_only:${c.id}`,
          severity: "warning",
          message: `category '${c.id}' in ${path} is 'field_only: true', but issue_tracker.jira.field_labels.${fieldName} ('${c.prefix}') keeps the ${facet} facet, which the adapter writes itself, so validate-labels --check-tracker refuses filings; drop 'field_only' or map another field`,
        },
      ];
    return [];
  });
}

/** Locate the repository's label taxonomy file (`issue_tracker.taxonomy` or one discovered file). */
function locateTaxonomy(
  config: Record<string, unknown>,
  root: string,
  tracked: readonly string[],
): { file: string; path: string } | { multiple: string[] } | null {
  const configured = at(config, "issue_tracker.taxonomy");
  if (typeof configured === "string" && configured.trim() !== "") {
    if (!existsSync(taxonomyAt(root, configured))) return null;
    // Read the file the file-issue skill reads; only its name in a finding is
    // spelled with forward slashes. A backslash separates only on Windows,
    // elsewhere it is part of a name, and normalizing the path that is read
    // would turn a Windows network or extended-length path into another one.
    const named =
      process.platform === "win32"
        ? configured.replaceAll("\\", "/")
        : configured;
    return { file: configured, path: posix.normalize(named) };
  }
  const found = probedFiles(tracked).filter((f) =>
    TAXONOMY_NAMES.has(basename(f)),
  );
  const path = found[0];
  if (path === undefined) return null;
  if (found.length > 1) return { multiple: found };
  return { file: path, path };
}

/**
 * The taxonomy file filing (`validate-labels` and `openTracker`) reads:
 * `issue_tracker.taxonomy`, else `label-taxonomy.yaml` at the repository root.
 */
function filingTaxonomyPath(
  config: Record<string, unknown>,
  root: string,
): { file: string; path: string } | null {
  const setting = at(config, "issue_tracker.taxonomy");
  if (
    setting !== undefined &&
    setting !== null &&
    (typeof setting !== "string" || setting.trim() === "")
  )
    return null;
  const file = taxonomySetting(config);
  if (!existsSync(taxonomyAt(root, file))) return null;
  const named =
    process.platform === "win32" ? file.replaceAll("\\", "/") : file;
  return { file, path: posix.normalize(named) };
}

/** Offline field-only findings against the filing taxonomy path. */
function filingFieldOnlyFindings(
  config: Record<string, unknown>,
  root: string,
): Finding[] {
  const located = filingTaxonomyPath(config, root);
  if (located === null) return [];
  let taxonomy: Taxonomy;
  try {
    taxonomy = parseTaxonomy(root, located.file);
  } catch (err) {
    swallow(err, "unreadable taxonomy is reported by labelTaxonomyFindings");
    return [];
  }
  return fieldOnlyFindings(config, taxonomy, root, located.file, located.path);
}

/**
 * Field-only taxonomy categories from the filing taxonomy that were not
 * already flagged in the report's offline findings and still need live-site
 * verification (e.g. a field name that aliases a facet field's id, or a local
 * configuration layer that broke a committed mapping).
 */
export function liveFieldOnlyCategories(
  config: Record<string, unknown>,
  root: string,
  emittedIds: ReadonlySet<string> = new Set(),
): { id: string; prefix: string; path: string }[] {
  const located = filingTaxonomyPath(config, root);
  if (located === null) return [];
  let taxonomy: Taxonomy;
  try {
    taxonomy = parseTaxonomy(root, located.file);
  } catch (err) {
    swallow(err, "unreadable taxonomy is reported by taxonomyFindings");
    return [];
  }
  return taxonomy.categories
    .filter(
      (c) => c.fieldOnly && !emittedIds.has(`taxonomy:field_only:${c.id}`),
    )
    .map((c) => ({ id: c.id, prefix: c.prefix, path: located.path }));
}

/** Every finding about the configuration against the repository's label taxonomy. */
export function taxonomyFindings(
  config: Record<string, unknown>,
  root: string,
  tracked: readonly string[],
): Finding[] {
  return [
    ...labelTaxonomyFindings(config, root, tracked),
    ...filingFieldOnlyFindings(config, root),
    ...raiseFindings(config, root),
  ];
}

/** The findings against the taxonomy `file-issue` validates labels against. */
function labelTaxonomyFindings(
  config: Record<string, unknown>,
  root: string,
  tracked: readonly string[],
): Finding[] {
  const located = locateTaxonomy(config, root, tracked);
  if (located === null) return [];
  if ("multiple" in located)
    return [
      {
        id: "unchecked:label-taxonomy",
        severity: "info",
        message: `more than one label taxonomy (${located.multiple.join(", ")}); the configured labels are unchecked`,
      },
    ];
  return checkAgainst(config, root, located.file, located.path);
}

/**
 * The findings against the taxonomy read from `file`, relative to `root`,
 * named `path` in each finding.
 */
function checkAgainst(
  config: Record<string, unknown>,
  root: string,
  file: string,
  path = file,
): Finding[] {
  let taxonomy: Taxonomy;
  try {
    taxonomy = parseTaxonomy(root, file);
  } catch (e) {
    return [
      {
        id: "unchecked:label-taxonomy",
        severity: "warning",
        message: `${path} could not be read as a label taxonomy: ${e instanceof Error ? e.message : String(e)}`,
      },
    ];
  }
  return [
    ...labelFindings(config, taxonomy, path),
    ...typeCopyFindings(config, taxonomy, path),
    ...agentLabelFindings(config, taxonomy, path),
  ];
}
