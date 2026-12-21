// Scope: per-hub ECDSA P-256 VAPID key pair (RFC 8292), stored beside the Hub's
// signing key in a mode 0600 file outside SQLite and outside backups. Private
// key material is never printed, logged, or placed in errors.
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { ConfigurationError } from "../program/fields.ts";
import { readSecretFile } from "../program/secret-file.ts";

/** VAPID JWT lifetime: 12 hours (RFC 8292 recommends <= 24 hours). */
const VAPID_EXPIRY_SECONDS = 12 * 3600;

export interface VapidKeyPair {
  readonly privateKey: KeyObject;
  /** Uncompressed 65-byte P-256 public key encoded as base64url (87 chars). */
  readonly publicKey: string;
}

/** Companion path beside the Hub's signing key, outside SQLite and backups. */
export const vapidKeyPath = (signingKeyFile: string): string =>
  `${signingKeyFile}.vapid`;

function uncompressedP256PublicKey(privateKey: KeyObject): string {
  if (privateKey.asymmetricKeyType !== "ec")
    throw new ConfigurationError("Invalid VAPID key");
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y)
    throw new ConfigurationError("Invalid VAPID key");
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  if (x.length !== 32 || y.length !== 32)
    throw new ConfigurationError("Invalid VAPID key");
  return Buffer.concat([Buffer.from([0x04]), x, y]).toString("base64url");
}

function parseVapidPem(pem: string): VapidKeyPair {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new ConfigurationError("Invalid VAPID key");
  }
  return { privateKey, publicKey: uncompressedP256PublicKey(privateKey) };
}

/** Loads the optional VAPID key beside `signingKeyFile`. Returns `undefined`
 * when no key file exists so a Hub without Web Push starts as today. Refuses
 * startup when a file exists with insecure permissions or invalid key bytes. */
export function loadOptionalVapidKey(
  signingKeyFile: string,
): VapidKeyPair | undefined {
  const file = vapidKeyPath(signingKeyFile);
  if (!existsSync(file)) return undefined;
  return parseVapidPem(readSecretFile(file, 0o600));
}

function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best-effort directory sync on platforms where directory fsync is unsupported.
  }
}

/** Creates a mode 0600 ECDSA P-256 VAPID key beside `signingKeyFile` if absent.
 * Never overwrites an existing key and never returns or prints the private key. */
export function initVapidKeyFile(signingKeyFile: string): {
  readonly path: string;
  readonly publicKey: string;
  readonly created: boolean;
} {
  const file = vapidKeyPath(signingKeyFile);
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKey = uncompressedP256PublicKey(privateKey);
  const staging = `${file}.tmp.${randomBytes(8).toString("hex")}`;
  try {
    const fd = openSync(staging, "wx", 0o600);
    try {
      writeFileSync(fd, pem, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(staging, file);
    syncDir(dirname(file));
    return { path: file, publicKey, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    const existing = parseVapidPem(readSecretFile(file, 0o600));
    return { path: file, publicKey: existing.publicKey, created: false };
  } finally {
    try {
      unlinkSync(staging);
    } catch {
      // Staging file may not exist if openSync failed.
    }
  }
}

function encodeJsonBase64Url(value: object): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** Builds the RFC 8292 `Authorization` header (`vapid t=<jwt>, k=<pub>`) signed
 * with ES256 (IEEE P1363 64-byte raw signature) for one push service origin. */
export function signVapidAuthorization(
  vapid: VapidKeyPair,
  audienceOrigin: string,
  subject: string,
  nowMs: number,
): string {
  const header = encodeJsonBase64Url({ typ: "JWT", alg: "ES256" });
  const exp = Math.floor(nowMs / 1000) + VAPID_EXPIRY_SECONDS;
  const payload = encodeJsonBase64Url({
    aud: audienceOrigin,
    exp,
    sub: subject,
  });
  const signingInput = `${header}.${payload}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: vapid.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `vapid t=${signingInput}.${signature}, k=${vapid.publicKey}`;
}
