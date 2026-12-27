import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readCodexQuotaWindows } from "../agent-harness/codex-quota-windows.ts";
import { isoFromMs } from "../time.ts";

const ACCOUNT = "fixture-account";
const BASE_SECONDS = 1_800_000_000;
const LONG_EVENT = JSON.stringify({ text: "x".repeat(4 * 1024 * 1024) });
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

function quotaHome(): string {
  const root = fs.mkdtempSync(join(tmpdir(), "jig-codex-quota-"));
  roots.push(root);
  fs.writeFileSync(
    join(root, "auth.json"),
    JSON.stringify({ tokens: { account_id: ACCOUNT } }),
  );
  return root;
}

function rateLimits(seconds: number, usedPercent: number): string {
  return JSON.stringify({
    timestamp: isoFromMs(seconds * 1000),
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "codex",
        primary: {
          window_minutes: 300,
          resets_at: BASE_SECONDS + 300,
          used_percent: usedPercent,
        },
      },
    },
  });
}

function rollout(
  root: string,
  relativePath: string,
  mtimeSeconds: number,
  records: readonly string[],
  account = ACCOUNT,
): void {
  const path = join(root, "sessions", relativePath);
  fs.mkdirSync(dirname(path), { recursive: true });
  const header = JSON.stringify({
    type: "session_meta",
    payload: { creator_account_id: account },
  });
  fs.writeFileSync(path, [header, ...records, ""].join("\n"));
  fs.utimesSync(path, mtimeSeconds, mtimeSeconds);
}

test("holds the reading when a newer rollout's quota record is outside the read budget", () => {
  const root = quotaHome();
  rollout(root, "older.jsonl", BASE_SECONDS, [rateLimits(BASE_SECONDS, 12)]);
  rollout(root, "newer.jsonl", BASE_SECONDS + 2, [
    rateLimits(BASE_SECONDS + 1, 98),
    LONG_EVENT,
  ]);

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: false,
    truncated: true,
    reason: expect.stringContaining("newer.jsonl"),
  });
});

test("reads quota earlier than the old tail limit when the whole file fits", () => {
  const root = quotaHome();
  rollout(root, "older.jsonl", BASE_SECONDS, [rateLimits(BASE_SECONDS, 12)]);
  rollout(root, "newer.jsonl", BASE_SECONDS + 2, [
    rateLimits(BASE_SECONDS + 1, 98),
    JSON.stringify({ text: "x".repeat(300 * 1024) }),
  ]);

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: true,
    windows: [{ name: "short", percent: 98 }],
  });
});

test("holds a large rollout even when its visible suffix has a quota reading", () => {
  const root = quotaHome();
  rollout(root, "out-of-order.jsonl", BASE_SECONDS + 2, [
    rateLimits(BASE_SECONDS + 2, 98),
    LONG_EVENT,
    rateLimits(BASE_SECONDS + 1, 12),
  ]);

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: false,
    truncated: true,
    reason: expect.stringContaining("out-of-order.jsonl"),
  });
});

test("holds the reading when eligible rollouts exhaust the total byte budget", () => {
  const root = quotaHome();
  const filler = JSON.stringify({ text: "x".repeat(4 * 1024 * 1024 - 4096) });
  for (let i = 0; i < 4; i++)
    rollout(root, `recent-${i}.jsonl`, BASE_SECONDS + 2, [filler]);
  rollout(root, "over-total.jsonl", BASE_SECONDS + 1, [
    rateLimits(BASE_SECONDS + 1, 98),
    JSON.stringify({ text: "x".repeat(32 * 1024) }),
  ]);
  rollout(root, "older.jsonl", BASE_SECONDS, [rateLimits(BASE_SECONDS, 12)]);

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: false,
    truncated: true,
    reason: expect.stringContaining("over-total.jsonl"),
  });
});

