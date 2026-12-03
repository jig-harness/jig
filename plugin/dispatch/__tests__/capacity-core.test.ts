/**
 * The capacity report's pure core: per-account metrics, per-stage token
 * anatomy, coupling ratios, concurrency percentiles and the waste
 * findings, from facts a test gives it.
 */
import { describe, expect, it } from "bun:test";
import type { SessionTelemetry } from "../../shared/agent-harness/port.ts";
import type { TokenAnatomy } from "../../shared/agent-harness/token-anatomy.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import {
  buildCapacitySnapshot,
  type CapacityFacts,
  concurrency,
  type LaunchFacts,
  percentile,
  type ReviewRow,
  type SessionFacts,
} from "../lib/capacity-core.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-30T00:00:00.000Z");
const WINDOW = { sinceMs: NOW - 2 * DAY, untilMs: NOW };

const tokens = (
  uncached: number,
  cacheWrite: number,
  cacheRead: number,
  output: number,
  reasoning = 0,
): TokenAnatomy => ({ uncached, cacheWrite, cacheRead, output, reasoning });

function telemetry(
  byModel: Record<string, TokenAnatomy>,
  quota: SessionTelemetry["quota"] = null,
): SessionTelemetry {
  return { byModel, requests: Object.keys(byModel).length, quota };
}

function launch(fields: Partial<LaunchFacts>): LaunchFacts {
  return {
    action: "pickup",
    account: "alpha",
    createdMs: NOW - DAY,
    endedMs: NOW - DAY + HOUR,
    sessions: [],
    ...fields,
  };
}

function facts(fields: Partial<CapacityFacts> = {}): CapacityFacts {
  return {
    window: WINDOW,
    nowMs: NOW,
    accounts: [
      { name: "alpha", harness: "claude", gap: null },
      { name: "beta", harness: "codex", gap: null },
    ],
    launches: [],
    ticks: [],
    startup: new Map(),
    walls: new Map(),
    sessions: [],
    reviews: [],
    reviewSources: [],
    unread: { receipts: 0, launchRecords: 0, sessionFiles: 0 },
    ...fields,
  };
}

const session = (
  id: string,
  byModel: Record<string, TokenAnatomy>,
  foundUnder = ["alpha"],
  quota: SessionTelemetry["quota"] = null,
): SessionFacts => ({
  session: id,
  foundUnder,
  telemetry: telemetry(byModel, quota),
});

describe("per-account metrics", () => {
  const report = buildCapacitySnapshot(
    facts({
      launches: [
        launch({ sessions: ["s1"] }),
        // Two hours, the first before the window: one hour counts.
        launch({
          action: "rearm",
          createdMs: WINDOW.sinceMs - HOUR,
          endedMs: WINDOW.sinceMs + HOUR,
        }),
        launch({ account: "beta", createdMs: NOW - 3 * HOUR, endedMs: null }),
      ],
      ticks: [
        {
          weights: [
            {
              account: "alpha",
              configured: 100,
              reason: "at safety ceiling; default 100",
            },
            { account: "beta", configured: 0, reason: "accounts.beta" },
          ],
        },
        {
          weights: [
            {
              account: "alpha",
              configured: 100,
              reason: "walled until 2026-11-29T12:00:00.000Z; default 100",
            },
            { account: "beta", configured: 50, reason: "accounts.beta" },
          ],
        },
        {
          weights: [
            { account: "alpha", configured: 100, reason: "default 100" },
          ],
        },
        {
          weights: [
            {
              account: "alpha",
              configured: 100,
              reason: "at safety ceiling; x",
            },
          ],
        },
      ],
      startup: new Map([
        [
          "beta",
          {
            problem: "sign-in",
            since: "2026-11-29T00:00:00.000Z",
            quickDeaths: 2,
          },
        ],
      ]),
      walls: new Map([
        ["alpha", { resetAt: "2026-11-30T05:00:00.000Z", refusal: null }],
      ]),
      sessions: [
        session("s1", { "claude-opus-5-5": tokens(10, 20, 70, 5, 1) }),
        session("b1", { "gpt-6.2-sol": tokens(1, 0, 0, 1) }, ["beta"], {
          observedAt: "2026-11-29T10:00:00.000Z",
          plan: "pro",
          windows: [
            {
              name: "primary",
              usedPercent: 40,
              windowMinutes: 10_080,
              resetsAt: null,
            },
          ],
        }),
      ],
    }),
  );
  const alpha = report.accounts.find((a) => a.name === "alpha");
  const beta = report.accounts.find((a) => a.name === "beta");

  it("counts launches in the window and the hours they ran a day", () => {
    expect(alpha?.launches).toBe(1);
    // One hour inside the window for each of alpha's two launches, over two days.
    expect(alpha?.agentHoursPerDay).toBe(1);
    // Beta's open launch runs to the window's end: three hours.
    expect(beta?.agentHoursPerDay).toBe(1.5);
  });

  it("reads the safety-ceiling, wall and manual-0 shares from the ticks that weighed the account", () => {
    expect(alpha).toMatchObject({
      ticks: 4,
      safetyCeilingPct: 50,
      wallHitPct: 25,
      manualZeroPct: 0,
    });
    expect(beta).toMatchObject({
      ticks: 2,
      safetyCeilingPct: 0,
      wallHitPct: 0,
      manualZeroPct: 50,
    });
  });

  it("carries the startup fault, the newest quota reading and the standing wall", () => {
    expect(beta?.startup).toEqual({
      problem: "sign-in",
      since: "2026-11-29T00:00:00.000Z",
      quickDeaths: 2,
    });
    expect(beta?.quota.reading?.windows[0]?.usedPercent).toBe(40);
    expect(alpha?.quota).toEqual({
      reading: null,
      wall: { resetAt: "2026-11-30T05:00:00.000Z", refusal: null },
    });
    expect(alpha?.tokens).toEqual(tokens(10, 20, 70, 5, 1));
  });

  it("is a valid capacity-snapshot/v1 report", () => {
    expect(validateSnapshot(report).ok).toBe(true);
  });
});

