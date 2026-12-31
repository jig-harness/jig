// Scope: the requests an enrolled host makes about itself (OP-ID-06 to
// OP-ID-08): hello with its process incarnation, a replacement credential and
// leaving. Each answers only after every partition holds what it reports.
import {
  type HostHelloRequest,
  isCredentialRefreshRequest,
  isHostHelloRequest,
  isHostLeaveRequest,
} from "@jig/protocol/contract";
import { sealCredential } from "@jig/protocol/host-proof";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { SaidPackages } from "../storage/claim-facts.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import { type IdentityContext, secretHash } from "./context.ts";
import { checkKey, reply } from "./joins.ts";
import { accepted } from "./refusals.ts";

export function enrolledCaller({ principal }: HubRequest) {
  if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
  return principal;
}

/** What the host says it is may be less than its approval, never more. */
function checkClaims(
  payload: HostHelloRequest["payload"],
  enrollment: StoredEnrollment,
) {
  const { hostKind, totalSlots } = payload;
  if (!payload.protocolVersions.includes(1))
    throw new RequestRefusal("version-incompatible");
  if (
    payload.hostMode !== enrollment.role ||
    (hostKind !== undefined && hostKind !== enrollment.hostKind) ||
    (totalSlots !== undefined && totalSlots > enrollment.totalSlots) ||
    (payload.ownerEligible && !enrollment.ownerEligible)
  )
    throw new RequestRefusal("outside-scope");
}

/** Make the caller's process the active one of its host and say where it stands.
 * Both versions of the hello do this. */
export async function hostHello(
  { hub, instance, now }: IdentityContext,
  request: HubRequest,
  payload: HostHelloRequest["payload"],
  packages: SaidPackages,
) {
  const { credentialId, incarnation } = enrolledCaller(request);
  const found = hub.findCredential(credentialId);
  if (!found?.live) throw new RequestRefusal("credential-revoked");
  checkClaims(payload, found.enrollment);
  const { enrollment, ...advance } = accepted(
    await hub.advanceIncarnation(
      credentialId,
      incarnation,
      payload.previousIncarnation,
      packages,
    ),
  );
  const { hostId } = enrollment;
  accepted(await hub.propagateGrant(hostId));
  const { active, endsAtMs } = hub.quarantine();
  return {
    instanceId: instance.instanceId,
    hostId,
    incarnation,
    ...("fencedIncarnation" in advance && advance.fencedIncarnation
      ? { fencedIncarnation: advance.fencedIncarnation }
      : {}),
    grantRevision: enrollment.grantRevision,
    grantExpiresAtMs: enrollment.grantExpiresAtMs,
    authorityGeneration: instance.generation,
    recoveryEpoch: hub.fence.recoveryEpoch,
    quarantineActive: active,
    quarantineEndsAtMs: endsAtMs,
    scope: enrollment.scope,
    manifestDigest: `sha256:${instance.manifestDigest}`,
    serverTimeMs: now(),
  };
}

export function hostHandlers(
  context: IdentityContext,
): Record<"host.hello" | "credential.refresh" | "host.leave", HubHandler> {
  const { hub, instance } = context;
  return {
    async "host.hello"(request) {
      const { message } = request;
      if (!isHostHelloRequest(message))
        throw new RequestRefusal("invalid-request");
      // Version 1 names no other package, so nothing would stop its work later.
      if (hub.withdrawsDispatcher(message.payload.packageDigest))
        throw new RequestRefusal("version-incompatible");
      return reply(
        context,
        message,
        "host.hello",
        await hostHello(context, request, message.payload, {
          dispatcher: message.payload.packageDigest,
        }),
      );
    },

    async "credential.refresh"(request) {
      const { message } = request;
      if (!isCredentialRefreshRequest(message))
        throw new RequestRefusal("invalid-request");
      const { credentialId: current, incarnation } = enrolledCaller(request);
      const { payload } = message;
      const { newPublicKey, newKeyFingerprint } = payload;
      const { encryptionPublicKey, encryptionKeyFingerprint } = payload;
      const newKey =
        newPublicKey && newKeyFingerprint
          ? { publicKey: newPublicKey, keyFingerprint: newKeyFingerprint }
          : undefined;
      if (newKey) checkKey("Ed25519", newKey.publicKey, newKey.keyFingerprint);
      const credentialId = context.random(16).toString("hex");
      const secret = context.random(32).toString("base64url");
      const sealedCredential =
        encryptionPublicKey && encryptionKeyFingerprint
          ? sealCredential(
              secret,
              checkKey("X25519", encryptionPublicKey, encryptionKeyFingerprint),
              `${instance.instanceId}\n${credentialId}`,
            )
          : undefined;
      const { staged } = accepted(
        await hub.stageCredential({
          credentialId: current,
          boot: incarnation,
          messageId: message.id,
          idempotencyKey: payload.idempotencyKey,
          payload,
          ...(newKey ? { newKey } : {}),
          replacement: {
            credentialId,
            secretHash: secretHash(secret),
            ...(sealedCredential ? { sealedCredential } : {}),
          },
        }),
      );
      return reply(context, message, "credential.refreshed", staged);
    },

    async "host.leave"(request) {
      const { message } = request;
      if (!isHostLeaveRequest(message))
        throw new RequestRefusal("invalid-request");
      const { credentialId } = enrolledCaller(request);
      const { hostId, revocation, alreadyRevoked } = accepted(
        await hub.revokeHost({ credentialId }, message.payload.reason),
      );
      accepted(await hub.propagateGrant(hostId));
      return reply(context, message, "host.left", {
        hostId,
        revokedAtMs: revocation.revokedAtMs,
        alreadyRevoked,
        releasedLeaseCount: revocation.releasedLeases,
      });
    },
  };
}
