/**
 * Which ChatGPT login a Codex configuration directory signs in as, and which
 * login created a rollout, so that a usage reading is attributed to an
 * account only when it came from that account's own login.
 *
 * A configuration directory's login is the account and user its
 * `auth.json` names: `tokens.account_id`, and the id token's
 * `https://api.openai.com/auth` claims (`chatgpt_user_id`, else `user_id`).
 * A rollout's first line, its `session_meta` record, names the login that
 * created it as `creator_account_id` and `creator_user_id`. Two accounts'
 * directories may share one `sessions` directory (a symbolic link), so the
 * directory a rollout sits in says nothing about whose usage it carries.
 *
 * A rollout is attributed only when the account matches and the two name the
 * same user, with a user on one side only counting as too little to tell:
 * another user of one subscription must not be read as this one just because
 * the local login's user is unknown. A rollout naming another account is
 * foreign whether or not either side names a user.
 */
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { swallow } from "../errors.ts";

/** A ChatGPT login: its account, and its user within that account when known. */
export interface CodexLogin {
  accountId: string;
  userId: string | null;
}

/** The login a rollout's `session_meta` names; either field `null` when the record names none. */
export interface RolloutCreator {
  accountId: string | null;
  userId: string | null;
}

/** The most bytes of a rollout's head read to find its `session_meta` record. */
const HEAD_BYTES = 256 * 1024;

const AUTH_CLAIMS = "https://api.openai.com/auth";

function mapping(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** A JWT's payload claims, decoded and never verified: they label a login, they authorize nothing. */
export function jwtClaims(token: string): Record<string, unknown> | null {
  const payload = token.split(".")[1];
  if (payload === undefined || payload === "") return null;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const pad =
      base64.length % 4 === 0 ? "" : "=".repeat(4 - (base64.length % 4));
    const json = Buffer.from(base64 + pad, "base64").toString("utf8");
    return mapping(JSON.parse(json));
  } catch (error) {
    swallow(error, "the id token's claims could not be read");
    return null;
  }
}

/** The login `<configDir>/auth.json` signs in as, or why it cannot be told. */
export function readCodexLogin(
  configDir: string,
): { ok: true; login: CodexLogin } | { ok: false; reason: string } {
  const path = join(configDir, "auth.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    swallow(error, `could not read ${path}`);
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      reason:
        code === "ENOENT"
          ? `${path} does not exist`
          : `${path} could not be read (${code ?? "unknown error"})`,
    };
  }
  let auth: Record<string, unknown> | null;
  try {
    auth = mapping(JSON.parse(text));
  } catch (error) {
    swallow(error, `${path} is not valid JSON`);
    return { ok: false, reason: `${path} is not valid JSON` };
  }
  const tokens = mapping(auth?.tokens);
  const idToken = nonEmpty(tokens?.id_token);
  const claims = mapping(
    idToken === null ? null : jwtClaims(idToken)?.[AUTH_CLAIMS],
  );
  const accountId =
    nonEmpty(tokens?.account_id) ?? nonEmpty(claims?.chatgpt_account_id);
  if (accountId === null)
    return {
      ok: false,
      reason: `${path} names no ChatGPT account (a login by API key has no subscription usage)`,
    };
  return {
    ok: true,
    login: {
      accountId,
      userId: nonEmpty(claims?.chatgpt_user_id) ?? nonEmpty(claims?.user_id),
    },
  };
}

/** The value of a plain string token starting at `at` (a quote), and where it ends; `null` when it is not whole. */
function scanString(
  text: string,
  at: number,
): { raw: string; end: number } | null {
  if (text[at] !== '"') return null;
  let raw = "";
  for (let i = at + 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === "\\") {
      if (i + 1 >= text.length) return null;
      raw += ch + text.charAt(i + 1);
      i++;
      continue;
    }
    if (ch === '"') return { raw, end: i + 1 };
    raw += ch;
  }
  return null;
}

/** The index of the first non-whitespace character at or after `from`. */
function skipWhitespace(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text.charAt(i))) i++;
  return i;
}

/** A plain string token starting at `at` (a quote), or `null` when absent, escaped or empty. */
function plainStringAt(text: string, at: number): string | null {
  const token = scanString(text, at);
  if (token === null || token.raw.includes("\\")) return null;
  return nonEmpty(token.raw);
}

/** `depth` adjusted for a structural `ch`, so a scanner's nesting count stays out of its branches. */
function adjustDepth(ch: string, depth: number): number {
  if (ch === "{" || ch === "[") return depth + 1;
  if (ch === "}" || ch === "]") return depth - 1;
  return depth;
}

