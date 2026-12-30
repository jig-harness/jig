// Scope: the requests by which an enrolled host asks for an effect and reports
// what became of it (OP-EFF-01 to OP-EFF-04, OP-EFF-08 and OP-EFF-09). The
// storage decides each of them in one transaction, which checks the host's
// grant and lease again. Nothing here remembers a decision.
import {
  type EffectReserveRequest,
  type EffectTarget,
  isEffectAbandonRequest,
  isEffectConsumeRequest,
  isEffectEscalateRequest,
  isEffectReconcileRequest,
  isEffectReserveRequest,
  isEffectStatusRequest,
} from "@jig/protocol/contract";
import { effectDigest } from "@jig/protocol/effect-journal";
import { isSentTextRequest } from "@jig/protocol/sent-text";
import { readPublicKey } from "@jig/protocol/host-proof";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { type RefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubReply, HubRequest } from "../server/types.ts";
import type { StorageRefusal } from "../storage/connection.ts";
import type { SpendRefusal } from "../storage/launch-spend.ts";
import { UNREAD_PROVIDER_POLICY } from "../intake/github-provider-policy.ts";
import { keepWorkProviderRefusal } from "../storage/provider-refusal.ts";
import { pullRepositoryId } from "../storage/repo-hold-labels.ts";
import { unknownWrites } from "./unknown-writes.ts";

/** How long GitHub may take while the machine waits for this answer. */
const LOOK_MS = 2_500;
/** A reservation lives a minute, and its effect then has a minute to show. */
const EVIDENCE_MS = 120_000;
const RETRY_MS = 1_000;

type Operation =
  | "effect.reserve"
  | "effect.consume"
  | "effect.status"
  | "effect.reconcile"
  | "effect.abandon"
  | "effect.sent-text"
  | "effect.escalate";

/** The refusals that answer whether the effect may happen. */
const REFUSED = {
  "lease-lost": "lease-lost",
  "lease-expired": "lease-expired",
  "attempt-closed": "attempt-closed",
  "already-consumed": "already-consumed",
  "reservation-expired": "reservation-expired",
  "reconciliation-proof-invalid": "reconciliation-proof-invalid",
  "escalation-required": "reconciliation-proof-invalid",
  "proposal-mismatch": "proposal-mismatch",
  "key-reused": "key-reused",
  "effect-forbidden": "effect-forbidden",
  "exclusive-target-conflict": "exclusivity-held",
  "stale-evidence": "stale-revision",
  "grant-stale": "grant-stale",
} as const satisfies Partial<Record<StorageRefusal, string>>;

export function requestRefusal(code: StorageRefusal): RequestRefusal {
  const known: Partial<Record<StorageRefusal, RefusalCode>> = {
    "not-found": "not-found",
    "already-consumed": "already-consumed",
    "key-reused": "key-reused",
    "grant-stale": "grant-stale",
    "incarnation-fenced": "incarnation-fenced",
    "owner-ineligible": "owner-ineligible",
    "combination-refused": "version-incompatible",
    "reconciliation-proof-invalid": "reconciliation-proof-invalid",
    "escalation-required": "reconciliation-proof-invalid",
    // The storage found no unsettled effect of this host under these names.
    "lease-lost": "reconciliation-proof-invalid",
  };
  if (code === "busy") return new RequestRefusal("hub-busy", RETRY_MS);
  // Nothing speaks against the effect yet. The host asks again after the read.
  if (code === "evidence-unread")
    return new RequestRefusal(
      "hub-busy",
      RETRY_MS,
      undefined,
      "The Hub is still reading a change of the issue",
    );
  if (code === "quarantine-active")
    return new RequestRefusal("quarantine-active", RETRY_MS);
  const found = known[code];
  return found
    ? new RequestRefusal(found)
    : new RequestRefusal("recovery-paused", RETRY_MS);
}

const targetRepository = (target: EffectTarget): string | undefined =>
  "repo" in target ? target.repo : undefined;

