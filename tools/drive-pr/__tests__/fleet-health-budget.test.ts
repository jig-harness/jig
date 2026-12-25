/** The shared REST core budget gate beside the GraphQL one, and its reader. */
import { expect, test } from "bun:test";
import {
  BudgetError,
  MIN_REST_BUDGET,
  REST_SPEND_PROBE_MS,
  readBudgets,
  restBudget,
  restSpendReserve,
} from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-budget.ts";
import { runFleetHealth } from "../../../packages/harness/src/skills/drive-pr/fleet-health.ts";
import type { Gh } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-sources.ts";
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
      return { prs: [], capped: false, floorStopped: false };
    },
  });
  await expect(runFleetHealth(OPTS, deps)).rejects.toThrow(BudgetError);
  expect(listed).toBe(false);
});

test("a run at the REST floor refuses — the floor is unspendable — while one above it proceeds; an unreadable REST budget is a caveat, not a refusal", async () => {
  // At the floor itself a run may not spend even one request: every request
  // would come out of the reserve the floor names, so the start gate refuses
  // there rather than letting the run read its way below the floor.
  let listed = false;
  const atFloor = runDeps([listing(1)], {
    restBudget: async () => ({ remaining: MIN_REST_BUDGET, resetAt: "soon" }),
    listCandidates: async () => {
      listed = true;
      return { prs: [], capped: false, floorStopped: false };
    },
  });
  await expect(runFleetHealth(OPTS, atFloor)).rejects.toThrow(
    /at or below the 1500 floor/,
  );
  expect(listed).toBe(false);
  const aboveMinimum = await runFleetHealth(
    OPTS,
    runDeps([listing(1)], {
      restBudget: async () => ({
        remaining: MIN_REST_BUDGET + 1,
        resetAt: "soon",
      }),
    }),
  );
  expect(aboveMinimum.report.caveats.join(" ")).not.toContain("REST");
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

/**
 * Why `gate.charge(n)` stops the requests, `null` when it permits them
 * (and they are then charged).
 */
async function stopOf(
  gate: { charge(requests?: number): Promise<unknown> },
  requests = 1,
): Promise<string | null> {
  const charge = await gate.charge(requests);
  return typeof charge === "string" ? charge : null;
}

/** A charge the caller holds, as the run's readers do while a read is in flight. */
async function chargedOf(
  gate: { charge(requests?: number): Promise<unknown> },
  requests = 1,
): Promise<{ settled(): void }> {
  const charge = await gate.charge(requests);
  if (typeof charge === "string") throw new Error(charge);
  return charge as { settled(): void };
}

test("a charge is bounded per request, not per probe: it is refused once it would spend the floor, and a refused charge spends nothing", async () => {
  const remaining = MIN_REST_BUDGET + 10;
  let probes = 0;
  const now = 1_000;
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
  // The whole headroom above the floor is spendable, one charged request at
  // a time, with no probe in between.
  for (let i = 0; i < 10; i++) {
    expect(await stopOf(guard, 1)).toBeNull();
  }
  // The floor reached: a zero-cost view still permits, an actual request does
  // not — the run stops starting reads at the floor, not below it.
  expect(await guard.stopReason()).toBeNull();
  const stop = await stopOf(guard, 1);
  expect(stop).toContain("below the 1500 floor reserved");
  // The refused charge spent nothing: the balance the reserve holds is still
  // the one the last charge left, and no probe ran to re-read it.
  expect(probes).toBe(1);
  expect(await stopOf(guard, 1)).not.toBeNull();
});

test("a fresh probe drops the charges of reads that ended before it started: their requests are in the new balance", async () => {
  let remaining = MIN_REST_BUDGET + 10;
  let now = 1_000;
  const guard = restSpendReserve(
    {
      budget: async () => null,
      restBudget: async () => ({ remaining, resetAt: "soon" }),
    },
    () => now,
  );
  // Ten charged requests whose reads complete at once: their charges are
  // settled while the probe cadence still holds, so no probe ran to see them.
  // Without a new probe the run's own 10 charges hold the whole headroom.
  for (let i = 0; i < 2; i++) {
    (await chargedOf(guard, 5)).settled();
  }
  expect(await stopOf(guard, 1)).not.toBeNull();
  // The cadence passes and the probe re-reads a balance that already
  // includes the 10 spent requests — the reads ended long before the probe
  // started, so the ledger starts from the new balance again.
  now += REST_SPEND_PROBE_MS + 1;
  remaining = MIN_REST_BUDGET + 3;
  expect(await stopOf(guard, 3)).toBeNull();
  expect(await stopOf(guard, 1)).not.toBeNull();
});

test("a probe keeps the charge of a read still in flight: its headroom stays reserved until a later probe", async () => {
  // The reviewer's scenario: `charge()` runs before the subprocess sends its
  // request, so a charged request can still be on its way to GitHub when the
  // next probe answers. A probe answer proves only what reached it, and a
  // balance that does not include the in-flight request must not hand the
  // next charge the headroom it is about to consume.
  let remaining = MIN_REST_BUDGET + 10;
  let now = 1_000;
  const guard = restSpendReserve(
    {
      budget: async () => null,
      restBudget: async () => ({ remaining, resetAt: "soon" }),
    },
    () => now,
  );
  const inFlight = await chargedOf(guard, 10);
  // The cadence passes and the probe answers a balance that does not include
  // the in-flight request — as GitHub would answer while it is still on its
  // way. The charge must survive the probe: the headroom it reserves stays
  // reserved, so no further request may start.
  now += REST_SPEND_PROBE_MS + 1;
  remaining = MIN_REST_BUDGET + 10;
  expect(await stopOf(guard, 1)).not.toBeNull();
  // The read ends and the NEXT probe — which starts after the read ended,
  // so its answer provably includes the request — is the one that drops it.
  inFlight.settled();
  now += REST_SPEND_PROBE_MS + 1;
  expect(await stopOf(guard, 1)).toBeNull();
});

test("a charge settled while a probe was pending stays counted: the answer may predate the request", async () => {
  const remaining = MIN_REST_BUDGET + 10;
  let now = 1_000;
  const guard = restSpendReserve(
    {
      budget: async () => null,
      restBudget: async () => ({ remaining, resetAt: "soon" }),
    },
    () => now,
  );
  const inFlight = await chargedOf(guard, 10);
  now += REST_SPEND_PROBE_MS + 1;
  // The probe answers while the read is still in flight, and the read ends
  // only after it: its request may not be in this probe's answer, so the
  // charge stays counted against it.
  await guard.stopReason();
  inFlight.settled();
  expect(await stopOf(guard, 1)).not.toBeNull();
  // A probe that starts after the read ended provably includes it.
  now += REST_SPEND_PROBE_MS + 1;
  expect(await stopOf(guard, 1)).toBeNull();
});

test("the probe's below-floor stop is charged too: once the shared balance is below the floor no charge is permitted", async () => {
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
  expect(await stopOf(guard, 1)).toContain("the shared REST budget fell to");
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

test("a run stops a pull request's own reads at the floor: a refused charge marks it a gap, never a sample", async () => {
  // The start gate reads a healthy balance; the reserve's first probe lands
  // exactly on the floor, where a zero-cost view still permits but the
  // reviewed-head read's own pages do not — so the run's own spend, not a
  // later probe, is what stops it.
  let probes = 0;
  let sampled = 0;
  let reviewPages = 0;
  const deps = runDeps([listing(1)], {
    samplePr: async () => {
      sampled += 1;
      throw new Error("unreadable");
    },
    reviewedHeads: async (_n, gate) => {
      const charge = await gate?.charge(1);
      if (typeof charge === "string") throw new BudgetError(charge);
      reviewPages += 1;
      return 0;
    },
    restBudget: async () => {
      probes += 1;
      return probes === 1
        ? { remaining: MIN_REST_BUDGET + 500, resetAt: "soon" }
        : { remaining: MIN_REST_BUDGET, resetAt: "soon" };
    },
  });
  const { report } = await runFleetHealth(OPTS, deps);
  expect(reviewPages).toBe(0);
  expect(sampled).toBe(0);
  const gaps = report.gaps.join(" ");
  expect(gaps).toContain("absent from every figure");
  expect(gaps).toContain("#1");
  expect(gaps).toContain("below the 1500 floor reserved");
});

test("a run stops a pull request's rearm read at the floor: the pull request is failed, never reported an unreadable ledger", async () => {
  // The start gate reads a healthy balance; the reserve's first probe lands
  // exactly ON the floor. There a zero-cost view still permits — the balance
  // is not below the floor — so the pull request reaches its ledger read,
  // whose own charged requests do not: at the floor itself every request
  // would come out of the reserve. The floor refusing them must mark the
  // pull request absent from every figure, not record a re-arm gap the run
  // kept reading past.
  let probes = 0;
  let rearms = 0;
  const deps = runDeps([listing(1)], {
    driveRearms: async (_pr, _signal, _held, gate) => {
      const charge = await gate?.charge(1);
      if (typeof charge === "string") throw new BudgetError(charge);
      rearms += 1;
      return [];
    },
    restBudget: async () => {
      probes += 1;
      return probes === 1
        ? { remaining: MIN_REST_BUDGET + 500, resetAt: "soon" }
        : { remaining: MIN_REST_BUDGET, resetAt: "soon" };
    },
  });
  const { report } = await runFleetHealth(OPTS, deps);
  expect(rearms).toBe(0);
  const gaps = report.gaps.join(" ");
  expect(gaps).toContain("absent from every figure");
  expect(gaps).toContain("#1");
  expect(gaps).toContain("below the 1500 floor reserved");
  expect(gaps).not.toContain("drive re-arms could not be read");
});

test("a run reports a listing the floor stopped as a prefix, and reads nothing further it would charge", async () => {
  const deps = runDeps([listing(1)], {
    listCandidates: async (_win, _limit, gate) => {
      const charge = await gate?.charge(1);
      if (typeof charge === "string") throw new BudgetError(charge);
      return { prs: [], capped: false, floorStopped: true };
    },
    restBudget: async () => ({
      remaining: MIN_REST_BUDGET + 1,
      resetAt: "soon",
    }),
  });
  const { report } = await runFleetHealth(OPTS, deps);
  expect(report.gaps.join(" ")).toContain(
    "reached the floor reserved for the other agents during the PR listing",
  );
});

const WALK_STOPPED_GAP =
  "the shared REST budget reached the floor reserved for the other agents during the PR listing, so pull requests deeper in the update-ordered list were not read and every figure is a lower bound";
const REREAD_STOPPED_GAP =
  "the shared REST budget reached the floor reserved for the other agents before the PR listing's closing re-read, so pull requests updated during the listing may be missing and every figure is a lower bound";

test.each([
  ["the walk", { floorStopped: true }, WALK_STOPPED_GAP],
  // A walk the floor stopped is the wider gap: it is the one reported.
  [
    "the walk and then the closing re-read",
    { floorStopped: true, rereadStopped: true },
    WALK_STOPPED_GAP,
  ],
  [
    "only the closing re-read",
    { floorStopped: false, rereadStopped: true },
    REREAD_STOPPED_GAP,
  ],
])(
  "a listing gap names the read the floor stopped: %s",
  async (_name, stopped, gap) => {
    const { report } = await runFleetHealth(
      OPTS,
      runDeps([listing(1)], {
        listCandidates: async () => ({
          prs: [listing(1)],
          capped: false,
          ...stopped,
        }),
      }),
    );
    expect(report.gaps.filter((g) => g.includes("PR listing"))).toEqual([gap]);
  },
);

test("a charge settled in the same millisecond a probe started stays counted: equal instants prove no order", async () => {
  const remaining = MIN_REST_BUDGET + 10;
  let now = 1_000;
  const guard = restSpendReserve(
    {
      budget: async () => null,
      restBudget: async () => ({ remaining, resetAt: "soon" }),
    },
    () => now,
  );
  const inFlight = await chargedOf(guard, 10);
  now += REST_SPEND_PROBE_MS;
  // The read ends at the very instant the next probe starts.
  inFlight.settled();
  await guard.stopReason();
  expect(await stopOf(guard, 1)).not.toBeNull();
});

test("restBudget binds its probe to the repository the run reads", async () => {
  let seen: string | undefined;
  const probe: Gh = async (_args, opts) => {
    seen = opts?.env?.GH_REPO;
    return {
      code: 0,
      stdout: JSON.stringify({
        resources: { core: { remaining: 9, reset: 1 } },
      }),
      stderr: "",
      timedOut: false,
      bufferExceeded: false,
      spawnFailed: false,
      stderrTail: "",
    };
  };
  await restBudget(probe, "example/repo");
  expect(seen).toBe("example/repo");
});
