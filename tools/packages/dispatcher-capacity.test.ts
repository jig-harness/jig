// Several attempts at once on one host, against a real Hub and the installed
// harness: never more than the slots, each started once, and whatever ends one
// of them leaves the others alone.
import { Database } from "bun:sqlite";
import { rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import { takeTurns } from "../../packages/hub/src/program/issue-offers.ts";
import { startPickups } from "../../packages/hub/src/program/pickups.ts";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import { isHostStatusRequest } from "../../packages/protocol/src/contract/entry.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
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
import {
  enrollmentScratch,
  openHost,
  openHub,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { ISSUE } from "./hub-offers-fixture.ts";
import {
  baseAnswer,
  issueAnswer,
  list,
  openReads,
  REPOSITORY,
} from "./hub-read-fixture.ts";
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
    "the dispatcher reports zero free slots while paused and reports room on resume",
    async () => {
      await using world = await openExecutionHost(suite, "paused-capacity");
      world.configure({}, THREE);
      writeFileSync(world.pauseFile, "");
      const loop = world.start();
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
      const resumed = newest().hostSampleSeq;
      const polls = world.feed.polls();
      world.feed.push("repo.default-branch-moved", world.branchMoved());
      await eventually(
        "a poll after the unchanged status",
        () => world.feed.polls() > polls,
      );
      expect(newest().hostSampleSeq).toBe(resumed);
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

  describe("on two kinds of agent", () => {
    /** Codex first, and Claude Code beside it. */
    const both = (world: World, plan: object, slots = 1) => {
      world.planCodex(plan);
      world.configure(
        {},
        {
          runners: [
            {
              name: "codex",
              kind: "codex",
              model: "gpt-6.2-sol",
              signIn: world.path("codex-home"),
              slots,
            },
            { name: "claude", slots: 1 },
          ],
        },
      );
    };
    const orders = (world: World) =>
      world.codexCalls().filter(({ call }) => call === "order");
    const models = (world: World) =>
      query(
        world,
        "SELECT work_id,attempt_no,json_extract(target_body,'$.model') FROM effect ORDER BY work_id,attempt_no",
      );
    const walls = (world: World) =>
      query(
        world,
        "SELECT json_extract(details,'$.payload.accountWalls') FROM observation WHERE source='host-status' ORDER BY revision",
      ).map(([wall]) => JSON.parse(String(wall)));

    test(
      "a Codex-pinned issue is handed off to the second dispatcher before expiry",
      async () => {
        await using first = await openExecutionHost(
          suite,
          "declines-pin",
          {},
          undefined,
          {
            totalSlots: 2,
            liveRepo: ISSUE.repo,
          },
        );
        await using second = await first.peer("takes-pin", 1);
        first.configure(
          {},
          { runners: [{ name: "claude", slots: 2 }], limit: 2 },
        );
        both(second, {});
        first.setIssue({ labels: [{ name: "runner:codex" }] });
        second.setIssue({ labels: [{ name: "runner:codex" }] });
        const storage = first.hub.hub;
        const forgeId = "github.com";
        await storage.addPartition(trackerPartition(forgeId));
        using reads = await openReads({
          storage,
          nowMs: first.clock.now,
          forgeId,
        });
        reads.answer("JigBase", () => baseAnswer(second.baseSha));
        reads.answer("JigIssue", () =>
          issueAnswer({ labels: list([{ name: "runner:codex" }]) }),
        );
        const source = {
          forgeId,
          repositories: [REPOSITORY],
          reader: reads.github,
          refresher: reads.refresher,
          scope: reads.scope,
        };
        const options = {
          storage,
          source,
          inTurn: takeTurns(),
          random: randomBytes,
          clock: {
            wallMs: first.clock.now,
            async sleep(ms: number, signal: AbortSignal) {
              await Bun.sleep(Math.min(ms, 50));
              return signal.aborted
                ? ("aborted" as const)
                : ("elapsed" as const);
            },
          },
          onDefect: () => {
            throw new Error("Offer scheduling failed");
          },
        };
        await using _scheduler = startPickups(options);
        first.start();
        second.start();
        const firstId = first.host.state.current().hostId;
        const secondId = second.host.state.current().hostId;
        await eventually("both dispatchers are in the feed", () =>
          [firstId, secondId].every(
            (id) => storage.feedAskedAt(id) !== undefined,
          ),
        );
        const offered = await createDispatch(options)(ISSUE);
        expect(offered.hostId).toBe(firstId);
        await eventually(
          "the Codex worker starts",
          () => orders(second)[0],
          10_000,
        );
        expect(
          query(first, "SELECT work_id,attempt_no,host_id FROM attempt"),
        ).toEqual([[offered.workId, 1, secondId]]);
      },
      SLOW,
    );

    test(
      "an outside limit report survives a dispatcher start and names the skip",
      async () => {
        await using world = await openExecutionHost(suite, "outside-limit");
        both(world, {});
        const reset = Temporal.Instant.fromEpochMilliseconds(
          world.clock.now() + 3_600_000,
        ).toString();
        const ran = Bun.spawnSync([
          process.execPath,
          join(import.meta.dir, "../../packages/dispatcher/src/main.ts"),
          "report-limit",
          "--config",
          world.path("host.json"),
          "--runner",
          "codex",
          "--reset",
          reset,
        ]);
        expectSpawnExit(ran, 0, "report limit");
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        expect(await loop.event("runner-skipped")).toMatchObject({
          runner: "codex",
          reason: "An outside consumer reported the account limit",
          until: reset,
        });
        expect(await loop.event("started")).toMatchObject({ runner: "claude" });
        expect(orders(world)).toHaveLength(0);
      },
      SLOW,
    );

    test(
      "a report received in the launch queue moves a claim without a second launch",
      async () => {
        await using world = await openExecutionHost(suite, "limit-after-claim");
        both(world, {});
        const busy = world.path("ledger-busy");
        writeFileSync(busy, "");
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        await eventually(
          "the launch reached the ledger",
          () => called(world, "perform").length > 0,
        );
        const ran = Bun.spawnSync([
          process.execPath,
          join(import.meta.dir, "../../packages/dispatcher/src/main.ts"),
          "report-limit",
          "--config",
          world.path("host.json"),
          "--runner",
          "codex",
        ]);
        expectSpawnExit(ran, 0, "report limit");
        rmSync(busy);
        expect(await loop.event("started")).toMatchObject({ runner: "claude" });
        expect(called(world, "handed-over")).toHaveLength(1);
        expect(models(world)).toEqual([[workIdOf(21), 1, "claude-sonnet-5-5"]]);
      },
      SLOW,
    );

    test(
      "a report between the launch's admission and its start moves it too",
      async () => {
        await using world = await openExecutionHost(suite, "limit-admitted");
        both(world, {});
        const busy = world.path("hand-over-busy");
        writeFileSync(busy, "");
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        await eventually(
          "the launch was admitted",
          () => called(world, "admitted").length > 0,
        );
        const ran = Bun.spawnSync([
          process.execPath,
          join(import.meta.dir, "../../packages/dispatcher/src/main.ts"),
          "report-limit",
          "--config",
          world.path("host.json"),
          "--runner",
          "codex",
        ]);
        expectSpawnExit(ran, 0, "report limit");
        rmSync(busy);
        expect(await loop.event("started")).toMatchObject({ runner: "claude" });
        expect(called(world, "handed-over")).toHaveLength(1);
        // The withdrawn launch is on record too, and Work shows the real one.
        expect(
          query(
            world,
            "SELECT json_extract(target_body,'$.model') FROM effect WHERE effect_kind='launch' AND consumed_ms IS NOT NULL ORDER BY consumed_ms",
          ),
        ).toEqual([["gpt-6.2-sol"], ["claude-sonnet-5-5"]]);
      },
      SLOW,
    );

    test(
      "holds a 40 percent weekly reserve before claiming and returns at reset",
      async () => {
        await using world = await openExecutionHost(suite, "weekly-reserve");
        const resetsAtMs = world.clock.now() + 8_000;
        world.planCodex({
          limits: {
            state: "ok",
            resetsAtMs: null,
            windows: [{ name: "weekly", usedPercent: 61, resetsAtMs }],
          },
        });
        world.configure(
          {},
          {
            runners: [
              {
                name: "codex",
                kind: "codex",
                model: "gpt-6.2-sol",
                signIn: world.path("codex-home"),
                slots: 1,
                reserve: { weekly: 40 },
              },
            ],
          },
        );
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        expect(await loop.event("runner-skipped")).toMatchObject({
          runner: "codex",
          why: "limit",
          reason: expect.stringContaining("weekly"),
        });
        expect(called(world, "perform")).toEqual([]);
        expect(ends(world)).toEqual({});
        await eventually(
          "weekly window reset",
          () => world.clock.now() >= resetsAtMs,
        );
        world.feed.push("repo.default-branch-moved", world.branchMoved());
        await loop.event("runner-back");
        expect(await loop.event("started")).toMatchObject({ runner: "codex" });
        await eventually("its order", () => orders(world).length === 1);
      },
      SLOW,
    );

    test(
      "a runner at its limit is passed over before the claim, and the Hub hears why",
      async () => {
        await using world = await openExecutionHost(suite, "limit");
        const resetsAtMs = world.clock.now() + 3_600_000;
        both(world, { limits: { state: "rate-limited", resetsAtMs } });
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        expect(await loop.event("runner-skipped")).toMatchObject({
          runner: "codex",
          why: "limit",
          reason: "Said so",
        });
        expect(await loop.event("started")).toMatchObject({
          workId: workIdOf(21),
          runner: "claude",
        });
        expect(orders(world)).toEqual([]);
        expect(models(world)).toEqual([[workIdOf(21), 1, "claude-sonnet-5-5"]]);
        await eventually("the Hub's word of it", () => walls(world).length > 1);
        expect(walls(world)).toEqual([
          [],
          [{ provider: "codex", state: "exhausted", resetsAtMs }],
        ]);
      },
      SLOW,
    );

    test(
      "a limit reached at work spends that attempt, and the next one runs on the other runner",
      async () => {
        await using world = await openExecutionHost(suite, "budget");
        both(world, {
          refusal: { code: "budget-exhausted", retryMs: 3_600_000 },
        });
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        await loop.event("runner-skipped");
        await loop.event("released");
        expect(orders(world)).toMatchObject([
          { attempt: 1, execution: { model: "gpt-6.2-sol", effort: "high" } },
        ]);
        await world.offer({ item: 21, offerId: hex("c"), evaluation: 2 });
        await ready(1);
        expect(models(world)).toEqual([
          [workIdOf(21), 1, "gpt-6.2-sol"],
          [workIdOf(21), 2, "claude-sonnet-5-5"],
        ]);
        expect(orders(world)).toHaveLength(1);
      },
      SLOW,
    );

    test(
      "a host with no runner left says so, and that one is back, while no work is offered",
      async () => {
        await using world = await openExecutionHost(suite, "none-left");
        const signIn = world.path("codex-home");
        world.planCodex({ refusal: { code: "credential-revoked" } });
        world.configure(
          {},
          {
            runners: [
              {
                name: "codex",
                kind: "codex",
                model: "gpt-6.2-sol",
                signIn,
                slots: 1,
              },
            ],
          },
        );
        const newest = () =>
          JSON.parse(
            String(
              query(
                world,
                "SELECT json_extract(details,'$.payload') FROM observation WHERE source='host-status' ORDER BY revision DESC LIMIT 1",
              )[0]?.[0] ?? "{}",
            ),
          );
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        await loop.event("runner-skipped");
        await loop.event("released");
        // The Hub offers such a host nothing more.
        await eventually("no runner and no attempt", () => {
          const { degraded, availableSlots, activeAttempts } = newest();
          return degraded && availableSlots === 0 && activeAttempts === 0;
        });
        expect(newest()).toMatchObject({
          usableSlots: 0,
          limitedBy: "accounts",
        });
        writeFileSync(join(signIn, "auth.json"), '{"renewed":true}');
        world.feed.push("repo.default-branch-moved", world.branchMoved());
        await loop.event("runner-back");
        await eventually("a free runner", () => newest().availableSlots === 1);
        expect(newest()).toMatchObject({ degraded: false, accountWalls: [] });
      },
      SLOW,
    );

    test(
      "a limit that another attempt meets meanwhile moves one that has not started",
      async () => {
        await using world = await openExecutionHost(suite, "meanwhile");
        const refusal = { code: "rate-limited", retryMs: 3_600_000 };
        both(world, { refusal }, 2);
        // The issue's second read is the one for the agent.
        writeFileSync(
          world.path("gh.sh"),
          `while [ "$last" != "\${last%/22}" ] && [ -e '${world.path("waits")}' ] &&
            [ "$(/bin/grep -c /issues/22 '${world.path("gh.log")}')" -gt 1 ]; do /bin/sleep 0.05; done\n`,
        );
        writeFileSync(world.path("waits"), "");
        const loop = world.start();
        await loop.event("following");
        await offer(world, [22]);
        await loop.event("claimed");
        await offer(world, [21]);
        await loop.event("runner-skipped");
        rmSync(world.path("waits"));
        await ready(1);
        expect(orders(world)).toMatchObject([{ workId: workIdOf(21) }]);
        expect(models(world)).toEqual([
          [workIdOf(21), 1, "gpt-6.2-sol"],
          [workIdOf(22), 1, "claude-sonnet-5-5"],
        ]);
      },
      SLOW,
    );

    test.each([
      ["cannot be read", "exit 1"],
      ["is cut off", `echo '{"number":'; exit 0`],
    ])(
      "an offer whose issue %s for a moment is asked for again",
      async (_name, answer) => {
        await using world = await openExecutionHost(suite, "unread");
        both(world, {});
        const fails = world.path("gh.sh");
        writeFileSync(fails, `/bin/rm '${fails}'; ${answer}\n`);
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        await loop.event("not-claimed");
        await eventually("the order", () => orders(world)[0]);
        expect(orders(world)).toMatchObject([{ workId: workIdOf(21) }]);
      },
      SLOW,
    );

    test(
      "the base's routing rules distinguish a simple pickup and an overflow complexity label",
      async () => {
        await using world = await openExecutionHost(suite, "complex-pickup", {
          ".config/jig.yaml":
            "issue_tracker:\n  facets:\n    type: {store: label}\nrouting:\n  complex_flags: [route-complex]\n",
        });
        world.configure(
          {},
          {
            runners: [
              { name: "simple", slots: 1, tiers: ["simple", "standard"] },
              {
                name: "frontier",
                slots: 1,
                stages: ["pickup"],
                tiers: ["complex"],
              },
              { name: "repair", slots: 1, stages: ["repair"] },
            ],
          },
        );
        const loop = world.start();
        await loop.event("following");
        const labels = ["task", "size:s"];
        const overflow = Array.from({ length: 64 }, (_, n) => `a-${n}`);
        await world.offer({ item: 21, offerId: hex("1"), labels });
        await world.offer({
          item: 22,
          offerId: hex("2"),
          labels: [...labels, ...overflow, "route-complex"],
        });
        await eventually(
          "both runner choices",
          () => models(world).length === 2,
        );
        expect(models(world)).toEqual([
          [workIdOf(21), 1, "claude-sonnet-5-5"],
          [workIdOf(22), 1, "claude-sonnet-5-5"],
        ]);
        expect(await loop.event("started")).toMatchObject({
          workId: workIdOf(21),
          runner: "simple",
        });
        await eventually("the complex runner started", async () =>
          (await Bun.file(world.path("events-0.jsonl")).text()).includes(
            "Chose frontier for complex pickup",
          ),
        );
      },
      SLOW,
    );

    test(
      "the Hub hears why nobody takes an offer, until somebody does",
      async () => {
        await using world = await openExecutionHost(suite, "unplaced");
        world.configure(
          {},
          {
            runners: [
              { name: "claude", slots: 2, stageCaps: { pickup: 1 } },
              { name: "repairs", slots: 1, stages: ["repair"] },
            ],
          },
        );
        const unplaced = () =>
          JSON.parse(
            String(
              query(
                world,
                "SELECT json_extract(details,'$.payload.unplacedWork') FROM observation WHERE source='host-status' ORDER BY revision DESC LIMIT 1",
              )[0]?.[0] ?? "[]",
            ),
          );
        const loop = world.start();
        await loop.event("following");
        await offer(world, [21]);
        await loop.event("started");
        await offer(world, [22]);
        const capped = {
          workId: workIdOf(22),
          reason:
            "No runner is available for pickup because claude reached its pickup cap of 1, repairs does not serve pickup.",
        };
        await eventually("the cap", () => unplaced().length === 1);
        expect(unplaced()).toEqual([capped]);
        await world.offer({
          item: 23,
          offerId: hex("3"),
          labels: ["runner:repairs"],
        });
        await eventually("the pin", () => unplaced().length === 2);
        const pinned = {
          workId: workIdOf(23),
          reason: "The issue pins repairs, but repairs does not serve pickup",
        };
        expect(unplaced()).toEqual([capped, pinned]);
        const [agent] = await alive(1);
        process.kill(agent ?? 0, "SIGTERM");
        await eventually("the next pickup", () => models(world).length === 2);
        await eventually("no reason", () => unplaced().length === 1);
        expect(unplaced()).toEqual([pinned]);
      },
      SLOW,
    );

    test(
      "an issue that names a runner waits for that one, and others go on",
      async () => {
        await using world = await openExecutionHost(suite, "named");
        both(world, {});
        const loop = world.start();
        await loop.event("following");
        // More labels than the agent is told of, and this one after them all.
        const others = Array.from({ length: 64 }, (_, n) => `a-${n}`);
        const labels = [...others, "runner:claude"];
        await world.offer({ item: 21, offerId: hex("1"), labels });
        await ready(1);
        await world.offer({ item: 22, offerId: hex("2"), labels });
        await world.offer({ item: 23, offerId: hex("3") });
        await world.offer({
          item: 24,
          offerId: hex("4"),
          labels: ["runner:other"],
        });
        expect(await loop.event("not-claimed")).toMatchObject({
          workId: workIdOf(24),
          reason: "This host has no runner named other",
        });
        await eventually("the issue without a name", () => orders(world)[0]);
        expect(orders(world)).toMatchObject([{ workId: workIdOf(23) }]);
        expect(Object.keys(ends(world))).not.toContain(workIdOf(22));
        for (const pid of isolatedAgents(suite)) process.kill(pid, "SIGTERM");
        await ready(2);
        expect(models(world)).toContainEqual([
          workIdOf(22),
          1,
          "claude-sonnet-5-5",
        ]);
      },
      SLOW,
    );
  });
});
