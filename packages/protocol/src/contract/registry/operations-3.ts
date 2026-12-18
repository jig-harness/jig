// Scope: operations of the hosted hub contract's registry, part 3 of 3.
import type { OperationEntry } from "./entry.ts";

export const operationsPart3: readonly OperationEntry[] = [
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
];
