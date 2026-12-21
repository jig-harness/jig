// Scope: RFC 8291 + RFC 8188 (`aes128gcm`) Web Push message encryption and
// subscriber key validation using Node/Bun `node:crypto` with zero external
// dependencies.
import { createCipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

const RECORD_SIZE = 4096;
const MAX_PLAINTEXT_BYTES = 3900;
const INFO_PREFIX = Buffer.from("WebPush: info\0", "ascii");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "ascii");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "ascii");
const BASE64URL = /^[A-Za-z0-9_-]+$/;

class PushCryptoError extends Error {
  readonly code: "payload-too-large";

  constructor(code: "payload-too-large", message: string) {
    super(message);
    this.name = "PushCryptoError";
    this.code = code;
  }
}

export interface ValidatedPushKeys {
  readonly uaPublic: Buffer;
  readonly authSecret: Buffer;
}

function decodeBase64UrlStrict(value: string): Buffer | undefined {
  if (!BASE64URL.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64url");
  // Reject non-canonical encodings that re-encode differently.
  return bytes.toString("base64url") === value ? bytes : undefined;
}

function isValidP256Point(uaPublic: Buffer): boolean {
  let valid = false;
  try {
    // Prove the 65 bytes represent a valid point on prime256v1 (P-256).
    const probe = createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(uaPublic);
    valid = true;
  } catch (error) {
    // Invalid EC point throws OpenSSL ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY.
    void error;
  }
  return valid;
}

/** Validates a browser PushSubscription's `p256dh` (65-byte uncompressed P-256
 * point) and `auth` (16-byte secret). Returns `undefined` on any invalid key. */
export function validatePushKeys(keys: {
  readonly p256dh: string;
  readonly auth: string;
}): ValidatedPushKeys | undefined {
  const uaPublic = decodeBase64UrlStrict(keys.p256dh);
  const authSecret = decodeBase64UrlStrict(keys.auth);
  if (uaPublic?.length !== 65 || uaPublic[0] !== 0x04) return undefined;
  if (authSecret?.length !== 16) return undefined;
  return isValidP256Point(uaPublic) ? { uaPublic, authSecret } : undefined;
}

/** Encrypts a UTF-8 Web Push payload per RFC 8291 (`aes128gcm`, RFC 8188). */
export function encryptWebPush(
  plaintext: Uint8Array,
  keys: ValidatedPushKeys,
  random: (bytes: number) => Buffer = randomBytes,
): Buffer {
  if (plaintext.byteLength > MAX_PLAINTEXT_BYTES) {
    throw new PushCryptoError(
      "payload-too-large",
      "Web Push payload exceeds safe RFC 8291 limit",
    );
  }
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(keys.uaPublic);
  const salt = random(16);

  const keyInfo = Buffer.concat([INFO_PREFIX, keys.uaPublic, asPublic]);
  const ikm = Buffer.from(
    hkdfSync("sha256", sharedSecret, keys.authSecret, keyInfo, 32),
  );
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  // Final record delimiter 0x02 (RFC 8188 §2), zero padding bytes.
  const record = Buffer.concat([
    Buffer.from(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength),
    Buffer.from([0x02]),
  ]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(record),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  // RFC 8188 header: salt(16) || rs(4) || idlen(1) || keyid(65) = 86 bytes.
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext]);
}
