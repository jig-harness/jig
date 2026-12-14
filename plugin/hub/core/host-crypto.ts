import { attempt, Defect } from "../../shared/outcome.ts";
import type { IdentityKeys } from "./host-operations.ts";
import { KEY_HEADER, SIGNATURE_HEADER, signedBody } from "./host-wire.ts";
import type { HubResponse } from "./serving.ts";
import { ownerReleaseMessage, type OwnerReleaseProof } from "./owner-proof.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ED25519 = "Ed25519";
const X25519 = "X25519";

function base64(bytes: ArrayBuffer | Uint8Array): string {
  const input = new Uint8Array(bytes);
  let raw = "";
  for (let offset = 0; offset < input.length; offset += 4096)
    raw += String.fromCharCode(...input.subarray(offset, offset + 4096));
  return btoa(raw)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function unbase64(value: string) {
  if (value.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  return Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  );
}

export function randomToken(): string {
  return base64(crypto.getRandomValues(new Uint8Array(32)));
}

export function randomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    alphabet.charAt(byte % 32),
  ).join("");
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function hashText(value: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

export async function generateIdentity(): Promise<IdentityKeys> {
  const key = await crypto.subtle.generateKey(ED25519, true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in key))
    throw new Defect("Ed25519 did not produce a signing key pair");
  const [publicKey, privateKey] = await Promise.all([
    crypto.subtle.exportKey("spki", key.publicKey),
    crypto.subtle.exportKey("pkcs8", key.privateKey),
  ]);
  return { publicKey: base64(publicKey), privateKey: base64(privateKey) };
}

export async function openIdentity(keys: IdentityKeys) {
  const publicBytes = unbase64(keys.publicKey);
  const privateBytes = unbase64(keys.privateKey);
  if (!publicBytes || !privateBytes)
    throw new Defect("hub identity keys are not base64url");
  const [publicKey, signingKey, rotationKey, fingerprint] = await Promise.all([
    crypto.subtle.importKey("spki", publicBytes, ED25519, false, ["verify"]),
    crypto.subtle.importKey("pkcs8", privateBytes, ED25519, false, ["sign"]),
    crypto.subtle.importKey(
      "raw",
      privateBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    ),
    crypto.subtle.digest("SHA-256", publicBytes).then(hex),
  ]);
  return {
    fingerprint,
    signAnswer: async (
      nonce: string,
      response: HubResponse,
    ): Promise<HubResponse> => ({
      ...response,
      headers: {
        ...response.headers,
        "cache-control": "no-store",
        [KEY_HEADER]: keys.publicKey,
        [SIGNATURE_HEADER]: base64(
          await crypto.subtle.sign(
            ED25519,
            signingKey,
            encoder.encode(signedBody(nonce, response.status, response.body)),
          ),
        ),
      },
    }),
    signGrant: async (value: unknown) => {
      const body = base64(encoder.encode(JSON.stringify(value)));
      const signature = await crypto.subtle.sign(
        ED25519,
        signingKey,
        encoder.encode(`jig-join-v1.${body}`),
      );
      return `${body}.${base64(signature)}`;
    },
    signOwnerRelease: async (value: OwnerReleaseProof) => {
      const body = base64(encoder.encode(JSON.stringify(value)));
      const signature = await crypto.subtle.sign(
        ED25519,
        signingKey,
        encoder.encode(ownerReleaseMessage(body)),
      );
      return `${body}.${keys.publicKey}.${base64(signature)}`;
    },
    verifyGrant: async (grant: string): Promise<unknown> => {
      const [body, signature, extra] = grant.split(".");
      if (!body || !signature || extra !== undefined) return null;
      const signatureBytes = unbase64(signature);
      if (signatureBytes?.length !== 64) return null;
      const verified = await crypto.subtle.verify(
        ED25519,
        publicKey,
        signatureBytes,
        encoder.encode(`jig-join-v1.${body}`),
      );
      const bytes = verified ? unbase64(body) : null;
      if (!bytes) return null;
      const decoded = attempt(
        "invalid-grant",
        "grant is not JSON",
        (): unknown => JSON.parse(decoder.decode(bytes)),
      );
      return decoded.ok ? decoded.value : null;
    },
    /**
     * `value` as an opaque cursor: its JSON, and a MAC under this identity's
     * key, so a cursor another hub minted, or one changed in transit, does
     * not open here.
     */
    sealCursor: async (value: unknown): Promise<string> => {
      const body = base64(encoder.encode(JSON.stringify(value)));
      const tag = await crypto.subtle.sign(
        "HMAC",
        rotationKey,
        encoder.encode(`cursor-v1\0${body}`),
      );
      return `${body}.${base64(tag)}`;
    },
    /** What a sealed cursor holds; null when this identity did not seal it. */
    openCursor: async (cursor: string): Promise<unknown> => {
      const [body, tag, extra] = cursor.split(".");
      if (!body || !tag || extra !== undefined) return null;
      const tagBytes = unbase64(tag);
      if (tagBytes?.length !== 32) return null;
      const verified = await crypto.subtle.verify(
        "HMAC",
        rotationKey,
        tagBytes,
        encoder.encode(`cursor-v1\0${body}`),
      );
      const bytes = verified ? unbase64(body) : null;
      if (!bytes) return null;
      const decoded = attempt(
        "invalid-cursor",
        "cursor is not JSON",
        (): unknown => JSON.parse(decoder.decode(bytes)),
      );
      return decoded.ok ? decoded.value : null;
    },
    rotate: async (bearer: string) =>
      base64(
        await crypto.subtle.sign(
          "HMAC",
          rotationKey,
          encoder.encode(`rotation-v1\0${bearer}`),
        ),
      ),
  };
}

export type HostIdentity = Awaited<ReturnType<typeof openIdentity>>;

export async function importRecipient(
  publicKey: string,
): Promise<CryptoKey | null> {
  const bytes = unbase64(publicKey);
  if (!bytes) return null;
  try {
    return await crypto.subtle.importKey("spki", bytes, X25519, false, []);
  } catch (error) {
    if (error instanceof DOMException && error.name === "DataError")
      return null;
    throw error;
  }
}

export async function sealCredentials(recipient: CryptoKey, payload: unknown) {
  const ephemeral = await crypto.subtle.generateKey(X25519, true, [
    "deriveBits",
  ]);
  if (!("privateKey" in ephemeral)) return null;
  let bits: ArrayBuffer;
  try {
    bits = await crypto.subtle.deriveBits(
      { name: X25519, public: recipient },
      ephemeral.privateKey,
      256,
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === "OperationError")
      return null;
    throw error;
  }
  const digest = await crypto.subtle.digest("SHA-256", bits);
  const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, [
    "encrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const [encrypted, publicKey] = await Promise.all([
    crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      encoder.encode(JSON.stringify(payload)),
    ),
    crypto.subtle.exportKey("spki", ephemeral.publicKey),
  ]);
  return {
    encrypted: base64(encrypted),
    iv: base64(iv),
    ephemeralKey: base64(publicKey),
  };
}
