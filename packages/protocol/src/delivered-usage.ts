// Scope: additive viewer read for what a delivered change used in inference
// (`health.deliveries`): per stage, the median and range over the merged pull
// requests whose every attempt stated complete counts, and how many did.
// Outside the frozen Hub 1.0 contract, so an older Hub answers 404.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import { windowDays } from "./health-totals.ts";
import {
  bool,
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const DELIVERED_USAGE_PATH = "/feed/health/deliveries";

/** The stages of a delivered change, then all of them together. */
export const DELIVERY_STAGES = [
  "pickup",
  "repair",
  "follow-up",
  "all",
] as const;
export type DeliveryStage = (typeof DELIVERY_STAGES)[number];

/** The newest delivered changes that a reply lists one by one. */
export const MAX_RECENT_DELIVERIES = 50;

const id = text(IDENTIFIER_PATTERN);
const digest = text(DIGEST_PATTERN);
const repoSlug = boundedString(3, 256);

/** Over the delivered changes whose counts were complete; null when none was. */
const SPREAD = nullable(
  closed({ median: safeInt(0), min: safeInt(0), max: safeInt(0) }),
);
export type DeliverySpread = ReadShape<typeof SPREAD>;

const STAGE_FIGURES = closed({
  stage: oneOf(DELIVERY_STAGES),
  /** Delivered changes with at least one attempt of this stage. */
  deliveries: safeInt(0),
  /** Of those, the ones whose every attempt of this stage stated all counts. */
  complete: safeInt(0),
  attempts: SPREAD,
  inputTokens: SPREAD,
  cacheReadTokens: SPREAD,
  cacheWriteTokens: SPREAD,
  outputTokens: SPREAD,
  /** All four token counts together. */
  totalTokens: SPREAD,
  /** Only from the changes whose every attempt stated its calls. */
  modelCalls: SPREAD,
  /** How many of the complete changes `modelCalls` covers. */
  calledChanges: safeInt(0),
});
export type DeliveryStageFigures = ReadShape<typeof STAGE_FIGURES>;

const RECENT = closed({
  repo: repoSlug,
  prNumber: safeInt(1),
  mergedAtMs: safeInt(0),
  attempts: safeInt(0),
  complete: bool,
  totalTokens: nullable(safeInt(0)),
});

const HEALTH_DELIVERIES_REQUEST = closed({
  kind: literal("health.deliveries"),
  v: literal(1),
  id,
  payload: closed({ days: windowDays }),
});
export type HealthDeliveriesRequest = ReadShape<
  typeof HEALTH_DELIVERIES_REQUEST
>;

const HEALTH_DELIVERIES_PAYLOAD = closed({
  grantRevision: safeInt(1),
  grantExpiresAtMs: safeInt(0),
  scopeDigest: digest,
  serverTimeMs: safeInt(0),
  days: windowDays,
  covers: listOf(repoSlug, 0, 500),
  /** Delivered changes left out because they rest on work the reader may not see. */
  withheld: safeInt(0),
  /** Delivered changes left out because an attempt began before the evidence
   * that the Hub keeps, so its counts may be gone. */
  beyondKept: safeInt(0),
  stages: listOf(STAGE_FIGURES, DELIVERY_STAGES.length, DELIVERY_STAGES.length),
  recent: listOf(RECENT, 0, MAX_RECENT_DELIVERIES),
});
export type HealthDeliveriesPayload = ReadShape<
  typeof HEALTH_DELIVERIES_PAYLOAD
>;

const HEALTH_DELIVERIES_REPLY = closed({
  kind: literal("health.deliveries"),
  v: literal(1),
  id,
  replyTo: id,
  payload: HEALTH_DELIVERIES_PAYLOAD,
});
export type HealthDeliveriesReply = ReadShape<typeof HEALTH_DELIVERIES_REPLY>;

export const isHealthDeliveriesRequest = (
  value: unknown,
): value is HealthDeliveriesRequest =>
  HEALTH_DELIVERIES_REQUEST(value, "health.deliveries").ok;

export const isHealthDeliveriesReply = (
  value: unknown,
): value is HealthDeliveriesReply => {
  const parsed = HEALTH_DELIVERIES_REPLY(value, "health.deliveries");
  return (
    parsed.ok &&
    parsed.value.payload.stages.every(
      (figures, index) =>
        figures.stage === DELIVERY_STAGES[index] &&
        figures.complete <= figures.deliveries &&
        figures.calledChanges <= figures.complete,
    )
  );
};

export const HEALTH_DELIVERIES_ROUTE = {
  name: "health.deliveries",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: DELIVERED_USAGE_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["health.read", "fleet.read"],
  request: {
    kind: "health.deliveries",
    check: isHealthDeliveriesRequest,
    schema: HEALTH_DELIVERIES_REQUEST.schema,
  },
  replies: [
    {
      kind: "health.deliveries",
      check: isHealthDeliveriesReply,
      schema: HEALTH_DELIVERIES_REPLY.schema,
    },
  ],
  deliveries: [],
} as const satisfies RouteBinding;
