// Scope: the proofs behind every host request: the enrolled key, the request
// nonce, the poll token of a join and the proof that redeems an approval.
import { timingSafeEqual, verify } from "node:crypto";
import {
  isJoinRedeemRequest,
  isJoinStatusRequest,
  type JoinRedeemRequest,
} from "@jig/protocol/contract";
import {
  joinRedemptionBytes,
  readJoinGrant,
  readPublicKey,
} from "@jig/protocol/host-proof";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubAuth } from "../server/types.ts";
import { type IdentityContext, joinGrantToken, secretHash } from "./context.ts";

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function checkServing({ hub }: IdentityContext): void {
  if (!hub.serving()) throw new RequestRefusal("recovery-paused");
}

/** The join a valid grant token of this Hub approves, with its proof checked
 * against the stored terms and the key that join holds. */
export function approvedJoin(
  context: IdentityContext,
  { payload }: JoinRedeemRequest,
) {
  const { hub, hubKey, hubKeyFingerprint, instance } = context;
  const { recoveryEpoch } = hub.fence;
  const grant = readJoinGrant(payload.joinGrantToken, hubKey);
  if (!grant) throw new RequestRefusal("signature-invalid");
  if (grant.instanceId !== instance.instanceId)
    throw new RequestRefusal("instance-mismatch");
  if (grant.recoveryEpoch !== recoveryEpoch)
    throw new RequestRefusal("stale-recovery-epoch");
  const join = hub.findJoin(grant.joinId);
  const approval = join?.approval;
  const publicKey = join && readPublicKey("Ed25519", join.publicKey);
  if (
    !join ||
    !approval ||
    !publicKey ||
    !sameText(
      joinGrantToken(context, join, approval),
      payload.joinGrantToken,
    ) ||
    approval.redeemChallenge !== payload.redeemChallenge ||
    join.keyFingerprint !== payload.hostKeyFingerprint ||
    join.encryptionKeyFingerprint !== payload.encryptionKeyFingerprint ||
    hubKeyFingerprint !== payload.hubKeyFingerprint ||
    !verify(
      null,
      joinRedemptionBytes({
        ...payload,
        instanceId: instance.instanceId,
        recoveryEpoch,
      }),
      publicKey,
      Buffer.from(payload.hostProofSignature, "base64url"),
    )
  )
    throw new RequestRefusal("signature-invalid");
  return { join, approval };
}

/** Make a staged credential the host's own. False when the change did not
 * finish, so the request must not act. A revocation that decided first is no
 * obstacle here: the request itself is refused where it decides. */
async function activateReplacement(
  hub: IdentityContext["hub"],
  credentialId: string,
): Promise<boolean> {
  const found = hub.findCredential(credentialId);
  if (!found?.live || !found.credential.staged) return true;
  const activated = await hub.activateCredential(credentialId);
  if (!activated.ok) return activated.code === "credential-revoked";
  return (await hub.propagateGrant(found.enrollment.hostId)).ok;
}

export function hostAuth(
  context: IdentityContext,
): Required<Pick<HubAuth, "credential" | "recordNonce" | "enrollment">> {
  const { hub, instance } = context;
  return {
    credential({ credentialId, path }) {
      checkServing(context);
      const found = hub.findCredential(credentialId);
      const publicKey =
        found && readPublicKey("Ed25519", found.credential.publicKey);
      if (!found || !publicKey) return undefined;
      const { credential, enrollment, live } = found;
      return {
        instanceId: instance.instanceId,
        publicKey,
        incarnation: enrollment.boot,
        audience: enrollment.role === "integration" ? "integration" : "host",
        state: live && credential.revokedAtMs === null ? "active" : "revoked",
        // A host whose credential ran out may still end its own enrollment.
        ...(path === "/v1/leave"
          ? {}
          : { expiresAtMs: credential.expiresAtMs }),
      };
    },

    /** The first request a replacement signs also ends its predecessor, after
     * the signature verified and before the request can act. */
    async recordNonce({ credentialId, nonce, retainUntilAtMs }) {
      const recorded = await hub.recordNonce({
        credentialId,
        nonce,
        retainUntilAtMs,
      });
      if (recorded !== "recorded") return recorded;
      return (await activateReplacement(hub, credentialId))
        ? "recorded"
        : "unavailable";
    },

    enrollment({ message }) {
      checkServing(context);
      if (isJoinStatusRequest(message)) {
        const { joinId, pollToken } = message.payload;
        const join = hub.findJoin(joinId);
        return !!join && sameText(join.pollTokenHash, secretHash(pollToken));
      }
      if (!isJoinRedeemRequest(message)) return false;
      approvedJoin(context, message);
      return true;
    },
  };
}
