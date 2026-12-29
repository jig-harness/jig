// Scope: which of the publisher's repositories a tracker's team or project may
// send its work to, as the owner names them in the settings of that tracker.
import { fail, record } from "./owner-files.ts";

/** A label, or the name of a workflow state. */
export const SETTING_NAME = /^[^\p{Cc}]{1,64}$/u;

export function exactKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
) {
  const unknown = Object.keys(obj).find((key) => !allowed.includes(key));
  if (unknown !== undefined) fail(`${field}.${unknown}`);
}

/** One repository, or `{ default?, byLabel }` as the Hub's own mapping has it.
 * The Hub chooses by label, so a host only needs to know which ones it may. */
export function namedRepositories(
  value: unknown,
  configured: readonly string[],
  field: string,
): readonly string[] {
  const named = (name: unknown) =>
    typeof name === "string" && configured.includes(name) ? name : fail(field);
  if (typeof value === "string") return [named(value)];
  const mapping = record(value, field);
  exactKeys(mapping, ["default", "byLabel"], field);
  const labels = Object.entries(record(mapping.byLabel, `${field}.byLabel`));
  if (
    labels.length === 0 ||
    labels.some(([label]) => !SETTING_NAME.test(label))
  )
    fail(`${field}.byLabel`);
  return [
    ...new Set([
      ...(mapping.default === undefined ? [] : [named(mapping.default)]),
      ...labels.map(([, name]) => named(name)),
    ]),
  ];
}
