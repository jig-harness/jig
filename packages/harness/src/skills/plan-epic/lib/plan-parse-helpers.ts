/**
 * The small checks every plan.json field parser shares: a message that names
 * where the value sits, strings that render inline, issue identifiers.
 */

import { ISSUE_IDENTIFIER_PATTERN } from "./model.ts";

/** A plan.json that is malformed or does not fit the epic — a usage error, not a crash. */
export class PlanError extends Error {}

export function fail(msg: string): never {
  throw new PlanError(`plan.json: ${msg}`);
}
export function s(v: unknown, where: string): string {
  if (typeof v !== "string" || v.trim() === "")
    fail(`${where}: expected a non-empty string`);
  // Every string field parsed through here ends up rendered inline as prose
  // (a bullet, a table cell) by renderPlan/formatChangeset. An embedded
  // newline can open a new Markdown block — a heading, a table row — that
  // was never part of the approved changeset: a closure/edge/override reason
  // containing `\n## Later` would inject a heading readStamp and
  // spliceSection mistake for the section boundary, and one containing
  // `\n| x | y |` would inject an apparent extra row into the approval
  // table. Banning it here, once, closes every call site at once rather than
  // escaping at each render call.
  if (/[\r\n]/.test(v))
    fail(`${where}: must not contain a newline (rendered inline in the plan)`);
  return v;
}
export function id(v: unknown, where: string): string {
  const x = s(v, where);
  if (!ISSUE_IDENTIFIER_PATTERN.test(x))
    fail(`${where}: "${x}" is not an issue identifier`);
  return x;
}
export function arr(v: unknown, where: string): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(`${where}: expected a list`);
  return v;
}

export function onlyKeys(
  value: Record<string, unknown>,
  keys: string[],
  where: string,
): void {
  for (const key of Object.keys(value))
    if (!keys.includes(key)) fail(`${where}: unknown key "${key}"`);
}
