/** Nonempty GitHub values that cannot be restored through a canonical facet assignment. */
import type { ResolvedFacet } from "../../../../../../plugin/shared/tracker/facets/config.ts";
import { fold } from "../../../../../../plugin/shared/tracker/facets/values.ts";
import {
  type Facet,
  TrackerRequestError,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { record, str } from "./read.ts";

type StoredValue = { field: string; value: string; numeric?: true };
export function unmappedStores(
  slots: ResolvedFacet[],
  values: StoredValue[],
  fromField: (slot: ResolvedFacet, values: StoredValue[]) => string | null,
  fieldName: (slot: ResolvedFacet) => string,
): Facet[] {
  return slots
    .filter(
      (s) =>
        values.some((v) => fold(v.field) === fold(fieldName(s))) &&
        fromField(s, values) === null,
    )
    .map((s) => s.facet);
}
export function unmappedNativeType(
  slot: ResolvedFacet | null,
  raw: Record<string, unknown>,
  value: string | null | undefined,
): boolean {
  return slot?.store === "native" && raw.issueType != null && value === null;
}
export function nativeTypeName(
  raw: Record<string, unknown>,
  key: string,
): string | null {
  const t = raw.issueType;
  return t == null
    ? null
    : str(
        record(t, `issue ${key}.issueType`).name,
        `issue ${key}.issueType.name`,
      );
}

function fieldValueOf(
  n: Record<string, unknown>,
): { field: string; value: string; numeric?: true } | null {
  const field = n.field;
  if (field === null || typeof field !== "object" || !("name" in field))
    return null;
  const name = (field as { name: unknown }).name;
  if (typeof name !== "string") return null;
  if (
    n.__typename === "IssueFieldSingleSelectValue" &&
    typeof n.name === "string"
  )
    return { field: name, value: n.name };
  if (n.__typename === "IssueFieldNumberValue" && typeof n.value === "number")
    return { field: name, value: String(n.value), numeric: true };
  if (n.__typename === "IssueFieldTextValue" && typeof n.value === "string")
    return { field: name, value: n.value };
  return null;
}

/** Unknown values can hide the configured size; ordinary reads keep their existing fallback. */
export function parsedFieldValues(
  nodes: unknown[],
  key: string,
  strictSize?: string,
): StoredValue[] {
  const values: StoredValue[] = [];
  for (const [index, raw] of nodes.entries()) {
    const node = record(raw, `issue ${key}.issueFieldValues[${index}]`);
    const value = fieldValueOf(node);
    if (value !== null) values.push(value);
    else if (
      strictSize !== undefined &&
      node.__typename !== "IssueFieldDateValue" &&
      node.__typename !== "IssueFieldMultiSelectValue"
    )
      throw new TrackerRequestError(
        "invalid",
        `issue ${key} has an unreadable field value while verifying size`,
      );
  }
  if (
    strictSize !== undefined &&
    values.filter((value) => fold(value.field) === fold(strictSize)).length > 1
  )
    throw new TrackerRequestError(
      "invalid",
      `issue ${key} has multiple values for the size field '${strictSize}'`,
    );
  return values;
}
