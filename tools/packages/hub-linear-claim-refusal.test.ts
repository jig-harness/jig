// Scope: a Linear pickup attempt whose agent refuses the work for any reason
// gives the issue back with its reason, unless a person changed it; a budget
// refusal still returns the runner's budget. A lost lease, an answer that Linear
// does not give and a killed host neither lose the reason nor say it twice.
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { finishExecution } from "../../packages/dispatcher/src/host/finished.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import {
  type ClaimWorld,
  openClaimWorld,
  released,
} from "./hub-linear-claim-world.ts";
import { VIEWER_A } from "./hub-linear-e2e-fixture.ts";

const TODO = { id: "st-todo", name: "Todo", type: "unstarted" } as const;
const REVIEW = { id: "st-review", name: "In Review", type: "started" } as const;

const until = async (seen: () => boolean) => {
  for (const end = Date.now() + 20_000; !seen(); await sleep(5))
    if (Date.now() > end) throw new Error("It did not happen in time");
};

const logged = (world: ClaimWorld, name: string) =>
  world.host.events.some(({ event }) => event === name);

test("an agent that refuses for another reason gives the state and assignee back and says why", async () => {
  await using world = await openClaimWorld(
    {},
    { code: "dependency-unavailable", reason: "tests need a database" },
  );
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(true);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 2,
    assignUpdates: 2,
    commentCreates: 1,
  });
  const comment = world.issue.comments.at(-1)?.body ?? "";
  expect(comment).toContain("dependency-unavailable");
  expect(comment).toContain("tests need a database");
}, 40_000);

test("a state that a person changed during a refused attempt stays", async () => {
  const gateDir = mkdtempSync(join(tmpdir(), "jig-refusal-gate-"));
  const gateFile = join(gateDir, "open");
  try {
    await using world = await openClaimWorld(
      {},
      {
        code: "dependency-unavailable",
        reason: "tests need a database",
        gateFile,
      },
    );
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
    expect(world.issue.comments.at(-1)?.body).toContain(
      "tests need a database",
    );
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
  expect(world.linear.mutations.commentCreates).toBe(0);
}, 40_000);

const REFUSED = {
  code: "dependency-unavailable",
  reason: "tests need a database",
} as const;
const COMMENT = "mutation JigLinearComment";

const refusalComments = (world: ClaimWorld) =>
  world.issue.comments.filter(({ body }) => body.includes(REFUSED.reason));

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

test("a refusal is told on the issue of a team that has no claim configured", async () => {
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
  expect(refusalComments(world)).toHaveLength(1);
  expect(logged(world, "claim-undone")).toBe(false);
}, 40_000);

test.each([
  ["its lease is lost", "lease-lost", true, 0],
  ["its lease has run out", undefined, false, 0],
  ["its host stops", "host-shutdown", true, 1],
] as const)(
  "an attempt that finds during the comment lookup that %s",
  async (_what, ends, isHeld, comments) => {
    await using world = await openClaimWorld();
    const { grant } = await world.host.claimNewest();
    const ended = new AbortController();
    let holds = true;
    world.linear.answerEarly(() => {
      holds = isHeld;
      if (ends) ended.abort(ends);
      return undefined;
    });
    await world.host.linear?.undoClaim(grant, {}, ended.signal, {
      reason: REFUSED.reason,
      holds: () => holds,
    });
    expect(refusalComments(world)).toHaveLength(comments);
    expect(logged(world, "refusal-not-commented")).toBe(comments === 0);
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
    let held: unknown;
    await finishExecution(
      world.host.ports,
      {
        offer,
        grant,
        answer: { kind: "refused", ...REFUSED },
        signal: AbortSignal.abort("work-stopped"),
      },
      {
        obstacle: () => obstacle,
        renewNow: () => undefined,
        wakeSignal: () => new AbortController().signal,
        workerEnded: () => undefined,
        [Symbol.asyncDispose]: async () => undefined,
      },
      async (_ended, refusal) => {
        held = await refusal?.holds();
        return true;
      },
    );
    expect(held).toBe(isHeld);
  },
  40_000,
);

test("a comment that Linear rejects is not tried again, and the host logs the refusal", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  let tries = 0;
  world.linear.answerEarly((query) => {
    if (!query.includes(COMMENT)) return undefined;
    tries += 1;
    return Response.json({ data: { commentCreate: { success: false } } });
  });
  await world.host.takeNewest();
  expect(tries).toBe(1);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
  expect(world.host.events).toContainEqual({
    event: "refusal-not-commented",
    details: expect.objectContaining({
      refusal: `${REFUSED.code}: ${REFUSED.reason}`,
      reason: "Linear refused the comment (400)",
    }),
  });
  expect(released(world)).toMatchObject({ reason: "completed" });
}, 40_000);

test("a comment without a clear answer is tried again", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  let tries = 0;
  world.linear.answerEarly((query) => {
    if (!query.includes(COMMENT)) return undefined;
    tries += 1;
    return tries === 1 ? new Response(null, { status: 502 }) : undefined;
  });
  await world.host.takeNewest();
  expect(tries).toBe(2);
  expect(refusalComments(world)).toHaveLength(1);
  expect(logged(world, "refusal-not-commented")).toBe(false);
}, 40_000);

test.each([
  [REFUSED, 1, "host-shutdown"],
  [
    { code: "budget-exhausted", reason: REFUSED.reason },
    0,
    "runner-budget-exhausted",
  ],
] as const)(
  "a host that is killed right after the refusal %o has the next one give the issue back",
  async (refusal, comments, reason) => {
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
    expect(refusalComments(world)).toHaveLength(comments);
    expect(released(world)).toMatchObject({ reason });
  },
  40_000,
);

test("a host that stops before the comment is certain leaves it to the next one, which says it once", async () => {
  await using world = await openClaimWorld({}, REFUSED);
  world.linear.answerEarly((query) => {
    if (!query.includes(COMMENT)) return undefined;
    world.host.shutdown.abort();
    return new Response(null, { status: 502 });
  });
  await world.host.takeNewest();
  expect(released(world)).toBeUndefined();
  expect(logged(world, "left-waiting")).toBe(true);
  expect(refusalComments(world)).toHaveLength(0);
  world.linear.answerEarly(undefined);
  await restart(world);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(refusalComments(world)).toHaveLength(1);
}, 40_000);
