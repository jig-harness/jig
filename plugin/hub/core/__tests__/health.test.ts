/**
 * `health`'s thresholds, each row of the design's table turned degraded
 * and red, and its jobs classified as M11's heartbeat classifier classes
 * them.
 */
import { describe, expect, test } from "bun:test";
import {
  classify as m11Classify,
  type Run,
} from "../../../../modules/M11-process-observability/reference/heartbeat/classify-heartbeat.ts";
import { evaluateHealth, type HealthInput, type SinkState } from "../health.ts";
import type {
  BudgetShare,
  RepositorySpend,
  ThresholdState,
  WalkDue,
} from "../health-thresholds.ts";
import { classifyJob, type DeclaredJob } from "../job-classes.ts";
import { metricWindows, percentile } from "../metric-windows.ts";
import { METRIC } from "../signals.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

function input(over: Partial<HealthInput> = {}): HealthInput {
  return {
    now: NOW,
    since: NOW - 10 * MINUTE,
    windows: metricWindows(() => NOW),
    jobs: [],
    walks: [],
    hosts: [],
    sources: [],
    budgets: [],
    spend: [],
    sinks: [],
    ...over,
  };
}

function row(
  health: ReturnType<typeof evaluateHealth>,
  signal: string,
): ThresholdState {
  const found = health.thresholds.find((one) => one.signal === signal);
  if (found === undefined) throw new Error(`no row ${signal}`);
  return found;
}

/** A health whose windows hold `samples` of `name`, each `value`, a minute old. */
function withSamples(
  samples: readonly {
    name: string;
    value: number;
    labels?: Record<string, string>;
  }[],
) {
  const windows = metricWindows(() => NOW);
  for (const sample of samples)
    windows.record({
      name: sample.name,
      value: sample.value,
      at: NOW - MINUTE,
      labels: sample.labels ?? {},
    });
  return evaluateHealth(input({ windows }));
}

/** Each latency row and its design limits: over `degraded` is degraded, over `red` red. */
const latencyRows: readonly {
  signal: string;
  metric: string;
  labels?: Record<string, string>;
  degraded: number;
  red: number;
}[] = [
  {
    signal: "apply-lag",
    metric: METRIC.webhookApplyLagMs,
    degraded: MINUTE,
    red: 5 * MINUTE,
  },
  {
    signal: "webhook-ack",
    metric: METRIC.webhookAckMs,
    degraded: 2_000,
    red: 8_000,
  },
  {
    signal: "host-protocol",
    metric: METRIC.hostCallMs,
    labels: { call: "read" },
    degraded: 500,
    red: 2_000,
  },
  {
    signal: "change-feed-wake",
    metric: METRIC.changesWakeMs,
    degraded: 500,
    red: 2_000,
  },
  {
    signal: "change-to-host",
    metric: METRIC.changeToHostMs,
    degraded: 2 * MINUTE,
    red: 10 * MINUTE,
  },
];

describe("each latency row turns degraded and red", () => {
  for (const { signal, metric, labels, degraded, red } of latencyRows)
    test(signal, () => {
      const sample = (value: number) => [
        { name: metric, value, ...(labels ? { labels } : {}) },
      ];
      expect(row(withSamples([]), signal).class).toBe("green");
      expect(row(withSamples(sample(degraded)), signal).class).toBe("green");
      expect(row(withSamples(sample(degraded + 1)), signal).class).toBe(
        "degraded",
      );
      expect(row(withSamples(sample(red)), signal).class).toBe("degraded");
      expect(row(withSamples(sample(red + 1)), signal).class).toBe("red");
      expect(withSamples(sample(red + 1)).class).toBe("red");
    });
});

test("a held changes call is not an ordinary host call", () => {
  const health = withSamples([
    { name: METRIC.hostCallMs, value: 55_000, labels: { call: "changes" } },
    { name: METRIC.hostCallMs, value: 20, labels: { call: "read" } },
  ]);
  expect(row(health, "host-protocol").class).toBe("green");
});

test("the read-through share turns degraded over 20% and red over 50%", () => {
  const reads = (through: number, copy: number) => [
    ...Array.from({ length: through }, () => ({
      name: METRIC.readTargets,
      value: 1,
      labels: { host: "h", served: "through" },
    })),
    ...Array.from({ length: copy }, () => ({
      name: METRIC.readTargets,
      value: 1,
      labels: { host: "h", served: "copy" },
    })),
  ];
  expect(row(withSamples(reads(2, 8)), "read-through-share").class).toBe(
    "green",
  );
  expect(row(withSamples(reads(3, 7)), "read-through-share").class).toBe(
    "degraded",
  );
  expect(row(withSamples(reads(6, 4)), "read-through-share").class).toBe("red");
});

