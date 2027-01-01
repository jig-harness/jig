// What ends the dispatcher, its Hub, its unit or its agent while an attempt
// runs: the attempt was started once, nothing of it stays behind, and its lease
// is given back or taken over.
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import type { HubHandler } from "../../packages/hub/src/server/types.ts";
import {
  launchesOf,
  pickupPlan,
  query,
  terminalOf,
  type World,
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

  /** A Hub that is back from an outage, but not yet for what `isAway` names. */
  const returningHub = (isAway: (kind: string) => boolean) => {
    const releases: unknown[] = [];
    const watched =
      (kind: string, handle: HubHandler): HubHandler =>
      async (request) => {
        if (isAway(kind)) throw new RequestRefusal("recovery-paused", 10);
        const answer = await handle(request);
        if (kind === "lease.release") releases.push(answer.message);
        return answer;
      };
    return { releases, watched };
  };

  /** End the agent while the Hub is stopped, and start the Hub again once the
   * proposal is saved: the exit's first report has failed by then. */
  const exitInOutage = async (
    world: World,
    loop: ReturnType<World["start"]>,
    onceSaved: () => unknown,
  ) => {
    await loop.event("following");
    await world.offer();
    await agentEvent(suite, "staying");
    await eventually(
      "the reported start",
      () => launchesOf(world)[0]?.[1] === "running",
    );
    await world.hub.restart(0, "reconcile", async () => {
      signalIsolatedAgent(suite);
      await eventually("the saved proposal", () =>
        world.calls().find(({ call }) => call === "finish"),
      );
      await onceSaved();
    });
    expect(world.calls().filter(({ call }) => call === "exited")).toMatchObject(
      [{ attempt: 1, reported: false }],
    );
  };

  /** One agent ran, and its one proposal is there. */
  const expectOneProposal = (world: World) => {
    expect(
      agentLog(suite).filter(({ event }) => event === "started"),
    ).toHaveLength(1);
    expect(world.calls().filter(({ call }) => call === "finish")).toMatchObject(
      [{ answer: { kind: "proposed" } }],
    );
  };

  /** Stop the dispatcher, which locks its journal while it runs, and read what
   * the host itself holds of each launch's end. */
  const exitsOnHost = async (
    world: World,
    loop: ReturnType<World["start"]>,
  ) => {
    loop.child.kill("SIGTERM");
    await loop.ended(0);
    using db = new Database(world.path("host", "effects.sqlite"), {
      readonly: true,
    });
    return db
      .query(
        "SELECT attempt,step,json_extract(proof,'$.kind'),reported FROM effect_try",
      )
      .values();
  };

  const heldTargets = (world: World) =>
    query(world, "SELECT resource_kind FROM exclusive_target").flat();

  test(
    "a Hub outage at worker exit keeps the proposal and settles the launch",
    async () => {
      // The Hub is back only after the release's first try. Each try reports the
      // exit first, so a release that comes before any report since the outage
      // is that first try. Otherwise the stopped Hub has missed it already.
      let isFirstTry = false;
      const { releases, watched } = returningHub((kind) => {
        if (!["effect.reconcile", "lease.release"].includes(kind)) return false;
        const isMissed = isFirstTry && kind === "lease.release";
        isFirstTry = false;
        return isMissed;
      });
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(
        suite,
        "outage",
        {},
        undefined,
        { watched },
      );
      const loop = world.start();
      await exitInOutage(world, loop, async () => {
        isFirstTry = true;
        // The report of the release's first try fails in the outage too.
        await eventually("the release's first try", () =>
          world
            .calls()
            .map(({ call }) => call)
            .join()
            .includes("finish,recover"),
        );
      });
      await loop.event("released");
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(releases).toMatchObject([
        { payload: { exclusivityStillHeld: false } },
      ]);
      expect(heldTargets(world)).toEqual([]);
      await eventually("the free place", () => world.slots().length === 0);
      expect(await exitsOnHost(world, loop)).toEqual([
        [1, "applied", "launch-exited", 1],
      ]);
      expectOneProposal(world);
    },
    SLOW,
  );

  test(
    "a Hub that returns between the exit's report and the release frees the place, and the next recovery settles the launch",
    async () => {
      let takesReports = true;
      const { releases, watched } = returningHub(
        (kind) => kind === "effect.reconcile" && !takesReports,
      );
      planAgent(suite, STAYS);
      await using world = await openExecutionHost(
        suite,
        "outage-between",
        {},
        undefined,
        { watched },
      );
      const loop = world.start();
      await exitInOutage(world, loop, () => {
        takesReports = false;
      });
      await loop.event("released");
      await eventually("the free place", () => world.slots().length === 0);
      // The Hub took the release without the exit, so it still holds the work.
      expect(releases).toMatchObject([
        { payload: { exclusivityStillHeld: true } },
      ]);
      expect(launchesOf(world)).toEqual([[1, "running"]]);
      expect(heldTargets(world)).not.toEqual([]);
      expectOneProposal(world);
      expect(await exitsOnHost(world, loop)).toEqual([
        [1, "applied", "launch-exited", 0],
      ]);
      // A dispatcher recovers before it follows the feed.
      takesReports = true;
      const next = world.start();
      await next.event("following");
      expect(launchesOf(world)).toEqual([[1, "settled"]]);
      expect(heldTargets(world)).toEqual([]);
      expect(releases).toHaveLength(1);
      expect(world.slots()).toEqual([]);
      expect(await exitsOnHost(world, next)).toEqual([
        [1, "applied", "launch-exited", 1],
      ]);
      expectOneProposal(world);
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

  /** Prepare one attempt of a real dispatcher that starts with `rate`, after a
   * reload with each of `reloads`, which it refuses. Its Git notes the group it
   * runs in, and a checkout writes 20 MiB more to a disk: the kernel counts no
   * write to memory, where this suite may keep its files. */
  const checkedOut = async (
    name: string,
    rate: number | undefined,
    reloads: readonly (number | undefined)[],
  ) => {
    planAgent(suite, PICKUP);
    await using world = await openExecutionHost(suite, name);
    const disk = mkdtempSync(join(homedir(), ".jig-write-pace-test-"));
    try {
      const git = world.path("noted-git");
      const calls = world.path("git-calls");
      writeFileSync(
        git,
        `#!/bin/sh
began=$(/bin/date +%s%N)
case " $* " in *" worktree add "*)
  i=0; while [ $i -lt 20 ]; do /bin/head -c 1048576 /dev/zero; i=$((i+1)); /bin/sleep 0.01; done > '${disk}/filled';;
esac
echo "$(( ($(/bin/date +%s%N) - began) / 1000000 )) $(/bin/cat /proc/self/cgroup) $*" >> '${calls}'
exec '${suite.git}' "$@"
`,
        { mode: 0o700 },
      );
      const configure = (preparationMiBPerSecond: number | undefined) =>
        world.configure({}, undefined, {
          git,
          ...(preparationMiBPerSecond === undefined
            ? {}
            : { preparationMiBPerSecond }),
        });
      configure(rate);
      const unit = world.startUnit();
      await unit.event("following");
      const refusals = () =>
        unit.journal().split('"runner-settings-refused"').length - 1;
      for (const [index, next] of reloads.entries()) {
        configure(next);
        expect(unit.reload()).toBe(true);
        await eventually("the refusal of the reload", () => refusals() > index);
      }
      await world.offer();
      await unit.event("released");
      expect(terminalOf(world)).toEqual(["released:completed"]);
      const noted = readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const [ms, group, ...args] = line.split(" ");
          return { ms: Number(ms), group, args: args.join(" ") };
        });
      const checkouts = noted.filter(({ args }) =>
        args.includes("worktree add "),
      );
      expect(checkouts).toHaveLength(1);
      return { checkout: checkouts[0], journal: unit.journal() };
    } finally {
      rmSync(disk, { recursive: true, force: true });
    }
  };

  test.skipIf(!hasUserManager)(
    "a host holds a checkout to the rate its file named at the start",
    async () => {
      const { checkout } = await checkedOut("paced", 10, [60, undefined]);
      expect(checkout?.group).toEndWith("/prepare-1");
      // Two seconds at the rate of 10, and a third of one at 60.
      expect(checkout?.ms).toBeGreaterThan(1_000);
    },
    SLOW,
  );

  test.skipIf(!hasUserManager)(
    "a host whose file names no rate prepares in the dispatcher's own group",
    async () => {
      const { checkout, journal } = await checkedOut(
        "unpaced",
        undefined,
        [10],
      );
      expect(checkout?.group).toEndWith("/dispatcher");
      expect(journal).not.toContain("preparation-pace");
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
