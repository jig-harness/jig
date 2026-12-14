/**
 * A Codex usage reading is attributed to an account only when its own login
 * created the rollout it came from, so accounts whose `sessions` resolve to
 * one directory never read each other's usage.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { subscriptionLineUsage } from "../lib/codex-usage.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import {
  type CodexLogin,
  createdBy,
  creatorInHead,
  readCodexLogin,
} from "../../shared/agent-harness/codex-login.ts";
import { readCodexQuotaWindows } from "../../shared/agent-harness/codex-quota-windows.ts";
import { parseMs } from "../../shared/time.ts";
import {
  LOGIN_A,
  LOGIN_B,
  sessionMeta,
  writeCodexLogin,
} from "../../shared/__tests__/codex-login-fixtures.ts";

const NOW_ISO = "2026-12-08T13:27:00.000Z";
const NOW_MS = parseMs(NOW_ISO);
const RESET_S = parseMs("2026-12-10T07:27:00.000Z") / 1000;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "codex-attribution-"));
  roots.push(dir);
  return dir;
}

function usage(timestamp: string, usedPercent: number): unknown {
  return {
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "codex",
        primary: {
          used_percent: usedPercent,
          window_minutes: 10080,
          resets_at: RESET_S,
        },
        secondary: null,
      },
    },
  };
}

/** A rollout in `sessionsDir` that `creator` created, carrying one usage record. */
function rollout(
  sessionsDir: string,
  name: string,
  creator: CodexLogin | null,
  timestamp: string,
  usedPercent: number,
): void {
  const dir = join(sessionsDir, "2026", "12", "08");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const lines = [sessionMeta(creator), usage(timestamp, usedPercent)];
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  const seconds = parseMs(timestamp) / 1000;
  utimesSync(file, seconds, seconds);
}

/** Two accounts whose `sessions` resolve to one directory: B's links to A's. */
function sharedSessions(): { a: string; b: string; sessions: string } {
  const root = temp();
  const a = join(root, "codex-a");
  const b = join(root, "codex-b");
  writeCodexLogin(a, LOGIN_A);
  writeCodexLogin(b, LOGIN_B);
  const sessions = join(a, "sessions");
  mkdirSync(sessions, { recursive: true });
  symlinkSync(sessions, join(b, "sessions"), "junction");
  return { a, b, sessions };
}

function weekly(reading: ReturnType<typeof readCodexQuotaWindows>) {
  return reading.ok ? reading.windows.find((w) => w.name === "weekly") : null;
}

function sharedAccount(configDir: string): MachineAccount {
  return {
    name: "codex-b",
    vendor: "codex",
    configDir,
    identity: "b@example.com",
    maxPerAccount: 2,
    outsideConsumers: ["review-service"],
    reserve: { weekly: 20 },
  };
}

describe("accounts sharing one sessions directory", () => {
  it("each reads only the usage its own login recorded", () => {
    const { a, b, sessions } = sharedSessions();
    rollout(sessions, "a.jsonl", LOGIN_A, "2026-12-08T12:00:00.000Z", 15);
    rollout(sessions, "b.jsonl", LOGIN_B, "2026-12-08T13:00:00.000Z", 85);

    const readA = readCodexQuotaWindows(a);
    const readB = readCodexQuotaWindows(b);
    expect(readA.ok && readA.readAt).toBe("2026-12-08T12:00:00.000Z");
    expect(weekly(readA)?.percent).toBe(15);
    expect(readB.ok && readB.readAt).toBe("2026-12-08T13:00:00.000Z");
    expect(weekly(readB)?.percent).toBe(85);
  });

  it("holds an account unread when its own login has no record there, never giving it another login's reading", () => {
    const { b, sessions } = sharedSessions();
    rollout(sessions, "a.jsonl", LOGIN_A, "2026-12-08T13:00:00.000Z", 85);

    const reading = readCodexQuotaWindows(b);
    expect(reading.ok).toBe(false);
    if (!reading.ok) {
      expect(reading.reason).toContain("created by another login");
      expect(reading.reason).toContain("shared with another account");
    }

    const line = subscriptionLineUsage(sharedAccount(b), NOW_MS);
    expect(line?.windows).toEqual([]);
    expect(line?.readAt).toBeNull();
    expect(line?.unread).toContain("created by another login");
  });

  it("holds the same account of another user unread", () => {
    const { b, sessions } = sharedSessions();
    const colleague = { accountId: LOGIN_B.accountId, userId: "user-other" };
    rollout(sessions, "c.jsonl", colleague, "2026-12-08T13:00:00.000Z", 85);
    expect(readCodexQuotaWindows(b).ok).toBe(false);
  });
});

