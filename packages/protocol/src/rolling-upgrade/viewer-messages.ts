// Scope: the rollout status that the dashboard and the administrator's command
// both show. It names no host route, so a browser bundle can hold it.
import type { RouteBinding } from "../contract/binding-runtime.ts";
import {
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  recordOf,
  safeInt,
  text,
} from "./shape.ts";

export const ROLLOUT_STATUS_PATH = "/feed/rollout/status";

const digest = text(DIGEST_PATTERN);
const id = text(IDENTIFIER_PATTERN);
const step = boundedString(1, 64);
const packages = recordOf(/^[a-z][a-z0-9:-]{0,63}$/, digest, 32);

const INSTALLATION = closed({
  hostId: id,
  label: boundedString(1, 128),
  platform: nullable(boundedString(1, 64)),
  /** `unreported`: the host has not said what it runs since it connected. */
  state: oneOf([
    "current",
    "target",
    "switching",
    "held",
    "unlisted",
    "revoked",
    "unreachable",
    "unreported",
  ]),
  packages,
  step: nullable(step),
  attempts: safeInt(0),
  lastContactAtMs: nullable(safeInt(1)),
  nextAction: boundedString(1, 256),
});
export type RolloutInstallation = ReadShape<typeof INSTALLATION>;

const STATUS = closed({
  generation: safeInt(0),
  state: oneOf(["off", "idle", "active", "paused", "halted"]),
  transitionId: nullable(id),
  /** The approval in force, with who gave it. */
  approval: nullable(
    closed({
      by: boundedString(1, 128),
      expiresAtMs: safeInt(1),
      maxUnavailable: safeInt(0, 10_000),
    }),
  ),
  overlapEndsAtMs: nullable(safeInt(1)),
  revocationsCheckedAtMs: nullable(safeInt(1)),
  hub: closed({ digest, step: nullable(step) }),
  handover: nullable(oneOf(["prepared"])),
  stoppedBecause: nullable(boundedString(1, 512)),
  unavailable: safeInt(0),
  upgraded: safeInt(0),
  installations: listOf(INSTALLATION, 0, 200),
  nextAction: boundedString(1, 256),
});
export type RolloutStatus = ReadShape<typeof STATUS>;

const STATUS_REQUEST = closed({
  kind: literal("rollout.status"),
  v: literal(1),
  id,
  payload: closed({}),
});
export type RolloutStatusRequest = ReadShape<typeof STATUS_REQUEST>;

const STATUS_REPLY = closed({
  kind: literal("rollout.status"),
  v: literal(1),
  id,
  replyTo: id,
  payload: STATUS,
});
export type RolloutStatusReply = ReadShape<typeof STATUS_REPLY>;

export const isRolloutStatusRequest = (
  value: unknown,
): value is RolloutStatusRequest => STATUS_REQUEST(value, "rollout.status").ok;

export const isRolloutStatusReply = (
  value: unknown,
): value is RolloutStatusReply => STATUS_REPLY(value, "rollout.status").ok;

/** The dashboard's read of the status. The frozen contract does not have it, so
 * the Hub and the dashboard each add it to their own routes. */
export const ROLLOUT_STATUS_ROUTE = {
  name: "rollout.status",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: ROLLOUT_STATUS_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["health.read", "fleet.read"],
  request: { kind: "rollout.status", check: isRolloutStatusRequest },
  replies: [{ kind: "rollout.status", check: isRolloutStatusReply }],
  deliveries: [],
} satisfies RouteBinding;
