/**
 * The shared-account and quota-reserve settings of an account
 * (`accounts[].outside_consumers` and `accounts[].reserve` in the machine
 * file). What admission does with them lives in the dispatcher.
 */
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import { ok } from "../../../../../plugin/shared/outcome.ts";
import { type Checked, invalid, only } from "./values.ts";

const RESERVE_WINDOWS = ["short", "weekly", "rolling", "monthly"] as const;

export type ReserveWindowName = (typeof RESERVE_WINDOWS)[number];

/** Reserved free percentage (`0 < n <= 100`) by window name. */
export type AccountReserve = Partial<Record<ReserveWindowName, number>>;

/** Parse `accounts[].outside_consumers`: optional list of distinct non-empty names (`null` or empty clears). */
export function outsideConsumers(
  value: unknown,
  where: string,
): Checked<string[] | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  if (!Array.isArray(value))
    return invalid(`${where} must be a list of outside consumer names`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== "string")
      return invalid(`${where}[${i}] must be a non-empty string`);
    const trimmed = entry.trim();
    if (trimmed === "" || /\p{Cc}/u.test(trimmed))
      return invalid(
        `${where}[${i}] must be a single-line non-empty consumer name`,
      );
    const key = trimmed.toLowerCase();
    if (seen.has(key))
      return invalid(
        `${where} lists outside consumer ${trimmed} more than once`,
      );
    seen.add(key);
    out.push(trimmed);
  }
  return ok(out.length === 0 ? undefined : out);
}

/** Parse `accounts[].reserve`: mapping of window name to reserved free percentage `(0, 100]`, or `null` to clear. */
export function accountReserve(
  value: unknown,
  where: string,
): Checked<AccountReserve | undefined> {
  if (value === undefined || value === null) return ok(undefined);
  if (!isMapping(value))
    return invalid(
      `${where} must be a mapping of window name (${RESERVE_WINDOWS.join(", ")}) to reserved free percent`,
    );
  const known = only(value, [...RESERVE_WINDOWS], where);
  if (!known.ok) return known;
  const out: AccountReserve = {};
  let count = 0;
  for (const name of RESERVE_WINDOWS) {
    const raw = value[name];
    if (raw === undefined || raw === null) continue;
    if (
      typeof raw !== "number" ||
      !Number.isFinite(raw) ||
      raw <= 0 ||
      raw > 100
    )
      return invalid(
        `${where}.${name} must be a number above 0 and at most 100 (percent kept free)`,
      );
    out[name] = raw;
    count++;
  }
  if (count === 0)
    return invalid(
      `${where} must reserve at least one window (${RESERVE_WINDOWS.join(", ")}), or be omitted/null`,
    );
  return ok(out);
}
