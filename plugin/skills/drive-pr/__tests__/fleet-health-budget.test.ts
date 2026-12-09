/** The shared REST core budget gate beside the GraphQL one, and its reader. */
import { expect, test } from "bun:test";
import {
  BudgetError,
  MIN_REST_BUDGET,
  REST_SPEND_PROBE_MS,
  readBudgets,
  restBudget,
  restSpendReserve,
} from "../scripts/lib/fleet-health-budget.ts";
import { runFleetHealth } from "../scripts/fleet-health.ts";
import type { Gh } from "../scripts/lib/fleet-health-sources.ts";
import { listing, OPTS, runDeps } from "./fleet-health-run-fixtures.ts";

function gh(stdout: string): Gh {
  return async () => ({
    code: 0,
    stdout,
    stderr: "",
    timedOut: false,
    bufferExceeded: false,
    spawnFailed: false,
    stderrTail: "",
  });
}

test("restBudget reads the core allowance and its reset time", async () => {
  const b = await restBudget(
    gh(
      JSON.stringify({
        resources: { core: { remaining: 4200, reset: 1_788_000_000 } },
      }),
    ),
  );
  expect(b).toEqual({ remaining: 4200, resetAt: "2026-08-29T10:40:00.000Z" });
});

test("restBudget answers null, without parsing, when gh fails", async () => {
  const failing: Gh = async () => ({
    code: 1,
    stdout: JSON.stringify({ resources: { core: { remaining: 9999 } } }),
    stderr: "boom",
    stderrTail: "boom",
    timedOut: false,
    bufferExceeded: false,
    spawnFailed: false,
  });
  expect(await restBudget(failing)).toBeNull();
});

test("restBudget answers null when the answer is unreadable", async () => {
  expect(await restBudget(gh("nope"))).toBeNull();
  expect(await restBudget(gh(JSON.stringify({ resources: {} })))).toBeNull();
});

test("a run refuses when the REST core budget is below the minimum", async () => {
  let listed = false;
  const deps = runDeps([listing(1)], {
    restBudget: async () => ({
      remaining: MIN_REST_BUDGET - 1,
      resetAt: "soon",
    }),
    listCandidates: async () => {
      listed = true;
      return { prs: [], capped: false };
    },
  });
  await expect(runFleetHealth(OPTS, deps)).rejects.toThrow(BudgetError);
  expect(listed).toBe(false);
});

test("a run at the minimum proceeds; an unreadable REST budget is a caveat, not a refusal", async () => {
  const atMinimum = await runFleetHealth(
    OPTS,
    runDeps([listing(1)], {
      restBudget: async () => ({ remaining: MIN_REST_BUDGET, resetAt: "soon" }),
    }),
  );
  expect(atMinimum.report.caveats.join(" ")).not.toContain("REST");
  const unreadable = await runFleetHealth(
    OPTS,
    runDeps([listing(1)], { restBudget: async () => null }),
  );
  expect(unreadable.report.caveats.join(" ")).toContain(
    "REST core budget could not be read",
  );
  const baseline = await runFleetHealth(OPTS, runDeps([listing(1)]));
  expect(unreadable.report.gaps).toEqual(baseline.report.gaps);
});

test("readBudgets reads the deadline live before each probe, not a flag captured at entry", async () => {
  const stop = new AbortController();
  const calls: string[] = [];
  const deps = {
    budget: async () => {
      calls.push("graphql");
      // The deadline fires while the GraphQL probe is pending: the REST
      // probe must not start after it.
      stop.abort();
      return { remaining: 5000, resetAt: "soon" };
    },
    restBudget: async () => {
      calls.push("rest");
      return { remaining: 5000, resetAt: "soon" };
    },
  };
  expect(await readBudgets(deps, () => stop.signal.aborted)).toEqual({
    graphql: { remaining: 5000, resetAt: "soon" },
    rest: undefined,
  });
  expect(calls).toEqual(["graphql"]);
});

test("readBudgets reads both budgets while the deadline has not fired, neither once it has", async () => {
  const calls: string[] = [];
  const deps = {
    budget: async () => {
      calls.push("graphql");
      return { remaining: 5000, resetAt: "soon" };
    },
    restBudget: async () => {
      calls.push("rest");
      return { remaining: 5000, resetAt: "soon" };
    },
  };
  expect(await readBudgets(deps, () => false)).toEqual({
    graphql: { remaining: 5000, resetAt: "soon" },
    rest: { remaining: 5000, resetAt: "soon" },
  });
  expect(await readBudgets(deps, () => true)).toEqual({
    graphql: null,
    rest: undefined,
  });
  expect(calls).toEqual(["graphql", "rest"]);
});

