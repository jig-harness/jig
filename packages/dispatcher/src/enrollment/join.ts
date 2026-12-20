// Scope: joining a hub (OP-ID-02, OP-ID-04 and OP-ID-05). The host makes its
// own keys, shows their fingerprints for an administrator to compare, waits
// for the approval and redeems it once.
import {
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import {
  type HostScope,
  isJoinRedeemedReply,
  isJoinStartedReply,
  isJoinStatusReply,
  type JoinStartedReply,
} from "@jig/protocol/contract";
import {
  type JoinGrant,
  joinRedemptionBytes,
  keyFingerprint,
  openSealedCredential,
  readJoinGrant,
  readPublicKey,
  wirePublicKey,
} from "@jig/protocol/host-proof";
import { EnrollmentFailure, HubRefusal } from "./failure.ts";
import {
  createHubClient,
  type HostClock,
  type HubClient,
  type HubPin,
  randomId,
  randomToken,
} from "./hub-client.ts";
import type { Enrollment, EnrollmentState } from "./state.ts";

export interface JoinRequest {
  readonly role: "dispatcher" | "integration";
  readonly hostKind: "personal" | "shared";
  readonly totalSlots: number;
  readonly label: string;
  readonly scope: HostScope;
}

/** What the person at this host reads out to the administrator. */
export interface JoinNotice {
  readonly userCode: string;
  readonly keyFingerprint: string;
  readonly encryptionKeyFingerprint: string;
  readonly expiresAtMs: number;
}

export interface HostKeys {
  readonly signing: KeyObject;
  readonly publicKey: string;
  readonly encryption: KeyObject;
  readonly encryptionPublicKey: string;
}

export const exportKey = (key: KeyObject): string =>
  key.export({ type: "pkcs8", format: "pem" }).toString();

export const publicWire = (key: KeyObject): string =>
  wirePublicKey(createPublicKey(key));

export function freshKeys(): HostKeys {
  const signing = generateKeyPairSync("ed25519").privateKey;
  const encryption = generateKeyPairSync("x25519").privateKey;
  return {
    signing,
    publicKey: publicWire(signing),
    encryption,
    encryptionPublicKey: publicWire(encryption),
  };
}

/** The secret of a new credential, sealed to this host's temporary key. */
export function unsealed(
  credential: { credentialId: string; sealedCredential?: string },
  key: KeyObject,
  { instanceId }: HubPin,
): string {
  try {
    return openSealedCredential(
      credential.sealedCredential ?? "",
      key,
      `${instanceId}\n${credential.credentialId}`,
    );
  } catch (cause) {
    throw new EnrollmentFailure(
      "unverified-reply",
      "The credential was not sealed for this host",
      cause,
    );
  }
}

/** Ask until the administrator answers or the join runs out. */
async function awaitApproval(
  client: HubClient,
  started: JoinStartedReply["payload"],
  clock: HostClock,
) {
  const { joinId, pollToken, pollIntervalMs } = started;
  const expiresAt = clock.now() + 600_000;
  while (clock.now() < expiresAt) {
    await clock.sleep(pollIntervalMs);
    const challenge = randomToken();
    const message = {
      kind: "join.status",
      v: 1,
      id: randomId(),
      payload: { joinId, pollToken, challenge },
    };
    let status: Awaited<ReturnType<typeof poll>>;
    try {
      status = await poll(message, challenge);
    } catch (error) {
      if (waitsItOut(error)) continue;
      throw error;
    }
    if (status.status === "approved") return status;
    if (status.status === "denied")
      throw new EnrollmentFailure("join-denied", "The join was denied");
    if (status.status === "expired") break;
  }
  throw new EnrollmentFailure(
    "join-expired",
    "The join ran out before it was approved. Join again",
  );

  async function poll(message: { id: string }, challenge: string) {
    const reply = await client.challenged(
      "/v1/join-status",
      message,
      challenge,
      isJoinStatusReply,
    );
    return reply.payload;
  }
}

/** A hub that is busy, restarting or out of reach may answer the next try. */
export const waitsItOut = (error: unknown): boolean =>
  (error instanceof EnrollmentFailure && error.code === "hub-unreachable") ||
  (error instanceof HubRefusal &&
    ["hub-busy", "recovery-paused", "deadline-passed", "rate-limited"].includes(
      error.code,
    ));

/** The approved terms, if the pinned hub signed them for these keys. */
function checkGrant(
  token: string,
  hubKey: string,
  pin: HubPin,
  keys: HostKeys,
  expected: Pick<JoinGrant, "joinId" | "role" | "recoveryEpoch"> & {
    readonly redeemChallenge: string;
  },
): JoinGrant {
  const key = readPublicKey("Ed25519", hubKey);
  const grant =
    key && keyFingerprint(hubKey) === pin.hubKeyFingerprint
      ? readJoinGrant(token, key)
      : undefined;
  if (
    !grant ||
    grant.instanceId !== pin.instanceId ||
    grant.publicKey !== keys.publicKey ||
    grant.encryptionPublicKey !== keys.encryptionPublicKey ||
    grant.joinId !== expected.joinId ||
    grant.role !== expected.role ||
    grant.recoveryEpoch !== expected.recoveryEpoch ||
    grant.redeemChallenge !== expected.redeemChallenge
  )
    throw new EnrollmentFailure(
      "unverified-reply",
      "The approval is not for this join",
    );
  return grant;
}

export async function joinHub(
  pin: HubPin,
  request: JoinRequest,
  state: EnrollmentState,
  notify: (notice: JoinNotice) => void,
  clock: HostClock,
): Promise<Enrollment> {
  if (state.read())
    throw new EnrollmentFailure(
      "already-enrolled",
      "This host already joined that hub. Leave it first",
    );
  const client = createHubClient(pin, clock);
  const { recoveryEpoch } = await client.fetchEpoch();
  const keys = freshKeys();
  const { role, scope, ...terms } = request;
  const fingerprints = {
    keyFingerprint: keyFingerprint(keys.publicKey),
    encryptionKeyFingerprint: keyFingerprint(keys.encryptionPublicKey),
  };
  const challenge = randomToken();
  const started = await client.challenged(
    "/v1/join",
    {
      kind: "join.start",
      v: 1,
      id: randomId(),
      payload: {
        ...terms,
        ...fingerprints,
        role,
        hostMode: role,
        requestedScope: scope,
        publicKey: keys.publicKey,
        encryptionPublicKey: keys.encryptionPublicKey,
        challenge,
      },
    } as { id: string },
    challenge,
    isJoinStartedReply,
  );
  const { userCode, expiresAtMs, joinId } = started.payload;
  notify({ userCode, ...fingerprints, expiresAtMs });
  const { joinGrantToken, redeemChallenge } = await awaitApproval(
    client,
    started.payload,
    clock,
  );
  const grant = checkGrant(joinGrantToken, client.hubKey(), pin, keys, {
    joinId,
    role,
    recoveryEpoch,
    redeemChallenge,
  });
  const initialIncarnation = randomId();
  const redemption = {
    joinGrantToken,
    redeemChallenge,
    initialIncarnation,
    hostKeyFingerprint: fingerprints.keyFingerprint,
    encryptionKeyFingerprint: fingerprints.encryptionKeyFingerprint,
  };
  const { payload: enrolled } = await client.challenged(
    "/v1/join-redeem",
    {
      kind: "join.redeem",
      v: 1,
      id: randomId(),
      payload: {
        ...redemption,
        hubKeyFingerprint: pin.hubKeyFingerprint,
        hostProofSignature: sign(
          null,
          joinRedemptionBytes({
            ...redemption,
            instanceId: pin.instanceId,
            recoveryEpoch,
          }),
          keys.signing,
        ).toString("base64url"),
      },
    } as { id: string },
    redeemChallenge,
    isJoinRedeemedReply,
  );
  const credentialSecret = unsealed(enrolled, keys.encryption, pin);
  if (
    enrolled.hostId !== grant.hostId ||
    enrolled.instanceId !== pin.instanceId ||
    enrolled.activeIncarnation !== initialIncarnation
  )
    throw new EnrollmentFailure(
      "unverified-reply",
      "The credential is not for this host",
    );
  return state.write({
    version: 1,
    hubUrl: pin.hubUrl,
    instanceId: pin.instanceId,
    hubKeyFingerprint: pin.hubKeyFingerprint,
    recoveryEpoch,
    hostId: enrolled.hostId,
    role,
    ownerEligible: grant.ownerEligible,
    credentialId: enrolled.credentialId,
    credentialSecret,
    privateKey: exportKey(keys.signing),
    incarnation: initialIncarnation,
    // The hub tells its generation in its first hello.
    authorityGeneration: 1,
    grantRevision: enrolled.grantRevision,
    grantExpiresAtMs: enrolled.grantExpiresAtMs,
    scope: enrolled.scope,
  });
}