describe("per-stage token anatomy", () => {
  const stageNames = [
    "pickup",
    "rearm",
    "followup",
    "steward",
    "takeover",
    "interactive",
  ] as const;
  const report = buildCapacitySnapshot(
    facts({
      launches: stageNames
        .filter((s) => s !== "interactive")
        .map((action, i) =>
          launch({
            action,
            sessions: [`s-${action}`],
            createdMs: NOW - DAY + i,
          }),
        ),
      sessions: [
        ...stageNames
          .filter((s) => s !== "interactive")
          .map((s, i) =>
            session(`s-${s}`, {
              "claude-sonnet-5-5": tokens(i + 1, 10, 100, 4, 2),
              "claude-haiku-5-5": tokens(0, 0, 0, 1),
            }),
          ),
        // No launch names it: a person's own session on a dispatch account.
        session("mine", { "claude-fable-5-1": tokens(5, 5, 90, 1) }),
      ],
    }),
  );

  it("puts each session under the stage of the launch that names it, and the rest under interactive", () => {
    expect(report.stages.map((s) => s.stage)).toEqual([...stageNames]);
    const pickup = report.stages[0];
    expect(pickup).toMatchObject({
      launches: 1,
      sessions: 1,
      launchesWithoutUsage: 0,
    });
    expect(pickup?.tokens).toEqual(tokens(1, 10, 100, 5, 2));
    // Cache reads over all input: 100 of 111.
    expect(pickup?.cacheHitPct).toBe(90.09);
    expect(pickup?.models.map((m) => [m.model, m.tier, m.sharePct])).toEqual([
      ["claude-sonnet-5-5", "execution", 99.15],
      ["claude-haiku-5-5", "scout", 0.85],
    ]);
    const interactive = report.stages[5];
    expect(interactive).toMatchObject({ launches: null, sessions: 1 });
    expect(interactive?.models[0]).toMatchObject({
      model: "claude-fable-5-1",
      tier: "judgment",
    });
    for (const s of report.stages.slice(1, 5)) expect(s.sessions).toBe(1);
  });

  it("counts a launch none of whose sessions was read", () => {
    const empty = buildCapacitySnapshot(
      facts({ launches: [launch({ sessions: ["gone"] })] }),
    );
    expect(empty.stages[0]).toMatchObject({
      launches: 1,
      sessions: 0,
      launchesWithoutUsage: 1,
    });
  });

  it("bills a session in a store several accounts share to its launch's account, and leaves an unlaunched one to no account", () => {
    const shared = buildCapacitySnapshot(
      facts({
        launches: [launch({ account: "beta", sessions: ["x"] })],
        sessions: [
          session("x", { m: tokens(1, 0, 0, 0) }, ["alpha", "beta"]),
          session("y", { m: tokens(7, 0, 0, 0) }, ["alpha", "beta"]),
        ],
      }),
    );
    expect(shared.accounts.map((a) => a.tokens.uncached)).toEqual([0, 1]);
    expect(shared.stages[5]?.tokens.uncached).toBe(7);
  });
});

