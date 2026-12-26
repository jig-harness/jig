// Scope: a follow-up keeps its finished result and its last try when something
// could not be read or a process stopped, through the installed programs and on
// both stores of the Hub: a spent request budget, evidence that did change, and
// a host and a Hub that die on the way.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isSkipped,
  type Merges,
  planFollowup,
  pullId,
  reviewThreads,
  spendBudget,
  SLOW,
  withMerges,
} from "./after-merge-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  agentLog,
  planAgent,
  signalIsolatedAgent,
  USAGE_LINE,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { readHub } from "./hub-sources-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

type Walk = Parameters<typeof withMerges>[1];
/** How each follow-up of a pull request ended, from the Hub's own store. */
type Ends = (pull: number) => Promise<unknown[]>;
type Kept = (
  world: Merges,
  serve: Parameters<Walk>[1],
  ends: Ends,
) => Promise<void>;

const FIRST = "SELECT terminal FROM attempt WHERE work_id=";
const LAST = " ORDER BY attempt_no";

const stores = {
  SQLite: (run: Kept) =>
    withMerges(
      suite,
      (world, serve, databasePath) =>
        run(world, serve, async (pull) =>
          readHub(databasePath, (db) =>
            db.query(`${FIRST}?${LAST}`).values(pullId(pull)),
          ).flat(),
        ),
      "main",
      {},
    ),
  PostgreSQL: async (run: Kept) => {
    await using database = await disposableDatabase(
      process.env.JIG_HUB_POSTGRES_TEST_URL ?? "",
      "storage",
      ["hub_store"],
      "C",
    );
    const { owner } = database;
    await owner.unsafe(
      `ALTER DATABASE ${database.url.pathname.slice(1)} OWNER TO hub_store`,
    );
    await withMerges(
      suite,
      (world, serve) =>
        run(world, serve, async (pull) =>
          (await owner.unsafe(`${FIRST}$1${LAST}`, [pullId(pull)])).map(
            ({ terminal }: { terminal: unknown }) => terminal,
          ),
        ),
      "main",
      {},
      (directory) => {
        const own = join(directory, "hub-store");
        mkdirSync(own, { mode: 0o700 });
        const databaseUrlFile = join(own, "database");
        writeFileSync(databaseUrlFile, database.login("hub_store").href, {
          mode: 0o600,
        });
        return {
          databasePath: undefined,
          databaseUrlFile,
          statePath: join(own, "state"),
        };
      },
    );
  },
};
const engines = ["SQLite", "PostgreSQL"] as const;

const now = () => Temporal.Now.instant().epochMilliseconds;

/** The next agent stays, and then leaves nothing. */
const planFailure = () =>
  planAgent(suite, {
    exitCode: 1,
    stdout: USAGE_LINE,
    stays: "until signalled",
  });

/** The next agent stays, and then leaves a comment and the end of `issue`. */
const planSuccess = (mergeSha: string, issue: number) =>
  planFollowup(suite, mergeSha, issue, { stays: true, files: [] });

/** The agent that was planned last runs. A restart of its host comes first, or
 * the end of a spent budget. */
const nextAgent = () =>
  eventually(
    "the next agent",
    () => agentLog(suite).some(({ event }) => event === "staying"),
    90_000,
  );

/** A merged pull request whose follow-up has its agent, which stays. */
async function underWay(world: Merges, issue: number, isFailing = false) {
  const pull = await world.publish(issue);
  const mergeSha = world.tracker.merge(pull, "squash");
  if (isFailing) planFailure();
  else planSuccess(mergeSha, issue);
  await world.told(pull, "was merged as");
  await nextAgent();
  return { pull, mergeSha };
}

const landed = (issue: number) => ({
  state: "closed" as const,
  comments: [`Merged for #${issue}.`],
});