test("the reserve stops the run's reads once the shared budget falls to the floor", async () => {
  const guard = restSpendReserve(
    {
      budget: async () => null,
      restBudget: async () => ({
        remaining: MIN_REST_BUDGET - 1,
        resetAt: "soon",
      }),
    },
    () => 1,
  );
  const reason = await guard.stopReason();
  expect(reason).toContain(
    `the shared REST budget fell to ${MIN_REST_BUDGET - 1}`,
  );
  expect(reason).toContain("reserved for every other agent on the token");
});

test("the reserve reads the budget at most once per probe cadence, and recovers after it", async () => {
  let remaining = MIN_REST_BUDGET - 1;
  let probes = 0;
  let now = 1_000;
  const guard = restSpendReserve(
    {
      budget: async () => null,
      restBudget: async () => {
        probes += 1;
        return { remaining, resetAt: "soon" };
      },
    },
    () => now,
  );
  expect(await guard.stopReason()).not.toBeNull();
  expect(await guard.stopReason()).not.toBeNull();
  expect(probes).toBe(1);
  now += REST_SPEND_PROBE_MS + 1;
  remaining = MIN_REST_BUDGET + 500;
  expect(await guard.stopReason()).toBeNull();
  expect(probes).toBe(2);
});

test("the reserve fails open on an unreadable budget, and never stops a run without a REST reader", async () => {
  const unreadable = restSpendReserve(
    { budget: async () => null, restBudget: async () => null },
    () => 1,
  );
  expect(await unreadable.stopReason()).toBeNull();
  const noReader = restSpendReserve({ budget: async () => null }, () => 1);
  expect(await noReader.stopReason()).toBeNull();
});

test("a run stops reading pull requests when the shared budget falls to the floor after the start", async () => {
  let probes = 0;
  const deps = runDeps([listing(1), listing(2)], {
    restBudget: async () => {
      probes += 1;
      // The start gate reads a healthy balance; every later probe, the floor.
      return probes === 1
        ? { remaining: MIN_REST_BUDGET + 500, resetAt: "soon" }
        : { remaining: MIN_REST_BUDGET - 1, resetAt: "soon" };
    },
  });
  const { report } = await runFleetHealth(OPTS, deps);
  expect(probes).toBe(2);
  const gaps = report.gaps.join(" ");
  expect(gaps).toContain("the shared REST budget fell to");
  expect(gaps).toContain("absent from every figure");
  expect(gaps).toContain("#1");
  expect(gaps).toContain("#2");
});

test("a run stops reading merged pull requests' files at the floor", async () => {
  // The CLI composition: the report clock pinned to the run's start, the
  // reserve's cadence clock live — a pinned cadence would never re-probe, so
  // the files read would spend below the floor.
  let probes = 0;
  let filesReads = 0;
  let now = 1_000;
  const merged = {
    ...listing(1),
    state: "MERGED" as const,
    mergedAt: listing(1).createdAt,
  };
  const deps = runDeps([merged], {
    nowMs: () => 1_000,
    cadenceMs: () => now,
    classifier: {
      classify: () => ({
        productPr: true,
        deliveryLines: 1,
        totalLines: 1,
        unclaimedSkillLines: 0,
      }),
    },
    prFiles: async () => {
      filesReads += 1;
      return [];
    },
    restBudget: async () => {
      probes += 1;
      // The start gate and the per-PR read pass; the files read, the floor.
      return probes <= 2
        ? { remaining: MIN_REST_BUDGET + 500, resetAt: "soon" }
        : { remaining: MIN_REST_BUDGET - 1, resetAt: "soon" };
    },
    driveRearms: async () => {
      now += REST_SPEND_PROBE_MS + 1;
      return [];
    },
  });
  const { report } = await runFleetHealth(OPTS, deps);
  expect(probes).toBe(3);
  expect(filesReads).toBe(0);
  expect(report.gaps.join(" ")).toContain(
    "1 merged PR(s) could not have their files read",
  );
});
