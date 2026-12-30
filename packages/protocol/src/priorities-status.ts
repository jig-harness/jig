// Scope: additive viewer read of the declared priorities in force
// (`priorities.status`): each objective with its share and what it started this
// week. Outside the frozen Hub 1.0 contract so older clients keep working and
// older Hubs answer 404 without breaking Health.
import type { RouteBinding } from "./contract/binding-runtime.ts";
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
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const PRIORITIES_STATUS_PATH = "/feed/priorities/status";
export const MAX_PRIORITIES_STATUS_BYTES = 1_048_576;
/** The newest work of an objective that a reply names. The rest is counted. */
export const MAX_OBJECTIVE_WORK = 20;
export const MAX_PRIORITY_PROBLEMS = 100;
export const MAX_PRIORITY_TEXT = 1_000;
/** The most records, objectives of a record, or repositories of a record. */
export const MAX_PRIORITY_LIST = 500;

const id = text(IDENTIFIER_PATTERN);
const name = boundedString(1, MAX_PRIORITY_TEXT);
const lane = oneOf(["core", "tactical", "peripheral", "bug-other"]);
const percent = safeInt(0, 100);

const OBJECTIVE = closed({
  name,
  lane,
  /** Its part of the lane over all repositories, as the order gives it. */
  sharePercent: percent,
  started: safeInt(0),
  /** The newest of the started issues, by `workId`. */
  work: listOf(boundedString(1, 256), 0, MAX_OBJECTIVE_WORK),
});
export type PrioritiesObjective = ReadShape<typeof OBJECTIVE>;

const RECORD = closed({
  level: name,
  scope: name,
  revision: safeInt(0),
  repositories: listOf(boundedString(3, 256), 0, MAX_PRIORITY_LIST),
  objectives: listOf(OBJECTIVE, 0, MAX_PRIORITY_LIST),
});

const REQUEST = closed({
  kind: literal("priorities.status"),
  v: literal(1),
  id,
  payload: closed({}),
});
export type PrioritiesStatusRequest = ReadShape<typeof REQUEST>;

const PAYLOAD = closed({
  grantRevision: safeInt(1),
  grantExpiresAtMs: safeInt(0),
  scopeDigest: text(DIGEST_PATTERN),
  serverTimeMs: safeInt(0),
  weekStartMs: safeInt(0),
  /** The owner's record that the Hub keeps, also when it governs nothing. */
  individualRevision: nullable(safeInt(0)),
  /** Empty when the tracker's priority alone decides. */
  records: listOf(RECORD, 0, MAX_PRIORITY_LIST),
  lanes: listOf(
    closed({ lane, sharePercent: percent, started: safeInt(0) }),
    0,
    4,
  ),
  /** By repository, what of its work starts only on a dispatch. */
  holds: listOf(
    closed({
      repository: boundedString(3, 256),
      held: listOf(name, 1, 3),
    }),
    0,
    MAX_PRIORITY_LIST,
  ),
  /** Starts that no share counts. */
  urgent: safeInt(0),
  highBugs: safeInt(0),
  unallocated: safeInt(0),
  /** What of the records does not count now, and why. */
  problems: listOf(name, 0, MAX_PRIORITY_PROBLEMS),
});
export type PrioritiesStatus = ReadShape<typeof PAYLOAD>;

const REPLY = closed({
  kind: literal("priorities.status"),
  v: literal(1),
  id,
  replyTo: id,
  payload: PAYLOAD,
});
export type PrioritiesStatusReply = ReadShape<typeof REPLY>;

export const isPrioritiesStatusRequest = (
  value: unknown,
): value is PrioritiesStatusRequest => REQUEST(value, "priorities.status").ok;

export const isPrioritiesStatusReply = (
  value: unknown,
): value is PrioritiesStatusReply => REPLY(value, "priorities.status").ok;

export const PRIORITIES_STATUS_ROUTE = {
  name: "priorities.status",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: PRIORITIES_STATUS_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["health.read", "fleet.read"],
  request: {
    kind: "priorities.status",
    check: isPrioritiesStatusRequest,
    schema: REQUEST.schema,
  },
  replies: [
    {
      kind: "priorities.status",
      check: isPrioritiesStatusReply,
      schema: REPLY.schema,
    },
  ],
  deliveries: [],
} as const satisfies RouteBinding;
