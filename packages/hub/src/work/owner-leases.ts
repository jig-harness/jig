// Scope: a host acquiring the single writer's owner lease of a repository it
// has opted into (OP-HOST-09). Storage decides eligibility, scope, the former
// owner's drain, the next generation and the replay of a repeated request.
import { isOwnerLeaseAcquireRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import { WORK_LEASE_MS } from "../storage/lease.ts";
import { OWNER_DRAIN_MS } from "../storage/owner-leases.ts";
import { callingHost, granted } from "./leases.ts";

export function ownerLeaseHandlers(
  context: IdentityContext,
): Record<"owner.lease.acquire", HubHandler> {
  const { hub, now } = context;
  return {
    async "owner.lease.acquire"(request) {
      const { message } = request;
      if (!isOwnerLeaseAcquireRequest(message))
        throw new RequestRefusal("invalid-request");
      const { repo, grantRevision, idempotencyKey } = message.payload;
      const host = callingHost(context, request);
      const result = await hub.grantOwnerLease({
        ...host,
        id: message.id,
        idempotencyKey,
        repository: repo,
        grantRevision,
        leaseId: context.random(16).toString("hex"),
        expiresAtMs: host.nowMs + WORK_LEASE_MS,
      });
      if (!result.ok && result.code === "lease-unavailable")
        throw new RequestRefusal("exclusivity-held");
      const { value } = granted(result);
      return reply(context, message, "owner.lease.granted", {
        repo,
        ...value,
        drainMarginMs: OWNER_DRAIN_MS,
        serverTimeMs: now(),
      });
    },
  };
}