describe("external review workloads", () => {
  const row = (
    reviewId: string,
    tier: ReviewRow["tier"],
    model: string,
    n: number,
  ): ReviewRow => ({
    source: "reviewer",
    reviewId,
    tier,
    model,
    tokens: tokens(n, 0, 0, n),
  });

  it("counts a review once whatever models it used, by tier, and per pickup", () => {
    const report = buildCapacitySnapshot(
      facts({
        launches: [launch({}), launch({})],
        reviews: [
          row("r1", "base", "claude-sonnet-5-5", 10),
          row("r1", "base", "gpt-5.6-terra", 5),
          row("r2", "high_risk", "claude-opus-5-5", 20),
        ],
        reviewSources: [{ source: "reviewer", reviews: 2, rowsLeftOut: 0 }],
      }),
    );
    const review = report.stages.filter((s) => s.stage === "ai-review");
    expect(review.map((s) => [s.tier, s.launches, s.sessions])).toEqual([
      ["base", 1, 1],
      ["high_risk", 1, 1],
    ]);
    expect(review[0]?.models.map((m) => m.model)).toEqual([
      "claude-sonnet-5-5",
      "gpt-5.6-terra",
    ]);
    expect(report.coupling.reviewPerPickup).toBe(1);
    expect(validateSnapshot(report).ok).toBe(true);
  });

  it("reports no review stage and no review ratio without a review database", () => {
    const report = buildCapacitySnapshot(facts({ launches: [launch({})] }));
    expect(report.stages.some((s) => s.stage === "ai-review")).toBe(false);
    expect(report.coupling.reviewPerPickup).toBeNull();
  });
});

describe("coupling and concurrency", () => {
  it("divides each downstream stage's launches by the pickups", () => {
    const report = buildCapacitySnapshot(
      facts({
        launches: [
          ...Array.from({ length: 4 }, () => launch({})),
          ...Array.from({ length: 6 }, () => launch({ action: "rearm" })),
          ...Array.from({ length: 3 }, () => launch({ action: "followup" })),
          launch({ action: "takeover" }),
          // Before the window: not counted.
          launch({ action: "rearm", createdMs: WINDOW.sinceMs - 1 }),
        ],
      }),
    );
    expect(report.coupling).toMatchObject({
      pickups: 4,
      rearmPerPickup: 1.5,
      followupPerPickup: 0.75,
      takeoverPerPickup: 0.25,
      reviewPerPickup: null,
    });
  });

  it("leaves the ratios unknown with no pickup", () => {
    const report = buildCapacitySnapshot(
      facts({ launches: [launch({ action: "rearm" })] }),
    );
    expect(report.coupling.rearmPerPickup).toBeNull();
  });

  it("samples how many launches ran at once into nearest-rank percentiles", () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 75)).toBe(3);
    expect(percentile([], 50)).toBe(0);
    const day = { sinceMs: 0, untilMs: DAY };
    // Three launches over the whole day, one more for its last quarter.
    const runs = [
      ...Array.from({ length: 3 }, () =>
        launch({ createdMs: -1, endedMs: DAY + 1 }),
      ),
      launch({ createdMs: 0.75 * DAY, endedMs: null }),
    ];
    expect(concurrency(runs, day)).toEqual({
      p50: 3,
      p75: 3,
      p90: 4,
      p95: 4,
      p99: 4,
      max: 4,
      samples: 288,
      stepMinutes: 5,
    });
  });
});

describe("waste and leak findings", () => {
  it("finds a frontier model on followup and steward, an account over the outage share and a stage the cache hardly serves", () => {
    const report = buildCapacitySnapshot(
      facts({
        launches: [
          launch({ action: "followup", sessions: ["f"] }),
          launch({ action: "steward", sessions: ["s"] }),
          launch({ action: "pickup", sessions: ["p"] }),
          launch({ action: "rearm", sessions: ["r"] }),
        ],
        sessions: [
          session("f", {
            "claude-opus-5-5": tokens(0, 0, 50, 0),
            "claude-haiku-5-5": tokens(0, 0, 50, 0),
          }),
          session("s", { "gpt-6.2-sol": tokens(0, 0, 100, 0) }),
          // Frontier on a pickup is no finding; low cache use past a million input tokens is.
          session("p", { "claude-opus-5-5": tokens(900_000, 0, 200_000, 0) }),
          // Under the frontier share on a mechanical stage: no finding.
          session("r", { "claude-sonnet-5-5": tokens(1, 0, 0, 0) }),
        ],
        ticks: [
          {
            weights: [
              { account: "alpha", configured: 1, reason: "at safety ceiling" },
              { account: "beta", configured: 1, reason: "x" },
            ],
          },
          {
            weights: [
              { account: "alpha", configured: 1, reason: "at safety ceiling" },
              { account: "beta", configured: 1, reason: "at safety ceiling" },
            ],
          },
          {
            weights: [
              { account: "alpha", configured: 1, reason: "free" },
              { account: "beta", configured: 1, reason: "x" },
            ],
          },
        ],
      }),
    );
    expect(report.findings).toEqual([
      {
        kind: "low-cache-hit",
        subject: "pickup",
        valuePct: 18.18,
        thresholdPct: 50,
      },
      {
        kind: "frontier-on-mechanical-stage",
        subject: "followup",
        model: "claude-opus-5-5",
        valuePct: 50,
        thresholdPct: 10,
      },
      {
        kind: "frontier-on-mechanical-stage",
        subject: "steward",
        model: "gpt-6.2-sol",
        valuePct: 100,
        thresholdPct: 10,
      },
      {
        kind: "safety-ceiling-outage",
        subject: "alpha",
        valuePct: 66.67,
        thresholdPct: 40,
      },
    ]);
  });
});
