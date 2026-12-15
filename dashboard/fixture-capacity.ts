import { summarizeWorkers } from "../plugin/dispatch/lib/capacity-workers.ts";
import type {
  DashboardCapacity,
  DashboardConcurrencyHours,
  LineAccount,
  LineSnapshot,
  LineSpendCap,
} from "../plugin/dispatch/lib/dashboard-contract.ts";
import { CAPACITY_SCHEMA } from "../plugin/shared/capacity/snapshot.ts";
import { isoFromMs } from "../plugin/shared/time.ts";
import { line } from "./fixture-line.ts";
import { iso, NOW_MS, T } from "./fixture-rows.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const observedAt = iso(T(16, 43));

const spend: LineSpendCap = {
  capMicros: 60_000_000,
  perRunMicros: 3_000_000,
  spentMicros: 24_000_000,
  reservedMicros: 6_000_000,
  usedMicros: 30_000_000,
  unavailable: false,
  resetAt: iso(T(24, 0)),
  day: "2026-11-03",
  zone: "UTC",
};

const account: LineAccount = {
  name: "standby",
  vendor: "codex",
  model: "gpt-5.4-mini",
  harness: "codex",
  billing: "subscription",
  cap: 3,
  held: 0,
  dispatchHeld: 0,
  workerRoles: [],
  weight: { configured: 100, effective: 100, reason: "default weight" },
  wall: null,
  wallUnrecorded: false,
  notAdmitted: null,
};

/** A day of hourly concurrency, its peak at four launches, for the sparkline. */
const CONCURRENCY = [
  0, 1, 2, 2, 3, 4, 3, 2, 1, 1, 2, 3, 4, 2, 1, 0, 1, 2, 3, 2, 1, 1, 0, 0,
];

/** Each hour of the last day, so the series is one bucket an hour at most. */
function concurrencyHours(): DashboardConcurrencyHours {
  return {
    stepMinutes: 60,
    complete: true,
    buckets: CONCURRENCY.map((launches, at) => ({
      at: isoFromMs(NOW_MS - (CONCURRENCY.length - at - 1) * HOUR_MS),
      launches,
    })),
  };
}

/** The line an account's stages narrow, so queued work in another stage waits on none of them. */
export function bottleneckLine(): LineSnapshot {
  const snapshot = capacityLine();
  return {
    ...snapshot,
    accounts: snapshot.accounts.map((entry) => ({
      ...entry,
      stages: ["pickup"],
    })),
    queue: [
      {
        source: "merged",
        group: "followup-held",
        repo: "example-org/api",
        target: "PR #93",
        pr: 93,
        item: null,
        url: null,
        title: "Retry the webhook on a 5xx",
        why: "A person's hold label stands its follow-up down.",
        stale: false,
        assignedBy: null,
        hold: null,
        launch: null,
      },
    ],
  };
}

