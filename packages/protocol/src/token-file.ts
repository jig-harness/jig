// Scope: the file that hands a program its access token. The first line is the
// token. A token that ends by itself has its end on the second line, so both
// are replaced at once and a reader knows when to wait for the next token.
import { createHash } from "node:crypto";

export interface StoredToken {
  readonly token: string;
  /** Left out when the file names no end, as for a personal token. */
  readonly endsAt?: Temporal.Instant;
}

const TOKEN = /^[\x21-\x7e]{1,4096}$/;

/** A token this close to its end starts nothing. The hub's admission of an
 * effect takes up to three calls of ten seconds, and the write then has as long
 * again to begin. */
export const LAST_USE_MS = 60_000;

/** A UTC instant. Only a day that its month does not have passes this and
 * still throws, and that error quotes no token. */
const END =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3])(:[0-5]\d){2}(\.\d{1,9})?Z$/;

/** Undefined when the text does not hold exactly one token. */
export function parseToken(text: string): StoredToken | undefined {
  const [token = "", end, ...more] = text.trim().split("\n");
  if (!TOKEN.test(token) || more.length > 0) return undefined;
  if (end === undefined) return { token };
  if (!END.test(end)) return undefined;
  return { token, endsAt: Temporal.Instant.from(end) };
}

export const tokenText = ({ token, endsAt }: Required<StoredToken>): string =>
  `${token}\n${endsAt.toString()}\n`;

export type TokenPermissionLevel = "read" | "write" | "admin";
export type TokenPermissions = Readonly<Record<string, TokenPermissionLevel>>;

export interface StoredTokenPermissions {
  readonly endsAt: Temporal.Instant;
  readonly tokenDigest: string;
  readonly permissions: TokenPermissions;
}

const PERMISSION_NAME = /^[a-z_]{1,64}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Non-secret SHA-256 digest binding a permissions sidecar to one token value. */
export const tokenDigestOf = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/** Sibling metadata file written beside a renewed installation token. */
export const permissionsFile = (tokenFile: string): string =>
  `${tokenFile}.permissions`;

export const permissionsText = (
  token: string,
  endsAt: Temporal.Instant,
  permissions: TokenPermissions,
): string =>
  `${JSON.stringify({ endsAt: endsAt.toString(), tokenDigest: tokenDigestOf(token), permissions })}\n`;

/** Undefined when the text does not hold a valid permissions record. */
export function parseTokenPermissions(
  text: string,
): StoredTokenPermissions | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return undefined;
  const { endsAt, tokenDigest, permissions } = parsed as Record<
    string,
    unknown
  >;
  if (
    typeof endsAt !== "string" ||
    !END.test(endsAt) ||
    typeof tokenDigest !== "string" ||
    !SHA256_HEX.test(tokenDigest)
  )
    return undefined;
  if (
    typeof permissions !== "object" ||
    permissions === null ||
    Array.isArray(permissions)
  )
    return undefined;
  const entries = Object.entries(permissions as Record<string, unknown>);
  if (
    !entries.every(
      ([name, level]) =>
        PERMISSION_NAME.test(name) &&
        (level === "read" || level === "write" || level === "admin"),
    )
  )
    return undefined;
  try {
    return {
      endsAt: Temporal.Instant.from(endsAt),
      tokenDigest,
      permissions: Object.fromEntries(entries) as TokenPermissions,
    };
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/** Whether the token has ended, or will have within `ms`. */
export const endsWithin = (
  { endsAt }: StoredToken,
  ms: number,
  now = Temporal.Now.instant(),
): boolean =>
  endsAt !== undefined &&
  endsAt.epochMilliseconds <= now.epochMilliseconds + ms;
