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

/** Raise the dead-timer alarm this long before a renewed token ends (at least
 * 20 minutes before expiry, with margin for sweep intervals and retries). */
export const TOKEN_ALARM_LEAD_MS = 25 * 60_000;

/** A failed run is shown at once, but raises the alarm only when the token has
 * this long left. With a run every ten minutes one failure stays quiet, and the
 * second in a row raises the alarm. */
export const TOKEN_FAILURE_LEAD_MS = 35 * 60_000;

/** The result written beside a renewed token file. Holds no secret. */
export interface TokenRenewalStatus {
  readonly ok: boolean;
  readonly checkedAt: Temporal.Instant;
  readonly endsAt?: Temporal.Instant;
  readonly reason?: string;
}

const REASON = /^[\x20-\x7e]{1,256}$/;

/** Path of the non-secret renewal status file beside `file`. */
export const tokenStatusFile = (file: string): string => `${file}.status.json`;

function parseInstant(value: unknown): Temporal.Instant | undefined {
  if (typeof value !== "string" || !END.test(value)) return undefined;
  let instant: Temporal.Instant | undefined;
  try {
    instant = Temporal.Instant.from(value);
  } catch (error) {
    void error;
  }
  return instant;
}

const STATUS_KEYS = new Set(["ok", "checkedAt", "endsAt", "reason"]);

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    void error;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  return Object.keys(record).every((key) => STATUS_KEYS.has(key))
    ? record
    : undefined;
}

function parseOptionalEnd(
  value: unknown,
):
  | { readonly ok: true; readonly endsAt?: Temporal.Instant }
  | { readonly ok: false } {
  if (value === null || value === undefined) return { ok: true };
  const endsAt = parseInstant(value);
  return endsAt ? { ok: true, endsAt } : { ok: false };
}

function parseOptionalReason(
  ok: boolean,
  value: unknown,
): { readonly ok: true; readonly reason?: string } | { readonly ok: false } {
  if (value === undefined) return { ok: true };
  if (ok || typeof value !== "string" || !REASON.test(value))
    return { ok: false };
  return { ok: true, reason: value };
}

/** Undefined when the text is not a valid renewal status record. */
export function parseTokenRenewalStatus(
  text: string,
): TokenRenewalStatus | undefined {
  const record = parseJsonObject(text);
  if (!record || typeof record.ok !== "boolean") return undefined;
  const checkedAt = parseInstant(record.checkedAt);
  const end = parseOptionalEnd(record.endsAt);
  const why = parseOptionalReason(record.ok, record.reason);
  if (!checkedAt || !end.ok || !why.ok) return undefined;
  return {
    ok: record.ok,
    checkedAt,
    ...(end.endsAt ? { endsAt: end.endsAt } : {}),
    ...(why.reason ? { reason: why.reason } : {}),
  };
}

export function tokenRenewalStatusText({
  ok,
  checkedAt,
  endsAt,
  reason,
}: TokenRenewalStatus): string {
  return `${JSON.stringify({
    ok,
    checkedAt: checkedAt.toString(),
    endsAt: endsAt ? endsAt.toString() : null,
    ...(!ok && reason ? { reason } : {}),
  })}\n`;
}
