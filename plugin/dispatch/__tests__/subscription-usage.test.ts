/**
 * A subscription account's usage windows as the dashboard's line carries them
 * (`codex-usage.ts`, `usage-windows.ts`): a reading stays current for
 * `USAGE_TTL_MS` from when it was observed, so an older one is never shown as
 * today's quota, and a read that failed says the windows are unknown rather
 * than that the account is unmetered.
 */
import { afterEach, expect, it } from "bun:test";
import { registerHarness } from "../../shared/agent-harness/index.ts";
import type { LiveQuotaReading } from "../../shared/agent-harness/port.ts";
import { fakeHarness } from "../../shared/__tests__/fake-harness.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { lineUsage, USAGE_TTL_MS } from "../lib/usage-windows.ts";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const DAY = 24 * 3_600_000;
const NAME = "subscription-quota-harness";

let unregister: (() => void) | null = null;
afterEach(() => {
  unregister?.();
  unregister = null;
});

/** The fake harness with a live quota-window source, registered for one test; returns what unregisters it. */
function harnessWith(read: LiveQuotaReading): () => void {
  return registerHarness({
    ...fakeHarness,
    name: NAME,
    capabilities: { ...fakeHarness.capabilities, quotaWindows: true },
    readQuotaWindows: () => read,
  });
}

function account() {
  return {
    name: "plan",
    vendor: NAME,
    configDir: "/accounts/plan",
    identity: "person@example.invalid",
  };
}

it("stamps a subscription reading with the interval it stays current", () => {
  const observedAt = isoFromMs(NOW - 10 * 60_000);
  unregister = harnessWith({
    ok: true,
    readAt: observedAt,
    reachedType: null,
    windows: [
      {
        name: "weekly",
        status: "ok",
        percent: 40,
        resetsAt: isoFromMs(NOW + 5 * DAY),
      },
    ],
  });
  const usage = lineUsage(account(), stateRoot(), NOW);
  expect(usage?.readAt).toBe(observedAt);
  expect(usage?.expiresAt).toBe(isoFromMs(parseMs(observedAt) + USAGE_TTL_MS));
  // The lifetime is what the page's stale mark reads: ten minutes after a
  // five-minute interval, the reading is not current.
  expect(Date.parse(usage?.expiresAt ?? "")).toBeLessThan(NOW);
  expect(usage?.windows).toEqual([
    expect.objectContaining({ name: "weekly", percent: 40, status: "ok" }),
  ]);
});

it("keeps a failed subscription read unknown instead of unmetered", () => {
  unregister = harnessWith({
    ok: false,
    reason: "the newest rollout is not readable",
  });
  const usage = lineUsage(account(), stateRoot(), NOW);
  expect(usage).toEqual({
    readAt: null,
    windows: [],
    failure: {
      at: isoFromMs(NOW),
      code: "unread",
      reason: "the newest rollout is not readable",
    },
    unread: "the newest rollout is not readable",
  });
  expect(usage?.expiresAt).toBeUndefined();
});
