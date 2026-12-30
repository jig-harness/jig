// Scope: joining a hub (OP-ID-02, OP-ID-04 and OP-ID-05). The host makes its
// own keys, shows their fingerprints for an administrator to compare, waits
// for the approval and redeems it once.
import {
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomInt,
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
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import {
  createHubClient,
  type HostClock,
  type HubClient,
  type HubPin,
  randomId,
  randomToken,
} from "@jig/protocol/hub-client";
import type { Enrollment } from "@jig/protocol/enrollment-file";
import type { EnrollmentState } from "./state.ts";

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

/** Worth another try soon: a wait for `rate-limited` can be an hour. */
const isBusy = (error: unknown): boolean =>
  waitsItOut(error) && (error as HubRefusal).code !== "rate-limited";

/** The hub takes ten joins an hour from one address. */
const TRIES = 4;
const UNSURE =
  /^(hub-unreachable|unverified-reply|hub-busy|recovery-paused|deadline-passed|internal-defect)$/;

/** Start over while the hub is too busy: nobody has seen a code yet. */
async function untilStarted<T>(clock: HostClock, start: () => Promise<T>) {
  for (let tried = 1; ; tried += 1)
    try {
      return await start();
    } catch (error) {
      if (!isBusy(error)) throw error;
      if (tried === TRIES) {
        (error as Error).message +=
          ". Nothing was enrolled. Join again in a few minutes";
        throw error;
      }
      await clock.sleep(randomInt(500, 1_000 * 2 ** tried));
    }
}

/** The approved terms, if the pinned hub signed them for these keys. */
function checkGrant(
  token: string,
  hubKey: string,
  pin: HubPin,
  keys: HostKeys,
  expected: Pick<
    JoinGrant,
    "joinId" | "role" | "recoveryEpoch" | "redeemChallenge"
  >,
): JoinGrant {
  const key = readPublicKey("Ed25519", hubKey);
  const grant =
    key && keyFingerprint(hubKey) === pin.hubKeyFingerprint
      ? readJoinGrant(token, key)
      : undefined;
  const bound = {
    ...expected,
    instanceId: pin.instanceId,
    publicKey: keys.publicKey,
    encryptionPublicKey: keys.encryptionPublicKey,
  };
  if (
    !grant ||
    Object.entries(bound).some(
      ([name, value]) => grant[name as keyof typeof bound] !== value,
    )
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
  const { role, scope, ...terms } = request;
  const join = await untilStarted(clock, async () => {
    const { recoveryEpoch } = await client.fetchEpoch();
    const keys = freshKeys();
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
    return { recoveryEpoch, keys, fingerprints, started };
  });
  const { recoveryEpoch, keys, fingerprints, started } = join;
  const { userCode, expiresAtMs, joinId } = started.payload;
  notify({ userCode, ...fingerprints, expiresAtMs });
  /** The host that the hub may have enrolled without this computer knowing. */
  let sentFor = "";
  try {
    for (let tried = 1; ; tried += 1) {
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
      const reply = await client
        .challenged(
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
        )
        .catch((error: unknown) => {
          // Any other refusal is signed, and proves that the hub did nothing.
          if (UNSURE.test((error as HubRefusal).code)) sentFor = grant.hostId;
          if (!isBusy(error) || tried === TRIES) throw error;
        });
      if (!reply) continue;
      sentFor = grant.hostId;
      const { payload: enrolled } = reply;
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
  } catch (error) {
    if (!sentFor || (error as HubRefusal).code === "join-denied") throw error;
    const saved = await Promise.try(state.read).catch(() => undefined);
    throw new EnrollmentFailure(
      "join-uncertain",
      saved?.hostId === sentFor
        ? `The hub enrolled this computer as host ${sentFor} and its credential is saved, but the disk reported a fault. Run status to check it. Do not join again`
        : `The hub may have enrolled this computer as host ${sentFor}, or may still do so, but its credential is not here. Ask the hub's administrator to revoke host ${sentFor} now, also if it is not listed, then join again`,
      error,
    );
  }
}
