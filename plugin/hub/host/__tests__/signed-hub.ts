/** A fake hub's signing identity and its signed answers, for tests that stand in for a hub. */
import { Buffer } from "node:buffer";
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import {
  KEY_HEADER,
  NONCE_HEADER,
  SIGNATURE_HEADER,
  signedBody,
} from "../../core/host-wire.ts";

export interface SigningKey {
  privateKey: KeyObject;
  encoded: string;
  fingerprint: string;
}

export function signingKey(): SigningKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey,
    encoded: der.toString("base64url"),
    fingerprint: createHash("sha256").update(der).digest("hex"),
  };
}

/** `body` as the hub answers a request that sent `headers`, signed by `key`. */
export function signedAnswer(
  key: SigningKey,
  headers: Headers,
  body: unknown,
  status = 200,
): Response {
  const text = JSON.stringify(body);
  const nonce = headers.get(NONCE_HEADER) ?? "";
  const signature = sign(
    null,
    Buffer.from(signedBody(nonce, status, text)),
    key.privateKey,
  );
  return new Response(text, {
    status,
    headers: {
      [KEY_HEADER]: key.encoded,
      [SIGNATURE_HEADER]: signature.toString("base64url"),
    },
  });
}
