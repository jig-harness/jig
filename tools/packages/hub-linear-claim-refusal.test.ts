// Scope: a Linear pickup attempt whose agent refuses the work for any reason
// gives the issue back, unless a person changed it, and the Hub keeps the reason
// and holds the issue; a budget refusal still returns the runner's budget. A
// lost lease writes nothing, and a killed host loses no refusal.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { finishExecution } from "../../packages/dispatcher/src/host/finished.ts";
import { keepLease } from "../../packages/dispatcher/src/host/lease.ts";
import type { ClaimRecord } from "../../packages/dispatcher/src/host/linear-claim.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { UNKNOWN_PUBLICATION_REFUSAL } from "../../packages/protocol/src/publication-preview.ts";
import {
  type ClaimWorld,
  evaluator,
  now,
  openClaimWorld,
  released,
  WORK_ID,
} from "./hub-linear-claim-world.ts";
import { VIEWER_A } from "./hub-linear-e2e-fixture.ts";

const TODO = { id: "st-todo", name: "Todo", type: "unstarted" } as const;
const REVIEW = { id: "st-review", name: "In Review", type: "started" } as const;

const until = async (seen: () => boolean) => {
  for (const end = Date.now() + 20_000; !seen(); await sleep(5))
    if (Date.now() > end) throw new Error("It did not happen in time");
};

/** Its reason reads like a refusal that older publishers worded themselves. */
const REFUSED = {
  code: "dependency-unavailable",
  reason: "the test database was refused: no access",
} as const;

const workOf = (world: ClaimWorld) => world.storage.workItem(WORK_ID, ["1001"]);

/** The Hub holds the issue for a person and keeps the reason, and the issue has
 * no comment about it. */
function expectHeld(world: ClaimWorld) {
  expect(workOf(world)).toMatchObject({
    controls: ["hold"],
    refusalHold: {
      requestId: expect.stringMatching(/^refused:/),
      attempt: 1,
      reason: UNKNOWN_PUBLICATION_REFUSAL,
    },
    attempt: {
      terminal: "refused",
      refusal: `${REFUSED.code}: ${REFUSED.reason}`,
    },
  });
  expect(world.linear.mutations.commentCreates).toBe(0);
}

/** Nothing holds the issue, and its attempt did not end as refused. */
function expectNotHeld(world: ClaimWorld) {
  expect(workOf(world)?.controls).toEqual([]);
  expect(workOf(world)?.attempt?.terminal).not.toBe("refused");
}

const logged = (world: ClaimWorld, name: string) =>
  world.host.events.some(({ event }) => event === name);

test("a failed launch acknowledgment leaves the claim if the worker started", async () => {
  await using world = await openClaimWorld();
  const { ledger } = world.host.ports;
  if (!ledger) throw new Error("The host has no ledger");
  const perform = ledger.perform.bind(ledger);
  using _lost = spyOn(ledger, "perform").mockImplementation(async (...args) => {
    const outcome = await perform(...args);
    expect(outcome.state).toBe("running");
    throw new Error("Launch acknowledgment lost");
  });
  const taken = await world.host.start();
  await expect(taken.ended).rejects.toThrow("Launch acknowledgment lost");
  expect(world.issue.state.name).toBe("In Progress");
  expect(world.issue.assignee?.id).toBe(VIEWER_A.id);
}, 40_000);

test("an agent that refuses for another reason gives the state and assignee back, and the Hub holds the issue", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(true);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 2,
    assignUpdates: 2,
  });
  expect(released(world)).toMatchObject({ reason: "completed" });
  expectHeld(world);
}, 40_000);

test("a state that a person changed during a refused attempt stays", async () => {
  const gateDir = mkdtempSync(join(tmpdir(), "jig-refusal-gate-"));
  const gateFile = join(gateDir, "open");
  try {
    await using world = await openClaimWorld({}, { ...REFUSED, gateFile });
    const taken = await world.host.start();
    await until(() => world.host.agentRan());
    Object.assign(world.issue, {
      state: REVIEW,
      updatedAt: "2026-12-20T11:00:00.000Z",
    });
    await world.announceAndRead();
    writeFileSync(gateFile, "");
    await taken.ended;
    expect(world.issue.state).toEqual(REVIEW);
    expect(world.issue.assignee?.id).toBe(VIEWER_A.id);
    expect(logged(world, "claim-left")).toBe(true);
    expectHeld(world);
  } finally {
    rmSync(gateDir, { recursive: true, force: true });
  }
}, 40_000);

