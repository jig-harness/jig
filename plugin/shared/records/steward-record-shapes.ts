/**
 * The shapes of the steward's records, one per kind, and of a submission.
 * The reader (`checkedRecords` in `steward-record-check.ts`), which checks both a pass's
 * submission and each kept record before the tick applies it, accepts a
 * record only when it fits its kind's shape here, and the Jig Protocol's
 * chapter on steward records publishes each shape's schema from the same
 * description. Kinds, fields, causes and bounds come from the tables
 * (`steward-record-values.ts`); a need's acts from `shared/acts.ts`, and the
 * priorities from the tracker facets' table.
 *
 * A string's bound in UTF-16 code units is a pattern, which Jig's validator
 * reads without Unicode mode, as the facet apply guard counts; a validator
 * that reads it in Unicode mode counts characters, as `maxLength` does, and
 * so accepts some strings of characters outside the Basic Multilingual Plane
 * the reader refuses. An order's targets are distinct by `uniqueItems`.
 */
import { NEED_ACTS } from "../acts.ts";
import { type Infer, s, type Shape } from "../shapes.ts";
import {
  STEWARD_CAUSE_VALUES,
  STEWARD_RECORD_LIMITS,
  type StewardKindName,
} from "./steward-record-values.ts";

/**
 * The priority numbers a facet record may carry, 1 (urgent) to 4 (low), as
 * `shared` holds them: shared code never reaches into a skill. The tracker
 * facets' table (`PRIORITIES`) is the source, and its test keeps the two equal.
 */
export const PRIORITY_NUMBERS = [1, 2, 3, 4] as const;

type Cause = keyof typeof STEWARD_CAUSE_VALUES;

const TEXT_MAX = STEWARD_RECORD_LIMITS.text.value;

/** A string with some character other than white space, at most `max` UTF-16 code units long. */
function text(max: number) {
  return s.string({
    pattern: `^(?=[\\s\\S]*\\S)[\\s\\S]{1,${max}}$`,
    maxLength: max,
  });
}

/** Every string a record carries, its reason among them. */
const STEWARD_TEXT_SHAPE = text(TEXT_MAX);

/** A drive's pull request as a re-arm names it, `PR #<number>`, within the string bound. */
const PR_TARGET_SHAPE = s.string({
  pattern: `^PR #[1-9]\\d{0,${TEXT_MAX - "PR #1".length}}$`,
  maxLength: TEXT_MAX,
});

const RELEASE_TARGET_SHAPE = s.string({
  pattern: `^Release [^\\s]{1,${TEXT_MAX - "Release ".length}}$`,
  maxLength: TEXT_MAX,
});

/** A workflow run's id on the forge, digits only. */
const RUN_ID_SHAPE = s.string({ pattern: "^[1-9]\\d{0,14}$", maxLength: 15 });

/** A record's own fields, closed: `kind`, `reason` and its kind's fields, every one required. */
const record = <
  const K extends StewardKindName,
  const P extends Record<string, Shape>,
>(
  kind: K,
  fields: P,
) =>
  s.object(
    { kind: s.literal(kind), ...fields, reason: STEWARD_TEXT_SHAPE },
    { additionalProperties: false },
  );

/**
 * The facets a record may fill with a value of the repository's own, every
 * facet but the priority, as `shared` holds them: shared code never reaches
 * into a skill. The tracker facets' table (`FACET_TABLE`) is the source, and
 * its test keeps the two equal.
 */
export const NAMED_FACETS = ["type", "size"] as const;

/** Each kind's shape, by its name. */
export const STEWARD_RECORD_SHAPES = {
  rearm: record("rearm", {
    target: PR_TARGET_SHAPE,
    facts: STEWARD_TEXT_SHAPE,
    class: STEWARD_TEXT_SHAPE,
  }),
  redrive: record("redrive", {
    target: PR_TARGET_SHAPE,
    class: s.literal("flake"),
  }),
  "rerun-checks": record("rerun-checks", {
    target: s.union([PR_TARGET_SHAPE, RELEASE_TARGET_SHAPE]),
    run: RUN_ID_SHAPE,
  }),
  resume: record("resume", { record: STEWARD_TEXT_SHAPE }),
  need: record("need", {
    target: STEWARD_TEXT_SHAPE,
    act: s.enum(NEED_ACTS),
    ask: STEWARD_TEXT_SHAPE,
  }),
  facet: s.union([
    record("facet", {
      target: STEWARD_TEXT_SHAPE,
      facet: s.literal("priority"),
      value: s.enum([...PRIORITY_NUMBERS]),
    }),
    record("facet", {
      target: STEWARD_TEXT_SHAPE,
      facet: s.enum(NAMED_FACETS),
      value: text(STEWARD_RECORD_LIMITS["facet-value"].value),
    }),
  ]),
  order: record("order", {
    targets: s.array(STEWARD_TEXT_SHAPE, {
      maxItems: STEWARD_RECORD_LIMITS.targets.value,
      uniqueItems: true,
    }),
  }),
  settle: s.union([
    record("settle", {
      action: s.literal("link"),
      target: STEWARD_TEXT_SHAPE,
      pr: PR_TARGET_SHAPE,
    }),
    record("settle", {
      action: s.literal("release"),
      target: STEWARD_TEXT_SHAPE,
      pr: s.literal(null),
    }),
  ]),
  "retry-followup": record("retry-followup", {
    target: PR_TARGET_SHAPE,
    record: STEWARD_TEXT_SHAPE,
  }),
  cause: record("cause", {
    record: STEWARD_TEXT_SHAPE,
    cause: s.enum(Object.keys(STEWARD_CAUSE_VALUES) as Cause[]),
    // Counted in characters; a summary within it is within the string bound too.
    summary: s.string({
      pattern: "\\S",
      maxLength: STEWARD_RECORD_LIMITS.summary.value,
    }),
  }),
} as const satisfies Readonly<Record<StewardKindName, Shape>>;

/** A record of any kind. */
export const STEWARD_RECORD_SHAPE = s.union(
  Object.values(STEWARD_RECORD_SHAPES),
);

export type StewardRecord = Infer<typeof STEWARD_RECORD_SHAPE>;

/** A record's reason, which the reader checks before the rest of the record. */
export const STEWARD_REASONED_SHAPE = s.object({ reason: STEWARD_TEXT_SHAPE });

/** A pass's submission as its JSON file holds it: a list of records. */
export const STEWARD_SUBMISSION_SHAPE = s.array(STEWARD_RECORD_SHAPE, {
  maxItems: STEWARD_RECORD_LIMITS.records.value,
});

/** A submission's list, before its records are read one by one. */
export const STEWARD_LIST_SHAPE = s.array(s.unknown(), {
  maxItems: STEWARD_RECORD_LIMITS.records.value,
});
