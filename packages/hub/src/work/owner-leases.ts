// Scope: a host acquiring the single writer's owner lease of a repository it
// has opted into (OP-HOST-09). Storage decides eligibility, scope, the former
// owner's drain and the next generation under the work partition's lock.
import { isOwnerLeaseAcquireRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import { WORK_LEASE_MS } from "../storage/lease.ts";

export const OWNER_DRAIN_MS = 60_000;

/** The caller's credential, active incarnation and grant. */
function callingHost(context: IdentityContext, request: HubRequest) {
  const { principal } = request;
  if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
  const { credentialId, incarnation } = principal;
  const found = context.hub.findCredential(credentialId);
  if (!found?.live) throw new RequestRefusal("credential-revoked");
  return {
    hostId: found.enrollment.hostId,
    boot: incarnation,
    nowMs: context.now(),
  };
}

export function ownerLeaseHandlers(
  context: IdentityContext,
): Record<"owner.lease.acquire", HubHandler> {
  const { hub, now } = context;
  return {
    async "owner.lease.acquire"(request) {
      const { message } = request;
      if (!isOwnerLeaseAcquireRequest(message))
        throw new RequestRefusal("invalid-request");
      const { payload } = message;
      const host = callingHost(context, request);
      const leaseId = context.random(16).toString("hex");
      const leaseExpiresAtMs = now() + WORK_LEASE_MS;
      let generation = 0;
      const result = await hub.acquireOwnerLease(
        {
          repository: payload.repo,
          leaseId,
          hostId: host.hostId,
          boot: host.boot,
          grantRevision: payload.grantRevision,
          nowMs: host.nowMs,
          expiresAtMs: leaseExpiresAtMs,
        },
        (granted) => {
          generation = granted;
        },
      );
      if (!result.ok) {
        switch (result.code) {
          case "owner-ineligible":
            throw new RequestRefusal("owner-ineligible");
          case "outside-scope":
            throw new RequestRefusal("outside-scope");
          case "grant-unavailable":
          case "grant-stale":
            throw new RequestRefusal("grant-stale");
          case "lease-expired":
            throw new RequestRefusal("lease-expired");
          case "quarantine-active":
            throw new RequestRefusal("quarantine-active", 2_000);
          case "rate-limited":
            throw new RequestRefusal("rate-limited");
          case "incarnation-fenced":
            throw new RequestRefusal("incarnation-fenced");
          case "lease-unavailable":
            throw new RequestRefusal("exclusivity-held");
          case "busy":
            throw new RequestRefusal("hub-busy", 1_000);
          default:
            throw new RequestRefusal("recovery-paused", 2_000);
        }
      }
      return reply(context, message, "owner.lease.granted", {
        repo: payload.repo,
        ownerLeaseId: leaseId,
        ownerGeneration: generation,
        leaseExpiresAtMs,
        drainMarginMs: OWNER_DRAIN_MS,
        serverTimeMs: now(),
      });
    },
  };
}