test("drift over a sweep's targets turns degraded over 2% and red over 10%", () => {
  const checks = (changed: number, unchanged: number, pass = "sweep") => [
    ...Array.from({ length: changed }, () => ({
      name: METRIC.worldChecks,
      value: 1,
      labels: { pass, result: "changed" },
    })),
    ...Array.from({ length: unchanged }, () => ({
      name: METRIC.worldChecks,
      value: 1,
      labels: { pass, result: "unchanged" },
    })),
  ];
  expect(row(withSamples(checks(2, 98)), "sweep-drift").class).toBe("green");
  expect(row(withSamples(checks(3, 97)), "sweep-drift").class).toBe("degraded");
  expect(row(withSamples(checks(11, 89)), "sweep-drift").class).toBe("red");
  // What a marked read finds changed is what its delivery said: no drift.
  expect(
    row(withSamples(checks(50, 50, "marked")), "sweep-drift").value,
  ).toBeNull();
});

test("a budget's remaining share turns degraded under 20% and red under 5%", () => {
  const budget = (remaining: number): BudgetShare[] => [
    { credential: "github:app", window: "requests", remaining, limit: 5_000 },
  ];
  const signal = "budget-remaining:github:app:requests";
  expect(
    row(evaluateHealth(input({ budgets: budget(1_000) })), signal).class,
  ).toBe("green");
  expect(
    row(evaluateHealth(input({ budgets: budget(999) })), signal).class,
  ).toBe("degraded");
  expect(
    row(evaluateHealth(input({ budgets: budget(249) })), signal).class,
  ).toBe("red");
});

test("the hub's spend against one host's baseline turns degraded over 1.2 times and red over 2", () => {
  const spend = (
    requests: number,
    baseline: number | null = 1_000,
  ): RepositorySpend[] => [{ repository: "owner/name", requests, baseline }];
  const signal = "spend-against-host:owner/name";
  expect(
    row(evaluateHealth(input({ spend: spend(1_200) })), signal).class,
  ).toBe("green");
  expect(
    row(evaluateHealth(input({ spend: spend(1_201) })), signal).class,
  ).toBe("degraded");
  expect(
    row(evaluateHealth(input({ spend: spend(2_001) })), signal).class,
  ).toBe("red");
  // No baseline set: nothing to hold it to.
  const unset = evaluateHealth(input({ spend: spend(9_999, null) }));
  expect(unset.thresholds.some((one) => one.signal === signal)).toBe(false);
});

test("a sweep or re-validation turns degraded late by half its cadence and red late by a whole one", () => {
  const walk = (lateMs: number, cadenceMs = 60 * MINUTE): WalkDue[] => [
    { job: "world:sweep", cadenceMs, dueAt: NOW - lateMs },
  ];
  const signal = "late:world:sweep";
  expect(
    row(evaluateHealth(input({ walks: walk(30 * MINUTE) })), signal).class,
  ).toBe("green");
  expect(
    row(evaluateHealth(input({ walks: walk(30 * MINUTE + 1) })), signal).class,
  ).toBe("degraded");
  expect(
    row(evaluateHealth(input({ walks: walk(60 * MINUTE + 1) })), signal).class,
  ).toBe("red");
  const active = [
    { job: "world:active", cadenceMs: 10 * MINUTE, dueAt: NOW - 6 * MINUTE },
  ];
  expect(
    row(evaluateHealth(input({ walks: active })), "late:world:active").class,
  ).toBe("degraded");
});

describe("sinks", () => {
  const sink = (over: Partial<SinkState>): SinkState => ({
    sink: "collector",
    set: true,
    lastAttemptAt: NOW,
    lastSuccessAt: NOW,
    lastCode: null,
    ...over,
  });
  test("a set sink whose last attempt failed turns health degraded", () => {
    const health = evaluateHealth(
      input({ sinks: [sink({ lastCode: "unreachable" })] }),
    );
    expect(health.sinks[0]?.class).toBe("degraded");
    expect(health.class).toBe("degraded");
  });
  test("an unset sink, or one that succeeded, is green", () => {
    expect(evaluateHealth(input({ sinks: [sink({})] })).class).toBe("green");
    expect(
      evaluateHealth(
        input({ sinks: [sink({ set: false, lastCode: "unreachable" })] }),
      ).class,
    ).toBe("green");
  });
});