test("a budget refusal still gives the state and assignee back and returns the runner budget", async () => {
  await using world = await openClaimWorld(
    {},
    {
      code: "budget-exhausted",
      reason: "the usage limit was reached while the agent ran",
    },
  );
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(true);
  expect(released(world)).toMatchObject({ reason: "runner-budget-exhausted" });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
  expectNotHeld(world);
  // Nobody does anything, and the issue is offered again.
  expect(workOf(world)?.offeredUntilMs).toBeUndefined();
  await world.pollLinear();
  await evaluator(world).evaluate(AbortSignal.timeout(5_000));
  expect(workOf(world)?.offeredUntilMs).toBeDefined();
}, 40_000);

/** Run the next process of the host until it has given the attempt back. */
async function restart(world: ClaimWorld) {
  const stop = new AbortController();
  const next = runHost(
    { ...world.host.ports, takeOver: world.host.takeOver },
    stop.signal,
  );
  try {
    await until(() => released(world) !== undefined);
  } finally {
    stop.abort();
    await next;
  }
}

test("the Hub holds a refused issue of a team that has no claim configured", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  const file = join(world.stateDir, "publisher.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  for (const org of Object.values<{ teams: object }>(settings.linear))
    for (const team of Object.values<{ claim?: object }>(
      org.teams as Record<string, { claim?: object }>,
    ))
      delete team.claim;
  writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(true);
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 0,
    assignUpdates: 0,
  });
  expect(logged(world, "claim-undone")).toBe(false);
  expectHeld(world);
}, 40_000);

test.each([
  ["its lease is lost", "lease-lost", true, false],
  ["its lease has run out", undefined, false, false],
  ["its host stops", "host-shutdown", true, true],
] as const)(
  "a refused attempt that finds while it reads the issue that %s",
  async (_what, ends, isHeld, isUndone) => {
    await using world = await openClaimWorld();
    const { offer, grant } = await world.host.claimNewest();
    const record: ClaimRecord = {};
    const { linear } = world.host;
    await linear?.claim(offer, grant, new AbortController().signal, record);
    const ended = new AbortController();
    let holds = true;
    world.linear.answerEarly(() => {
      holds = isHeld;
      if (ends) ended.abort(ends);
      return undefined;
    });
    await linear?.undoClaim(grant, record, ended.signal, {
      holds: () => holds,
      live: () => holds,
    });
    expect(world.issue.state.name).toBe(isUndone ? "Todo" : "In Progress");
    expect(logged(world, "claim-left")).toBe(!isUndone);
  },
  40_000,
);

test.each([
  ["hub", false],
  ["hold", true],
  [undefined, true],
] as const)(
  "a refused attempt whose lease has the obstacle %s holds its issue: %s",
  async (obstacle, isHeld) => {
    await using world = await openClaimWorld();
    const { offer, grant } = await world.host.claimNewest();
    const { leaseId, endsAtMs } = grant;
    let time = endsAtMs - 60_000;
    await using lease = keepLease(
      {
        renew: async () => ({
          leaseId,
          status: "work-stopped",
          stopReason: "hold",
          endsAtMs,
        }),
      },
      { now: () => time, sleep },
      grant,
      () => undefined,
      obstacle === "hub",
    );
    lease.workerEnded();
    if (obstacle === "hold") {
      lease.renewNow();
      await until(() => lease.obstacle() === "hold");
    }
    await finishExecution(
      world.host.ports,
      {
        offer,
        grant,
        answer: { kind: "refused", ...REFUSED },
        signal: AbortSignal.abort("work-stopped"),
      },
      lease,
      async (_ended, lease) => {
        expect(await lease?.holds?.()).toBe(isHeld);
        time = endsAtMs;
        expect(lease?.live()).toBe(false);
        return undefined;
      },
    );
  },
  40_000,
);

