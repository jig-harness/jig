/**
 * A Codex configuration directory's login (`auth.json`) and the
 * `session_meta` record that opens a rollout that login created, for tests
 * of the usage reading's attribution (`codex-login.ts`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CodexLogin } from "../agent-harness/codex-login.ts";

export const LOGIN_A: CodexLogin = {
  accountId: "11111111-1111-4111-8111-111111111111",
  userId: "user-aaaaaaaaaaaaaaaaaaaaaaaa",
};

export const LOGIN_B: CodexLogin = {
  accountId: "22222222-2222-4222-8222-222222222222",
  userId: "user-bbbbbbbbbbbbbbbbbbbbbbbb",
};

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** An unsigned id token carrying `login`'s ChatGPT claims. */
export function idTokenFor(login: CodexLogin, email = "a@example.com"): string {
  return [
    base64url({ alg: "none" }),
    base64url({
      email,
      "https://api.openai.com/auth": {
        chatgpt_account_id: login.accountId,
        chatgpt_user_id: login.userId,
        user_id: login.userId,
      },
    }),
    "",
  ].join(".");
}

/** Write `<configDir>/auth.json` signed in as `login`. */
export function writeCodexLogin(
  configDir: string,
  login: CodexLogin = LOGIN_A,
): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: idTokenFor(login),
        access_token: "access",
        refresh_token: "refresh",
        account_id: login.accountId,
      },
    }),
  );
}

/** The `session_meta` record a rollout `creator` created opens with; `null` names no creator. */
export function sessionMeta(
  creator: CodexLogin | null = LOGIN_A,
  timestamp = "2026-12-08T00:00:00.000Z",
): Record<string, unknown> {
  return {
    timestamp,
    ordinal: 0,
    type: "session_meta",
    payload: {
      id: "01a25cad-c2bf-7c81-96bc-a413f97e5010",
      cli_version: "0.175.0",
      ...(creator === null
        ? {}
        : {
            account_scoped: true,
            creator_user_id: creator.userId,
            creator_account_id: creator.accountId,
          }),
    },
  };
}
