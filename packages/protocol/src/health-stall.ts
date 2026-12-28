import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  literal,
  nullable,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const HEALTH_STALL_PATH = "/feed/health/stall";

const id = text(IDENTIFIER_PATTERN);
const STALL = closed({
  name: text(/^[A-Za-z0-9._-]{1,80}$/),
  milliseconds: safeInt(0),
  rows: safeInt(0),
  bytes: safeInt(0),
});
export type HealthStall = ReadShape<typeof STALL>;

const REQUEST = closed({
  kind: literal("health.stall"),
  v: literal(1),
  id,
  payload: closed({}),
});
export type HealthStallRequest = ReadShape<typeof REQUEST>;

const PAYLOAD = closed({
  grantRevision: safeInt(1),
  grantExpiresAtMs: safeInt(0),
  scopeDigest: text(DIGEST_PATTERN),
  serverTimeMs: safeInt(0),
  worst: nullable(STALL),
});
export type HealthStallPayload = ReadShape<typeof PAYLOAD>;

const REPLY = closed({
  kind: literal("health.stall"),
  v: literal(1),
  id,
  replyTo: id,
  payload: PAYLOAD,
});
export type HealthStallReply = ReadShape<typeof REPLY>;

export const isHealthStallReply = (value: unknown): value is HealthStallReply =>
  REPLY(value, "health.stall").ok;

export const HEALTH_STALL_ROUTE = {
  name: "health.stall",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: HEALTH_STALL_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["health.read", "fleet.read"],
  request: {
    kind: "health.stall",
    check: (value: unknown) => REQUEST(value, "health.stall").ok,
  },
  replies: [{ kind: "health.stall", check: isHealthStallReply }],
  deliveries: [],
} satisfies RouteBinding;

/** A pause can come from work anywhere in the hub. */
export function canReadHealthStall({
  principalKind,
  fleetScope,
  capabilities,
}: {
  readonly principalKind: string;
  readonly fleetScope: string;
  readonly capabilities: readonly string[];
}): boolean {
  return (
    principalKind === "human" &&
    fleetScope === "all" &&
    HEALTH_STALL_ROUTE.capabilities.some((right) =>
      capabilities.includes(right),
    ) &&
    (capabilities.includes("work.operate") ||
      capabilities.includes("fleet.admin"))
  );
}