/** The body span of the object starting at `at` (a `{`); the end is its matching brace, or the text's end when truncated. */
function objectBodySpan(
  text: string,
  at: number,
): { start: number; end: number } {
  let depth = 0;
  let i = at;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch !== '"') {
      depth = adjustDepth(ch, depth);
      if (depth === 0) return { start: at + 1, end: i };
      i++;
      continue;
    }
    const token = scanString(text, i);
    if (token === null) return { start: at + 1, end: text.length };
    i = token.end;
  }
  return { start: at + 1, end: text.length };
}

/** The body span of the top-level `payload` object in raw JSON `text`, or `null` when it cannot be located. */
function payloadBodySpan(text: string): { start: number; end: number } | null {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch !== '"') {
      depth = adjustDepth(ch, depth);
      i++;
      continue;
    }
    const token = scanString(text, i);
    if (token === null) return null;
    i = token.end;
    if (depth !== 1 || token.raw !== "payload") continue;
    const colon = skipWhitespace(text, i);
    if (text[colon] !== ":") continue;
    const valueAt = skipWhitespace(text, colon + 1);
    if (text[valueAt] !== "{") return null;
    return objectBodySpan(text, valueAt);
  }
  return null;
}

/** A string field directly on a JSON object body, never one of a nested object or a value that reads like a key. */
function rawField(body: string, key: string): string | null {
  let depth = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body.charAt(i);
    if (ch !== '"') {
      depth = adjustDepth(ch, depth);
      i++;
      continue;
    }
    const token = scanString(body, i);
    if (token === null) return null;
    i = token.end;
    if (depth !== 0 || token.raw !== key) continue;
    const colon = skipWhitespace(body, i);
    if (body[colon] !== ":") continue;
    const valueAt = skipWhitespace(body, colon + 1);
    if (body[valueAt] !== '"') continue;
    return plainStringAt(body, valueAt);
  }
  return null;
}

/** The creator fields of the payload object's own fields in a raw, possibly truncated, record line. */
function rawPayloadCreator(line: string): RolloutCreator {
  const span = payloadBodySpan(line);
  if (span === null) return { accountId: null, userId: null };
  const body = line.slice(span.start, span.end);
  return {
    accountId: rawField(body, "creator_account_id"),
    userId: rawField(body, "creator_user_id"),
  };
}

/**
 * The creator a rollout's first line names, `null` when that line is not a
 * `session_meta` record. A record longer than the bytes read is matched
 * field by field in the payload object's own fields.
 */
function creatorInHead(head: string): RolloutCreator | null {
  const newline = head.indexOf("\n");
  const line = newline === -1 ? head : head.slice(0, newline);
  try {
    const record = mapping(JSON.parse(line));
    if (record?.type !== "session_meta") return null;
    const payload = mapping(record.payload);
    return {
      accountId: nonEmpty(payload?.creator_account_id),
      userId: nonEmpty(payload?.creator_user_id),
    };
  } catch (error) {
    swallow(error, "the rollout's first line is not whole JSON");
  }
  if (!/^\{[^{]*"type"\s*:\s*"session_meta"/.test(line)) return null;
  return rawPayloadCreator(line);
}

/** The creator `path`'s `session_meta` names; `null` when it names none, `undefined` when the file could not be read. */
export function rolloutCreator(
  path: string,
): RolloutCreator | null | undefined {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    let filled = 0;
    while (filled < HEAD_BYTES) {
      const n = readSync(fd, buf, filled, HEAD_BYTES - filled, filled);
      if (n <= 0) break;
      filled += n;
      if (buf.subarray(0, filled).includes(10)) break;
    }
    return creatorInHead(buf.subarray(0, filled).toString("utf8"));
  } catch (error) {
    swallow(error, `could not read the head of Codex rollout ${path}`);
    return undefined;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (error) {
        swallow(error, `could not close Codex rollout ${path}`);
      }
    }
  }
}

/** Whether `creator` is `login`: the same account, and the same user wherever either names one. */
export function createdBy(creator: RolloutCreator, login: CodexLogin): boolean {
  if (creator.accountId !== login.accountId) return false;
  return login.userId === null || creator.userId === login.userId;
}

/**
 * Whether `creator` names too little to tell whether `login` created it: no
 * account, or the same account with a user on only one side. Another account
 * is foreign whatever either side says about the user.
 */
export function namesTooLittle(
  creator: RolloutCreator | null,
  login: CodexLogin,
): boolean {
  if (creator?.accountId == null) return true;
  if (creator.accountId !== login.accountId) return false;
  return (creator.userId === null) !== (login.userId === null);
}
