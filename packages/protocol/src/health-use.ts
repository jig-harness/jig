// Scope: additive viewer read for how busy each host's slots were, per model,
// from the Hub's own launch records (`health.use`). It needs no provider, so a
// flat plan without a usage window still shows how well it is used. Outside the
// frozen Hub 1.0 contract: older clients never ask, older Hubs answer 404.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  type ReadShape,
  recordOf,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const HEALTH_USE_PATH = "/feed/health/use";

const id = text(IDENTIFIER_PATTERN);
const digest = text(DIGEST_PATTERN);
/** Attempt kinds (`pickup`, `review`, …) and results (`completed`, …). */
const counts = recordOf(/^[a-z][a-z0-9-]{0,47}$/, safeInt(0), 24);

export const HEALTH_USE_MAX_HOSTS = 256;

/** Busy slot time against the slot time there was, since `sinceMs`. */
const PERIOD = closed({
  sinceMs: safeInt(0),
  busyMs: safeInt(0),
  slotMs: safeInt(0),
  launches: safeInt(0),
  /** Launches that ended without a recorded end, so their time is not counted. */
  unmeasured: safeInt(0),
});
export type HealthUsePeriod = ReadShape<typeof PERIOD>;

const MODEL = closed({
  /** Null when no record of the attempt names its model. */
  model: nullable(boundedString(1, 128)),
  day: PERIOD,
  week: PERIOD,
  kinds: counts,
  results: counts,
  /** Tokens of the week's launches whose reports counted them. */
  tokens: safeInt(0),
  tokenLaunches: safeInt(0),
});
export type HealthUseModel = ReadShape<typeof MODEL>;

const HOST = closed({
  hostId: id,
  label: boundedString(1, 128),
  slots: safeInt(0, 200),
  /** From the host's newest report; null when it has sent none. */
  busyNow: nullable(safeInt(0, 200)),
  usableSlots: nullable(safeInt(0, 200)),
  availableSlots: nullable(safeInt(0, 200)),
  limitedBy: nullable(boundedString(1, 64)),
  reportedAtMs: nullable(safeInt(0)),
  day: PERIOD,
  week: PERIOD,
  /** Busiest first; past 24, the least busy share one row. */
  models: listOf(MODEL, 0, 24),
});
export type HealthUseHost = ReadShape<typeof HOST>;

const HEALTH_USE_REQUEST = closed({
  kind: literal("health.use"),
  v: literal(1),
  id,
  payload: closed({}),
});
export type HealthUseRequest = ReadShape<typeof HEALTH_USE_REQUEST>;

const HEALTH_USE_PAYLOAD = closed({
  grantRevision: safeInt(1),
  grantExpiresAtMs: safeInt(0),
  scopeDigest: digest,
  serverTimeMs: safeInt(0),
  /** The hosts with the most slots, up to 256. */
  hosts: listOf(HOST, 0, 256),
  /** Visible hosts beyond those listed. */
  hostsLeftOut: safeInt(0),
  /** True when the viewer misses a repository the Hub serves: the figures
   * cover all work, so none is given. */
  withheld: bool,
  /** Work the Hub holds back until a host has room. */
  waitingForHost: safeInt(0),
  /** Finished attempts whose result waits for a person. */
  waitingForApproval: safeInt(0),
});
export type HealthUsePayload = ReadShape<typeof HEALTH_USE_PAYLOAD>;

const HEALTH_USE_REPLY = closed({
  kind: literal("health.use"),
  v: literal(1),
  id,
  replyTo: id,
  payload: HEALTH_USE_PAYLOAD,
});
export type HealthUseReply = ReadShape<typeof HEALTH_USE_REPLY>;

export const isHealthUseRequest = (value: unknown): value is HealthUseRequest =>
  HEALTH_USE_REQUEST(value, "health.use").ok;

export const isHealthUseReply = (value: unknown): value is HealthUseReply =>
  HEALTH_USE_REPLY(value, "health.use").ok;

export const HEALTH_USE_ROUTE = {
  name: "health.use",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: HEALTH_USE_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["health.read", "fleet.read"],
  request: {
    kind: "health.use",
    check: isHealthUseRequest,
    schema: HEALTH_USE_REQUEST.schema,
  },
  replies: [
    {
      kind: "health.use",
      check: isHealthUseReply,
      schema: HEALTH_USE_REPLY.schema,
    },
  ],
  deliveries: [],
} as const satisfies RouteBinding;