test.skipIf(isSkipped).each(engines)(
  "a result whose evidence cannot be read waits for the request budget and lands once, also when the Hub dies meanwhile (%s)",
  async (engine) => {
    await stores[engine](async (world, serve, ends) => {
      const { tracker } = world;
      let pull = 0;
      let resetAtMs = Infinity;
      let writtenAtMs = 0;
      tracker.afterComment = () => {
        writtenAtMs = now();
      };
      await serve(
        async () => {
          ({ pull } = await underWay(world, 12));
          const budget = spendBudget(world, 30);
          ({ resetAtMs } = budget);
          signalIsolatedAgent(suite);
          await eventually(
            "the Hub asks GitHub in vain",
            () => budget.refusals() > 0,
          );
          // The host learns of it, and the Hub dies with that.
          await Bun.sleep(2_000);
        },
        { crash: true },
      );
      await serve(async () => {
        expect(await ends(pull)).toEqual([null]);
        expect(tracker.writes).toBe(0);
        await eventually(
          "the end of the follow-up",
          async () => (await ends(pull))[0] !== null,
          120_000,
        );
        await world.event("released", pullId(pull));
        expect(await ends(pull)).toEqual(["completed"]);
        expect(writtenAtMs).toBeGreaterThanOrEqual(resetAtMs);
        expect(tracker.issue(12)).toEqual(landed(12));
        expect(tracker.writes).toBe(2);
        await world.says(12, "Its follow-up is done");
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped).each(engines)(
  "a result whose evidence changed while it could not be read is refused, and the next follow-up sees the change (%s)",
  async (engine) => {
    await stores[engine](async (world, serve, ends) => {
      const { tracker } = world;
      await serve(async () => {
        const { pull, mergeSha } = await underWay(world, 12);
        const budget = spendBudget(world, 20);
        tracker.followupThreads = reviewThreads();
        planSuccess(mergeSha, 12);
        signalIsolatedAgent(suite);
        await nextAgent();
        expect(now()).toBeGreaterThanOrEqual(budget.resetAtMs);
        expect(budget.refusals()).toBeGreaterThan(0);
        expect(await ends(pull)).toEqual(["failed", null]);
        expect(tracker.writes).toBe(0);
        expect(world.snapshots().join()).toContain("Consider a second example");
        signalIsolatedAgent(suite);
        await world.event("released", pullId(pull), 2);
        expect(await ends(pull)).toEqual(["failed", "completed"]);
        expect(tracker.issue(12)).toEqual(landed(12));
        expect(tracker.writes).toBe(2);
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped).each(engines)(
  "a follow-up whose host is killed on the last try gets it once more, and not for ever (%s)",
  async (engine) => {
    await stores[engine](async (world, serve, ends) => {
      const { tracker } = world;
      /** Two tries fail, and the last one has its agent. */
      const onLastTry = async (issue: number) => {
        const { pull, mergeSha } = await underWay(world, issue, true);
        planFailure();
        signalIsolatedAgent(suite);
        await nextAgent();
        planSuccess(mergeSha, issue);
        signalIsolatedAgent(suite);
        await nextAgent();
        expect(await ends(pull)).toEqual(["failed", "failed", null]);
        return { pull, mergeSha };
      };
      /** The host dies, and `issue` gets an agent for another try, if any. */
      const kill = (mergeSha: string, issue: number) => {
        planSuccess(mergeSha, issue);
        process.kill(world.mainPid(), "SIGKILL");
      };
      const cut = "released:host-shutdown";
      let last = { pull: 0, mergeSha: "" };
      await serve(
        async () => {
          last = await onLastTry(12);
        },
        { crash: true },
      );
      // The Hub is down when the host dies.
      kill(last.mergeSha, 12);
      await serve(async () => {
        await nextAgent();
        expect(await ends(last.pull)).toEqual(["failed", "failed", cut, null]);
        signalIsolatedAgent(suite);
        await world.event("released", pullId(last.pull), 4);
        expect(await ends(last.pull)).toEqual([
          "failed",
          "failed",
          cut,
          "completed",
        ]);
        expect(tracker.issue(12)).toEqual(landed(12));
        expect(tracker.writes).toBe(2);

        const next = await onLastTry(13);
        kill(next.mergeSha, 13);
        await nextAgent();
        kill(next.mergeSha, 13);
        await world.event("released", pullId(next.pull), 4);
        await world.says(13, "Its follow-up failed too often");
        expect(await ends(next.pull)).toEqual(["failed", "failed", cut, cut]);
        expect(tracker.issue(13)).toEqual({ state: "open", comments: [] });
        expect(tracker.writes).toBe(2);
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a stop of the host before the launch, and a budget that comes back after the run's own deadline, cost no try",
  async () => {
    await stores.SQLite(async (world, serve, ends) => {
      const { tracker } = world;
      await serve(async () => {
        const pull = await world.publish(12);
        planSuccess(tracker.merge(pull, "squash"), 12);
        world.killAt([{ path: "/v1/effect/reserve", has: '"launch"' }]);
        await world.told(pull, "was merged as");
        await nextAgent();
        expect(world.cutsLeft()).toEqual([]);
        expect(await ends(pull)).toEqual(["released:host-shutdown", null]);
        spendBudget(world, 3_000);
        signalIsolatedAgent(suite);
        await world.event("released", pullId(pull), 2);
        expect(await ends(pull)).toEqual([
          "released:host-shutdown",
          "released:tracker-rate-limited",
        ]);
        await world.says(12, "Its follow-up waits for the tracker's request");
        expect(tracker.writes).toBe(0);
      });
    });
  },
  SLOW,
);
