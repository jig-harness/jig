/** The shared REST core budget gate beside the GraphQL one, and its reader. */
import { expect, test } from "bun:test";
import {
  BudgetError,
  MIN_REST_BUDGET,
  restBudget,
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
