import {
  createHash,
  createPublicKey,
  type KeyObject,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { HubStartupError } from "./startup.ts";

const coveredComponents = [
  '"@method"',
  '"@authority"',
  '"@path"',
  '"@query"',
  '"content-digest"',
  '"x-jig-instance-id"',
  '"x-jig-credential-id"',
  '"x-jig-incarnation"',
  '"x-jig-authority-generation"',
  '"x-jig-recovery-epoch"',
];
const maxSignatureInputLength = 1024;
const maxSignatureDurationSec = 60;
const signatureSkewSec = 30;

interface SignatureMetadata {
  readonly createdSec: number;
  readonly expiresSec: number;
  readonly nonce: string;
  readonly keyId: string;
  readonly algorithm: string;
}

interface SignatureInput extends SignatureMetadata {
  readonly components: readonly string[];
  readonly signatureParams: string;
}

export interface HostSignatureProof extends SignatureInput {
  readonly contentDigest: Buffer;
  readonly signature: Buffer;
  readonly retainUntilAtMs: number;
}

interface SignatureTarget {
  readonly method: string;
  readonly authority: string;
  readonly path: string;
  readonly query: string;
  readonly scheme?: "http" | "https";
}

interface SignedReply {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly nonce: string;
  readonly kind: string;
  readonly version: number;
  readonly status: number;
  readonly body: Uint8Array;
}

function parseParameters(value: string): Map<string, string> | undefined {
  const [before, ...parameters] = value.split(";");
  if (before !== "" || parameters.length !== 5) return undefined;
  const fields = new Map<string, string>();
  for (const parameter of parameters) {
    const [, name, item] =
      /^ *(created|expires|nonce|keyid|alg)=(.+)$/.exec(parameter) ?? [];
    if (!name || !item || fields.has(name)) return undefined;
    fields.set(name, item);
  }
  return fields;
}

function parseSignatureMetadata(
  fields: ReadonlyMap<string, string>,
): SignatureMetadata | undefined {
  const created = fields.get("created") ?? "";
  const expires = fields.get("expires") ?? "";
  const integer = /^[0-9]{1,15}$/;
  if (!integer.test(created) || !integer.test(expires)) return undefined;
  const token = /^"([A-Za-z0-9._-]{1,128})"$/;
  const keyId = token.exec(fields.get("keyid") ?? "")?.[1];
  const algorithm = token.exec(fields.get("alg") ?? "")?.[1];
  const nonce = /^"([A-Za-z0-9_-]{22,86})"$/.exec(
    fields.get("nonce") ?? "",
  )?.[1];
  if (!keyId || !algorithm || !nonce) return undefined;
  if (Buffer.from(nonce, "base64url").toString("base64url") !== nonce) {
    return undefined;
  }

  return {
    createdSec: Number(created),
    expiresSec: Number(expires),
    nonce,
    keyId,
    algorithm,
  };
}

function parseSignatureInput(value: string): SignatureInput | undefined {
  if (value.length > maxSignatureInputLength) return undefined;
  const [, list, parameters] =
    /^jig=\(([ @"a-z0-9-]+)\)(;.*)$/.exec(value) ?? [];
  if (list === undefined || parameters === undefined) return undefined;
  const components = list.trim().split(/ +/);
  const missing = new Set(coveredComponents);
  if (
    components.length !== coveredComponents.length ||
    !components.every((component) => missing.delete(component))
  ) {
    return undefined;
  }
  const fields = parseParameters(parameters);
  if (!fields) return undefined;
  const metadata = parseSignatureMetadata(fields);
  if (!metadata) return undefined;
  fields.set("created", String(metadata.createdSec));
  fields.set("expires", String(metadata.expiresSec));
  // RFC 9421 preserves list and parameter order in the serialized signature base.
  const serialized = Array.from(fields, ([name, item]) => `;${name}=${item}`);
  return {
    components,
    signatureParams: `(${components.join(" ")})${serialized.join("")}`,
    ...metadata,
  };
}

export function hostSignatureNonce(headers: Headers): string | undefined {
  return parseSignatureInput(headers.get("signature-input") ?? "")?.nonce;
}

export function parseHostSignature(
  headers: Headers,
):
  | { ok: true; proof: HostSignatureProof }
  | { ok: false; code: "invalid-request" | "signature-invalid" } {
  const inputField = headers.get("signature-input");
  const signatureField = headers.get("signature");
  const digestField = headers.get("content-digest");
  const input = parseSignatureInput(inputField ?? "");
  const signature = /^jig=:([A-Za-z0-9+/]{86})(?:==)?:$/.exec(
    signatureField ?? "",
  )?.[1];
  const digest = /^sha-256=:([A-Za-z0-9+/]{43})=?:$/.exec(
    digestField ?? "",
  )?.[1];
  if (
    (inputField !== null && !input) ||
    (signatureField !== null && !signature) ||
    (digestField !== null && !digest)
  ) {
    return { ok: false, code: "invalid-request" };
  }
  if (!input || !signature) return { ok: false, code: "signature-invalid" };
  if (!digest) return { ok: false, code: "invalid-request" };
  return {
    ok: true,
    proof: {
      ...input,
      signature: Buffer.from(signature, "base64"),
      contentDigest: Buffer.from(digest, "base64"),
      retainUntilAtMs: (input.expiresSec + signatureSkewSec) * 1000,
    },
  };
}

export function hostSignatureIsCurrent(
  proof: HostSignatureProof,
  nowMs: number,
): boolean {
  const durationSec = proof.expiresSec - proof.createdSec;
  return (
    durationSec > 0 &&
    durationSec <= maxSignatureDurationSec &&
    nowMs >= (proof.createdSec - signatureSkewSec) * 1000 &&
    nowMs <= proof.retainUntilAtMs
  );
}

export function hostContentDigestMatches(
  proof: HostSignatureProof,
  body: Uint8Array,
): boolean {
  const actual = createHash("sha256").update(body).digest();
  return timingSafeEqual(proof.contentDigest, actual);
}

export function verifyHostSignature(
  proof: HostSignatureProof,
  target: SignatureTarget,
  headers: Headers,
  publicKey: KeyObject,
): boolean {
  if (
    proof.algorithm !== "ed25519" ||
    proof.keyId !== headers.get("x-jig-credential-id") ||
    publicKey.type !== "public" ||
    publicKey.asymmetricKeyType !== "ed25519"
  ) {
    return false;
  }
  const defaultPort = target.scheme === "https" ? /:0*443$/ : /:0*80$/;
  const derived: Record<string, string> = {
    '"@method"': target.method,
    '"@authority"': target.authority.toLowerCase().replace(defaultPort, ""),
    '"@path"': target.path || "/",
    '"@query"': target.query || "?",
  };
  const lines = [];
  for (const component of proof.components) {
    const value = derived[component] ?? headers.get(component.slice(1, -1));
    if (value === null || !/^[ -~]*$/.test(value)) return false;
    lines.push(`${component}: ${value}`);
  }
  lines.push(`"@signature-params": ${proof.signatureParams}`);
  return verify(
    null,
    Buffer.from(lines.join("\n")),
    publicKey,
    proof.signature,
  );
}

export function createHubReplySigner(
  privateKey: KeyObject,
): (headers: Headers, reply: SignedReply) => void {
  if (
    privateKey.type !== "private" ||
    privateKey.asymmetricKeyType !== "ed25519"
  ) {
    throw new HubStartupError(
      "invalid-configuration",
      "Hub signing key must be an Ed25519 private key",
    );
  }
  const publicKey = createPublicKey(privateKey).export({ format: "jwk" }).x;
  if (!publicKey) {
    throw new HubStartupError(
      "invalid-configuration",
      "Hub Ed25519 public key could not be exported",
    );
  }

  return (headers, reply) => {
    const digest = createHash("sha256").update(reply.body).digest();
    const bytes = Buffer.from(
      [
        "jig-hub-reply-v1",
        reply.instanceId,
        reply.recoveryEpoch,
        reply.nonce,
        reply.kind,
        reply.version,
        reply.status,
        digest.toString("hex"),
      ].join("\n"),
    );
    const signature = sign(null, bytes, privateKey).toString("base64url");

    headers.set("Content-Digest", `sha-256=:${digest.toString("base64")}:`);
    headers.set("X-Jig-Instance-Id", reply.instanceId);
    headers.set("X-Jig-Recovery-Epoch", String(reply.recoveryEpoch));
    headers.set("X-Jig-Nonce", reply.nonce);
    headers.set("X-Jig-Op", reply.kind);
    headers.set("X-Jig-Version", String(reply.version));
    headers.set("X-Jig-Public-Key", publicKey);
    headers.set("X-Jig-Signature", signature);
  };
}
