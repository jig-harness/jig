// Scope: the byte strings the hub and an execution host both compute while the
// host joins and calls: key fingerprints, the signed join grant, the proof that
// redeems it, the sealed credential, and the text under a request's and a
// reply's signature. Each side holds its own keys; this module holds none
// (design/hub-protocol/README.md, "Layer 1").
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";

type Curve = "Ed25519" | "X25519";

/** The raw 32 bytes of a public key as the wire carries them. */
export function wirePublicKey(key: KeyObject): string {
  return key
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("base64url");
}

/** A public key from its wire form, or undefined when it is not one. */
export function readPublicKey(
  curve: Curve,
  wire: string,
): KeyObject | undefined {
  const raw = Buffer.from(wire, "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== wire) return undefined;
  return createPublicKey({
    key: { kty: "OKP", crv: curve, x: wire },
    format: "jwk",
  });
}

/** What two people compare: the digest of the raw public key. */
export function keyFingerprint(wire: string): string {
  return `sha256:${createHash("sha256").update(Buffer.from(wire, "base64url")).digest("hex")}`;
}

/** The terms an administrator approved, bound to one join and its two keys. */
export interface JoinGrant {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly joinId: string;
  readonly hostId: string;
  readonly enrollmentGeneration: number;
  readonly role: "dispatcher" | "integration";
  readonly hostKind: "personal" | "shared";
  readonly ownerEligible: boolean;
  readonly totalSlots: number;
  readonly scopeDigest: string;
  readonly publicKey: string;
  readonly encryptionPublicKey: string;
  readonly redeemChallenge: string;
  readonly expiresAtMs: number;
}

const GRANT = "jig-join-grant-v1\n";

const grantFields = [
  "encryptionPublicKey",
  "enrollmentGeneration",
  "expiresAtMs",
  "hostId",
  "hostKind",
  "instanceId",
  "joinId",
  "ownerEligible",
  "publicKey",
  "recoveryEpoch",
  "redeemChallenge",
  "role",
  "scopeDigest",
  "totalSlots",
] as const satisfies readonly (keyof JoinGrant)[];

/** Ed25519 signs the same terms to the same token every time. */
export function signJoinGrant(grant: JoinGrant, key: KeyObject): string {
  const body = Buffer.from(JSON.stringify(grant, [...grantFields]));
  const signature = sign(null, Buffer.concat([Buffer.from(GRANT), body]), key);
  return Buffer.concat([signature, body]).toString("base64url");
}

/** The terms of a token this hub key signed, or undefined. */
export function readJoinGrant(
  token: string,
  hubKey: KeyObject,
): JoinGrant | undefined {
  const bytes = Buffer.from(token, "base64url");
  const body = bytes.subarray(64);
  if (
    !body.length ||
    !verify(
      null,
      Buffer.concat([Buffer.from(GRANT), body]),
      hubKey,
      bytes.subarray(0, 64),
    )
  )
    return undefined;
  return JSON.parse(body.toString("utf8"));
}

export interface JoinRedemption {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly joinGrantToken: string;
  readonly redeemChallenge: string;
  readonly hostKeyFingerprint: string;
  readonly encryptionKeyFingerprint: string;
  readonly initialIncarnation: string;
}

/** The exact bytes a host signs to redeem an approved join. */
export function joinRedemptionBytes(proof: JoinRedemption): Buffer {
  return Buffer.from(
    [
      "jig-join-redeem-v1",
      proof.instanceId,
      proof.recoveryEpoch,
      createHash("sha256").update(proof.joinGrantToken).digest("hex"),
      proof.redeemChallenge,
      proof.hostKeyFingerprint,
      proof.encryptionKeyFingerprint,
      proof.initialIncarnation,
    ].join("\n"),
  );
}

function sealingKey(
  shared: Buffer,
  ephemeral: string,
  recipient: string,
  context: string,
) {
  const bytes = Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.from(ephemeral + recipient),
      Buffer.from(`jig-sealed-credential-v1\n${context}`),
      44,
    ),
  );
  return { key: bytes.subarray(0, 32), iv: bytes.subarray(32) };
}

/** Encrypt a credential to the joining host's temporary X25519 key. The
 * context names whose credential it is, so it opens under no other name. */
export function sealCredential(
  secret: string,
  recipientKey: KeyObject,
  context: string,
): string {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const ephemeral = wirePublicKey(publicKey);
  const { key, iv } = sealingKey(
    diffieHellman({ privateKey, publicKey: recipientKey }),
    ephemeral,
    wirePublicKey(recipientKey),
    context,
  );
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const sealed = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return Buffer.concat([
    Buffer.from(ephemeral, "base64url"),
    cipher.getAuthTag(),
    sealed,
  ]).toString("base64url");
}

export class SealedCredentialError extends Error {
  readonly code = "sealed-credential-incomplete";
  constructor() {
    super("The sealed credential is incomplete");
  }
}

/** The sealed secret. Another key, another context or altered bytes throw. */
export function openSealedCredential(
  sealed: string,
  privateKey: KeyObject,
  context: string,
): string {
  const bytes = Buffer.from(sealed, "base64url");
  const ephemeral = bytes.subarray(0, 32).toString("base64url");
  const publicKey = readPublicKey("X25519", ephemeral);
  if (!publicKey || bytes.length <= 48) throw new SealedCredentialError();
  const { key, iv } = sealingKey(
    diffieHellman({ privateKey, publicKey }),
    ephemeral,
    wirePublicKey(createPublicKey(privateKey)),
    context,
  );
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(bytes.subarray(32, 48));
  return Buffer.concat([
    decipher.update(bytes.subarray(48)),
    decipher.final(),
  ]).toString("utf8");
}

export interface HubReplyProof {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly nonce: string;
  readonly kind: string;
  readonly version: number;
  readonly status: number;
  readonly body: Uint8Array;
}

/** The exact bytes the hub signs for one host reply. */
export function hubReplyBytes(reply: HubReplyProof): Buffer {
  return Buffer.from(
    [
      "jig-hub-reply-v1",
      reply.instanceId,
      reply.recoveryEpoch,
      reply.nonce,
      reply.kind,
      reply.version,
      reply.status,
      createHash("sha256").update(reply.body).digest("hex"),
    ].join("\n"),
  );
}

/** The components every enrolled request signs, in the order this client sends. */
export const SIGNED_COMPONENTS = [
  "@method",
  "@authority",
  "@path",
  "@query",
  "content-digest",
  "x-jig-instance-id",
  "x-jig-credential-id",
  "x-jig-incarnation",
  "x-jig-authority-generation",
  "x-jig-recovery-epoch",
] as const;

export type SignedComponents = Readonly<
  Record<(typeof SIGNED_COMPONENTS)[number], string>
>;

/** The RFC 9421 fields of one request, signed with the host's key. */
export function signHostRequest(
  components: SignedComponents,
  timing: { createdSec: number; expiresSec: number; nonce: string },
  key: KeyObject,
): { "signature-input": string; signature: string } {
  const list = SIGNED_COMPONENTS.map((name) => `"${name}"`).join(" ");
  const parameters =
    `(${list});created=${timing.createdSec};expires=${timing.expiresSec};` +
    `nonce="${timing.nonce}";keyid="${components["x-jig-credential-id"]}";alg="ed25519"`;
  const base = [
    ...SIGNED_COMPONENTS.map((name) => `"${name}": ${components[name]}`),
    `"@signature-params": ${parameters}`,
  ].join("\n");
  return {
    "signature-input": `jig=${parameters}`,
    signature: `jig=:${sign(null, Buffer.from(base), key).toString("base64")}:`,
  };
}
