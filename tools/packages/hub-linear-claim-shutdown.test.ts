// Scope: a host stops after launching a Linear pickup, then its returned
// attempt is offered again only if nobody took the issue.
import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { dispatchTarget } from "../../packages/hub/src/viewer/work-dispatch.ts";
import {
  type ClaimWorld,
  now,
  openClaimWorld,
  released,
  WORK_ID,
} from "./hub-linear-claim-world.ts";
import { personEdit, VIEWER_A } from "./hub-linear-e2e-fixture.ts";

const TODO = { id: "st-todo", name: "Todo", type: "unstarted" } as const;
const REVIEW = { id: "st-review", name: "In Review", type: "started" } as const;
const PERSON = { id: "user-p", displayName: "A person" };
const later = (world: ClaimWorld) =>
  new Date(Date.parse(world.issue.updatedAt) + 1_000).toISOString();

// Keep the agent running until the test stops the host.
function workerGate() {
  const gateFile = join(tmpdir(), `jig-claim-shutdown-${crypto.randomUUID()}`);
  const close = () => rmSync(gateFile, { force: true });
  return {
    gateFile,
    open: () => writeFileSync(gateFile, ""),
    [Symbol.dispose]: close,
  };
}

async function until(seen: () => boolean) {
  const end = Date.now() + 15_000;
  while (!seen()) {
    if (Date.now() >= end)
      throw new Error("The host did not reach the expected step");
    await sleep(5);
  }
}

function evaluator(world: ClaimWorld) {
  const source = world.intake.issues;
  if (!source) throw new Error("No issue source is configured");
  return createPickups({
    storage: world.storage,
    clock: { wallMs: now, sleep: async () => "elapsed" },
    source,
    inTurn: (run) => run(),
    random: randomBytes,
  });
}

const workOf = (world: ClaimWorld) => world.storage.workItem(WORK_ID, ["1001"]);

async function stopAfterLaunch(
  world: ClaimWorld,
  gate: ReturnType<typeof workerGate>,
  beforeStop?: () => Promise<void>,
) {
  const taken = await world.host.start();
  try {
    await until(world.host.agentRan);
    await beforeStop?.();
  } finally {
    world.host.shutdown.abort();
    gate.open();
    await taken.ended;
  }
}

test("a host stop gives a launched Linear pickup back for automatic start", async () => {
  using gate = workerGate();
  await using world = await openClaimWorld({}, gate);
  const pickups = evaluator(world);
  expect(workOf(world)?.offeredUntilMs).toBeDefined();
  await stopAfterLaunch(world, gate, async () => {
    expect(world.issue.state.name).toBe("In Progress");
    expect(world.issue.assignee).toEqual(VIEWER_A);
    const source = world.intake.issues;
    const target = source && dispatchTarget(WORK_ID, source);
    if (!target) throw new Error("The Linear issue cannot be dispatched");
    expect(world.storage.offerObstacle(target.issue.work)).toEqual({
      ok: false,
      code: "already-claimed",
    });
    await world.pollLinear();
    await pickups.evaluate(AbortSignal.timeout(5_000));
    expect(workOf(world)?.offeredUntilMs).toBeUndefined();
  });
  expect(released(world)).toMatchObject({
    attempt: 1,
    reason: "host-shutdown",
  });
  expect(world.remaining()).toBe(1);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  await world.pollLinear();
  await pickups.evaluate(AbortSignal.timeout(5_000));
  expect(workOf(world)?.offeredUntilMs).toBeDefined();

  await world.host.takeNewest(new AbortController().signal);
  expect(world.host.events).toContainEqual(
    expect.objectContaining({
      event: "started",
      details: expect.objectContaining({ attempt: 2 }),
    }),
  );
}, 40_000);

test("a host stop gives the Linear claim back after an unrelated edit", async () => {
  using gate = workerGate();
  await using world = await openClaimWorld({}, gate);
  const title = "A revised title";
  await stopAfterLaunch(world, gate, async () => {
    world.issue.title = title;
    personEdit(world.issue, {}, later(world));
  });
  expect(released(world)).toMatchObject({ reason: "host-shutdown" });
  expect(world.issue).toMatchObject({ title, state: TODO, assignee: null });
}, 40_000);

test.each([
  ["state", { state: REVIEW }, { state: REVIEW, assignee: null }],
  ["assignee", { assignee: PERSON }, { state: TODO, assignee: PERSON }],
] as const)(
  "a host stop keeps the %s a person changed after launch",
  async (_field, change, expected) => {
    using gate = workerGate();
    await using world = await openClaimWorld({}, gate);
    await stopAfterLaunch(world, gate, async () => {
      personEdit(world.issue, change, later(world));
      await world.pollLinear();
    });
    expect(released(world)).toMatchObject({ reason: "host-shutdown" });
    expect(world.issue).toMatchObject(expected);
    await world.pollLinear();
    await evaluator(world).evaluate(AbortSignal.timeout(5_000));
    expect(workOf(world)?.offeredUntilMs).toBeUndefined();
  },
  40_000,
);

test("a restarted host gives back a launched Linear claim after a recorded worker exit", async () => {
  using gate = workerGate();
  await using world = await openClaimWorld({}, gate);
  const { ledger } = world.host.ports;
  if (!ledger) throw new Error("The host has no effect ledger");
  const report = ledger.exited.bind(ledger);
  using lost = spyOn(ledger, "exited").mockImplementation(async (...args) => {
    await report(...args);
    throw new Error("Host ended after recording the agent's exit");
  });
  await expect(stopAfterLaunch(world, gate)).rejects.toThrow(
    "Host ended after recording",
  );
  lost.mockRestore();
  expect(world.issue).toMatchObject({
    state: { name: "In Progress" },
    assignee: VIEWER_A,
  });

  const stop = new AbortController();
  const loop = runHost(
    { ...world.host.ports, takeOver: world.host.takeOver },
    stop.signal,
  );
  try {
    await until(() => released(world) !== undefined);
  } finally {
    stop.abort();
    await loop;
  }
  expect(released(world)).toMatchObject({ reason: "host-shutdown" });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(world.remaining()).toBe(1);
}, 40_000);
