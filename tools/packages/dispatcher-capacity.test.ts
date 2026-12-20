// Several attempts at once on one host, against a real Hub and the installed
// harness: never more than the slots, each started once, and whatever ends one
// of them leaves the others alone.
import { Database } from "bun:sqlite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  eventually,
  hasUserManager,
  openExecutionHost,
} from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import {
  agentLog,
  isAlive,
  isolatedAgents,
  isolatedProcesses,
  planAgent,
  USAGE_LINE,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { hex, workIdOf } from "./hub-offer-fixture.ts";

const SLOW = 90_000;
const STAYS = {
  files: {
    "a.patch": "diff --git a/x b/x\n",
    "pr.json": JSON.stringify({ title: "Add it", body: "Why.", draft: true }),
    "jig-result.json": JSON.stringify({
      schema: "jig-worker-result/v1",
      summary: "Added it.",
      artifacts: [
        { artifactId: "patch", kind: "patch", relativePath: "a.patch" },
        { artifactId: "pr", kind: "pr-draft", relativePath: "pr.json" },
      ],
      proposedBranch: "jig/item",
    }),
  },
  stdout: USAGE_LINE,
  stays: "until signalled",
};
const ITEMS = [21, 22, 23, 24] as const;
const THREE = { runners: [{ name: "claude", slots: 3 }] };

type World = Awaited<ReturnType<typeof openExecutionHost>>;

const noIsolation = skipsIsolation("dispatcher capacity");

describe.skipIf(noIsolation)("several attempts at once", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => planAgent(suite, STAYS));

  const offer = async (world: World, items: readonly number[]) => {
    for (const item of items)
      await world.offer({ item, offerId: hex(String(item % 10)) });
  };
  const logged = (event: string) =>
    agentLog(suite).filter((entry) => entry.event === event);
  const started = () => logged("started");
  const alive = (count: number) =>
    eventually(
      `${count} agents`,
      () => isolatedAgents(suite).length === count && isolatedAgents(suite),
    );
  /** That many agents did their work so far and wait for the signal. */
  const ready = (count: number) =>
    eventually(`${count} ready`, () => logged("staying").length === count);
  const query = (world: World, sql: string) => {
    using db = new Database(world.hub.config.databasePath, { readonly: true });
    return db.query(sql).values();
  };
  /** How each attempt ended, by its work. */
  const ends = (world: World) =>
    Object.fromEntries(
      query(world, "SELECT work_id,terminal FROM attempt ORDER BY work_id"),
    );
  const ended = (world: World, count: number) =>
    eventually(`${count} ended attempts`, () => {
      const over = Object.values(ends(world)).filter((end) => end !== null);
      return over.length === count;
    });
  const launches = (world: World) =>
    query(world, "SELECT work_id,status FROM effect ORDER BY work_id");
  const called = (world: World, name: string) =>
    world.calls().filter(({ call }) => call === name);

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
      expect(world.slots()).toEqual([]);
      expect(world.leftovers()).toEqual([]);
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