export function capacityLine(): LineSnapshot {
  return {
    ...line({}),
    accounts: [
      {
        ...account,
        name: "dispatch-prime",
        model: "gpt-5.4",
        cap: 6,
        held: 2,
        dispatchHeld: 2,
        workerHeld: 1,
        weight: { configured: 75, effective: 75, reason: "configured weight" },
        stages: ["pickup", "rearm"],
        tiers: ["strategic", "judgment"],
        workerRoles: ["review"],
        outsideConsumers: [
          "interactive-editor-sessions-from-the-team-terminal",
        ],
        reserve: { weekly: 20 },
        usage: {
          readAt: observedAt,
          failure: null,
          windows: [
            {
              name: "short",
              status: "ok",
              percent: 66,
              resetsAt: isoFromMs(NOW_MS + 1.5 * HOUR_MS),
              durationSec: 5 * 3600,
            },
            {
              name: "weekly",
              status: "reserved",
              percent: 88,
              resetsAt: isoFromMs(NOW_MS + 3.5 * DAY_MS),
              durationSec: 7 * 24 * 3600,
            },
          ],
        },
      },
      {
        ...account,
        name: "worker-pool",
        vendor: "claude",
        provider: "openrouter",
        model: "claude-sonnet-4-6",
        harness: "claude-code",
        billing: "pay-per-token",
        cap: 4,
        held: 1,
        dispatchHeld: 1,
        workerHeld: 2,
        weight: { configured: 35, effective: 35, reason: "configured weight" },
        workerRoles: ["implement", "scout"],
        spendCap: spend,
      },
      {
        ...account,
        name: "steady-plan",
        model: "qwen3-coder",
        vendor: "opencode",
        provider: "opencode-go",
        harness: "opencode",
        billing: "flat-rate",
        workerHeld: 0,
        weight: { configured: 100, effective: 0, reason: "walled" },
        wall: { resetAt: iso(T(18, 30)), source: "provider backoff" },
        usage: {
          readAt: iso(T(16, 5)),
          expiresAt: iso(T(16, 35)),
          failure: null,
          windows: [
            {
              name: "rolling",
              status: "ok",
              percent: 61,
              resetsAt: iso(T(19, 47)),
              durationSec: 5 * 3600,
            },
          ],
        },
      },
      { ...account, workerHeld: 0 },
      {
        ...account,
        name: "unrecorded-weight",
        workerHeld: 0,
        weight: {
          configured: null,
          effective: 40,
          reason: "weight not recorded",
        },
      },
      {
        ...account,
        name: "paid-fallback",
        provider: "openai",
        billing: "pay-per-token",
        held: 1,
        dispatchHeld: 1,
        workerLeasesUnread: "Lease directory did not read",
        notAdmitted: "The routing weight is zero.",
        weight: { configured: 0, effective: 0, reason: "paused" },
        spendCap: {
          ...spend,
          spentMicros: null,
          reservedMicros: null,
          usedMicros: null,
          unavailable: true,
        },
      },
      {
        ...account,
        name: "quiet-reserve",
        workerHeld: 0,
        wallUnrecorded: true,
        weight: { configured: 100, effective: 0, reason: "wall not recorded" },
        usage: {
          readAt: observedAt,
          failure: null,
          windows: [
            {
              name: "short",
              status: "rate-limited",
              percent: 100,
              resetsAt: iso(T(18, 47)),
            },
            {
              name: "weekly",
              status: "ok",
              percent: 35,
              resetsAt: iso(T(16, 46)),
            },
          ],
        },
      },
    ],
  };
}

export function emptyCapacity(now: string): DashboardCapacity {
  return {
    schema: CAPACITY_SCHEMA,
    generatedAt: now,
    window: {
      since: isoFromMs(Date.parse(now) - 7 * DAY_MS),
      until: now,
      days: 7,
    },
    stages: [],
    unread: { receipts: 0, launchRecords: 0, startupRows: 0, sessionFiles: 0 },
  };
}

export function capacityReport(now: string): DashboardCapacity {
  const tokens = {
    uncached: 120_000,
    cacheWrite: 10_000,
    cacheRead: 10_000,
    output: 9_000,
    reasoning: 1_000,
  };
  const workers = summarizeWorkers({
    file: "read",
    leftOut: 0,
    briefs: [
      {
        role: "implement",
        account: "worker-pool",
        provider: "openrouter",
        model: "claude-sonnet-4-6",
        status: "ok",
        usage: "complete",
        costMicros: 260_000,
        wallMs: 120_000,
        tokens: {
          input: 20_000,
          cacheWrite: 2_000,
          cacheRead: 5_000,
          output: 1_500,
        },
      },
      {
        role: "review",
        account: "dispatch-prime",
        provider: null,
        model: "gpt-5.4",
        status: "timeout",
        usage: "unavailable",
        costMicros: null,
        wallMs: 120_000,
        tokens: {
          input: null,
          cacheWrite: null,
          cacheRead: null,
          output: null,
        },
      },
      {
        role: "scout",
        account: "worker-pool",
        provider: "openrouter",
        model: "claude-sonnet-4-6",
        status: "ok",
        usage: "complete",
        costMicros: 0,
        wallMs: 600,
        tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
      },
    ],
  });
  return {
    ...emptyCapacity(now),
    dispatchCost: { costMicros: 1_200_000, pricedRuns: 2 },
    concurrencyHours: concurrencyHours(),
    stages: [
      {
        stage: "pickup",
        launches: 3,
        // These launches report pass totals without session files.
        sessions: 0,
        launchesWithoutUsage: 1,
        tokens,
        cacheHitPct: 7.14,
        models: [
          { model: "gpt-5.4", tier: "strategic", tokens, sharePct: 100 },
        ],
      },
    ],
    ...(workers === undefined ? {} : { workers }),
  };
}
