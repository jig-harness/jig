// Scope: a pickup whose own claim writes come back from Linear while it is
// still being claimed or launched. Linear announces each write at once and the
// Hub reads the issue some time later, so the next write is asked for between
// the two. What a person did in that time still stops the pickup.
import { describe, expect, spyOn, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { claimLinearIssue } from "../../packages/dispatcher/src/host/linear-claim.ts";
import { readSettings } from "../../packages/dispatcher/src/publisher/settings.ts";
import { linearClient } from "../../packages/dispatcher/src/publisher/linear.ts";
import {
  LINEAR_WRITE_KEY_A,
  makeLinearIssue,
  ORG_A,
  type StandInLinearIssue,
  startStandInLinearServer,
  TEAM_A,
  VIEWER_A,
} from "./hub-linear-e2e-fixture.ts";
import { openAttempts } from "./hub-linear-e2e-harness.ts";
import { openE2eWorld } from "./hub-linear-e2e-world.ts";

const ID = "lin-70";
const WORK_ID = `issue:${ORG_A}:${TEAM_A}:${ID}`;
const PARTITION = trackerPartition(ORG_A);
const TARGET = JSON.stringify([TEAM_A, ID]);
const now = () => Temporal.Now.instant().epochMilliseconds;

async function openClaimWorld() {
  const world = await openE2eWorld(false);
  const issue = makeLinearIssue(ID);
  world.linear.issues.set(ID, issue);
  await world.offerPickup(ID);
  const reads: Promise<void>[] = [];
  let deliveries = 0;

  /** Linear's delivery reached the Hub, which has yet to read the issue. */
  async function announce() {
    deliveries += 1;
    const told = await world.storage.recordWebhookDelivery({
      partition: PARTITION,
      target: TARGET,
      authenticatedIdentity: `linear:${deliveries}`,
      bodyDigest: `sha256:${String(deliveries).padStart(64, "0")}`,
      receivedAtMs: now(),
    });
    expect(told.ok).toBe(true);
    await drainSourceInvalidations(world.storage, PARTITION, { nowMs: now });
  }

  return {
    ...world,
    issue,
    host: openAttempts(world),
    announce,
    /** Announce a change now and read the issue after a while. */
    async announceAndRead(afterMs = 700) {
      await announce();
      reads.push(sleep(afterMs).then(() => world.pollLinear()));
    },
    remaining: () =>
      world.storage
        .pickupWork({
          partition: PARTITION,
          repositoryIds: [TEAM_A],
          label: "ready-for-hub",
          workIdOf: () => WORK_ID,
        })
        .issues.find(({ workId }) => workId === WORK_ID)?.remaining,
    async [Symbol.asyncDispose]() {
      await Promise.all(reads);
      await world[Symbol.asyncDispose]();
    },
  };
}

type ClaimWorld = Awaited<ReturnType<typeof openClaimWorld>>;

/** Run `act` once, right after Linear made the claim's `kind` of write. */
function after(
  world: ClaimWorld,
  kind: "claim-state" | "claim-assign",
  act: () => Promise<void> | void,
) {
  let done = false;
  world.linear.setOnAfterMutation(async (made) => {
    if (made !== kind || done) return;
    done = true;
    await act();
  });
}

const released = (world: ClaimWorld) =>
  world.host.events.findLast(({ event }) => event === "released")?.details;

describe("a claim whose own writes come back while it goes on", () => {
  const returns: [string, (world: ClaimWorld) => void][] = [
    [
      "each write is announced and read later",
      (world) => world.linear.setOnAfterMutation(() => world.announceAndRead()),
    ],
    [
      "each write is announced twice",
      (world) =>
        world.linear.setOnAfterMutation(async () => {
          await world.announceAndRead(300);
          await world.announceAndRead(900);
        }),
    ],
    [
      "the state write is announced late, after the assignment",
      (world) => after(world, "claim-assign", () => world.announceAndRead()),
    ],
    [
      "a poll reads each write at once",
      (world) => world.linear.setOnAfterMutation(() => world.pollLinear()),
    ],
    [
      "a poll reads a write whose announcement follows",
      (world) =>
        world.linear.setOnAfterMutation(async () => {
          await world.pollLinear();
          await world.announceAndRead();
        }),
    ],
    [
      "a person comments in between",
      (world) =>
        after(world, "claim-state", async () => {
          world.issue.comments.push({
            id: "c-person",
            body: "Please keep it small.",
            createdAt: "2026-12-20T11:00:00.000Z",
            updatedAt: "2026-12-20T11:00:00.000Z",
            author: "A person",
          });
          await world.announceAndRead();
        }),
    ],
  ];

  test.each(returns)(
    "starts the agent when %s",
    async (_name, prepare) => {
      await using world = await openClaimWorld();
      prepare(world);
      await world.host.takeNewest();
      expect(world.host.events).toContainEqual(
        expect.objectContaining({ event: "started" }),
      );
      expect(world.host.agentRan()).toBe(true);
      expect(world.issue.state.name).toBe("In Progress");
      expect(world.issue.assignee?.id).toBe(VIEWER_A.id);
      expect(world.linear.mutations).toMatchObject({
        stateUpdates: 1,
        assignUpdates: 1,
      });
    },
    60_000,
  );

  test("starts the agent when an earlier change is still unread as the claim begins", async () => {
    await using world = await openClaimWorld();
    const taking = world.host.takeNewest();
    while (!world.host.events.some(({ event }) => event === "claimed"))
      await sleep(1);
    await world.announceAndRead();
    await taking;
    expect(world.host.agentRan()).toBe(true);
  }, 60_000);
});

describe("a person's change while the claim's own write is unread", () => {
  const person = { id: "user-person", displayName: "A person" };
  const done = { id: "st-done", name: "Done", type: "completed" } as const;
  const todo = { id: "st-todo", name: "Todo", type: "unstarted" } as const;
  const acts: [string, Partial<StandInLinearIssue>][] = [
    ["takes it", { assignee: person }],
    ["closes it", { state: done, completedAt: "2026-12-20T11:00:00.000Z" }],
    ["holds it", { labels: ["ready-for-hub", "jig:hold"] }],
    ["moves it to another state", { state: todo }],
  ];
  const updatedAt = "2026-12-20T11:00:00.000Z";

  test.each(acts)(
    "stops the claim when a person %s",
    async (_name, act) => {
      await using world = await openClaimWorld();
      after(world, "claim-state", async () => {
        Object.assign(world.issue, act, { updatedAt });
        await world.announceAndRead();
      });
      await world.host.takeNewest();
      expect(world.host.agentRan()).toBe(false);
      // What the person did stands, and nothing was written over it.
      expect(world.issue).toMatchObject({ ...act, updatedAt });
      expect(world.linear.mutations).toMatchObject({
        stateUpdates: 1,
        assignUpdates: 0,
      });
      expect(released(world)).toMatchObject({ reason: "source-ineligible" });
      // Moved back to where it was, it shows nothing of the claim any more.
      expect(world.host.events).toContainEqual(
        expect.objectContaining({
          event: act.state === todo ? "claim-undone" : "claim-left",
        }),
      );
    },
    60_000,
  );

  test.each(acts)(
    "stops the launch when a person %s after the assignment",
    async (_name, act) => {
      await using world = await openClaimWorld();
      after(world, "claim-assign", async () => {
        Object.assign(world.issue, act, { updatedAt });
        await world.announceAndRead();
      });
      await world.host.takeNewest();
      expect(world.host.agentRan()).toBe(false);
      expect(world.issue).toMatchObject({ ...act, updatedAt });
      expect(released(world)).toMatchObject({ reason: "source-ineligible" });
    },
    60_000,
  );
});

test("a claim is not taken back over a change that came with Linear's answer to it", async () => {
  await using linear = startStandInLinearServer();
  const issue = makeLinearIssue(ID, {
    state: { id: "st-progress", name: "In Progress", type: "started" },
    assignee: { id: "user-person", displayName: "A person" },
  });
  linear.issues.set(ID, issue);
  const client = linearClient(ORG_A, linear.url, () => LINEAR_WRITE_KEY_A);
  let isHeld = true;
  const undo = () =>
    client.undoClaim(
      TEAM_A,
      ID,
      { stateId: "st-todo", assigneeId: null },
      { stateId: "st-progress", assigneeId: VIEWER_A.id },
      Temporal.Instant.from(issue.updatedAt).epochMilliseconds,
      () => isHeld,
    );
  expect(await undo()).toMatchObject({ assigneeId: "user-person" });
  expect(issue.assignee?.id).toBe("user-person");
  issue.assignee = VIEWER_A;
  // The lease is lost while the issue is read.
  linear.answerEarly(() => {
    isHeld = false;
    return undefined;
  });
  await expect(undo()).rejects.toThrow("no longer holds the issue");
  expect(issue.state.id).toBe("st-progress");
  linear.answerEarly(undefined);
  isHeld = true;
  expect(await undo()).toBe("undone");
  expect(issue).toMatchObject({ state: { id: "st-todo" }, assignee: null });
});

test("a claim ends when the Hub cannot read the issue for two minutes", async () => {
  await using world = await openClaimWorld();
  const { offer, grant } = await world.host.claimNewest();
  let asked = 0;
  let passedMs = 0;
  const real = performance.now.bind(performance);
  const clock = spyOn(performance, "now").mockImplementation(
    () => real() + passedMs,
  );
  try {
    await expect(
      claimLinearIssue({
        settings: readSettings(world.host.config.publisherFile),
        offer,
        grant,
        ledger: {
          async perform() {
            asked += 1;
            if (asked > 2) throw new Error("asked without end");
            passedMs += 121_000;
            return { state: "not-started", code: "hub-busy", reported: true };
          },
        },
        now,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("could not read it");
    expect(asked).toBe(1);
  } finally {
    clock.mockRestore();
  }
}, 60_000);

test.each([
  ["lease-lost", "In Progress"],
  ["host-shutdown", "Todo"],
])(
  "a claim whose attempt ends with %s leaves the issue in %s",
  async (reason, state) => {
    await using world = await openClaimWorld();
    const { offer, grant } = await world.host.claimNewest();
    const { linear } = world.host;
    const record = {};
    const ended = new AbortController();
    after(world, "claim-state", () => ended.abort(reason));
    await expect(
      linear?.claim(offer, grant, ended.signal, record),
    ).rejects.toThrow("Stopped while claiming");
    await linear?.undoClaim(grant, record, ended.signal);
    expect(world.issue.state.name).toBe(state);
  },
  60_000,
);

test("a host that stops while its launch waits for a read costs no attempt", async () => {
  await using world = await openClaimWorld();
  after(world, "claim-assign", async () => {
    await world.announce();
    setTimeout(() => world.host.shutdown.abort(), 500);
  });
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(false);
  expect(world.issue).toMatchObject({
    state: { name: "Todo" },
    assignee: null,
  });
  await world.pollLinear();
  expect(world.remaining()).toBe(1);
}, 60_000);

describe("a claim that breaks off half done", () => {
  /** The Hub cannot read the issue again after the claim's first write. */
  const breakOff = (world: ClaimWorld) =>
    after(world, "claim-state", async () => {
      await world.announce();
      const gap = await world.storage.recordCoverageGap({
        partition: PARTITION,
        target: TARGET,
        reason: "unreachable",
        holdUntilAtMs: null,
        // The scripted clock of the reads runs ahead of this one.
        observedAtMs: now() + 60_000,
      });
      expect(gap).toMatchObject({ ok: true, changed: true });
    });

  test("puts the issue back and costs no attempt, three times in a row at most", async () => {
    await using world = await openClaimWorld();
    for (const left of [1, 1, 0]) {
      breakOff(world);
      await world.host.takeNewest();
      expect(world.host.agentRan()).toBe(false);
      expect(world.issue.state.name).toBe("Todo");
      expect(world.issue.assignee).toBeNull();
      expect(world.host.events).toContainEqual(
        expect.objectContaining({ event: "claim-undone" }),
      );
      expect(released(world)).toMatchObject({ reason: "source-ineligible" });
      await world.pollLinear();
      expect(world.remaining()).toBe(left);
      if (left) await world.offerPickup(ID);
    }
  }, 60_000);

  test("says what it left when Linear does not take the write back", async () => {
    await using world = await openClaimWorld();
    breakOff(world);
    let writes = 0;
    world.linear.answerEarly((query) => {
      if (!query.includes("issueUpdate")) return undefined;
      writes += 1;
      return writes === 1 ? undefined : new Response(null, { status: 503 });
    });
    await world.host.takeNewest();
    expect(world.issue.state.name).toBe("In Progress");
    expect(world.host.events).toContainEqual(
      expect.objectContaining({
        event: "claim-left",
        details: expect.objectContaining({ state: "In Progress" }),
      }),
    );
    expect(released(world)).toMatchObject({ reason: "source-ineligible" });
  }, 60_000);
});
