// Scope: what makes an ID token the proof of a person's sign-in (OpenID Connect
// Core, section 3.1.3.7): its form, its signature, its claims and the name the
// person gets from it. Nothing here sends: the caller supplies the key.
import { createHash, timingSafeEqual } from "node:crypto";
import { failed, ok, type Outcome } from "../core/outcome.ts";
import { type JsonObject, parseJsonObject } from "./transport.ts";

const SKEW_SECONDS = 60;
const MAX_TOKEN_LENGTH = 64 * 1_024;
const MAX_SUBJECT_LENGTH = 255;
const MIN_RSA_BITS = 2_048;
const PART = /^[A-Za-z0-9_-]+$/;

/** The only algorithms a token may name, and the key each one needs. */
const ALGORITHMS = {
  RS256: {
    fits: (key: JsonObject) => key.kty === "RSA",
    publicMembers: ["kty", "n", "e"],
    parameters: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
  },
  ES256: {
    fits: (key: JsonObject) => key.kty === "EC" && key.crv === "P-256",
    publicMembers: ["kty", "crv", "x", "y"],
    parameters: { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" },
  },
} as const;

type Algorithm = keyof typeof ALGORITHMS;

export type IdTokenFailure =
  | "token-malformed"
  | "algorithm-refused"
  | "key-unknown"
  | "signature-invalid"
  | "issuer-mismatch"
  | "audience-mismatch"
  | "token-expired"
  | "token-not-yet-valid"
  | "nonce-mismatch"
  | "subject-invalid";

/** A token's parts, before anything in it is believed. */
export interface UnverifiedIdToken {
  readonly algorithm: Algorithm;
  readonly keyId: string;
  readonly signed: string;
  readonly signature: Uint8Array<ArrayBuffer>;
  readonly claims: JsonObject;
}

export interface ExpectedIdToken {
  readonly issuer: string;
  readonly clientId: string;
  /** The lowercase hex SHA-256 of the nonce the sign-in was started with. */
  readonly nonceHash: string;
  readonly nowMs: number;
}

export interface VerifiedPerson {
  /** `oidc:` and the digest of the issuer and the subject. */
  readonly principalId: string;
  /** Every claim of the verified token. */
  readonly claims: JsonObject;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/** The name of the person an issuer knows by this subject. */
function oidcPrincipal(issuer: string, subject: string): string {
  return `oidc:${sha256(`${issuer}\0${subject}`).toString("hex")}`;
}

function decoded(part: string): JsonObject | undefined {
  return parseJsonObject(Buffer.from(part, "base64url").toString("utf8"));
}

function isAlgorithm(value: unknown): value is Algorithm {
  return typeof value === "string" && Object.hasOwn(ALGORITHMS, value);
}

export function parseIdToken(
  token: string,
): Outcome<UnverifiedIdToken, IdTokenFailure> {
  const [header = "", payload = "", signature = "", ...rest] =
    token.length <= MAX_TOKEN_LENGTH ? token.split(".") : [];
  const head = PART.test(header) ? decoded(header) : undefined;
  // Read before the signature's form, since an unsigned token has none.
  if (head && !isAlgorithm(head.alg)) return failed("algorithm-refused");
  const claims = PART.test(payload) ? decoded(payload) : undefined;
  if (
    !head ||
    !isAlgorithm(head.alg) ||
    !claims ||
    !PART.test(signature) ||
    rest.length > 0 ||
    // An extension the Hub must understand, and it understands none.
    head.crit !== undefined
  )
    return failed("token-malformed");
  if (typeof head.kid !== "string") return failed("key-unknown");
  return ok({
    algorithm: head.alg,
    keyId: head.kid,
    signed: `${header}.${payload}`,
    signature: new Uint8Array(Buffer.from(signature, "base64url")),
    claims,
  });
}

/** Whether a published key's `key_ops`, when it has any, allow verifying. */
function mayVerify(operations: unknown): boolean {
  return (
    operations === undefined ||
    (Array.isArray(operations) && operations.includes("verify"))
  );
}

/** The published key a token names, if it fits the token's algorithm. */
export function keyFor(
  { algorithm, keyId }: UnverifiedIdToken,
  keys: readonly JsonObject[],
): JsonObject | undefined {
  return keys.find(
    (key) =>
      key.kid === keyId &&
      ALGORITHMS[algorithm].fits(key) &&
      (key.alg === undefined || key.alg === algorithm) &&
      (key.use === undefined || key.use === "sig") &&
      mayVerify(key.key_ops),
  );
}

async function checkSignature(
  { algorithm, signed, signature }: UnverifiedIdToken,
  published: JsonObject,
): Promise<Outcome<true, IdTokenFailure>> {
  const { parameters, publicMembers } = ALGORITHMS[algorithm];
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      Object.fromEntries(publicMembers.map((name) => [name, published[name]])),
      parameters,
      false,
      ["verify"],
    );
    const strong =
      !("modulusLength" in key.algorithm) ||
      Number(key.algorithm.modulusLength) >= MIN_RSA_BITS;
    const bytes = new TextEncoder().encode(signed);
    return strong &&
      (await crypto.subtle.verify(parameters, key, signature, bytes))
      ? ok(true)
      : failed("signature-invalid");
  } catch {
    // A published key that is not a key verifies nothing.
    return failed("signature-invalid");
  }
}

function isFor(clientId: string, { aud, azp }: JsonObject): boolean {
  const only = Array.isArray(aud) && aud.length === 1 ? aud[0] : aud;
  return only === clientId && (azp === undefined || azp === clientId);
}

/** JSON can spell a number too large to hold, which would never expire. */
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function timeProblem(
  { exp, nbf, iat }: JsonObject,
  nowMs: number,
): IdTokenFailure | undefined {
  const now = nowMs / 1_000;
  if (!isTime(exp) || !isTime(iat) || !(nbf === undefined || isTime(nbf)))
    return "token-malformed";
  if (now >= exp + SKEW_SECONDS) return "token-expired";
  if (Math.max(iat, nbf ?? iat) > now + SKEW_SECONDS)
    return "token-not-yet-valid";
  return undefined;
}

function nonceHolds(nonce: unknown, expectedHash: string): boolean {
  if (typeof nonce !== "string") return false;
  const expected = Buffer.from(expectedHash, "hex");
  const actual = sha256(nonce);
  return (
    expected.byteLength === actual.byteLength &&
    timingSafeEqual(expected, actual)
  );
}

function isSubject(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SUBJECT_LENGTH &&
    // Two different broken strings have the same bytes, so the same digest.
    value.isWellFormed()
  );
}

/** Check a token against the key it names and the sign-in it answers. */
export async function checkIdToken(
  token: UnverifiedIdToken,
  key: JsonObject,
  { issuer, clientId, nonceHash, nowMs }: ExpectedIdToken,
): Promise<Outcome<VerifiedPerson, IdTokenFailure>> {
  const signature = await checkSignature(token, key);
  if (!signature.ok) return signature;
  const { claims } = token;
  if (claims.iss !== issuer) return failed("issuer-mismatch");
  if (!isFor(clientId, claims)) return failed("audience-mismatch");
  const untimely = timeProblem(claims, nowMs);
  if (untimely) return failed(untimely);
  if (!nonceHolds(claims.nonce, nonceHash)) return failed("nonce-mismatch");
  if (!isSubject(claims.sub)) return failed("subject-invalid");
  return ok({ principalId: oidcPrincipal(issuer, claims.sub), claims });
}
