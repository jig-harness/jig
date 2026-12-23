// Scope: the requests by which an enrolled host takes offered work, keeps it
// and gives it back (OP-HOST-04 to OP-HOST-06). Storage decides each under the
// work partition's lock; these only say who asks and put the answer on the wire.
import {
  isLeaseReleaseRequest,
  isLeaseRenewRequest,
  isWorkClaimRequest,
  isWorkDeclineRequest,
  type WorkOfferedEvent,
} from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { type RefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { Decision } from "../storage/connection.ts";
import { WORK_LEASE_MS } from "../storage/lease.ts";

export type OfferedTarget = WorkOfferedEvent["payload"]["target"];

export interface LeaseHandlerOptions extends IdentityContext {
  /** What an offer asks for, as the host was told. The offer's writer keeps it. */
  readonly offeredTarget: (offerId: string) => OfferedTarget | undefined;
}

/** The feed negotiates the pickup label. Every host can read the claim reply. */
function grantTarget(target: OfferedTarget): OfferedTarget {
  if (target.targetKind !== "followup") return target;
  const {
    clearStateLabels: _cleanup,
    pickupLabel: _label,
    ...compatible
  } = target;
  return compatible;
}

type Refused = Extract<Decision, { ok: false }>;

/** Each storage refusal a host can act on, by its name on the wire. */
const REFUSED: Partial<Record<Refused["code"], RefusalCode>> = {
  "attempt-closed": "attempt-closed",
  "combination-refused": "version-incompatible",
  "exclusive-target-conflict": "exclusivity-held",
  "grant-stale": "grant-stale",
  "grant-unavailable": "grant-stale",
  "key-reused": "key-reused",
  "lease-expired": "lease-expired",
  "not-found": "not-found",
  "outside-scope": "outside-scope",
  "owner-ineligible": "owner-ineligible",
  "stale-evidence": "stale-revision",
  "work-unavailable": "offer-expired",
};

export function granted<Result extends Decision>(
  result: Result,
): Extract<Result, { ok: true }> {
  if (result.ok) return result as Extract<Result, { ok: true }>;
  const { code } = result;
  if (code === "busy") throw new RequestRefusal("hub-busy", 1_000);
  if (code === "quarantine-active")
    throw new RequestRefusal("quarantine-active", 2_000);
  const refusal = REFUSED[code];
  throw refusal
    ? new RequestRefusal(refusal)
    : new RequestRefusal("recovery-paused", 2_000);
}

/** The current enrollment of a caller whose host signature was verified. */
export function callingEnrollment(
  hub: IdentityContext["hub"],
  { principal }: HubRequest,
) {
  if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
  const { credentialId, incarnation, authorityGeneration } = principal;
  const found = hub.findCredential(credentialId);
  if (!found?.live) throw new RequestRefusal("credential-revoked");
  return { enrollment: found.enrollment, incarnation, authorityGeneration };
}

/** The caller as the Hub knows it: its host, incarnation and enabled grant. */
export function callingHost(
  { hub, now }: Pick<IdentityContext, "hub" | "now">,
  request: HubRequest,
) {
  const { enrollment, incarnation, authorityGeneration } = callingEnrollment(
    hub,
    request,
  );
  const { hostId, grantRevision } = enrollment;
  return {
    hostId,
    boot: incarnation,
    grantRevision,
    authorityGeneration,
    nowMs: now(),
  };
}

export function leaseHandlers(
  context: LeaseHandlerOptions,
): Record<
  "work.claim" | "work.decline" | "lease.renew" | "lease.release",
  HubHandler
> {
  const { hub, instance, now } = context;

  return {
    async "work.decline"(request) {
      const { message } = request;
      if (!isWorkDeclineRequest(message))
        throw new RequestRefusal("invalid-request");
      const host = callingHost(context, request);
      const { value: recordedAtMs } = granted(
        await hub.declineOffer({ ...host, ...message.payload, id: message.id }),
      );
      return reply(context, message, "work.declined", {
        offerId: message.payload.offerId,
        recordedAtMs,
      });
    },

    async "work.claim"(request) {
      const { message } = request;
      if (!isWorkClaimRequest(message))
        throw new RequestRefusal("invalid-request");
      const { ownerLeaseId, ownerGeneration, ...claim } = message.payload;
      // Owner duties are claimed under an owner lease, and the Hub offers none yet.
      if (ownerLeaseId !== undefined || ownerGeneration !== undefined)
        throw new RequestRefusal("outside-scope");
      const host = callingHost(context, request);
      // Asked first, so that a claim nobody could answer grants nothing.
      const target = context.offeredTarget(claim.offerId);
      if (!target) throw new RequestRefusal("offer-expired");
      const pending =
        context.providerRefusal &&
        hub.pendingOfferedWork({ ...host, ...claim });
      const providerRefusal = pending
        ? await context.providerRefusal?.(pending, request.signal)
        : undefined;
      const { value, changed } = granted(
        await hub.claimWork(
          {
            ...host,
            ...claim,
            id: message.id,
            leaseId: context.random(16).toString("hex"),
            expiresAtMs: now() + WORK_LEASE_MS,
          },
          providerRefusal,
        ),
      );
      return reply(context, message, "work.granted", {
        instanceId: instance.instanceId,
        hostId: host.hostId,
        incarnation: host.boot,
        authorityGeneration: host.authorityGeneration,
        workId: value.workId,
        attempt: value.attempt,
        leaseId: value.leaseId,
        leaseExpiresAtMs: value.leaseExpiresAtMs,
        evidenceRevision: value.evidenceRevision,
        evaluationGeneration: value.evaluationGeneration,
        grantRevision: claim.grantRevision,
        target: grantTarget(target),
        serverTimeMs: now(),
        ...(changed ? {} : { replayed: true }),
      });
    },

    async "lease.renew"(request) {
      const { message } = request;
      if (!isLeaseRenewRequest(message))
        throw new RequestRefusal("invalid-request");
      const { leases, ownerLeases = [] } = message.payload;
      const asked = leases.length + ownerLeases.length;
      if (asked < 1 || asked > 200) throw new RequestRefusal("invalid-request");
      const host = callingHost(context, request);
      const { value } = granted(await hub.renewLeases({ ...host, leases }));
      const owned =
        ownerLeases.length > 0
          ? granted(await hub.renewOwnerLeases({ ...host, ownerLeases })).value
          : undefined;
      return reply(context, message, "lease.renewed", {
        serverTimeMs: now(),
        results: value,
        ...(owned ? { ownerResults: owned } : {}),
      });
    },

    async "lease.release"(request) {
      const { message } = request;
      if (!isLeaseReleaseRequest(message))
        throw new RequestRefusal("invalid-request");
      const { payload } = message;
      const host = callingHost(context, request);
      if (!("leaseId" in payload)) throw new RequestRefusal("not-found");
      const { value } = granted(
        await hub.releaseLease({ ...host, ...payload, id: message.id }),
      );
      return reply(context, message, "lease.released", value);
    },
  };
}
