// Scope: portable Ed25519 verification and canonical base64url encoding for
// registry checkpoint authorities, built strictly on Web Crypto so the hub's
// core stays runtime-independent.
import { idProblem } from "./subjects.ts";

/** Raw Ed25519 public key length in bytes. */
const ED25519_PUBLIC_KEY_BYTES = 32;
/** Raw Ed25519 signature length in bytes. */
export const ED25519_SIGNATURE_BYTES = 64;

/** A trusted checkpoint authority configured out-of-band beside the registry location. */
export interface CheckpointPublicKey {
  /** Stable identifier of the authority key. */
  keyId: string;
  /** Raw 32-byte Ed25519 public key encoded as unpadded base64url (43 chars). */
  publicKey: string;
}

/** Port for signing checkpoint payloads without exposing private key bytes to the core. */
export interface CheckpointSigner {
  keyId: string;
  sign(payload: Uint8Array): Promise<Uint8Array>;
}

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
  BASE64URL_LOOKUP[BASE64URL_ALPHABET.charCodeAt(i)] = i;
}

/** Encodes `bytes` as canonical unpadded RFC 4648 base64url. */
export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] as number;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? (bytes[i + 1] as number) : 0;
    const b2 = has2 ? (bytes[i + 2] as number) : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64URL_ALPHABET[(triple >>> 18) & 0x3f];
    out += BASE64URL_ALPHABET[(triple >>> 12) & 0x3f];
    if (has1) out += BASE64URL_ALPHABET[(triple >>> 6) & 0x3f];
    if (has2) out += BASE64URL_ALPHABET[triple & 0x3f];
  }
  return out;
}

/** Decodes canonical unpadded RFC 4648 base64url, or returns null on any non-canonical input. */
function decodeBase64Url(text: string): Uint8Array | null {
  if (text.length % 4 === 1) return null;
  const values = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const val = code < 128 ? (BASE64URL_LOOKUP[code] as number) : -1;
    if (val < 0) return null;
    values[i] = val;
  }
  const fullGroups = Math.floor(text.length / 4);
  const remainder = text.length % 4;
  const outLength =
    fullGroups * 3 + (remainder === 2 ? 1 : remainder === 3 ? 2 : 0);
  const out = new Uint8Array(outLength);
  let outIdx = 0;
  for (let i = 0; i < fullGroups * 4; i += 4) {
    const triple =
      ((values[i] as number) << 18) |
      ((values[i + 1] as number) << 12) |
      ((values[i + 2] as number) << 6) |
      (values[i + 3] as number);
    out[outIdx] = (triple >>> 16) & 0xff;
    out[outIdx + 1] = (triple >>> 8) & 0xff;
    out[outIdx + 2] = triple & 0xff;
    outIdx += 3;
  }
  const base = fullGroups * 4;
  if (remainder === 2) {
    const pair = ((values[base] as number) << 6) | (values[base + 1] as number);
    out[outIdx] = (pair >>> 4) & 0xff;
  } else if (remainder === 3) {
    const trio =
      ((values[base] as number) << 12) |
      ((values[base + 1] as number) << 6) |
      (values[base + 2] as number);
    out[outIdx] = (trio >>> 10) & 0xff;
    out[outIdx + 1] = (trio >>> 2) & 0xff;
  }
  return encodeBase64Url(out) === text ? out : null;
}

/** Whether `value` is a canonical base64url-encoded 32-byte Ed25519 public key. */
function isEd25519PublicKeyText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = decodeBase64Url(value);
  return bytes !== null && bytes.length === ED25519_PUBLIC_KEY_BYTES;
}

/** Whether `value` is a canonical base64url-encoded 64-byte Ed25519 signature. */
export function isEd25519SignatureText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const bytes = decodeBase64Url(value);
  return bytes !== null && bytes.length === ED25519_SIGNATURE_BYTES;
}

/** Why `keys` is not a valid set of checkpoint authority keys, or null when it is. */
export function checkpointKeysProblem(
  keys: readonly CheckpointPublicKey[],
): string | null {
  if (!Array.isArray(keys)) return "checkpointKeys is not a list";
  const seen = new Set<string>();
  for (const key of keys) {
    if (typeof key !== "object" || key === null)
      return "a checkpoint key entry is not an object";
    const idIssue = idProblem(key.keyId);
    if (idIssue !== null) return `checkpoint key ID ${idIssue}`;
    if (seen.has(key.keyId))
      return `checkpoint key ID ${key.keyId} is listed twice`;
    seen.add(key.keyId);
    if (!isEd25519PublicKeyText(key.publicKey))
      return `checkpoint key ${key.keyId} does not hold a 32-byte base64url Ed25519 public key`;
  }
  return null;
}

/** Copies bytes into a fresh ArrayBuffer-backed Uint8Array for strict Web Crypto BufferSource typing. */
function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
}

/** Result of verifying an Ed25519 signature: valid boolean, or why verification failed. */
export type SignatureCheck =
  | { ok: true; valid: boolean }
  | { ok: false; problem: string; cause?: unknown };

function cryptoProblem(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message ? `${error.name}: ${error.message}` : error.name;
}

/** Verifies an Ed25519 signature over `message` against `publicKeyBase64Url`. */
export async function verifyEd25519Signature(
  publicKeyBase64Url: string,
  signatureBase64Url: string,
  message: Uint8Array,
): Promise<SignatureCheck> {
  const pubBytes = decodeBase64Url(publicKeyBase64Url);
  const sigBytes = decodeBase64Url(signatureBase64Url);
  if (pubBytes === null || pubBytes.length !== ED25519_PUBLIC_KEY_BYTES)
    return {
      ok: false,
      problem: "public key is not 32 canonical base64url bytes",
    };
  if (sigBytes === null || sigBytes.length !== ED25519_SIGNATURE_BYTES)
    return {
      ok: false,
      problem: "signature is not 64 canonical base64url bytes",
    };
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      copyBytes(pubBytes),
      "Ed25519",
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "Ed25519",
      key,
      copyBytes(sigBytes),
      copyBytes(message),
    );
    return { ok: true, valid };
  } catch (error) {
    return { ok: false, problem: cryptoProblem(error), cause: error };
  }
}

/** Builds a portable `CheckpointSigner` backed by a Web Crypto Ed25519 private key. */
export function createEd25519CheckpointSigner(
  keyId: string,
  privateKey: CryptoKey,
): CheckpointSigner {
  return {
    keyId,
    async sign(payload: Uint8Array): Promise<Uint8Array> {
      const signature = await crypto.subtle.sign(
        "Ed25519",
        privateKey,
        copyBytes(payload),
      );
      return new Uint8Array(signature);
    },
  };
}

/** Generates a fresh Ed25519 checkpoint authority key pair via Web Crypto. */
export async function generateCheckpointKeyPair(keyId: string): Promise<{
  publicKey: CheckpointPublicKey;
  signer: CheckpointSigner;
}> {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  return {
    publicKey: { keyId, publicKey: encodeBase64Url(raw) },
    signer: createEd25519CheckpointSigner(keyId, pair.privateKey),
  };
}