test("a large rollout known to belong to another account does not hold a reading", () => {
  const root = quotaHome();
  rollout(root, "own.jsonl", BASE_SECONDS, [rateLimits(BASE_SECONDS, 12)]);
  rollout(
    root,
    "foreign.jsonl",
    BASE_SECONDS + 1,
    [rateLimits(BASE_SECONDS + 1, 98), LONG_EVENT],
    "other-account",
  );

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: true,
    windows: [{ name: "short", percent: 12 }],
  });
});

test("foreign rollouts leave the body-read budget for the current login", () => {
  const root = quotaHome();
  const filler = JSON.stringify({ text: "x".repeat(4 * 1024 * 1024 - 4096) });
  for (let i = 0; i < 4; i++)
    rollout(
      root,
      `foreign-${i}.jsonl`,
      BASE_SECONDS + 1,
      [filler],
      "other-account",
    );
  rollout(root, "own.jsonl", BASE_SECONDS, [
    rateLimits(BASE_SECONDS, 12),
    JSON.stringify({ text: "x".repeat(300 * 1024) }),
  ]);

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: true,
    windows: [{ name: "short", percent: 12 }],
  });
});

test("holds on an oversized rollout with no attributable creator or other reading", () => {
  const root = quotaHome();
  rollout(root, "unattributed.jsonl", BASE_SECONDS, [LONG_EVENT], "");

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: false,
    truncated: true,
    reason: expect.stringContaining("unattributed.jsonl"),
  });
});

test("a resumed rollout in an old directory wins by its latest telemetry", () => {
  const root = quotaHome();
  rollout(root, "2026/12/01/new.jsonl", BASE_SECONDS, [
    rateLimits(BASE_SECONDS, 12),
  ]);
  rollout(root, "2025/01/01/resumed.jsonl", BASE_SECONDS + 2, [
    rateLimits(BASE_SECONDS + 2, 98),
  ]);

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: true,
    windows: [{ name: "short", percent: 98 }],
  });
});

test("the read limit allows a complete reading when the next rollout is too old", () => {
  const root = quotaHome();
  for (let i = 0; i < 63; i++)
    rollout(root, `recent-${i}.jsonl`, BASE_SECONDS + 1, []);
  rollout(root, "own.jsonl", BASE_SECONDS, [rateLimits(BASE_SECONDS, 12)]);
  for (let i = 0; i < 70; i++)
    rollout(root, `old-${i}.jsonl`, BASE_SECONDS - 120, []);

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: true,
    windows: [{ name: "short", percent: 12 }],
  });
});

test("the read limit holds when the next rollout could have newer telemetry", () => {
  const root = quotaHome();
  for (let i = 0; i < 63; i++)
    rollout(root, `recent-${i}.jsonl`, BASE_SECONDS + 1, []);
  rollout(root, "own.jsonl", BASE_SECONDS, [rateLimits(BASE_SECONDS, 12)]);
  rollout(root, "still-relevant.jsonl", BASE_SECONDS - 1, [
    rateLimits(BASE_SECONDS + 2, 98),
  ]);

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: false,
    truncated: true,
    reason: expect.stringContaining("64 newest rollout files"),
  });
});

test("entries other than rollouts count toward the directory scan budget", () => {
  const root = quotaHome();
  const sessions = join(root, "sessions");
  rollout(root, "own.jsonl", BASE_SECONDS, [rateLimits(BASE_SECONDS, 12)]);
  fs.writeFileSync(join(sessions, "ignored.txt"), "");
  const entries = fs.readdirSync(sessions, { withFileTypes: true });
  const ignored = entries.find((entry) => entry.name === "ignored.txt");
  if (ignored === undefined) throw new Error("expected fixture entry");
  const oversized = Array<fs.Dirent>(200_000).fill(ignored).concat(entries);
  const dirReader: {
    readdirSync(
      path: fs.PathLike,
      options: { withFileTypes: true },
    ): fs.Dirent[];
  } = fs;
  const listing = spyOn(dirReader, "readdirSync").mockReturnValue(oversized);
  try {
    expect(readCodexQuotaWindows(root)).toMatchObject({
      ok: false,
      truncated: true,
      reason: expect.stringContaining("rollout scan"),
    });
  } finally {
    listing.mockRestore();
  }
});

