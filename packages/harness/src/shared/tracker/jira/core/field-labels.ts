/**
 * Resolution and validation of Jira fields mapped to labels
 * (`issue_tracker.jira.field_labels`).
 *
 * Shared by the Jira client's issue reads (`fieldLabels`) and the tracker
 * port's `fieldLabelProblems`, so label validation and the audit check the
 * exact same field resolution, type rules, and facet ownership that the
 * adapter enforces when it reads and writes issues.
 */

import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { TrackerConfigError } from "../../../../../../../plugin/shared/tracker/config-error.ts";
import {
  type Facets,
  usable,
} from "../../../../../../../plugin/shared/tracker/facets/resolve.ts";
import type { Facet } from "../../../../../../../plugin/shared/tracker/port.ts";
import {
  facetFieldStores,
  fieldsNamed,
  resolveFacetFields,
  type SiteField,
} from "./facets.ts";
import type { FieldLabel } from "./read.ts";

/** A field's JQL clause name: `cf[10050]` for `customfield_10050`, else its id. */
function clauseOf(id: string): string {
  const custom = /^customfield_(\d+)$/.exec(id);
  return custom === null ? id : `cf[${custom[1]}]`;
}

/** Whether the schema is a multiline custom field, the description or the environment: Jira returns them as ADF documents. */
function holdsRichText(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  const { custom, system } = schema;
  return (
    (typeof custom === "string" && custom.endsWith(":textarea")) ||
    system === "description" ||
    system === "environment"
  );
}

/**
 * How JQL matches one value of a field of this schema exactly, or a reason
 * for a type whose values do not read as labels (a user, a date, rich text,
 * a cascading select).
 */
function fieldLabelMatch(
  schema: unknown,
  at: string,
  name: string,
): { ok: true; match: FieldLabel["match"] } | { ok: false; reason: string } {
  const type = isRecord(schema) ? schema.type : undefined;
  const items = isRecord(schema) ? schema.items : undefined;
  if (holdsRichText(schema))
    return {
      ok: false,
      reason: `${at}: the field '${name}' holds rich text, which does not read as a label; only single-line text, number, select, checkbox, labels and version fields do`,
    };
  if (type === "string") return { ok: true, match: null };
  if (type === "number") return { ok: true, match: "number" };
  if (type === "option") return { ok: true, match: "string" };
  // A version field (Fix versions, Affects versions, a version picker): each
  // version by its name, which JQL matches as a quoted string.
  if (type === "version") return { ok: true, match: "string" };
  if (
    type === "array" &&
    (items === "option" || items === "string" || items === "version")
  )
    return { ok: true, match: "string" };
  return {
    ok: false,
    reason: `${at}: the field '${name}' is of type ${JSON.stringify(type)}${items === undefined ? "" : ` of ${JSON.stringify(items)}`}; only single-line text, number, select, checkbox, labels and version fields read as labels`,
  };
}

/** Resolve every `issue_tracker.jira.field_labels` entry against the site's fields. */
export function resolveFieldLabels(
  configured: ReadonlyArray<readonly [string, string]>,
  all: ReadonlyArray<SiteField>,
): FieldLabel[] {
  return configured.map(([name, prefix]) => {
    const at = `issue_tracker.jira.field_labels.${name}`;
    const matches = fieldsNamed(all, name);
    if (matches.length !== 1)
      throw new TrackerConfigError(
        at,
        `${at}: '${name}' matches ${matches.length} fields of the site${matches.length > 1 ? ` (${matches.map((f) => f.id).join(", ")}); name the field by its id` : ""}, expected exactly 1`,
      );
    const f = matches[0] as SiteField;
    const matched = fieldLabelMatch(f.schema, at, f.name);
    if (!matched.ok) throw new TrackerConfigError(at, matched.reason);
    return {
      configured: name,
      id: f.id,
      name: f.name,
      // A system field's JQL name can differ from its id
      // (`fixVersion` for `fixVersions`); a custom field's is cf[n].
      clause: f.id.startsWith("customfield_")
        ? clauseOf(f.id)
        : (f.clauseNames?.[0] ?? f.id),
      prefix,
      match: matched.match,
    };
  });
}

/**
 * Jira field id -> the issue facet it keeps (custom field stores and native Jira fields).
 * Resolves configured facet field stores with `resolveFacetFields` so missing or
 * ambiguous facet fields propagate their configuration error instead of looking free.
 */
function facetByFieldId(
  facets: Facets,
  all: ReadonlyArray<SiteField>,
): Map<string, Facet> {
  const map = new Map<string, Facet>();
  for (const field of resolveFacetFields(facetFieldStores(facets), all))
    map.set(field.id, field.facet);
  if (usable(facets.priority) && facets.priority.store === "native")
    map.set("priority", "priority");
  if (usable(facets.type) && facets.type.store === "native")
    map.set("issuetype", "type");
  return map;
}

/**
 * Problems for each prefix that is not backed by one non-facet Jira field of a
 * type the adapter reads as labels. Only reads the site's fields when at least
 * one requested prefix appears in `fieldLabels`.
 */
export async function fieldLabelProblems(
  prefixes: ReadonlyArray<string>,
  fieldLabels: Readonly<Record<string, string>>,
  facets: Facets,
  readSiteFields: () => Promise<ReadonlyArray<SiteField>>,
): Promise<Map<string, string>> {
  const unique = [...new Set(prefixes)];
  const byPrefix = new Map<string, string>();
  for (const [name, prefix] of Object.entries(fieldLabels))
    byPrefix.set(prefix, name);
  const problems = new Map<string, string>();
  const mapped = unique.filter((prefix) => byPrefix.has(prefix));
  for (const prefix of unique) {
    if (!byPrefix.has(prefix))
      problems.set(
        prefix,
        `the configured tracker has no field read as labels with the prefix '${prefix}' (issue_tracker.jira.field_labels)`,
      );
  }
  if (mapped.length === 0) return problems;
  const all = await readSiteFields();
  const keptFacets = facetByFieldId(facets, all);
  for (const prefix of mapped) {
    const name = byPrefix.get(prefix) as string;
    const at = `issue_tracker.jira.field_labels.${name}`;
    const matches = fieldsNamed(all, name);
    if (matches.length !== 1) {
      problems.set(
        prefix,
        `${at}: '${name}' matches ${matches.length} fields of the site${matches.length > 1 ? ` (${matches.map((f) => f.id).join(", ")}); name the field by its id` : ""}, expected exactly 1`,
      );
      continue;
    }
    const f = matches[0] as SiteField;
    const kept = keptFacets.get(f.id);
    if (kept !== undefined) {
      problems.set(
        prefix,
        `${at} maps '${prefix}' to the field '${f.name}' (${f.id}), which keeps the ${kept} facet and is written by the adapter itself`,
      );
      continue;
    }
    const matched = fieldLabelMatch(f.schema, at, f.name);
    if (!matched.ok) problems.set(prefix, matched.reason);
  }
  return problems;
}
