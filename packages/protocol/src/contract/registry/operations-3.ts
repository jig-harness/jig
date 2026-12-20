// Scope: operations of the hosted hub contract's registry, part 3 of 3.
import type { OperationEntry } from "./entry.ts";

/** A dashboard operation about merging: one route on both viewer listeners. */
function mergeOperation(
  opId: string,
  verb: "wish" | "withdraw" | "show",
  idempotencyClass: OperationEntry["idempotencyClass"],
  reply: string,
): OperationEntry {
  const route = `POST /feed/merge/${verb}`;
  const call = { direction: "client-to-hub", version: 1 } as const;
  return {
    opId,
    kind: `merge.${verb}`,
    route,
    audience: "feed",
    ...call,
    scope: "later",
    requestKind: `merge.${verb}`,
    replyKind: verb === "show" ? "merge.status" : "request.recorded",
    idempotencyClass,
    requestSchemaRef: `viewer.schema.json#/$defs/merge${verb.charAt(0).toUpperCase()}${verb.slice(1)}Request`,
    replySchemaRef: `viewer.schema.json#/$defs/${reply}`,
    bindings: [
      { route, audience: "feed", ...call },
      { route, audience: "auth", ...call },
    ],
  };
}

export const operationsPart3: readonly OperationEntry[] = [
  {
    opId: "OP-EFF-10",
    kind: "merge.send",
    route: "POST /v1/merge/send",
    audience: "host",
    direction: "client-to-hub",
    version: 1,
    scope: "later",
    idempotencyClass: "at-most-once-no-retry",
    requestKind: "merge.send",
    requestSchemaRef: "effects.schema.json#/$defs/publisherMergeRequest",
    replyKind: "merge.send.reply",
    replySchemaRef: "effects.schema.json#/$defs/publisherMergeReply",
  },
  {
    opId: "OP-EXT-18",
    kind: "host.config.manage",
    route: "POST /feed/fleet/hosts/:hostId/config",
    audience: "feed",
    direction: "client-to-hub",
    version: 1,
    scope: "later",
    idempotencyClass: "keyed-replay",
    bindings: [
      {
        route: "POST /feed/fleet/hosts/:hostId/config",
        audience: "feed",
        direction: "client-to-hub",
        version: 1,
      },
      {
        route: "POST /feed/fleet/hosts/:hostId/config",
        audience: "auth",
        direction: "client-to-hub",
        version: 1,
      },
    ],
    subOperations: [
      {
        route: "POST /v1/config/get",
        audience: "host",
        direction: "client-to-hub",
        idempotencyClass: "read-idempotent",
      },
    ],
  },
  {
    opId: "OP-EXT-19",
    kind: "host.ownership.reassign",
    route: "POST /feed/fleet/hosts/:hostId/ownership",
    audience: "feed",
    direction: "client-to-hub",
    version: 1,
    scope: "later",
    idempotencyClass: "keyed-replay",
    bindings: [
      {
        route: "POST /feed/fleet/hosts/:hostId/ownership",
        audience: "feed",
        direction: "client-to-hub",
        version: 1,
      },
      {
        route: "POST /feed/fleet/hosts/:hostId/ownership",
        audience: "auth",
        direction: "client-to-hub",
        version: 1,
      },
    ],
  },
  mergeOperation("OP-VIEW-16", "wish", "keyed-replay", "requestRecordedReply"),
  mergeOperation(
    "OP-VIEW-17",
    "withdraw",
    "keyed-replay",
    "requestRecordedReply",
  ),
  mergeOperation("OP-VIEW-18", "show", "read-idempotent", "mergeStatusReply"),
  {
    opId: "OP-WORK-11",
    kind: "merge.check",
    route: "stdio",
    audience: "local",
    direction: "dispatcher-to-worker",
    version: 1,
    scope: "later",
    idempotencyClass: "local-one-use-handoff",
    requestSchemaRef: "worker.schema.json#/$defs/mergeCheckOrder",
    replySchemaRef: "worker.schema.json#/$defs/mergeCheckProposedReply",
  },
];
