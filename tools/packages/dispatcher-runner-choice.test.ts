// Several attempts at once on a host with two kinds of agent: which runner
// takes an offer, and what a limit, a budget or a runner the issue names does
// to that choice.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  pickupPlan,
  query,
  severalAttempts,
  type World,
} from "./dispatcher-attempts-fixture.ts";
import { eventually, openExecutionHost } from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { isolatedAgents, planAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { hex, workIdOf } from "./hub-offer-fixture.ts";

const SLOW = 90_000;
const STAYS = { ...pickupPlan("jig/item"), stays: "until signalled" };

const noIsolation = skipsIsolation("dispatcher runner choice");

describe.skipIf(noIsolation)("several attempts at once", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
  }, SLOW);
  afterAll(() => suite?.stop());
  beforeEach(() => planAgent(suite, STAYS));

  const { offer, alive, ready, ends, called } = severalAttempts(() => suite);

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
        await eventually(
          "the Hub's word of it",
          () => walls(world).at(-1)?.length === 1,
        );
        // Why the account has no reading may be told on its own, with the same walls.
        const told = walls(world).map((wall) => JSON.stringify(wall));
        expect([...new Set(told)].map((wall) => JSON.parse(wall))).toEqual([
          [],
          [{ provider: "codex", state: "exhausted", resetsAtMs }],
        ]);
      },
      SLOW,
    );

    test(
      "a budget refusal keeps the pickup's try and the next launch uses the other runner",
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
        expect(query(world, "SELECT remaining FROM work_order")).toEqual([[3]]);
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
            "No agent is available for pickup because claude reached its pickup cap of 1, repairs does not serve pickup.",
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
