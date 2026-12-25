// Scope: additive viewer read for how much of what the agents sent their models
// was read back from the prompt cache (`health.caching`), by the model that a
// run used most, over the last seven days. Outside the frozen Hub 1.0
// contract, so an older Hub answers 404.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const CACHE_USE_PATH = "/feed/health/caching";

/** The models with the most input; the others are counted in `modelsLeftOut`. */
export const MAX_CACHING_MODELS = 24;

const id = text(IDENTIFIER_PATTERN);
const digest = text(DIGEST_PATTERN);

const MODEL = closed({
  provider: boundedString(1, 128),
  model: boundedString(1, 128),
  /** Runs that used this model most. */
  runs: safeInt(0),
  /** Of those, the runs that stated what they read from the cache. */
  statedRuns: safeInt(0),
  /** Input tokens of the stated runs that the cache held already. */
  cachedTokens: safeInt(0),
  /** Their other input tokens, those written to the cache included. */
  freshTokens: safeInt(0),
  /** Of the stated runs, those that also stated their model calls, and what
   * those runs alone used. */
  calledRuns: safeInt(0),
  calls: safeInt(0),
  calledFreshTokens: safeInt(0),
  /** Of the stated runs, those that counted how often the cache was lost, how
   * many of them lost it, and how often in all. */
  watchedRuns: safeInt(0),
  losingRuns: safeInt(0),
  losses: safeInt(0),
});
export type ModelCaching = ReadShape<typeof MODEL>;

const REQUEST = closed({
  kind: literal("health.caching"),
  v: literal(1),
  id,
  payload: closed({}),
});
export type HealthCachingRequest = ReadShape<typeof REQUEST>;

const PAYLOAD = closed({
  grantRevision: safeInt(1),
  grantExpiresAtMs: safeInt(0),
  scopeDigest: digest,
  serverTimeMs: safeInt(0),
  sinceMs: safeInt(0),
  /** True when the viewer misses a repository the Hub serves or one the
   * figures rest on: they cover all work, so none is given. */
  withheld: bool,
  /** Most input first. */
  models: listOf(MODEL, 0, MAX_CACHING_MODELS),
  modelsLeftOut: safeInt(0),
});
export type HealthCachingPayload = ReadShape<typeof PAYLOAD>;

const REPLY = closed({
  kind: literal("health.caching"),
  v: literal(1),
  id,
  replyTo: id,
  payload: PAYLOAD,
});
export type HealthCachingReply = ReadShape<typeof REPLY>;

export const isHealthCachingRequest = (
  value: unknown,
): value is HealthCachingRequest => REQUEST(value, "health.caching").ok;

const isConsistent = (one: ModelCaching) =>
  one.statedRuns <= one.runs &&
  one.calledRuns <= one.statedRuns &&
  one.calledFreshTokens <= one.freshTokens &&
  one.watchedRuns <= one.statedRuns &&
  one.losingRuns <= one.watchedRuns &&
  one.losingRuns <= one.losses;

export const isHealthCachingReply = (
  value: unknown,
): value is HealthCachingReply => {
  const parsed = REPLY(value, "health.caching");
  return parsed.ok && parsed.value.payload.models.every(isConsistent);
};

export const HEALTH_CACHING_ROUTE = {
  name: "health.caching",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: CACHE_USE_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["health.read", "fleet.read"],
  request: { kind: "health.caching", check: isHealthCachingRequest },
  replies: [{ kind: "health.caching", check: isHealthCachingReply }],
  deliveries: [],
} satisfies RouteBinding;