/** The enrolled dispatcher behind a request, as the storage knows it. */
export function callingDispatcher(
  { hub, now }: Pick<IdentityContext, "hub" | "now">,
  { principal }: HubRequest,
) {
  if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
  const found = hub.findCredential(principal.credentialId);
  if (!found?.live) throw new RequestRefusal("credential-revoked");
  const { enrollment, credential } = found;
  if (enrollment.role !== "dispatcher")
    throw new RequestRefusal("outside-scope");
  return {
    enrollment,
    publicKey: credential.publicKey,
    host: {
      hostId: enrollment.hostId,
      boot: principal.incarnation,
      grantRevision: enrollment.grantRevision,
      authorityGeneration: principal.authorityGeneration,
      nowMs: now(),
    },
  };
}

export function effectHandlers(
  context: IdentityContext,
): Record<Operation, HubHandler> {
  const { hub, now, dashboardApprovalHosts } = context;
  const writes = unknownWrites(context);

  const caller = (request: HubRequest) => callingDispatcher(context, request);

  function refused(
    message: { readonly id: string },
    asked: {
      readonly workId: string;
      readonly attempt: number;
      readonly expectedEvidenceRevision: number;
      readonly reservationId?: string;
    },
    code: StorageRefusal,
  ): HubReply {
    if (!Object.hasOwn(REFUSED, code)) throw requestRefusal(code);
    const { workId, attempt, expectedEvidenceRevision, reservationId } = asked;
    return {
      ...reply(context, message, "effect.refused", {
        workId,
        attempt,
        ...(reservationId === undefined ? {} : { reservationId }),
        expectedEvidenceRevision,
        currentEvidenceRevision:
          hub.workEvidenceRevision(workId) ?? expectedEvidenceRevision,
        code: REFUSED[code as keyof typeof REFUSED],
      }),
      status: code === "grant-stale" ? 403 : 409,
    };
  }

  /** An account that is out of budget can pay again later, so the host is told
   * why and when. Any other refusal is about the effect. */
  function notReserved(
    message: Parameters<typeof refused>[0],
    asked: Parameters<typeof refused>[1],
    result: SpendRefusal | { readonly code: StorageRefusal },
  ): HubReply {
    if ("reason" in result)
      throw new RequestRefusal(
        "budget-exhausted",
        result.retryMs,
        undefined,
        result.reason,
      );
    return refused(message, asked, result.code);
  }

  /** One of this host's own effects. Another host's does not exist for it. */
  function owned(hostId: string, reservationId: string | undefined) {
    const effect =
      reservationId === undefined ? undefined : hub.effectStatus(reservationId);
    if (reservationId === undefined || effect?.hostId !== hostId)
      throw new RequestRefusal("not-found");
    return { ...effect, reservationId };
  }

  /** What the Hub does not support yet is refused before it is reserved. */
  function checkReserve(
    { payload }: EffectReserveRequest,
    repositories: readonly string[],
  ) {
    const { target } = payload;
    const repository = targetRepository(target);
    if (repository !== undefined && !repositories.includes(repository))
      throw new RequestRefusal("outside-scope");
    if ("reviewAssignment" in target) return false;
    switch (payload.effectKind) {
      case "launch":
      case "git.push":
        return true;
      case "forge.write":
        return ["pr-open", "reply-thread", "resolve-thread"].includes(
          payload.target.action,
        );
      // The storage knows which issue a follow-up may change, and how.
      case "tracker.write":
        return true;
      // Nothing yet checks which pull request the attempt may merge.
      case "pr.merge":
        return false;
    }
  }

  const tip = (hostId: string, boot: string) => {
    const { seq, digest } = hub.burnTip(hostId, boot);
    return { lastAnchoredJournalSeq: seq, lastAnchoredTipDigest: digest };
  };

  async function launchProviderRefusal(
    input: Parameters<typeof hub.reservedLaunchOffer>[0],
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (!context.providerRefusal) return undefined;
    const offer = hub.reservedLaunchOffer(input);
    if (offer === undefined) return undefined;
    return offer
      ? context.providerRefusal(offer, signal)
      : UNREAD_PROVIDER_POLICY;
  }

  return {
    async "effect.reserve"(request) {
      const { message } = request;
      if (!isEffectReserveRequest(message))
        throw new RequestRefusal("invalid-request");
      const { host, enrollment } = caller(request);
      const { payload } = message;
      if (!checkReserve(message, enrollment.scope.repositories))
        return refused(message, payload, "effect-forbidden");
      if (
        payload.effectDigest !== effectDigest(payload) ||
        payload.target.bindingAuthorityGeneration !== host.authorityGeneration
      )
        throw new RequestRefusal("invalid-request");
      const { target } = payload;
      const repo = pullRepositoryId(payload.workId);
      const authorizedParking =
        "action" in target &&
        target.action === "park-issue" &&
        target.sourceInstanceId === "github.com" &&
        repo
          ? await context.githubParking?.(repo, enrollment.scope.repositories)
          : undefined;
      const authorizedCloseLabels =
        "action" in target &&
        target.action === "state-transition" &&
        target.sourceInstanceId === "github.com" &&
        target.removeLabels?.length &&
        repo
          ? await context.githubCloseLabels?.(
              repo,
              enrollment.scope.repositories,
            )
          : undefined;
      const result = await hub.reserveEffect(
        {
          ...host,
          ...payload,
          id: message.id,
          reservationId: context.random(16).toString("hex"),
          evidenceDeadlineAtMs: host.nowMs + EVIDENCE_MS,
        },
        dashboardApprovalHosts,
        {
          ...(authorizedParking ? { parking: authorizedParking } : {}),
          ...(authorizedCloseLabels
            ? { closeLabels: authorizedCloseLabels }
            : {}),
        },
      );
      if (!result.ok) return notReserved(message, payload, result);
      const { workId, attempt, effectKind } = payload;
      return reply(context, message, "effect.reserved", {
        ...result.value,
        workId,
        attempt,
        effectKind,
        serverTimeMs: now(),
      });
    },

    async "effect.consume"(request) {
      const { message } = request;
      if (!isEffectConsumeRequest(message))
        throw new RequestRefusal("invalid-request");
      const { host } = caller(request);
      const { payload } = message;
      const input = { ...host, ...payload, id: message.id };
      const policy = await launchProviderRefusal(input, request.signal);
      if (policy !== undefined) {
        await keepWorkProviderRefusal(hub, payload.workId, policy);
        return refused(message, payload, "effect-forbidden");
      }
      const result = await hub.consumeEffect(input, dashboardApprovalHosts);
      if (!result.ok) return refused(message, payload, result.code);
      // The listener signs this very receipt once, so it must stay the same object.
      return reply(context, message, "effect.admitted", result.value);
    },

    "effect.status"(request) {
      const { message } = request;
      if (!isEffectStatusRequest(message))
        throw new RequestRefusal("invalid-request");
      const { hostId } = caller(request).host;
      const { payload } = message;
      const effect = owned(
        hostId,
        "reservationId" in payload
          ? payload.reservationId
          : hub.reservationFor(hostId, payload.idempotencyKey),
      );
      return reply(context, message, "effect.status", {
        reservationId: effect.reservationId,
        ...(effect.invocationId === null
          ? {}
          : { invocationId: effect.invocationId }),
        workId: effect.workId,
        attempt: effect.attempt,
        effectKind: effect.effectKind,
        state: effect.state,
        exclusivityHeld: effect.exclusivityHeld,
        ...(effect.admittedAtMs === null
          ? {}
          : { admittedAtMs: effect.admittedAtMs }),
        evidenceDeadlineAtMs: effect.evidenceDeadlineAtMs,
        ...tip(hostId, effect.boot),
        serverTimeMs: now(),
      });
    },

    async "effect.reconcile"(request) {
      const { message } = request;
      if (!isEffectReconcileRequest(message))
        throw new RequestRefusal("invalid-request");
      const { host, publicKey } = caller(request);
      const { payload } = message;
      const { reservationId, invocationId, idempotencyKey } = payload;
      const { workId, attempt, boot } = owned(host.hostId, reservationId);
      const settlement = {
        ...host,
        id: message.id,
        idempotencyKey,
        reservationId,
        invocationId,
        workId,
        attempt,
      };
      let state: string;
      if (
        payload.resolution === "confirmed-absent" &&
        payload.absenceEvidence.kind === "local-burn-attestation"
      ) {
        const key = readPublicKey("Ed25519", publicKey);
        if (!key) throw new RequestRefusal("internal-defect");
        const burned = await hub.reconcileLocalBurn({
          ...settlement,
          proof: payload.absenceEvidence,
          publicKey: key,
        });
        if (!burned.ok) throw requestRefusal(burned.code);
        ({ state } = burned.value);
      } else {
        const {
          idempotencyKey: _key,
          reservationId: _reservation,
          invocationId: _invocation,
          ...reported
        } = payload;
        const settled = await hub.settleEffect(settlement, reported);
        if (!settled.ok) throw requestRefusal(settled.code);
        ({ state } = settled);
      }
      return reply(context, message, "effect.reconciled", {
        reservationId,
        invocationId,
        state,
        exclusivityReleased: state !== "running",
        ...tip(host.hostId, boot),
        recordedAtMs: now(),
      });
    },

    async "effect.abandon"(request) {
      const { message } = request;
      if (!isEffectAbandonRequest(message))
        throw new RequestRefusal("invalid-request");
      const { host } = caller(request);
      const { reservationId, workId, attempt, idempotencyKey } =
        message.payload;
      const result = await hub.abandonEffect({
        ...host,
        id: message.id,
        idempotencyKey,
        reservationId,
        workId,
        attempt,
      });
      if (!result.ok) throw requestRefusal(result.code);
      return reply(context, message, "effect.abandoned", {
        reservationId,
        abandonedAtMs: now(),
      });
    },

    async "effect.sent-text"(request) {
      const { message } = request;
      if (!isSentTextRequest(message))
        throw new RequestRefusal("invalid-request");
      const { host } = caller(request);
      const { reservationId, invocationId, sent } = message.payload;
      const { workId, attempt } = owned(host.hostId, reservationId);
      const result = await hub.recordSentText({
        ...host,
        reservationId,
        invocationId,
        workId,
        attempt,
        sent,
      });
      if (!result.ok) throw requestRefusal(result.code);
      return reply(context, message, "effect.sent-text", {
        reservationId,
        recordedAtMs: now(),
      });
    },

    async "effect.escalate"(request) {
      const { message } = request;
      if (!isEffectEscalateRequest(message))
        throw new RequestRefusal("invalid-request");
      const { host } = caller(request);
      const { reservationId, invocationId, idempotencyKey } = message.payload;
      const { reason, observedStateSummary } = message.payload;
      const { workId, attempt } = owned(host.hostId, reservationId);
      // Nobody is asked about a write that GitHub plainly shows.
      const looked = await writes.before(reservationId, {
        withinMs: LOOK_MS,
        signal: request.signal,
      });
      const result = await hub.escalateEffect({
        ...host,
        id: message.id,
        idempotencyKey,
        reservationId,
        invocationId,
        workId,
        attempt,
        reason,
        summary: observedStateSummary,
      });
      if (!result.ok) throw requestRefusal(result.code);
      await looked.settle();
      return reply(context, message, "effect.escalated", {
        reservationId,
        invocationId,
        inboxItemId: `effect:${reservationId}`,
        exclusivityHeld: true,
        recordedAtMs: now(),
      });
    },
  };
}
