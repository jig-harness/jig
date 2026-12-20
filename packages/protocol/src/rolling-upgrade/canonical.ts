// Scope: canonical digesting and Ed25519 signing/verification against pinned
// trust roots for rolling-upgrade manifests, transitions, revocations,
// freshness assertions, verified selections, and switch permissions.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";
import { canonicalJson } from "./shape.ts";

export interface ArtifactSignature {
  readonly algorithm: "ed25519";
  readonly keyId: string;
  readonly value: string;
}

export interface TrustedRoot {
  /** Base64 SPKI DER encoding of the Ed25519 public key. */
  readonly publicKeyBase64: string;
  /** `sha256:<hex>` of the SPKI DER bytes, used as `keyId`. */
  readonly keyId: string;
  readonly key: KeyObject;
}

export type RootParseResult =
  | { readonly ok: true; readonly value: TrustedRoot }
  | {
      readonly ok: false;
      readonly code: "invalid-trust-root";
      readonly reason: string;
    };

/** `sha256:<hex>` digest over raw bytes. */
export const digestBytes = (bytes: Uint8Array | string): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** `sha256:<hex>` digest over canonical JSON of `value`. */
export const digestCanonical = (value: unknown): string =>
  digestBytes(Buffer.from(canonicalJson(value), "utf8"));

/** Domain-separated payload covered by an artifact Ed25519 signature. */
export const artifactSignedBytes = (schema: string, body: unknown): Buffer =>
  Buffer.from(`${schema}\n${canonicalJson(body)}`, "utf8");

/** Parses a PEM or raw base64 SPKI DER Ed25519 public key as a pinned trust root. */
export function parseTrustedRoot(encoded: string): RootParseResult {
  const body = encoded
    .replace(/-----(?:BEGIN|END) PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
  const der = Buffer.from(body, "base64");
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    const exact = key.export({ format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519" || !exact.equals(der)) {
      return {
        ok: false,
        code: "invalid-trust-root",
        reason: "The pinned trust root must be an Ed25519 SPKI public key.",
      };
    }
    return {
      ok: true,
      value: {
        publicKeyBase64: exact.toString("base64"),
        keyId: digestBytes(exact),
        key,
      },
    };
  } catch {
    return {
      ok: false,
      code: "invalid-trust-root",
      reason:
        "The pinned trust root could not be parsed as an Ed25519 public key.",
    };
  }
}

/** Converts an already-loaded Ed25519 public KeyObject to a pinned TrustedRoot. */
export function trustedRootFromKey(key: KeyObject): RootParseResult {
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    return {
      ok: false,
      code: "invalid-trust-root",
      reason: "The key is not an Ed25519 public key.",
    };
  }
  const der = key.export({ format: "der", type: "spki" });
  return {
    ok: true,
    value: {
      publicKeyBase64: der.toString("base64"),
      keyId: digestBytes(der),
      key,
    },
  };
}

/** Signs `body` under domain `schema` with an Ed25519 private key. */
export function signArtifact(
  schema: string,
  body: unknown,
  privateKey: KeyObject | string,
): ArtifactSignature {
  const priv =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const pub = createPublicKey(priv);
  const der = pub.export({ format: "der", type: "spki" });
  const keyId = digestBytes(der);
  const value = sign(null, artifactSignedBytes(schema, body), priv).toString(
    "base64",
  );
  return { algorithm: "ed25519", keyId, value };
}

/** Verifies `signature` over `(schema, body)` against one of `trustRoots`. */
export function verifyArtifactSignature(
  schema: string,
  body: unknown,
  signature: ArtifactSignature,
  trustRoots: readonly TrustedRoot[],
):
  | { readonly ok: true; readonly root: TrustedRoot }
  | {
      readonly ok: false;
      readonly code: "untrusted-key" | "invalid-signature";
      readonly reason: string;
    } {
  const root = trustRoots.find(
    (candidate) => candidate.keyId === signature.keyId,
  );
  if (!root) {
    return {
      ok: false,
      code: "untrusted-key",
      reason: `Signing key ${signature.keyId} is not in the pinned trust roots.`,
    };
  }
  const sigBytes = Buffer.from(signature.value, "base64");
  const valid =
    sigBytes.length === 64 &&
    verify(null, artifactSignedBytes(schema, body), root.key, sigBytes);
  if (!valid) {
    return {
      ok: false,
      code: "invalid-signature",
      reason: `Signature verification failed for ${schema}.`,
    };
  }
  return { ok: true, root };
}
