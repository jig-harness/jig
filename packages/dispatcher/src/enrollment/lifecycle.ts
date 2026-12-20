// Scope: what an enrolled host asks about itself (OP-ID-06 to OP-ID-08): its
// status, a new process incarnation, a replacement key and leaving. Each
// change is written down before the hub is asked, so it can be asked again.
import { createPrivateKey } from "node:crypto";
import {
  isCredentialRefreshedReply,
  isHostHelloReply,
  isHostLeftReply,
} from "@jig/protocol/contract";
import { keyFingerprint } from "@jig/protocol/host-proof";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import {
  createHubClient,
  type HostClock,
  type HostSigner,
  randomId,
} from "@jig/protocol/hub-client";
import {
  exportKey,
  freshKeys,
  publicWire,
  unsealed,
  waitsItOut,
} from "./join.ts";
import type { Enrollment } from "@jig/protocol/enrollment-file";
import type { EnrollmentState } from "./state.ts";

const LEAVE_PATIENCE_MS = 60_000;

export function signer(
  enrollment: Enrollment,
  incarnation?: string,
): HostSigner {
  return {
    credentialId: enrollment.credentialId,
    incarnation: incarnation ?? enrollment.incarnation,
    authorityGeneration: enrollment.authorityGeneration,
    key: createPrivateKey(enrollment.privateKey),
  };
}

export function hostLifecycle(
  state: EnrollmentState,
  packageDigest: string,
  clock: HostClock,
) {
  /** Say hello, optionally as the incarnation that replaces the current one. */
  async function hello(enrollment: Enrollment) {
    const { nextIncarnation, ...settled } = enrollment;
    const incarnation = nextIncarnation ?? enrollment.incarnation;
    const client = createHubClient(enrollment, clock, enrollment.recoveryEpoch);
    const { payload } = await client.signed(
      "/v1/hello",
      {
        kind: "host.hello",
        v: 1,
        id: randomId(),
        payload: {
          hostMode: enrollment.role,
          packageDigest: `sha256:${packageDigest}`,
          protocolVersions: [1],
          capabilities: [],
          // The approval decides. These commands take no ownership.
          ownerEligible: false,
          ...(nextIncarnation
            ? { previousIncarnation: enrollment.incarnation }
            : {}),
        },
      } as { id: string },
      signer(enrollment, incarnation),
      isHostHelloReply,
    );
    if (
      payload.hostId !== enrollment.hostId ||
      payload.incarnation !== incarnation
    )
      throw new EnrollmentFailure(
        "unverified-reply",
        "The hub answered for another host",
      );
    state.write({
      ...settled,
      incarnation,
      recoveryEpoch: client.epoch(),
      authorityGeneration: payload.authorityGeneration,
      grantRevision: payload.grantRevision,
      grantExpiresAtMs: payload.grantExpiresAtMs,
      scope: payload.scope,
    });
    const { hostId, grantRevision, grantExpiresAtMs, scope } = payload;
    const { quarantineActive, recoveryEpoch } = payload;
    return {
      hostId,
      instanceId: payload.instanceId,
      incarnation,
      ...(payload.fencedIncarnation
        ? { fencedIncarnation: payload.fencedIncarnation }
        : {}),
      grantRevision,
      grantExpiresAtMs,
      scope,
      quarantineActive,
      recoveryEpoch,
    };
  }

  /** Ask for the replacement this host wrote down, or drop it if refused. */
  async function refresh(enrollment: Enrollment) {
    const { rotation, ...current } = enrollment;
    if (!rotation) return enrollment;
    const signing = createPrivateKey(rotation.privateKey);
    const encryption = createPrivateKey(rotation.encryptionKey);
    const newPublicKey = publicWire(signing);
    const encryptionPublicKey = publicWire(encryption);
    const client = createHubClient(enrollment, clock, enrollment.recoveryEpoch);
    const request = {
      kind: "credential.refresh",
      v: 1,
      id: randomId(),
      payload: {
        idempotencyKey: rotation.idempotencyKey,
        newPublicKey,
        newKeyFingerprint: keyFingerprint(newPublicKey),
        encryptionPublicKey,
        encryptionKeyFingerprint: keyFingerprint(encryptionPublicKey),
      },
    };
    try {
      const { payload } = await client.signed(
        "/v1/refresh",
        request,
        signer(enrollment),
        isCredentialRefreshedReply,
      );
      const credentialSecret = unsealed(payload, encryption, enrollment);
      if (!payload.rotatedKey)
        throw new EnrollmentFailure(
          "unverified-reply",
          "The replacement is not for this host",
        );
      return state.write({
        ...current,
        recoveryEpoch: client.epoch(),
        credentialId: payload.credentialId,
        credentialSecret,
        privateKey: rotation.privateKey,
        grantExpiresAtMs: payload.grantExpiresAtMs,
      });
    } catch (error) {
      // The hub decided against these keys, so asking again cannot help.
      if (error instanceof HubRefusal && !waitsItOut(error))
        state.write(current);
      throw error;
    }
  }

  return {
    status: () => hello(state.current()),

    /** Start a new incarnation. The hub fences the previous one before it
     * answers, so a copy of this host that still runs can do nothing more. */
    restart() {
      const enrollment = state.current();
      return hello(
        enrollment.nextIncarnation
          ? enrollment
          : state.write({ ...enrollment, nextIncarnation: randomId() }),
      );
    },

    /** Replace the signing key and credential, then use them once, which ends
     * the old ones. */
    async rotate() {
      const enrollment = state.current();
      const asked = enrollment.rotation
        ? enrollment
        : state.write({ ...enrollment, rotation: newRotation() });
      return await hello(await refresh(asked));
    },

    /** Leave for good. The key is deleted only after the hub's signed answer. */
    async leave(reason: "operator-leave" | "decommission") {
      const enrollment = state.read();
      if (!enrollment)
        throw new EnrollmentFailure(
          "not-enrolled",
          "This host has not joined that hub",
        );
      const leaving = enrollment.leaving ?? {
        idempotencyKey: randomId(),
        reason,
      };
      state.write({ ...enrollment, leaving });
      const deadline = clock.now() + LEAVE_PATIENCE_MS;
      for (;;) {
        try {
          const client = createHubClient(
            enrollment,
            clock,
            enrollment.recoveryEpoch,
          );
          const { payload } = await client.signed(
            "/v1/leave",
            {
              kind: "host.leave",
              v: 1,
              id: randomId(),
              payload: leaving,
            } as { id: string },
            signer(enrollment),
            isHostLeftReply,
          );
          if (payload.hostId !== enrollment.hostId)
            throw new EnrollmentFailure(
              "unverified-reply",
              "The hub answered for another host",
            );
          state.remove();
          return payload;
        } catch (error) {
          if (!waitsItOut(error) || clock.now() >= deadline) throw error;
          await clock.sleep(1_000);
        }
      }
    },
  };
}

function newRotation() {
  const keys = freshKeys();
  return {
    idempotencyKey: randomId(),
    privateKey: exportKey(keys.signing),
    encryptionKey: exportKey(keys.encryption),
  };
}