function signInAs(root: string, userId: string | null): void {
  const claims =
    userId === null
      ? {}
      : { "https://api.openai.com/auth": { chatgpt_user_id: userId } };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  fs.writeFileSync(
    join(root, "auth.json"),
    JSON.stringify({
      tokens: { account_id: ACCOUNT, id_token: `e30.${payload}.sig` },
    }),
  );
}

function namedRollout(
  root: string,
  relativePath: string,
  mtimeSeconds: number,
  creator: { account: string; user: string | null },
  records: readonly string[],
): void {
  const path = join(root, "sessions", relativePath);
  fs.mkdirSync(dirname(path), { recursive: true });
  const header = JSON.stringify({
    type: "session_meta",
    payload: {
      creator_account_id: creator.account,
      ...(creator.user === null ? {} : { creator_user_id: creator.user }),
    },
  });
  fs.writeFileSync(path, [header, ...records, ""].join("\n"));
  fs.utimesSync(path, mtimeSeconds, mtimeSeconds);
}

test("a newer rollout of another account without a user does not hold the reading", () => {
  const root = quotaHome();
  signInAs(root, "user-a");
  namedRollout(
    root,
    "own.jsonl",
    BASE_SECONDS,
    { account: ACCOUNT, user: "user-a" },
    [rateLimits(BASE_SECONDS, 12)],
  );
  namedRollout(
    root,
    "other.jsonl",
    BASE_SECONDS + 10,
    { account: "other-account", user: null },
    [rateLimits(BASE_SECONDS + 10, 98)],
  );

  expect(readCodexQuotaWindows(root)).toMatchObject({
    ok: true,
    windows: [{ name: "short", percent: 12 }],
  });
});

test("another account's rollout counts as foreign when only one side names a user", () => {
  const root = quotaHome();
  signInAs(root, null);
  namedRollout(
    root,
    "other.jsonl",
    BASE_SECONDS,
    { account: "other-account", user: "user-b" },
    [rateLimits(BASE_SECONDS, 98)],
  );

  const reading = readCodexQuotaWindows(root);
  expect(reading).toMatchObject({
    ok: false,
    reason: expect.stringContaining("created by another login"),
  });
  expect(reading).not.toMatchObject({
    reason: expect.stringContaining("name no creating login"),
  });
});

test("the same account's rollout stays unattributed when only one side names a user", () => {
  const anonymousLogin = quotaHome();
  signInAs(anonymousLogin, null);
  namedRollout(
    anonymousLogin,
    "colleague.jsonl",
    BASE_SECONDS,
    { account: ACCOUNT, user: "user-b" },
    [rateLimits(BASE_SECONDS, 98)],
  );
  expect(readCodexQuotaWindows(anonymousLogin)).toMatchObject({
    ok: false,
    reason: expect.stringContaining("name no creating login"),
  });

  const knownLogin = quotaHome();
  signInAs(knownLogin, "user-a");
  namedRollout(
    knownLogin,
    "own.jsonl",
    BASE_SECONDS,
    { account: ACCOUNT, user: "user-a" },
    [rateLimits(BASE_SECONDS, 12)],
  );
  namedRollout(
    knownLogin,
    "anonymous.jsonl",
    BASE_SECONDS + 10,
    { account: ACCOUNT, user: null },
    [rateLimits(BASE_SECONDS + 10, 98)],
  );
  expect(readCodexQuotaWindows(knownLogin)).toMatchObject({
    ok: false,
    truncated: true,
    reason: expect.stringContaining("names no creating login"),
  });
});
