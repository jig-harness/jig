/** A small `capacity-snapshot/v1` report and plan catalog the simulator's tests share. */
import type { TokenAnatomy } from "../../../shared/agent-harness/token-anatomy.ts";
import type {
  CapacitySnapshot,
  StageAnatomy,
} from "../../../shared/capacity/snapshot.ts";
import type { Catalog, CatalogPlan } from "../scripts/lib/simulate.ts";

const tokens = (n: number): TokenAnatomy => ({
  uncached: n,
  cacheWrite: 0,
  cacheRead: 0,
  output: 0,
  reasoning: 0,
});

function stage(
  name: StageAnatomy["stage"],
  model: string,
  tier: StageAnatomy["models"][number]["tier"],
  n: number,
  reviewTier?: "base" | "high_risk",
): StageAnatomy {
  return {
    stage: name,
    ...(reviewTier === undefined ? {} : { tier: reviewTier }),
    launches: 1,
    sessions: 1,
    launchesWithoutUsage: 0,
    tokens: tokens(n),
    cacheHitPct: 0,
    models: [{ model, tier, tokens: tokens(n), sharePct: 100 }],
  };
}

/**
 * A week of work: frontier pickups (100) and stewarding (40), mid rearms
 * (200), reviews (100) and interactive work (60), mechanical follow-ups
 * (50) and a takeover on a model outside Jig's families (10).
 */
export function weekSnapshot(): CapacitySnapshot {
  return {
    schema: "capacity-snapshot/v1",
    generatedAt: "2026-11-30T00:00:00.000Z",
    window: {
      since: "2026-11-23T00:00:00.000Z",
      until: "2026-11-30T00:00:00.000Z",
      days: 7,
    },
    accounts: [
      {
        name: "alpha",
        harness: "codex",
        launches: 3,
        agentHoursPerDay: 1,
        tokens: tokens(700),
        ticks: 0,
        safetyCeilingPct: null,
        wallHitPct: null,
        manualZeroPct: null,
        startup: null,
        quota: {
          reading: {
            observedAt: "2026-11-29T00:00:00.000Z",
            plan: "pro",
            windows: [
              {
                name: "primary",
                usedPercent: 50,
                windowMinutes: 10_080,
                resetsAt: null,
              },
            ],
          },
          wall: null,
          spentInWindow: {
            window: "primary",
            openedAt: "2026-11-26T00:00:00.000Z",
            tokens: 700,
            complete: true,
          },
          spendGap: null,
        },
        telemetryGap: null,
      },
      {
        name: "beta",
        harness: "claude",
        launches: 1,
        agentHoursPerDay: 1,
        tokens: tokens(10),
        ticks: 0,
        safetyCeilingPct: null,
        wallHitPct: null,
        manualZeroPct: null,
        startup: null,
        quota: {
          reading: null,
          wall: null,
          spentInWindow: null,
          spendGap: "no-reading",
        },
        telemetryGap: null,
      },
    ],
    stages: [
      stage("pickup", "claude-opus-5-5", "strategic", 100),
      stage("rearm", "claude-sonnet-5-5", "execution", 200),
      stage("followup", "claude-haiku-5-5", "scout", 50),
      stage("steward", "gpt-6.2-sol", "strategic", 40),
      stage("takeover", "glm-5.3", null, 10),
      stage("interactive", "claude-sonnet-5-5", "execution", 60),
      stage("ai-review", "gpt-5.6-terra", "execution", 100, "base"),
    ],
    reviewSources: [{ source: "reviewer", reviews: 1, rowsLeftOut: 0 }],
    coupling: {
      pickups: 1,
      rearmPerPickup: 1,
      followupPerPickup: 1,
      takeoverPerPickup: 1,
      reviewPerPickup: 1,
      concurrency: {
        p50: 1,
        p75: 1,
        p90: 1,
        p95: 1,
        p99: 1,
        max: 1,
        samples: 1,
        stepMinutes: 5,
      },
      openLaunches: 0,
    },
    findings: [],
    unread: { receipts: 0, launchRecords: 0, startupRows: 0, sessionFiles: 0 },
  };
}

const SOURCE = { url: "https://vendor.example/pricing", readOn: "2026-12-01" };

function plan(
  fields: Partial<CatalogPlan> & Pick<CatalogPlan, "id">,
): CatalogPlan {
  return {
    vendor: "Vendor",
    name: fields.id,
    billing: "flat",
    price: { amount: 100, currency: "USD", source: SOURCE },
    tokenPrices: null,
    tiers: ["frontier", "mid", "mechanical"],
    weeklyTokens: 300,
    seatLimitPerPerson: null,
    allowance: null,
    constraints: [],
    ...fields,
  };
}

/** Three plans: one flat plan for every tier, one for the mid tier, and a per-token plan for a model outside Jig's families. */
export function testCatalog(): Catalog {
  return {
    version: 1,
    plans: [
      plan({
        id: "flat-all",
        seatLimitPerPerson: 1,
        constraints: [
          {
            text: "One account per person.",
            source: SOURCE,
            appliesAbove: 1,
          },
        ],
      }),
      plan({
        id: "flat-mid",
        tiers: ["mid"],
        weeklyTokens: 400,
        price: { amount: 50, currency: "USD", source: SOURCE },
      }),
      plan({
        id: "token-glm",
        billing: "per-token",
        tiers: [],
        weeklyTokens: null,
        price: { amount: null, currency: "EUR", source: null },
        tokenPrices: {
          uncached: 1,
          cacheWrite: null,
          cacheRead: 0.2,
          output: 3,
          currency: "EUR",
          source: SOURCE,
        },
      }),
      plan({ id: "flat-unknown", weeklyTokens: null }),
    ],
    traps: [
      {
        id: "glm-trap",
        model: "glm-?5\\.3",
        plans: ["token-glm"],
        text: "GLM per token bills cache reads.",
        sources: [SOURCE],
      },
    ],
    accounts: { beta: "flat-all" },
  };
}
