// Scope: a host stops after launching a Linear pickup, then its returned
// attempt is offered again only if nobody took the issue.
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { finishExecution } from "../../packages/dispatcher/src/host/finished.ts";
import { keepLease } from "../../packages/dispatcher/src/host/lease.ts";
import type { ClaimRecord } from "../../packages/dispatcher/src/host/linear-claim.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { OUTPUT } from "../../packages/dispatcher/src/host/workspace.ts";
import { dispatchTarget } from "../../packages/hub/src/viewer/work-dispatch.ts";
import {
  type ClaimWorld,
  evaluator,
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
    const target = source && dispatchTarget(WORK_ID, source, world.storage);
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

test.each([
  ["returns the claim when the disk did not take the result", false],
  ["keeps the claim when publication can resume", true],
] as const)(
  "a host stop at a saved proposal %s",
  async (_case, resumable) => {
    await using world = await openClaimWorld();
    const { host } = world;
    const { offer, grant } = await host.claimNewest();
    const claim: ClaimRecord = {};
    const { proposed: _, ...unsaved } = host.ports;
    const { linear, ledger } = host.ports;
    if (!linear || !ledger)
      throw new Error("The host has no Linear publisher or ledger");
    const stop = new AbortController();
    await linear.claim(offer, grant, stop.signal, claim);
    const workerRunId = "a".repeat(32);
    expect(
      await ledger.perform(
        grant,
        {
          effectKind: "launch",
          target: {
            workflow: "pickup",
            model: "claude-opus-5-5",
            workspaceDigest: `sha256:${"a".repeat(64)}`,
            bindingAuthorityGeneration: grant.authorityGeneration,
          },
        },
        async () => ({
          applied: { kind: "launch-started", workerRunId, startedAtMs: now() },
        }),
      ),
    ).toMatchObject({ state: "running" });
    const out = join(host.config.attempts, grant.leaseId, OUTPUT);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "patch"), "work the agent saved");
    await using lease = keepLease(
      host.hub,
      host.ports.clock,
      grant,
      () => undefined,
    );
    lease.workerEnded();
    const reason = await finishExecution(
      resumable ? host.ports : unsaved,
      {
        offer,
        grant,
        answer: {
          kind: "proposed",
          proposal: {
            workId: grant.workId,
            attempt: grant.attempt,
            evidenceRevision: grant.evidenceRevision,
            patchDigest: `sha256:${"a".repeat(64)}`,
            proposedBranch: "main",
            summary: "The agent saved a patch",
            artifacts: [],
            usage: { inputTokens: 1, outputTokens: 1, tokenBreakdown: [] },
          },
        },
        signal: stop.signal,
      },
      lease,
      (...args) => linear.undoClaim(grant, claim, ...args),
      async () => {
        await ledger.exited(grant.workId, grant.attempt, {
          kind: "launch-exited",
          workerRunId,
          zeroLiveProcesses: true,
          exitCode: 0,
          exitedAtMs: now(),
        });
        stop.abort("host-shutdown");
      },
    );
    expect(reason).toBe(resumable ? undefined : "host-shutdown");
    expect(world.issue).toMatchObject(
      resumable
        ? { state: { name: "In Progress" }, assignee: VIEWER_A }
        : { state: TODO, assignee: null },
    );
    expect(
      readFileSync(
        join(host.config.unpublished, grant.leaseId, "patch"),
        "utf8",
      ),
    ).toBe("work the agent saved");
  },
  40_000,
);

test.each([
  ["gives back a launched Linear claim with the saved exit", true, "none"],
  [
    "gives back a launched Linear claim with exit proof read on a later pass",
    false,
    "none",
  ],
  [
    "gives back the Linear claim of an answer that the Hub never got",
    true,
    "answer",
  ],
  ["keeps the Linear claim of a result that the Hub has", true, "result"],
] as const)(
  "a restarted host %s",
  async (_case, saved, kept) => {
    using gate = workerGate();
    await using world = await openClaimWorld({}, gate);
    const { ledger } = world.host.ports;
    if (!ledger) throw new Error("The host has no effect ledger");
    const report = ledger.exited.bind(ledger);
    let exit: Parameters<typeof report> | undefined;
    using lost = spyOn(ledger, "exited").mockImplementation(async (...args) => {
      if (saved) await report(...args);
      else exit = args;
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

    const recover = ledger.recover.bind(ledger);
    let passes = 0;
    using _delayed = spyOn(ledger, "recover").mockImplementation(async () => {
      if (++passes === 1 && exit) return;
      if (exit) {
        await report(...exit);
        exit = undefined;
      }
      await recover();
    });
    using status = spyOn(world.host.hub, "status");
    const stop = new AbortController();
    const loop = runHost(
      {
        ...world.host.ports,
        takeOver: world.host.takeOver,
        // What a publication that cannot go on says.
        resume: () =>
          kept === "none"
            ? undefined
            : async ({ proposed }) => {
                if (kept === "result") proposed();
                return "host-shutdown";
              },
      },
      stop.signal,
    );
    try {
      if (!saved) {
        await until(() => status.mock.calls.length > 0);
        expect(status.mock.calls[0]?.[0].activeAttempts).toBe(1);
      }
      await until(() => released(world) !== undefined);
    } finally {
      stop.abort();
      await loop;
    }
    expect(released(world)).toMatchObject({ reason: "host-shutdown" });
    expect(world.issue).toMatchObject(
      kept === "result"
        ? { state: { name: "In Progress" }, assignee: VIEWER_A }
        : { state: TODO, assignee: null },
    );
    expect(world.remaining()).toBe(1);
  },
  40_000,
);
