// Several attempts at once on one host, against a real Hub and the installed
// harness: never more than the slots, each started once, and whatever ends one
// of them leaves the others alone.
import { rmSync, writeFileSync } from "node:fs";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import { isHostStatusRequest } from "../../packages/protocol/src/contract/entry.ts";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  pickupPlan,
  query,
  severalAttempts,
  type World,
} from "./dispatcher-attempts-fixture.ts";
import {
  eventually,
  hasUserManager,
  openExecutionHost,
} from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import {
  isAlive,
  isolatedAgents,
  isolatedProcesses,
  planAgent,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { workIdOf } from "./hub-offer-fixture.ts";

const SLOW = 90_000;
const STAYS = { ...pickupPlan("jig/item"), stays: "until signalled" };
const ITEMS = [21, 22, 23, 24] as const;
const THREE = { runners: [{ name: "claude", slots: 3 }] };

test.each([true, false])(
  "status and result capability fall back on an old Hub (with account budgets: %s)",
  async (budgets) => {
    using scratch = enrollmentScratch();
    const tried: object[] = [];
    await using hub = await openHub(scratch, "old-capacity", {
      status: (handle) => (input) => {
        if (!isHostStatusRequest(input.message))
          throw new Error("invalid sample");
        const { payload } = input.message;
        tried.push(payload);
        if (
          "usableSlots" in payload ||
          "limitedBy" in payload ||
          (!budgets && "accountBudgets" in payload)
        )
          throw new RequestRefusal("invalid-request");
        return handle(input);
      },
    });
    const host = openHost(scratch, hub);
    await host.join();
    const client = hostHub(host.state, scratch.clock);
    await client.status({
      hostSampleSeq: 1,
      sampledAtMs: scratch.clock.now(),
      availableSlots: 1,
      activeAttempts: 0,
      degraded: false,
      usableSlots: 1,
      limitedBy: "accounts",
      accountBudgets: [],
    });
    expect(tried).toHaveLength(budgets ? 2 : 3);
    expect(tried.at(-1)).not.toHaveProperty("usableSlots");
    expect(tried.at(-1)).not.toHaveProperty("limitedBy");
    expect("accountBudgets" in (tried.at(-1) ?? {})).toBe(budgets);
    expect(client.acceptsExecutionPlace()).toBe(false);
  },
);

test("a Hub that refuses to hear of taken-over work is asked again later", async () => {
  using scratch = enrollmentScratch();
  const heard: string[] = [];
  let failure: "invalid-request" | "dependency-unavailable" | undefined =
    "invalid-request";
  await using hub = await openHub(scratch, "old-takeover", {
    feed: ({ message }) => {
      const { id, payload } = message as { id: string; payload: object };
      // A Hub this old knows nothing newer than taking over either.
      const says = "conflictPrecheck,followupPickupLabel,takenOverPulls"
        .split(",")
        .filter((name) => name in payload);
      heard.push(says.join());
      if (failure && (says.length > 0 || failure !== "invalid-request"))
        throw new RequestRefusal(failure);
      const nowMs = scratch.clock.now();
      return {
        status: 200,
        message: {
          kind: "host.batch",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: id,
          payload: {
            cursor: "0",
            grantRevision: 1,
            grantExpiresAtMs: nowMs + 60_000,
            serverTimeMs: nowMs,
            events: [],
          },
        },
      };
    },
  });
  const host = openHost(scratch, hub);
  await host.join();
  const client = hostHub(host.state, scratch.clock);
  const poll = async () => {
    heard.length = 0;
    await client.feed(null, AbortSignal.timeout(10_000));
    return [...heard];
  };
  const older = "followupPickupLabel,takenOverPulls";
  const all = `conflictPrecheck,${older}`;
  expect(await poll()).toEqual([all, older, "takenOverPulls", ""]);
  expect(await poll()).toEqual([""]);
  // A newer Hub may have taken its place without a failed request.
  scratch.advance(600_000);
  expect(await poll()).toEqual([all, older, "takenOverPulls", ""]);
  failure = undefined;
  expect(await poll()).toEqual([""]);
  // Or after one.
  failure = "dependency-unavailable";
  await expect(poll()).rejects.toThrow();
  failure = undefined;
  expect(await poll()).toEqual([all]);
});

const noIsolation = skipsIsolation("dispatcher capacity");

describe.skipIf(noIsolation)("several attempts at once", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => planAgent(suite, STAYS));

  const { offer, started, alive, ready, ends, ended, launches, called } =
    severalAttempts(() => suite);

  /** Three agents at work, and a fourth offer that waits if there is one. */
  async function running(name: string, items = ITEMS.slice(0, 3)) {
    const world = await openExecutionHost(suite, name);
    world.configure({}, THREE);
    const loop = world.start();
    await loop.event("following");
    await offer(world, items);
    await ready(3);
    return { world, loop };
  }

  test(
    "the dispatcher reports zero free slots while paused and reports room on resume",
    async () => {
      await using world = await openExecutionHost(suite, "paused-capacity");
      world.configure({}, THREE);
      writeFileSync(world.pauseFile, "");
      // This test launches no agents. Leave out the fixture's Claude sign-in
      // so capacity samples are independent of idle quota probes.
      const loop = world.start({ CLAUDE_CODE_OAUTH_TOKEN: "" });
      await loop.event("following");
      const newest = () => {
        const [row] = query(
          world,
          "SELECT details FROM observation WHERE source='host-status' ORDER BY revision DESC LIMIT 1",
        );
        return row && JSON.parse(String(row[0])).payload;
      };
      await eventually("the first host status", newest);
      expect(newest()).toMatchObject({
        availableSlots: 0,
        activeAttempts: 0,
        degraded: true,
        usableSlots: 0,
        limitedBy: "paused",
      });
      rmSync(world.pauseFile);
      world.feed.push("repo.default-branch-moved", world.branchMoved());
      await eventually(
        "the resumed host status",
        () => newest()?.availableSlots === 3,
      );
      expect(newest()).toMatchObject({
        availableSlots: 3,
        usableSlots: 3,
        degraded: false,
      });
      expect(newest()).not.toHaveProperty("limitedBy");
    },
    SLOW,
  );

  test(
    "two dispatchers share a Hub and the host reporting one of three starts one agent",
    async () => {
      await using first = await openExecutionHost(
        suite,
        "one-of-three",
        {},
        undefined,
        { totalSlots: 3 },
      );
      await using second = await first.peer("peer", 2);
      first.configure({}, { ...THREE, limit: 1 });
      second.configure({}, { runners: [{ name: "claude", slots: 2 }] });
      const firstLoop = first.start();
      const secondLoop = second.start();
      await Promise.all([
        firstLoop.event("following"),
        secondLoop.event("following"),
      ]);
      const storage = first.hub.hub;
      const hosts = storage.enrollments();
      const firstId = first.host.state.current().hostId;
      await eventually(
        "both dispatchers reporting capacity and asking for offers",
        () => {
          const loads = storage.hostLoads(hosts);
          return hosts.every(
            ({ hostId }) =>
              loads.get(hostId)?.capacity?.usableSlots ===
                (hostId === firstId ? 1 : 2) &&
              storage.feedAskedAt(hostId) !== undefined,
          );
        },
      );

      const offerNext = async (item: number) => {
        const picked = hostChoice(storage, first.clock.now()).pick("acme/app");
        const world = picked.host?.hostId === firstId ? first : second;
        expect(picked.host).toBeDefined();
        await offer(world, [item]);
      };
      for (const item of ITEMS.slice(0, 3)) await offerNext(item);
      await ready(3);
      const startedOn = (world: World) => called(world, "handed-over");
      expect(startedOn(first)).toHaveLength(1);
      expect(startedOn(second)).toHaveLength(2);
      expect(hostChoice(storage, first.clock.now()).pick("acme/app")).toEqual({
        why: "hosts-busy",
        lacks: "waiting",
      });
      for (const pid of isolatedAgents(suite)) process.kill(pid, "SIGTERM");
      await ended(first, 3);
      expect(called(first, "finish")[0]).toMatchObject({
        executionMeta: { place: "process" },
      });
    },
    SLOW,
  );

  test(
    "three agents run, and the fourth offer waits for a free slot",
    async () => {
      const { world, loop } = await running("three", [...ITEMS]);
      await using _world = world;
      const polls = world.feed.polls();
      world.feed.push("repo.default-branch-moved", world.branchMoved());
      await eventually("another poll", () => world.feed.polls() > polls);
      expect(Object.keys(ends(world))).toHaveLength(3);
      const [first] = isolatedAgents(suite);
      process.kill(Number(first), "SIGTERM");
      await loop.event("released");
      await ready(4);
      expect(await alive(3)).toHaveLength(3);
      for (const pid of isolatedAgents(suite)) process.kill(pid, "SIGTERM");
      await ended(world, 4);
      expect(new Set(Object.values(ends(world)))).toEqual(
        new Set(["released:completed"]),
      );
      await eventually("no slot on disk", () => world.slots().length === 0);
      expect(world.leftovers()).toEqual([]);
    },
    SLOW,
  );

  test(
    "three results at the same moment each end their own attempt",
    async () => {
      const { world } = await running("together");
      await using _world = world;
      for (const pid of isolatedAgents(suite)) process.kill(pid, "SIGTERM");
      await ended(world, 3);
      const works = ITEMS.slice(0, 3).map(workIdOf);
      expect(
        called(world, "finish")
          .map(({ workId }) => workId)
          .sort(),
      ).toEqual(works);
      expect(launches(world)).toEqual(works.map((work) => [work, "settled"]));
      expect(started()).toHaveLength(3);
    },
    SLOW,
  );

  test(
    "stopping one of three leaves the other two at work",
    async () => {
      const { world, loop } = await running("stop-one");
      await using _world = world;
      const targetId = workIdOf(22);
      await world.hub.hub.recordWorkControl({
        requestId: "control",
        target: targetId,
        action: "stop",
        actor: "operator",
        revision: 1,
      });
      world.feed.push("work.stopped", {
        scope: "attempt",
        targetId,
        requestRevision: 1,
        reason: "Stopped by a person",
        cancelActiveAttempt: true,
        stoppedAtMs: world.clock.now(),
      });
      expect(await loop.event("released")).toMatchObject({
        workId: targetId,
        reason: "stopped",
      });
      expect(await alive(2)).toHaveLength(2);
      expect(ends(world)).toEqual({
        [workIdOf(21)]: null,
        [targetId]: "released:stopped",
        [workIdOf(23)]: null,
      });
      for (const pid of isolatedAgents(suite)) process.kill(pid, "SIGTERM");
      await ended(world, 3);
      expect(called(world, "finish")).toHaveLength(2);
    },
    SLOW,
  );

  test(
    "the end of one lease ends its agent and neither of the other two",
    async () => {
      const { world, loop } = await running("one-lease");
      await using _world = world;
      const workId = workIdOf(23);
      const grant = world
        .slots()
        .map((held) => ("grant" in held ? held.grant : undefined))
        .find((each) => each?.workId === workId);
      const answer = await signedBy(
        world.host.state.current(),
        world.hub.pin,
        world.clock,
        "/v1/lease/release",
        {
          kind: "lease.release",
          v: 1,
          id: "ends",
          payload: {
            idempotencyKey: "release:by-another",
            leaseId: grant?.leaseId,
            workId,
            attempt: 1,
            reason: "host-shutdown",
          },
        },
      )();
      expect(answer).toMatchObject({ status: 200 });
      world.feed.push("repo.default-branch-moved", world.branchMoved());
      expect(await loop.event("stopping")).toMatchObject({ workId });
      expect(await loop.event("released")).toMatchObject({ workId });
      expect(await alive(2)).toHaveLength(2);
      for (const pid of isolatedAgents(suite)) process.kill(pid, "SIGTERM");
      await ended(world, 3);
      expect(called(world, "finish")).toHaveLength(2);
    },
    SLOW,
  );

  test(
    "after kill -9 with three alive, all are given back and none starts again",
    async () => {
      const { world, loop } = await running("killed");
      await using _world = world;
      loop.child.kill("SIGKILL");
      await loop.child.exited;
      expect(world.slots()).toHaveLength(3);
      const directories = world.leftovers().sort();
      expect(directories).toHaveLength(4);
      const next = world.start();
      await next.event("following");
      expect(isolatedProcesses(suite)).toEqual([]);
      const works = ITEMS.slice(0, 3).map(workIdOf);
      expect(ends(world)).toEqual(
        Object.fromEntries(
          works.map((work) => [work, "released:host-shutdown"]),
        ),
      );
      expect(launches(world)).toEqual(works.map((work) => [work, "settled"]));
      expect(started()).toHaveLength(3);
      expect(called(world, "handed-over")).toHaveLength(3);
      // These issues are still open. Recovery settles every lease while
      // retaining each directory for a later, advised cleanup pass.
      const cleanup = world
        .slots()
        .map((held) =>
          held.phase === "cleanup" && held.cleanup.exitObserved
            ? held.grant.workId
            : undefined,
        );
      expect(cleanup.sort()).toEqual(works);
      expect(world.leftovers().sort()).toEqual(directories);
    },
    SLOW,
  );

  test.skipIf(!hasUserManager)(
    "in the unit, a killed harness ends its own attempt and no other",
    async () => {
      await using world = await openExecutionHost(suite, "unit-three");
      world.configure({}, THREE);
      const unit = world.startUnit();
      await unit.event("following");
      await offer(world, ITEMS.slice(0, 3));
      await ready(3);
      const harness = Number((await unit.event("started")).process);
      process.kill(harness, "SIGKILL");
      expect(await unit.event("ended")).toMatchObject({ exitCode: 137 });
      expect(isAlive(harness)).toBe(false);
      expect(await alive(2)).toHaveLength(2);
      for (const pid of isolatedAgents(suite)) process.kill(pid, "SIGTERM");
      await ended(world, 3);
      expect(called(world, "recover").length).toBeGreaterThan(0);
      expect(launches(world).map(([, status]) => status)).toEqual([
        "settled",
        "settled",
        "settled",
      ]);
      expect(started()).toHaveLength(3);
    },
    SLOW,
  );
});
