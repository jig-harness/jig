import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readCodexQuotaWindows } from "../agent-harness/codex-quota-windows.ts";
import { isoFromMs } from "../time.ts";

const ACCOUNT = "fixture-account";
const BASE_SECONDS = 1_800_000_000;
const LONG_EVENT = JSON.stringify({ text: "x".repeat(256 * 1024) });
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function quotaHome(): string {
  const root = mkdtempSync(join(tmpdir(), "jig-codex-quota-"));
  roots.push(root);
  writeFileSync(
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
  mkdirSync(dirname(path), { recursive: true });
  const header = JSON.stringify({
    type: "session_meta",
    payload: { creator_account_id: account },
  });
  writeFileSync(path, [header, ...records, ""].join("\n"));
  utimesSync(path, mtimeSeconds, mtimeSeconds);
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
