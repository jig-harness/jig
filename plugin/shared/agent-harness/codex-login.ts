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

/** The value of `"<key>": "<value>"` in raw JSON; a key inside a string value is escaped, so it never matches. */
function rawStringField(text: string, key: string): string | null {
  const match = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]*)"`).exec(text);
  return nonEmpty(match?.[1]);
}

/**
 * The creator a rollout's first line names, `null` when that line is not a
 * `session_meta` record. A record longer than the bytes read is matched
 * field by field in its raw text.
 */
export function creatorInHead(head: string): RolloutCreator | null {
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
  return {
    accountId: rawStringField(line, "creator_account_id"),
    userId: rawStringField(line, "creator_user_id"),
  };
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

/** Whether `creator` is `login`: the same account, and the same user wherever the login names one. */
export function createdBy(creator: RolloutCreator, login: CodexLogin): boolean {
  if (creator.accountId !== login.accountId) return false;
  return login.userId === null || creator.userId === login.userId;
}

/** Whether `creator` names too little to tell whether `login` created it: no account, or no user where the login names one. */
export function namesTooLittle(
  creator: RolloutCreator | null,
  login: CodexLogin,
): boolean {
  return (
    creator?.accountId == null ||
    (login.userId !== null && creator.userId === null)
  );
}
