/**
 * How the hub's settings file is checked, section by section: a value of
 * another shape is refused with the file it is in, and a key a section
 * does not know is refused, so a misspelled setting is never ignored.
 */
import { isMapping } from "../../shared/config-layers.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";

export type Checked<T> = Outcome<T, "invalid">;

export const invalid = (path: string, reason: string) =>
  failed("invalid", `${path}: ${reason}`);

/** A mapping's keys outside `known`, refused so a misspelled setting is not ignored. */
export function unknownKeys(
  value: Record<string, unknown>,
  known: readonly string[],
  where: string,
  file: string,
): Checked<null> {
  const extra = Object.keys(value).filter((key) => !known.includes(key));
  return extra.length === 0
    ? ok(null)
    : invalid(file, `${where} has no setting ${extra.join(", ")}`);
}

/** A section that may be absent: its mapping, empty when absent. */
export function section(
  values: Record<string, unknown>,
  key: string,
  known: readonly string[],
  file: string,
  where = key,
): Checked<Record<string, unknown>> {
  const value = values[key];
  if (value === undefined || value === null) return ok({});
  if (!isMapping(value)) return invalid(file, `${where} must be a mapping`);
  const extra = unknownKeys(value, known, where, file);
  return extra.ok ? ok(value) : extra;
}