describe("a reading whose login cannot be told", () => {
  it("passes over a rollout that names no creating login", () => {
    const root = temp();
    writeCodexLogin(root, LOGIN_A);
    rollout(join(root, "sessions"), "old.jsonl", null, NOW_ISO, 40);
    const reading = readCodexQuotaWindows(root);
    expect(reading.ok).toBe(false);
    if (!reading.ok) expect(reading.reason).toContain("name no creating login");
  });

  it("passes over a rollout that names the account but no user, as unattributed", () => {
    const root = temp();
    writeCodexLogin(root, LOGIN_A);
    const noUser = { accountId: LOGIN_A.accountId, userId: null };
    rollout(join(root, "sessions"), "a.jsonl", noUser, NOW_ISO, 40);
    const reading = readCodexQuotaWindows(root);
    expect(reading.ok).toBe(false);
    if (!reading.ok) {
      expect(reading.reason).toContain("name no creating login");
      expect(reading.reason).not.toContain("another login");
    }
  });

  it("holds unread when the login names no user but a rollout names one", () => {
    const root = temp();
    writeFileSync(
      join(root, "auth.json"),
      JSON.stringify({ tokens: { account_id: LOGIN_A.accountId } }),
    );
    rollout(join(root, "sessions"), "a.jsonl", LOGIN_A, NOW_ISO, 40);
    const reading = readCodexQuotaWindows(root);
    expect(reading.ok).toBe(false);
    if (!reading.ok)
      expect(reading.reason).toContain(
        "cannot be matched to this login's user",
      );
  });

  it("holds unread when a newer rollout could be this login's but names no user", () => {
    const { b, sessions } = sharedSessions();
    rollout(sessions, "old.jsonl", LOGIN_B, "2026-12-08T12:00:00.000Z", 15);
    rollout(
      sessions,
      "new.jsonl",
      { accountId: LOGIN_B.accountId, userId: null },
      "2026-12-08T13:00:00.000Z",
      95,
    );
    const reading = readCodexQuotaWindows(b);
    expect(reading.ok).toBe(false);
    if (!reading.ok) {
      expect(reading.reason).toContain("could be newer than its best reading");
      expect(reading.reason).toContain("names no creating login");
    }
  });

  it("names an auth.json that is not valid JSON", () => {
    const root = temp();
    writeFileSync(join(root, "auth.json"), "{");
    const login = readCodexLogin(root);
    expect(login.ok).toBe(false);
    if (!login.ok) expect(login.reason).toContain("is not valid JSON");
  });

  it("is unread when the directory's own login cannot be read", () => {
    const root = temp();
    rollout(join(root, "sessions"), "a.jsonl", LOGIN_A, NOW_ISO, 40);
    const reading = readCodexQuotaWindows(root);
    expect(reading.ok).toBe(false);
    if (!reading.ok)
      expect(reading.reason).toContain("could not tell which login");
  });

  it("is unread for a login by API key, which names no ChatGPT account", () => {
    const root = temp();
    writeFileSync(
      join(root, "auth.json"),
      JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test" }),
    );
    const login = readCodexLogin(root);
    expect(login.ok).toBe(false);
  });
});

describe("the login a rollout names", () => {
  it("reads a record longer than the bytes read, field by field", () => {
    const whole = JSON.stringify(sessionMeta(LOGIN_B));
    const head = whole.slice(0, whole.indexOf("creator_account_id") + 60);
    expect(creatorInHead(head)).toEqual({
      accountId: LOGIN_B.accountId,
      userId: LOGIN_B.userId,
    });
  });

  it("reads only the payload's own fields, never a nested object's", () => {
    const record = {
      timestamp: "2026-12-08T00:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "01a25cad-c2bf-7c81-96bc-a413f97e5010",
        nested: {
          creator_account_id: LOGIN_B.accountId,
          creator_user_id: LOGIN_B.userId,
        },
        creator_account_id: LOGIN_A.accountId,
        creator_user_id: LOGIN_A.userId,
      },
    };
    const whole = JSON.stringify(record);
    expect(creatorInHead(whole)).toEqual({
      accountId: LOGIN_A.accountId,
      userId: LOGIN_A.userId,
    });
    expect(creatorInHead(whole.slice(0, -2))).toEqual({
      accountId: LOGIN_A.accountId,
      userId: LOGIN_A.userId,
    });
    const beforePayloadFields = whole.slice(
      0,
      whole.indexOf(`"creator_account_id":"${LOGIN_A.accountId}"`),
    );
    expect(creatorInHead(beforePayloadFields)).toEqual({
      accountId: null,
      userId: null,
    });
  });

  it("never takes a creator named inside a string value", () => {
    const meta = sessionMeta(null);
    (meta.payload as Record<string, unknown>).base_instructions =
      `"creator_account_id":"${LOGIN_A.accountId}"`;
    const whole = JSON.stringify(meta);
    expect(creatorInHead(whole)).toEqual({ accountId: null, userId: null });
    expect(creatorInHead(whole.slice(0, -10))).toEqual({
      accountId: null,
      userId: null,
    });
  });

  it("reads no creator from a first line that is not session_meta", () => {
    expect(creatorInHead(JSON.stringify(usage(NOW_ISO, 10)))).toBeNull();
  });

  it("matches the account, and the user where the login names one", () => {
    expect(createdBy(LOGIN_A, LOGIN_A)).toBe(true);
    expect(createdBy(LOGIN_B, LOGIN_A)).toBe(false);
    const sameAccount = { accountId: LOGIN_A.accountId, userId: "user-other" };
    expect(createdBy(sameAccount, LOGIN_A)).toBe(false);
    expect(createdBy(sameAccount, { ...LOGIN_A, userId: null })).toBe(true);
  });

  it("reads the login auth.json signs in as", () => {
    const root = temp();
    writeCodexLogin(root, LOGIN_B);
    expect(readCodexLogin(root)).toEqual({ ok: true, login: LOGIN_B });
  });
});