test("a host past its cadence is stale, and not counted in the hub's class", () => {
  const health = evaluateHealth(
    input({
      hosts: [
        {
          host: "old",
          lastReportAt: NOW - 11 * MINUTE,
          cadenceMs: 5 * MINUTE,
          graceMs: 5 * MINUTE,
        },
        {
          host: "fresh",
          lastReportAt: NOW - MINUTE,
          cadenceMs: 5 * MINUTE,
          graceMs: 5 * MINUTE,
        },
        {
          host: "never",
          lastReportAt: null,
          cadenceMs: 5 * MINUTE,
          graceMs: 5 * MINUTE,
        },
      ],
    }),
  );
  expect(health.feeds.map((feed) => [feed.feed, feed.class])).toEqual([
    ["host:old", "stale"],
    ["host:fresh", "green"],
    ["host:never", "stale"],
  ]);
  expect(health.class).toBe("green");
});

test("the nearest-rank percentile", () => {
  expect(percentile([], 95)).toBeNull();
  expect(percentile([5], 99)).toBe(5);
  expect(
    percentile(
      Array.from({ length: 100 }, (_, i) => i + 1),
      95,
    ),
  ).toBe(95);
  expect(percentile([1, 2, 3, 4], 50)).toBe(2);
});

describe("job classes agree with M11's heartbeat classifier", () => {
  const job: DeclaredJob = {
    id: "trim",
    cadenceMs: 60 * MINUTE,
    graceMs: 15 * MINUTE,
    maxRunMs: 15 * MINUTE,
    redAfter: 2,
  };
  const m11Job = { ...job, watcher: false };
  const cases: Record<
    string,
    readonly { startedAt: number; finishedAt?: number; code?: string }[]
  > = {
    green: [{ startedAt: NOW - 10 * MINUTE, finishedAt: NOW - 9 * MINUTE }],
    degraded: [
      { startedAt: NOW - 70 * MINUTE, finishedAt: NOW - 69 * MINUTE },
      {
        startedAt: NOW - 10 * MINUTE,
        finishedAt: NOW - 9 * MINUTE,
        code: "unavailable",
      },
    ],
    red: [
      {
        startedAt: NOW - 70 * MINUTE,
        finishedAt: NOW - 69 * MINUTE,
        code: "unavailable",
      },
      {
        startedAt: NOW - 10 * MINUTE,
        finishedAt: NOW - 9 * MINUTE,
        code: "unavailable",
      },
    ],
    stale: [{ startedAt: NOW - 200 * MINUTE, finishedAt: NOW - 199 * MINUTE }],
    running: [
      { startedAt: NOW - 50 * MINUTE, finishedAt: NOW - 49 * MINUTE },
      { startedAt: NOW - MINUTE },
    ],
  };
  for (const [expected, runs] of Object.entries(cases))
    test(expected, () => {
      const ours = classifyJob(job, runs, NOW, NOW - 300 * MINUTE).class;
      const history: Run[] = runs.map((run, index) => ({
        job: job.id,
        id: String(index),
        status:
          run.finishedAt === undefined
            ? "running"
            : run.code === undefined
              ? "success"
              : "failure",
        startedMs: run.startedAt,
        finishedMs: run.finishedAt,
      }));
      expect(ours).toBe(expected as typeof ours);
      expect(m11Classify(m11Job, history, NOW).class).toBe(ours);
    });
  test("a job with no result yet runs while the hub is young, then is stale", () => {
    expect(classifyJob(job, [], NOW, NOW - MINUTE).class).toBe("running");
    expect(classifyJob(job, [], NOW, NOW - 2 * 60 * MINUTE).class).toBe(
      "stale",
    );
  });
  test("a job whose only run hung past its maximum is stale, never running", () => {
    // The run started long before `maxRunMs` and never finished: the hub's
    // own age must not read it as running.
    expect(
      classifyJob(
        job,
        [{ startedAt: NOW - 60 * MINUTE }],
        NOW,
        NOW - 90 * MINUTE,
      ).class,
    ).toBe("stale");
  });
  test("a job running after failures counts as degraded in the hub's class", () => {
    const runs = [
      {
        startedAt: NOW - 10 * MINUTE,
        finishedAt: NOW - 9 * MINUTE,
        code: "unavailable",
      },
      { startedAt: NOW - MINUTE },
    ];
    const health = evaluateHealth(
      input({ since: NOW - 300 * MINUTE, jobs: [{ job, runs }] }),
    );
    expect(health.jobs[0]).toMatchObject({
      class: "running",
      consecutiveFailures: 1,
    });
    expect(health.class).toBe("degraded");
    const fine = evaluateHealth(
      input({
        since: NOW - 300 * MINUTE,
        jobs: [{ job, runs: cases.running ?? [] }],
      }),
    );
    expect(fine.class).toBe("green");
  });
  test("a stale job makes the hub stale, never green", () => {
    const health = evaluateHealth(
      input({
        since: NOW - 300 * MINUTE,
        jobs: [{ job, runs: cases.stale ?? [] }],
      }),
    );
    expect(health.jobs[0]?.class).toBe("stale");
    expect(health.class).toBe("stale");
  });
});
