/**
 * The steward's records reader: the records of a submission, or why it is
 * refused. The tick, the Protocol's schema checks and the tests read through
 * it, so it holds only what the shapes and tables beside it hold.
 */
import { failed, ok, type Outcome } from "../outcome.ts";
import { matches } from "../shapes.ts";
import {
  STEWARD_LIST_SHAPE,
  STEWARD_REASONED_SHAPE,
  STEWARD_RECORD_SHAPE,
  type StewardRecord,
} from "./steward-record-shapes.ts";
import {
  STEWARD_COMMON_FIELDS,
  STEWARD_RECORD_KINDS,
} from "./steward-record-values.ts";

/** The fields a record of `kind` may carry, or none for a kind the steward has not. */
function fieldsOf(kind: string): readonly string[] | undefined {
  if (!Object.hasOwn(STEWARD_RECORD_KINDS, kind)) return undefined;
  const own = STEWARD_RECORD_KINDS[kind as keyof typeof STEWARD_RECORD_KINDS];
  return [...Object.keys(STEWARD_COMMON_FIELDS), ...Object.keys(own.fields)];
}

/**
 * The records of a submission, or why it is refused: the first record that
 * does not read refuses the whole submission. Each record is checked for its
 * reason, then for its kind and the names of its fields, then against its
 * kind's shape (`steward-record-shapes.ts`).
 */
export function checkedRecords(
  value: unknown,
): Outcome<StewardRecord[], "invalid"> {
  if (!matches(STEWARD_LIST_SHAPE, value))
    return failed(
      "invalid",
      "the steward submits at most 100 records as a JSON array",
    );
  for (const r of value) {
    if (!matches(STEWARD_REASONED_SHAPE, r))
      return failed("invalid", "each steward record needs a reason");
    const kind = (r as { kind?: unknown }).kind;
    const keys = typeof kind === "string" ? fieldsOf(kind) : undefined;
    if (!keys || Object.keys(r).some((k) => !keys.includes(k)))
      return failed(
        "invalid",
        "the steward record kind or fields are not allowed",
      );
    if (!matches(STEWARD_RECORD_SHAPE, r))
      return failed("invalid", "a steward record has invalid values");
  }
  return ok(value as StewardRecord[]);
}
