// Scope: additive viewer read for 7-day and 14-day Health daily totals
// (`health.totals`). Outside the frozen Hub 1.0 contract so older clients keep
// working and older Hubs answer 404 without breaking Health.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  type ReadShape,
  safeInt,
  type ShapeReader,
  text,
} from "./rolling-upgrade/shape.ts";

export const HEALTH_TOTALS_PATH = "/feed/health/totals";
/** Asks for `cycleMedian`, which an older client would refuse as unknown. */
export const CYCLE_MEDIAN_HEADER = "x-jig-cycle-median";

const id = text(IDENTIFIER_PATTERN);
const digest = text(DIGEST_PATTERN);
const repoSlug = boundedString(3, 256);

const windowDays: ShapeReader<7 | 14> = (value, at) =>
  value === 7 || value === 14 ? { ok: true, value } : { ok: false, at };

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

function measuredValue(
  value: unknown,
  at: string,
):
  | { readonly ok: true; readonly value: HealthMeasuredValue }
  | { readonly ok: false; readonly at: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, at };
  switch ((value as { kind?: unknown }).kind) {
    case "measured":
      return MEASURED(value, at);
    case "absent":
      return ABSENT(value, at);
    case "withheld":
      return WITHHELD(value, at);
    case "withdrawn":
      return WITHDRAWN(value, at);
    default:
      return { ok: false, at };
  }
}

const MEASURED_MEDIAN = closed({
  kind: literal("measured"),
  medianMs: safeInt(0),
  count: safeInt(1),
  missing: safeInt(0),
});

/** A median, or the same reasons for having none as a measured value has. */
function medianValue(
  value: unknown,
  at: string,
):
  | { readonly ok: true; readonly value: HealthMedianValue }
  | { readonly ok: false; readonly at: string } {
  const median = MEASURED_MEDIAN(value, at);
  if (median.ok) return median;
  const other = measuredValue(value, at);
  return other.ok && other.value.kind !== "measured"
    ? { ok: true, value: other.value }
    : { ok: false, at };
}

export type HealthMedianValue =
  | ReadShape<typeof MEASURED_MEDIAN>
  | Exclude<HealthMeasuredValue, { readonly kind: "measured" }>;

export type HealthMeasuredValue =
  | ReadShape<typeof MEASURED>
  | ReadShape<typeof ABSENT>
  | ReadShape<typeof WITHHELD>
  | ReadShape<typeof WITHDRAWN>;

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
  request: { kind: "health.totals", check: isHealthTotalsRequest },
  replies: [{ kind: "health.totals", check: isHealthTotalsReply }],
  deliveries: [],
} satisfies RouteBinding;