test.each([
  [REFUSED, expectHeld, "completed"],
  [
    { code: "budget-exhausted", reason: REFUSED.reason },
    expectNotHeld,
    "runner-budget-exhausted",
  ],
] as const)(
  "a host that is killed right after the refusal %o has the next one give the issue back",
  async (refusal, expectEnd, reason) => {
    await using world = await openClaimWorld({}, refusal);
    const { ledger } = world.host.ports;
    if (!ledger) throw new Error("The host has no ledger");
    using _killed = spyOn(ledger, "exited").mockRejectedValue(
      new Error("killed"),
    );
    const taken = await world.host.start();
    await expect(taken.ended).rejects.toThrow("killed");
    expect(world.issue).toMatchObject({
      state: { name: "In Progress" },
      assignee: { id: VIEWER_A.id },
    });
    await restart(world);
    expect(world.issue).toMatchObject({ state: TODO, assignee: null });
    expect(released(world)).toMatchObject({ reason });
    expectEnd(world);
  },
  40_000,
);

test("a host that is killed after an account wait learned at launch has the next one give the claimed issue back", async () => {
  await using world = await openClaimWorld(
    {},
    {},
    {
      accountWaiting: () => true,
    },
  );
  const { ledger } = world.host.ports;
  if (!ledger) throw new Error("The host has no ledger");
  using _killed = spyOn(ledger, "exited").mockRejectedValue(
    new Error("killed"),
  );
  const taken = await world.host.start();
  await expect(taken.ended).rejects.toThrow("killed");
  // The launch never sent an order, and the refusal stays for recovery.
  expect(world.host.agentRan()).toBe(false);
  expect(world.issue).toMatchObject({
    state: { name: "In Progress" },
    assignee: { id: VIEWER_A.id },
  });
  await restart(world);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(released(world)).toMatchObject({ reason: "runner-budget-exhausted" });
}, 40_000);

test("a host that stops before it told the Hub of a refusal leaves it to the next one", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  const { ports, shutdown } = world.host;
  const { finish } = ports;
  using _stopped = spyOn(ports, "finish").mockImplementation((finished) => {
    shutdown.abort();
    return finish(finished);
  });
  await world.host.takeNewest();
  expect(released(world)).toBeUndefined();
  expect(logged(world, "left-waiting")).toBe(true);
  expectNotHeld(world);
  await restart(world);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(released(world)).toMatchObject({ reason: "completed" });
  expectHeld(world);
}, 40_000);

test("a host that is killed after it told the Hub of a refusal has the next one end the attempt once", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  const { ports } = world.host;
  const { finish } = ports;
  using _killed = spyOn(ports, "finish").mockImplementation(
    async (finished) => {
      await finish(finished);
      throw new Error("killed");
    },
  );
  const taken = await world.host.start();
  await expect(taken.ended).rejects.toThrow("killed");
  expectHeld(world);
  await restart(world);
  expect(released(world)).toMatchObject({ reason: "completed" });
  expect(logged(world, "unpublished")).toBe(false);
  expectHeld(world);
}, 40_000);

test("a refused attempt's claim stays after its lease lapsed before the next host starts", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  const { ledger } = world.host.ports;
  if (!ledger) throw new Error("The host has no ledger");
  using _killed = spyOn(ledger, "exited").mockRejectedValue(
    new Error("killed"),
  );
  const taken = await world.host.start();
  await expect(taken.ended).rejects.toThrow("killed");
  using db = new Database(world.hub.config.databasePath, { readwrite: true });
  db.query(
    "UPDATE attempt SET expires_ms=? WHERE work_id=? AND attempt_no=1",
  ).run(now() - 1_000, WORK_ID);
  await restart(world);
  expect(world.issue).toMatchObject({
    state: { name: "In Progress" },
    assignee: { id: VIEWER_A.id },
  });
  expect(logged(world, "claim-left")).toBe(false);
  expect(logged(world, "claim-undone")).toBe(false);
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 1,
    assignUpdates: 1,
  });
  expect(released(world)).toMatchObject({ reason: "completed" });
  expectHeld(world);
}, 40_000);

