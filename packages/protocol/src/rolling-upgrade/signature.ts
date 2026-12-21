// Scope: the Ed25519 signature on a file of a rolling upgrade, and the pinned
// keys that are believed. The signature covers the schema's name too, so a file
// of one kind never passes for another.
import {
  createHash,
  createPublicKey,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";
import { canonicalText } from "../effect-journal.ts";

export interface FileSignature {
  readonly algorithm: "ed25519";
  readonly keyId: string;
  readonly value: string;
}

export interface TrustRoot {
  /** The digest of the key's SPKI DER form. */
  readonly keyId: string;
  readonly key: KeyObject;
}

const signedBytes = (schema: string, body: unknown) =>
  Buffer.from(`${schema}\n${canonicalText(body)}`, "utf8");

function rootOf(key: KeyObject): TrustRoot {
  const der = key.export({ format: "der", type: "spki" });
  return {
    keyId: `sha256:${createHash("sha256").update(der).digest("hex")}`,
    key,
  };
}

/** A pinned key from PEM or base64 SPKI DER, or why it is not an Ed25519
 * public key. */
export function readTrustRoot(
  written: string,
):
  | { readonly ok: true; readonly root: TrustRoot }
  | { readonly ok: false; readonly reason: string } {
  const der = Buffer.from(
    written
      .replace(/-----(?:BEGIN|END) PUBLIC KEY-----/g, "")
      .replace(/\s+/g, ""),
    "base64",
  );
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" &&
      key.export({ format: "der", type: "spki" }).equals(der)
      ? { ok: true, root: rootOf(key) }
      : { ok: false, reason: "it is not an Ed25519 public key" };
  } catch (error) {
    return {
      ok: false,
      reason: `it is not a public key (${error instanceof Error ? error.message : "unreadable"})`,
    };
  }
}

export class SigningKeyError extends Error {}

export function signBody(
  schema: string,
  body: unknown,
  key: KeyObject,
): FileSignature {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
    throw new SigningKeyError("expected an Ed25519 private key");
  return {
    algorithm: "ed25519",
    keyId: rootOf(createPublicKey(key)).keyId,
    value: sign(null, signedBytes(schema, body), key).toString("base64"),
  };
}

export function signatureProblem(
  schema: string,
  body: unknown,
  signature: FileSignature,
  roots: readonly TrustRoot[],
): "untrusted-key" | "invalid-signature" | undefined {
  const root = roots.find(({ keyId }) => keyId === signature.keyId);
  if (!root) return "untrusted-key";
  return verify(
    null,
    signedBytes(schema, body),
    root.key,
    Buffer.from(signature.value, "base64"),
  )
    ? undefined
    : "invalid-signature";
}
