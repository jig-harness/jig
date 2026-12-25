// What ends the dispatcher, its Hub, its unit or its agent while an attempt
// runs: the attempt was started once, nothing of it stays behind, and its lease
// is given back or taken over.
import { writeFileSync } from "node:fs";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  launchesOf,
  pickupPlan,
  terminalOf,
} from "./dispatcher-attempts-fixture.ts";
import {
  eventually,
  hasUserManager,
  openExecutionHost,
} from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import {
  agentEvent,
  agentLog,
  isAlive,
  isolatedProcesses,
  isSleeping,
  planAgent,
  signalIsolatedAgent,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { hex } from "./hub-offer-fixture.ts";

const SLOW = 60_000;
const PICKUP = { ...pickupPlan("jig/item-12"), reads: ["README.md"] };
const STAYS = { ...PICKUP, stays: "until signalled" };

const noIsolation = skipsIsolation("dispatcher host ends");

describe.skipIf(noIsolation)("the dispatcher's loop", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => planAgent(suite, PICKUP));

  test(
    "after kill -9 the attempt is given back and never started again",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "killed");
      const first = world.start();
      await first.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      first.child.kill("SIGKILL");
      await first.child.exited;
      expect(world.slots()).toHaveLength(1);
      const second = world.start();
      expect(await second.event("recovered")).toMatchObject({
        workId: "work",
        attempt: 1,
        phase: "launched",
      });
      await second.event("following");
      expect(isolatedProcesses(suite)).toEqual([]);
      expect(terminalOf(world)).toEqual(["released:host-shutdown"]);
      expect(world.slots()).toMatchObject([
        { phase: "cleanup", cleanup: { exitObserved: true } },
      ]);
      expect(world.leftovers().length).toBeGreaterThan(0);
      // The work itself goes on, as a new attempt.
      planAgent(suite, PICKUP);
      await world.offer({ offerId: hex("c"), evaluation: 2 });
      await second.event("released");
      const released = () =>
        world.calls().find(({ call }) => call === "finish");
      expect(await eventually("the second attempt", released)).toMatchObject({
        attempt: 2,
      });
      const launched = world
        .calls()
        .filter(({ call }) => call === "handed-over");
      expect(launched.map(({ attempt }) => attempt)).toEqual([1, 2]);
      expect(launchesOf(world)).toEqual([
        [1, "settled"],
        [2, "settled"],
      ]);
    },
    SLOW,
  );

  test(
    "a Hub outage at worker exit keeps the proposal and settles the launch",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "outage");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      const port = Number(new URL(world.hub.pin.hubUrl).port);
      await world.hub.restart(port, "reconcile", async () => {
        signalIsolatedAgent(suite);
        await eventually("the saved proposal", () =>
          world.calls().find(({ call }) => call === "finish"),
        );
      });
      await loop.event("released");
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(
        agentLog(suite).filter(({ event }) => event === "started"),
      ).toHaveLength(1);
      expect(
        world.calls().filter(({ call }) => call === "finish"),
      ).toMatchObject([{ answer: { kind: "proposed" } }]);
    },
    SLOW,
  );

  test(
    "a stopped dispatcher ends its agent and gives the work back",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "shutdown");
      const loop = world.start();
      await loop.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      loop.child.kill("SIGTERM");
      await loop.ended(0);
      expect(isolatedProcesses(suite)).toEqual([]);
      expect(terminalOf(world)).toEqual(["released:host-shutdown"]);
    },
    SLOW,
  );

  test(
    "a fenced dispatcher ends its agent and leaves the lease to the next one",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "fenced");
      const first = world.start();
      await first.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      const beside = world.start();
      await beside.ended(1);
      // The same files, in the hands of a newer process.
      await world.host.restart();
      world.feed.push("repo.default-branch-moved", world.branchMoved());
      await first.ended(3);
      expect(isolatedProcesses(suite)).toEqual([]);
      expect(terminalOf(world)).toEqual([null]);
      const next = world.start();
      await next.event("released");
      expect(terminalOf(world)).not.toEqual([null]);
      expect(
        agentLog(suite).filter(({ event }) => event === "started"),
      ).toHaveLength(1);
    },
    SLOW,
  );

  test.skipIf(!hasUserManager)(
    "a process that the agent leaves behind is ended before the attempt goes on",
    async () => {
      planAgent(suite, { ...PICKUP, leaves: "an unmarked process" });
      await using world = await openExecutionHost(suite, "unit");
      writeFileSync(world.path("unit-leftover"), "");
      const unit = world.startUnit();
      await unit.event("following");
      await world.offer();
      const { sleep } = await agentEvent(suite, "left");
      const { pid } = await eventually("a process in the unit", () =>
        world.calls().find(({ call }) => call === "unit-leftover"),
      );
      await unit.event("ended");
      expect(isAlive(pid)).toBe(false);
      expect(isSleeping(sleep)).toBe(false);
      await unit.event("released");
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(terminalOf(world)).toEqual(["released:completed"]);
    },
    SLOW,
  );

  test.skipIf(!hasUserManager)(
    "a killed dispatcher's next run settles the launch and frees the issue, on a machine that runs on",
    async () => {
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(suite, "killed-unit");
      const unit = world.startUnit();
      await unit.event("following");
      await world.offer();
      await agentEvent(suite, "staying");
      expect(unit.kill()).toBe(true);
      expect(await unit.event("recovered")).toMatchObject({
        attempt: 1,
        phase: "launched",
      });
      await unit.event("released");
      await eventually("the settled launch", () =>
        launchesOf(world).every(([, status]) => status === "settled"),
      );
      expect(isolatedProcesses(suite)).toEqual([]);
      expect(launchesOf(world)).toHaveLength(1);
      const started = () =>
        agentLog(suite).filter(({ event }) => event === "started");
      expect(started()).toHaveLength(1);
      planAgent(suite, PICKUP);
      await world.offer({ offerId: hex("c"), evaluation: 2 });
      await eventually("the second attempt's end", () =>
        world
          .calls()
          .some(({ call, attempt }) => call === "finish" && attempt === 2),
      );
      // The plan began a new log.
      expect(started()).toHaveLength(1);
    },
    SLOW,
  );
});