test("a refused attempt's claim stays when a person edits the issue during the Hub round trip", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  const { ledger } = world.host.ports;
  if (!ledger) throw new Error("The host has no ledger");
  using _killed = spyOn(ledger, "exited").mockRejectedValue(
    new Error("killed"),
  );
  const taken = await world.host.start();
  await expect(taken.ended).rejects.toThrow("killed");
  const person = { id: "user-person", displayName: "A person" } as const;
  const editedAt = "2026-12-20T11:00:00.000Z";
  const renew = world.host.hub.renew.bind(world.host.hub);
  let renewals = 0;
  using _renewing = spyOn(world.host.hub, "renew").mockImplementation(
    async (grant) => {
      const answer = await renew(grant);
      renewals += 1;
      if (renewals === 2)
        Object.assign(world.issue, {
          state: REVIEW,
          assignee: person,
          updatedAt: editedAt,
        });
      return answer;
    },
  );
  await restart(world);
  expect(renewals).toBe(2);
  expect(world.issue).toMatchObject({
    state: REVIEW,
    assignee: person,
    updatedAt: editedAt,
  });
  expect(logged(world, "claim-left")).toBe(true);
  expect(logged(world, "claim-undone")).toBe(false);
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 1,
    assignUpdates: 1,
  });
  expectHeld(world);
}, 40_000);

test("a refused attempt's claim stays when its lease expires while the final issue read arrives", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  const { ledger } = world.host.ports;
  if (!ledger) throw new Error("The host has no ledger");
  using _killed = spyOn(ledger, "exited").mockRejectedValue(
    new Error("killed"),
  );
  const taken = await world.host.start();
  await expect(taken.ended).rejects.toThrow("killed");
  const realNow = world.host.ports.clock.now.bind(world.host.ports.clock);
  let ahead = 0;
  using _clock = spyOn(world.host.ports.clock, "now").mockImplementation(() => {
    const at = realNow() + ahead;
    ahead = 0;
    return at;
  });
  let reads = 0;
  world.linear.setOnBeforeRead(() => {
    reads += 1;
    if (reads === 3) ahead = 6 * 60_000;
  });
  await restart(world);
  expect(reads).toBe(3);
  expect(world.issue).toMatchObject({
    state: { name: "In Progress" },
    assignee: { id: VIEWER_A.id },
  });
  expect(logged(world, "claim-left")).toBe(true);
  expect(logged(world, "claim-undone")).toBe(false);
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 1,
    assignUpdates: 1,
  });
  expectHeld(world);
}, 40_000);

test("a refused attempt's claim stays when its lease lapses while the final issue read is answered", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  const { ledger } = world.host.ports;
  if (!ledger) throw new Error("The host has no ledger");
  using _killed = spyOn(ledger, "exited").mockRejectedValue(
    new Error("killed"),
  );
  const taken = await world.host.start();
  await expect(taken.ended).rejects.toThrow("killed");
  using db = new Database(world.hub.config.databasePath, { readwrite: true });
  let reads = 0;
  world.linear.setOnBeforeRead(() => {
    reads += 1;
    if (reads === 2)
      db.query(
        "UPDATE attempt SET expires_ms=? WHERE work_id=? AND attempt_no=1",
      ).run(now() - 1_000, WORK_ID);
  });
  await restart(world);
  expect(reads).toBe(2);
  expect(world.issue).toMatchObject({
    state: { name: "In Progress" },
    assignee: { id: VIEWER_A.id },
  });
  expect(logged(world, "claim-left")).toBe(true);
  expect(logged(world, "claim-undone")).toBe(false);
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 1,
    assignUpdates: 1,
  });
  expectHeld(world);
}, 40_000);

test.each([
  ["incarnation-fenced", true],
  ["grant-stale", false],
  ["quarantine-active", false],
  ["attempt-closed", false],
  ["lease-lost", false],
] as const)(
  "after a restart a renewal that says %s lets a refused claim be taken back: %s",
  async (status, isUndone) => {
    await using world = await openClaimWorld({}, REFUSED);
    const { ledger, hub } = world.host.ports;
    if (!ledger) throw new Error("The host has no ledger");
    using _killed = spyOn(ledger, "exited").mockRejectedValue(
      new Error("killed"),
    );
    const taken = await world.host.start();
    await expect(taken.ended).rejects.toThrow("killed");
    using _renewed = spyOn(hub, "renew").mockImplementation(
      async ({ leaseId }) => ({
        leaseId,
        status,
        endsAtMs: now() + 60_000,
      }),
    );
    await restart(world);
    expect(world.issue.state.name).toBe(isUndone ? "Todo" : "In Progress");
  },
  40_000,
);
