// Scope: the three requests of a host that has no credential yet (OP-ID-02,
// OP-ID-04 and OP-ID-05). An administrator's approval stands between them.
import {
  type HostScope,
  isJoinRedeemRequest,
  isJoinStartRequest,
  isJoinStatusRequest,
  type JoinStartRequest,
} from "@jig/protocol/contract";
import {
  keyFingerprint,
  readPublicKey,
  sealCredential,
} from "@jig/protocol/host-proof";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import { hostPartition } from "../storage/records.ts";
import { approvedJoin } from "./authentication.ts";
import { type IdentityContext, joinGrantToken, secretHash } from "./context.ts";
import { accepted } from "./refusals.ts";

// Left out: characters a person misreads when comparing two screens.
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const POLL_MS = 3_000;

const hex = (context: IdentityContext) => context.random(16).toString("hex");

/** 32 letters divide a byte evenly, so every code is equally likely. */
const userCode = (context: IdentityContext) =>
  Array.from(
    context.random(8),
    (byte) => CODE_LETTERS[byte % CODE_LETTERS.length],
  ).join("");

export function reply(
  context: IdentityContext,
  request: { readonly id: string },
  kind: string,
  payload: object,
) {
  return {
    status: 200,
    message: { kind, v: 1, id: hex(context), replyTo: request.id, payload },
  };
}

/** A public key that matches the fingerprint sent with it. */
export function checkKey(
  curve: "Ed25519" | "X25519",
  wire: string,
  fingerprint: string,
) {
  const key = readPublicKey(curve, wire);
  if (!key || keyFingerprint(wire) !== fingerprint)
    throw new RequestRefusal("invalid-request");
  return key;
}

/** A dispatcher runs work and an integration reports sources. Neither may ask
 * for the other's access. */
function scopeFits(role: "dispatcher" | "integration", scope: HostScope) {
  return role === "integration"
    ? scope.queues.length === 0
    : !scope.integrationNamespaces?.length && !scope.sourceBindings?.length;
}

function checkJoin({ payload }: JoinStartRequest) {
  const { role, hostMode, requestedScope } = payload;
  checkKey("Ed25519", payload.publicKey, payload.keyFingerprint);
  checkKey(
    "X25519",
    payload.encryptionPublicKey,
    payload.encryptionKeyFingerprint,
  );
  if (role !== hostMode || !scopeFits(role, requestedScope))
    throw new RequestRefusal("invalid-request");
}

export function joinHandlers(
  context: IdentityContext,
): Record<"join.start" | "join.status" | "join.redeem", HubHandler> {
  const { hub, instance, now } = context;

  /** Two open joins never show one code. Draw again on the rare repeat. */
  async function startJoin(request: JoinStartRequest, pollToken: string) {
    const { hostMode: _same, ...terms } = request.payload;
    for (let draw = 0; ; draw += 1) {
      const started = await hub.startJoin({
        ...terms,
        joinId: hex(context),
        pollTokenHash: secretHash(pollToken),
        userCode: userCode(context),
      });
      if (started.ok || started.code !== "host-conflict" || draw === 3)
        return accepted(started).join;
    }
  }

  return {
    async "join.start"({ message }) {
      if (!isJoinStartRequest(message))
        throw new RequestRefusal("invalid-request");
      checkJoin(message);
      const pollToken = context.random(32).toString("base64url");
      const join = await startJoin(message, pollToken);
      return reply(context, message, "join.started", {
        joinId: join.joinId,
        pollToken,
        userCode: join.userCode,
        verificationUri: context.dashboardOrigin,
        pollIntervalMs: POLL_MS,
        expiresAtMs: join.expiresAtMs,
        challenge: join.challenge,
      });
    },

    "join.status"({ message }) {
      if (!isJoinStatusRequest(message))
        throw new RequestRefusal("invalid-request");
      const { joinId, challenge } = message.payload;
      const join = hub.findJoin(joinId);
      if (!join) throw new RequestRefusal("not-found");
      const { approval, expiresAtMs } = join;
      // A redeemed approval is spent, which leaves the poller nothing to do.
      const open = expiresAtMs > now() && join.status !== "redeemed";
      const status =
        join.status === "denied" ? "denied" : open ? join.status : "expired";
      return reply(context, message, "join.status", {
        joinId,
        status,
        challenge,
        ...(status === "pending" ? { retryMs: POLL_MS } : {}),
        ...(status === "approved" && approval
          ? {
              joinGrantToken: joinGrantToken(context, join, approval),
              redeemChallenge: approval.redeemChallenge,
            }
          : {}),
      });
    },

    async "join.redeem"({ message }) {
      if (!isJoinRedeemRequest(message))
        throw new RequestRefusal("invalid-request");
      const { join, approval } = approvedJoin(context, message);
      const { hostId, scope } = approval;
      const recipient = checkKey(
        "X25519",
        join.encryptionPublicKey,
        join.encryptionKeyFingerprint,
      );
      const credentialId = hex(context);
      const secret = context.random(32).toString("base64url");
      accepted(await hub.addPartition(hostPartition(hostId)));
      const { enrollment } = accepted(
        await hub.redeemJoin({
          joinId: join.joinId,
          boot: message.payload.initialIncarnation,
          credentialId,
          credentialHash: secretHash(secret),
        }),
      );
      accepted(await hub.propagateGrant(hostId));
      return reply(context, message, "join.redeemed", {
        instanceId: instance.instanceId,
        hostId,
        activeIncarnation: enrollment.boot,
        credentialId,
        sealedCredential: sealCredential(
          secret,
          recipient,
          `${instance.instanceId}\n${credentialId}`,
        ),
        grantRevision: enrollment.grantRevision,
        grantExpiresAtMs: enrollment.grantExpiresAtMs,
        scope,
      });
    },
  };
}
