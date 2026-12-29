// Scope: additive viewer read for 7-day and 14-day Health daily totals
// (`health.totals`). Outside the frozen Hub 1.0 contract so older clients keep
// working and older Hubs answer 404 without breaking Health.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  boundedString,
  closed,
  DIGEST_PATTERN,
  either,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const HEALTH_TOTALS_PATH = "/feed/health/totals";
/** Asks for `cycleMedian`, which an older client would refuse as unknown. */
export const CYCLE_MEDIAN_HEADER = "x-jig-cycle-median";

const id = text(IDENTIFIER_PATTERN);
const digest = text(DIGEST_PATTERN);
const repoSlug = boundedString(3, 256);

/** How many days a read of Health covers. */
export const windowDays = either(literal(7), literal(14));

const MEASURED = closed({
  kind: literal("measured"),
  total: safeInt(0),
  count: safeInt(1),
  missing: safeInt(0),
});

const ABSENT = closed({
  kind: literal("absent"),
  missing: safeInt(0),
});

const WITHHELD = closed({
  kind: literal("withheld"),
});

const WITHDRAWN = closed({
  kind: literal("withdrawn"),
  atMs: safeInt(0),
});

const measuredValue = either(MEASURED, ABSENT, WITHHELD, WITHDRAWN);
export type HealthMeasuredValue = ReadShape<typeof measuredValue>;

const MEASURED_MEDIAN = closed({
  kind: literal("measured"),
  medianMs: safeInt(0),
  count: safeInt(1),
  missing: safeInt(0),
});

/** A median, or the same reasons for having none as a measured value has. */
const medianValue = either(MEASURED_MEDIAN, ABSENT, WITHHELD, WITHDRAWN);
export type HealthMedianValue = ReadShape<typeof medianValue>;

const DAY_TOTALS = closed({
  dayStartMs: safeInt(0),
  merges: measuredValue,
  cycleTimeMs: measuredValue,
  agentDurationMs: measuredValue,
});
export type HealthDayTotals = ReadShape<typeof DAY_TOTALS>;

const HEALTH_TOTALS_REQUEST = closed({
  kind: literal("health.totals"),
  v: literal(1),
  id,
  payload: closed({
    days: windowDays,
  }),
});
export type HealthTotalsRequest = ReadShape<typeof HEALTH_TOTALS_REQUEST>;

const HEALTH_TOTALS_REQUIRED = {
  grantRevision: safeInt(1),
  grantExpiresAtMs: safeInt(0),
  scopeDigest: digest,
  serverTimeMs: safeInt(0),
  days: windowDays,
  covers: listOf(repoSlug, 0, 500),
  keptFromMs: safeInt(0),
  /** When the Hub first learned of a merge. That day and any before it may hold
   * merges it never read, so their figures are partial. */
  firstMergeSeenAtMs: nullable(safeInt(0)),
  series: listOf(DAY_TOTALS, 1, 14),
};

const HEALTH_TOTALS_PAYLOAD = closed(HEALTH_TOTALS_REQUIRED, {
  /** The median cycle time over every merge of the window. Withheld or withdrawn
   * as soon as one day of it is. */
  cycleMedian: medianValue,
});
export type HealthTotalsPayload = ReadShape<typeof HEALTH_TOTALS_PAYLOAD>;

const HEALTH_TOTALS_REPLY = closed({
  kind: literal("health.totals"),
  v: literal(1),
  id,
  replyTo: id,
  payload: HEALTH_TOTALS_PAYLOAD,
});
export type HealthTotalsReply = ReadShape<typeof HEALTH_TOTALS_REPLY>;

export const isHealthTotalsRequest = (
  value: unknown,
): value is HealthTotalsRequest =>
  HEALTH_TOTALS_REQUEST(value, "health.totals").ok;

export const isHealthTotalsReply = (
  value: unknown,
): value is HealthTotalsReply => {
  const parsed = HEALTH_TOTALS_REPLY(value, "health.totals");
  return (
    parsed.ok &&
    parsed.value.payload.series.length === parsed.value.payload.days
  );
};

export const HEALTH_TOTALS_ROUTE = {
  name: "health.totals",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: HEALTH_TOTALS_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["health.read", "fleet.read"],
  request: {
    kind: "health.totals",
    check: isHealthTotalsRequest,
    schema: HEALTH_TOTALS_REQUEST.schema,
  },
  replies: [
    {
      kind: "health.totals",
      check: isHealthTotalsReply,
      schema: HEALTH_TOTALS_REPLY.schema,
    },
  ],
  deliveries: [],
} as const satisfies RouteBinding;
