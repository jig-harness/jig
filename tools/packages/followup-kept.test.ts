// Scope: a follow-up keeps its finished result and its last try when something
// could not be read or a process stopped, through the installed programs and on
// both stores of the Hub, while keeping release 44's last look unchanged.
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
  isolatedAgents,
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
  SQLite: (run: Kept, slots?: number, moveClock = false) =>
    withMerges(
      suite,
      (world, serve, databasePath) =>
        run(world, serve, async (pull) =>
          readHub(databasePath, (db) =>
            db.query(`${FIRST}?${LAST}`).values(pullId(pull)),
          ).flat(),
        ),
      "main",
      { approval: false },
      undefined,
      slots,
      moveClock,
    ),
  PostgreSQL: async (run: Kept, slots?: number, moveClock = false) => {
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
      { approval: false },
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
      slots,
      moveClock,
    );
  },
};
const engines = ["SQLite", "PostgreSQL"] as const;
type Engine = (typeof engines)[number];

type ServeCommand =
  | {
      readonly kind: "run";
      readonly walk: (world: Merges, ends: Ends) => Promise<void>;
      readonly done: PromiseWithResolvers<void>;
    }
  | {
      readonly kind: "crash";
      readonly before: (world: Merges, ends: Ends) => Promise<void>;
      readonly between: (world: Merges) => void;
      readonly after: (world: Merges, ends: Ends) => Promise<void>;
      readonly done: PromiseWithResolvers<void>;
    }
  | { readonly kind: "stop"; readonly done: PromiseWithResolvers<void> };

interface SharedEngine {
  run(walk: (world: Merges, ends: Ends) => Promise<void>): Promise<void>;
  crashAndRestart(
    before: (world: Merges, ends: Ends) => Promise<void>,
    between: (world: Merges) => void,
    after: (world: Merges, ends: Ends) => Promise<void>,
  ): Promise<void>;
  stop(): Promise<void>;
}

const sharedEngines = new Map<Engine, SharedEngine>();

/** One installed Hub, enrolled host and store per engine, shared across cases.
 * Non-crash cases reuse the running Hub; crash cases stop and restart it. */
function sharedEngine(engine: Engine): SharedEngine {
  const existing = sharedEngines.get(engine);
  if (existing) return existing;
  const queued: ServeCommand[] = [];
  let waiter: ((cmd: ServeCommand) => void) | undefined;
  let startupError: unknown;
  const push = (cmd: ServeCommand) => {
    if (startupError !== undefined) {
      cmd.done.reject(startupError);
      return;
    }
    if (waiter) {
      const wake = waiter;
      waiter = undefined;
      wake(cmd);
    } else {
      queued.push(cmd);
    }
  };
  const take = (): Promise<ServeCommand> => {
    const next = queued.shift();
    if (next) return Promise.resolve(next);
    return new Promise((resolve) => {
      waiter = resolve;
    });
  };
  const lifecycle = stores[engine](
    async (world, serve, ends) => {
      let pending: ServeCommand | undefined;
      const next = () => {
        if (pending) {
          const cmd = pending;
          pending = undefined;
          return Promise.resolve(cmd);
        }
        return take();
      };
      const serveRuns = async (
        first?: () => Promise<void>,
        firstDone?: PromiseWithResolvers<void>,
      ) => {
        await serve(async () => {
          if (first && firstDone) {
            try {
              await first();
              firstDone.resolve();
            } catch (error) {
              firstDone.reject(error);
            }
          }
          for (;;) {
            const cmd = await next();
            if (cmd.kind !== "run") {
              pending = cmd;
              return;
            }
            try {
              await cmd.walk(world, ends);
              cmd.done.resolve();
            } catch (error) {
              cmd.done.reject(error);
            }
          }
        });
      };
      for (;;) {
        const cmd = await next();
        if (cmd.kind === "stop") {
          cmd.done.resolve();
          return;
        }
        if (cmd.kind === "run") {
          await serveRuns(() => cmd.walk(world, ends), cmd.done);
          continue;
        }
        let crashed = false;
        try {
          await serve(
            async () => {
              await cmd.before(world, ends);
            },
            { crash: true },
          );
          crashed = true;
        } catch (error) {
          cmd.done.reject(error);
        }
        if (!crashed) continue;
        try {
          cmd.between(world);
        } catch (error) {
          cmd.done.reject(error);
          continue;
        }
        await serveRuns(() => cmd.after(world, ends), cmd.done);
      }
    },
    2,
    true,
  ).catch((error: unknown) => {
    startupError = error;
    for (const cmd of queued.splice(0)) cmd.done.reject(error);
    throw error;
  });

  const resetOnError = async (promise: Promise<void>) => {
    try {
      await promise;
    } catch (error) {
      if (sharedEngines.get(engine) === handle) sharedEngines.delete(engine);
      await handle.stop();
      throw error;
    }
  };
  const handle: SharedEngine = {
    run(walk) {
      const done = Promise.withResolvers<void>();
      push({ kind: "run", walk, done });
      return resetOnError(done.promise);
    },
    crashAndRestart(before, between, after) {
      const done = Promise.withResolvers<void>();
      push({ kind: "crash", before, between, after, done });
      return resetOnError(done.promise);
    },
    async stop() {
      const done = Promise.withResolvers<void>();
      push({ kind: "stop", done });
      await done.promise.catch(() => undefined);
      await lifecycle.catch(() => undefined);
    },
  };
  sharedEngines.set(engine, handle);
  return handle;
}

afterAll(async () => {
  for (const handle of sharedEngines.values()) await handle.stop();
  sharedEngines.clear();
  suite?.stop();
}, SLOW);

let nextIssue = 12;
const freshIssue = () => nextIssue++;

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
  // Skip the Hub's 10 s webhook collapse window after opening the pull.
  await world.advance(10_000);
  await world.told(pull, "was merged as");
  await nextAgent();
  return { pull, mergeSha };
}

const landed = (issue: number) => ({
  state: "closed" as const,
  comments: [`Merged for #${issue}.`],
});

/** Snapshots written for `issue`, isolating assertions on a shared host. */
const snapshotsFor = (world: Merges, issue: number) =>
  world
    .snapshots()
    .filter((text) => text.includes(`"itemId":"${issue}"`))
    .join();

/** How many times a running harness logged that its finished result waits. */
const resultWaits = (world: Merges) =>
  (world.output().match(/; the result waits/g) ?? []).length;

/** Move the shared clock past twelve seconds of Hub silence so two looks end
 * unread at the 4 s per-call timeout before the Hub answers again. */
async function waitSilentHubTwelveSeconds(
  world: Merges,
  attempts: () => number,
) {
  const before = resultWaits(world);
  await eventually("the last look", () => attempts() > 0);
  await world.advance(4_500);
  await eventually("first look waits", () => resultWaits(world) >= before + 1);
  await world.advance(5_500);
  await eventually(
    "a second look while the Hub is silent",
    () => attempts() >= 2,
    10_000,
  );
  await world.advance(4_500);
  await eventually("second look waits", () => resultWaits(world) >= before + 2);
}

/** How many agents the host started for a pull request. */
const agentsFor = (world: Merges, pull: number) =>
  world
    .events()
    .filter(
      ({ event, workId }) => event === "started" && workId === pullId(pull),
    ).length;

test.skipIf(isSkipped).each(engines)(
  "a result whose evidence cannot be read waits for the request budget and lands once, also when the Hub dies meanwhile (%s)",
  async (engine) => {
    const issue = freshIssue();
    let pull = 0;
    let resetAtMs = Infinity;
    let writtenAtMs = 0;
    let writesBefore = 0;
    await sharedEngine(engine).crashAndRestart(
      async (world) => {
        const { tracker } = world;
        writesBefore = tracker.writes;
        const waitsBefore = resultWaits(world);
        tracker.afterComment = () => {
          writtenAtMs = world.now();
        };
        ({ pull } = await underWay(world, issue));
        const budget = spendBudget(world, 30);
        ({ resetAtMs } = budget);
        signalIsolatedAgent(suite);
        await eventually(
          "the Hub asks GitHub in vain",
          () => budget.refusals() > 0,
        );
        // The host learns of it, and the Hub dies with that.
        await eventually(
          "the result waits",
          () => resultWaits(world) > waitsBefore,
        );
      },
      () => undefined,
      async (world, ends) => {
        const { tracker } = world;
        try {
          expect(await ends(pull)).toEqual([null]);
          expect(tracker.writes - writesBefore).toBe(0);
          await world.advance(31_000);
          await eventually(
            "the end of the follow-up",
            async () => (await ends(pull))[0] !== null,
            120_000,
          );
          await world.event("released", pullId(pull));
          expect(await ends(pull)).toEqual(["completed"]);
          expect(writtenAtMs).toBeGreaterThanOrEqual(resetAtMs);
          expect(tracker.issue(issue)).toEqual(landed(issue));
          expect(tracker.writes - writesBefore).toBe(2);
          await world.says(issue, "Its follow-up is done");
        } finally {
          tracker.afterComment = () => undefined;
          delete world.apis.state.app;
        }
      },
    );
  },
  SLOW,
);

test.skipIf(isSkipped).each(engines)(
  "a result lands once when gh takes one second a call, and when the Hub is silent for twelve seconds (%s)",
  async (engine) => {
    await sharedEngine(engine).run(async (world, ends) => {
      const writesBefore = world.tracker.writes;
      const slowIssue = freshIssue();
      const silentIssue = freshIssue();
      // 1) Four serial gh calls at 1 s each with a fast Hub land once (as release 44).
      {
        const { pull } = await underWay(world, slowIssue);
        {
          using _gh = world.slowGh(1);
          signalIsolatedAgent(suite);
          await world.event("released", pullId(pull));
        }
        expect(await ends(pull)).toEqual(["completed"]);
        expect(agentsFor(world, pull)).toBe(1);
        expect(world.tracker.issue(slowIssue)).toEqual(landed(slowIssue));
      }
      // 2) Hub silent for 12 s: looks time out as unread, then land once when Hub answers.
      {
        const { pull } = await underWay(world, silentIssue);
        {
          using held = world.holdHubReads();
          signalIsolatedAgent(suite);
          await waitSilentHubTwelveSeconds(world, held.attempts);
        }
        await world.advance(5_500);
        await world.event("released", pullId(pull));
        expect(await ends(pull)).toEqual(["completed"]);
        expect(agentsFor(world, pull)).toBe(1);
        expect(world.tracker.issue(silentIssue)).toEqual(landed(silentIssue));
      }
      expect(world.tracker.writes - writesBefore).toBe(4);
    });
  },
  SLOW,
);

test.skipIf(isSkipped).each(engines)(
  "two results that wait on one host at the same time land once each (%s)",
  async (engine) => {
    await sharedEngine(engine).run(async (world, ends) => {
      const writesBefore = world.tracker.writes;
      const issue1 = freshIssue();
      const issue2 = freshIssue();
      try {
        const first = await underWay(world, issue1);
        const second = await underWay(world, issue2);
        const pulls = [first.pull, second.pull];
        const agents = isolatedAgents(suite);
        expect(agents).toHaveLength(2);
        const waitsBefore = resultWaits(world);
        const budget = spendBudget(world, 30);
        for (const pid of agents) process.kill(pid, "SIGTERM");
        await eventually(
          "both agents are done, and the Hub asks GitHub in vain",
          () =>
            budget.refusals() > 0 &&
            !isolatedAgents(suite).length &&
            resultWaits(world) >= waitsBefore + 2,
        );
        // Each asks for its evidence. After one refusal the Hub asks no more.
        await world.advance(5_000);
        await Bun.sleep(300);
        expect(await Promise.all(pulls.map(ends))).toEqual([[null], [null]]);
        expect(world.tracker.writes - writesBefore).toBe(0);
        await world.advance(26_000);
        for (const pull of pulls) await world.event("released", pullId(pull));
        expect(world.now()).toBeGreaterThanOrEqual(budget.resetAtMs);
        expect(await Promise.all(pulls.map(ends))).toEqual([
          ["completed"],
          ["completed"],
        ]);
        expect(pulls.map((pull) => agentsFor(world, pull))).toEqual([1, 1]);
        for (const issue of [issue1, issue2])
          expect(world.tracker.issue(issue)).toEqual(landed(issue));
        expect(world.tracker.writes - writesBefore).toBe(4);
      } finally {
        delete world.apis.state.app;
      }
    });
  },
  SLOW,
);

test.skipIf(isSkipped).each(engines)(
  "a result whose evidence changed while unread, during the look, or while the Hub is silent is refused (%s)",
  async (engine) => {
    await sharedEngine(engine).run(async (world, ends) => {
      const { tracker } = world;
      // 1) Review thread changed while budget was spent.
      const unreadIssue = freshIssue();
      const writes1 = tracker.writes;
      try {
        const { pull, mergeSha } = await underWay(world, unreadIssue);
        const budget = spendBudget(world, 20);
        tracker.followupThreads = reviewThreads();
        planSuccess(mergeSha, unreadIssue);
        signalIsolatedAgent(suite);
        const waitsBefore = resultWaits(world);
        await eventually(
          "the Hub asks GitHub in vain",
          () => budget.refusals() > 0 && resultWaits(world) > waitsBefore,
        );
        await world.advance(21_000);
        await nextAgent();
        expect(world.now()).toBeGreaterThanOrEqual(budget.resetAtMs);
        expect(budget.refusals()).toBeGreaterThan(0);
        expect(await ends(pull)).toEqual(["failed", null]);
        expect(tracker.writes - writes1).toBe(0);
        expect(snapshotsFor(world, unreadIssue)).toContain(
          "Consider a second example",
        );
        signalIsolatedAgent(suite);
        await world.event("released", pullId(pull), 2);
        expect(await ends(pull)).toEqual(["failed", "completed"]);
        expect(tracker.issue(unreadIssue)).toEqual(landed(unreadIssue));
        expect(tracker.writes - writes1).toBe(2);
      } finally {
        tracker.followupThreads = undefined;
        delete world.apis.state.app;
      }

      // 2) Review thread edited during the look after the PR read (refused as release 44).
      const duringIssue = freshIssue();
      const writes2 = tracker.writes;
      try {
        const { pull, mergeSha } = await underWay(world, duringIssue);
        planSuccess(mergeSha, duringIssue);
        let edited = false;
        tracker.afterPullRead = () => {
          if (edited) return;
          edited = true;
          tracker.followupThreads = reviewThreads();
        };
        {
          using _gh = world.slowGh(0.4);
          signalIsolatedAgent(suite);
          await nextAgent();
        }
        expect(edited).toBe(true);
        expect(await ends(pull)).toEqual(["failed", null]);
        expect(tracker.writes - writes2).toBe(0);
        expect(snapshotsFor(world, duringIssue)).toContain(
          "Consider a second example",
        );
        signalIsolatedAgent(suite);
        await world.event("released", pullId(pull), 2);
        expect(await ends(pull)).toEqual(["failed", "completed"]);
        expect(tracker.issue(duringIssue)).toEqual(landed(duringIssue));
        expect(tracker.writes - writes2).toBe(2);
      } finally {
        tracker.afterPullRead = undefined;
        tracker.followupThreads = undefined;
      }

      // 3) Hold added while Hub is silent for 12 s: refused with zero writes.
      const heldIssue = freshIssue();
      const writes3 = tracker.writes;
      {
        const { pull } = await underWay(world, heldIssue);
        {
          using held = world.holdHubReads();
          signalIsolatedAgent(suite);
          await eventually("the last look", () => held.attempts() > 0);
          world.editIssue(heldIssue, { labels: [{ name: "jig:hold" }] });
          await waitSilentHubTwelveSeconds(world, held.attempts);
        }
        await world.advance(5_500);
        await world.event("released", pullId(pull), 2);
        expect(await ends(pull)).toEqual([
          "failed",
          "released:source-ineligible",
        ]);
        expect(agentsFor(world, pull)).toBe(1);
        expect(tracker.writes - writes3).toBe(0);
      }

      // 4) A complete thread reply naming another merge SHA leaves the threads
      // out, as on release 44. The worker then sees changed evidence, so nothing
      // waits and nothing is written, even when the forge returns the original
      // merge on the next read.
      const otherMergeIssue = freshIssue();
      const writes4 = tracker.writes;
      const normalThreads = world.apis.answers.JigFollowupThreads;
      if (!normalThreads) throw new Error("missing JigFollowupThreads answer");
      try {
        const { pull, mergeSha } = await underWay(world, otherMergeIssue);
        const otherSha = mergeSha.startsWith("f")
          ? "e".repeat(40)
          : "f".repeat(40);
        let mismatchedOnce = false;
        world.apis.answers.JigFollowupThreads = (state, variables) => {
          const reply = normalThreads(state, variables) as {
            data?: {
              repository?: {
                pullRequest?: {
                  number?: number;
                  mergeCommit?: { oid: string };
                };
              };
            };
          };
          const shown = reply.data?.repository?.pullRequest;
          if (shown?.number === pull && !mismatchedOnce) {
            mismatchedOnce = true;
            return {
              ...reply,
              data: {
                ...reply.data,
                repository: {
                  ...reply.data?.repository,
                  pullRequest: {
                    ...shown,
                    mergeCommit: { oid: otherSha },
                  },
                },
              },
            };
          }
          return reply;
        };
        planSuccess(mergeSha, otherMergeIssue);
        const waitsBefore = resultWaits(world);
        signalIsolatedAgent(suite);
        await eventually(
          "the other-merge last look settles or waits",
          async () => {
            if (resultWaits(world) > waitsBefore) return true;
            const [first] = await ends(pull);
            return first !== null;
          },
        );
        expect(mismatchedOnce).toBe(true);
        expect(resultWaits(world)).toBe(waitsBefore);
        expect((await ends(pull))[0]).toBe("failed");
        expect(tracker.writes - writes4).toBe(0);
        const failed = await world.event("finished", pullId(pull), 1);
        expect(failed).toMatchObject({
          state: "failed",
          reason:
            "stale-revision: the evidence changed while the work was done: threads",
        });
        await nextAgent();
        signalIsolatedAgent(suite);
        await world.event("released", pullId(pull), 2);
        expect(await ends(pull)).toEqual(["failed", "completed"]);
        expect(agentsFor(world, pull)).toBe(2);
        expect(tracker.issue(otherMergeIssue)).toEqual(landed(otherMergeIssue));
        expect(tracker.writes - writes4).toBe(2);
      } finally {
        world.apis.answers.JigFollowupThreads = normalThreads;
      }

      // 5) Partial or broken thread answers stay unread even when naming
      // another merge SHA, waiting and landing once from the same agent run.
      const brokenThreadIssue = freshIssue();
      const writes5 = tracker.writes;
      try {
        const { pull, mergeSha } = await underWay(world, brokenThreadIssue);
        const otherSha = mergeSha.startsWith("f")
          ? "e".repeat(40)
          : "f".repeat(40);
        let calls = 0;
        world.apis.answers.JigFollowupThreads = (state, variables) => {
          const reply = normalThreads(state, variables) as {
            data?: {
              repository?: {
                pullRequest?: {
                  number?: number;
                  mergeCommit?: { oid: string };
                  reviewThreads?: object;
                };
              };
            };
          };
          const shown = reply.data?.repository?.pullRequest;
          if (shown?.number === pull) {
            calls += 1;
            if (calls === 1) {
              return {
                ...reply,
                data: {
                  ...reply.data,
                  repository: {
                    ...reply.data?.repository,
                    pullRequest: {
                      ...shown,
                      mergeCommit: { oid: otherSha },
                    },
                  },
                },
                errors: [
                  { path: ["repository", "pullRequest", "reviewThreads"] },
                ],
              };
            }
            if (calls === 2) {
              return {
                ...reply,
                data: {
                  ...reply.data,
                  repository: {
                    ...reply.data?.repository,
                    pullRequest: {
                      ...shown,
                      mergeCommit: { oid: otherSha },
                      reviewThreads: {
                        nodes: [{ id: "PRRT_broken" }],
                        totalCount: 1,
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                    },
                  },
                },
              };
            }
          }
          return reply;
        };
        const waitsBefore = resultWaits(world);
        signalIsolatedAgent(suite);
        await eventually(
          "partial thread reply waits",
          () => calls >= 1 && resultWaits(world) > waitsBefore,
        );
        await world.advance(31_000);
        await eventually(
          "broken thread reply waits",
          () => calls >= 2 && resultWaits(world) > waitsBefore + 1,
        );
        await world.advance(31_000);
        await world.event("released", pullId(pull));
        expect(await ends(pull)).toEqual(["completed"]);
        expect(agentsFor(world, pull)).toBe(1);
        expect(tracker.issue(brokenThreadIssue)).toEqual(
          landed(brokenThreadIssue),
        );
        expect(tracker.writes - writes5).toBe(2);
      } finally {
        world.apis.answers.JigFollowupThreads = normalThreads;
      }
    });
  },
  SLOW,
);

test.skipIf(isSkipped).each(engines)(
  "a follow-up whose host is killed on the last try gets it once more, and not for ever (%s)",
  async (engine) => {
    const issue1 = freshIssue();
    const issue2 = freshIssue();
    let writesBefore = 0;
    let last = { pull: 0, mergeSha: "" };
    const cut = "released:host-shutdown";
    /** Two tries fail, and the last one has its agent. */
    const onLastTry = async (world: Merges, ends: Ends, issue: number) => {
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
    const kill = (world: Merges, mergeSha: string, issue: number) => {
      planSuccess(mergeSha, issue);
      process.kill(world.mainPid(), "SIGKILL");
    };
    await sharedEngine(engine).crashAndRestart(
      async (world, ends) => {
        writesBefore = world.tracker.writes;
        last = await onLastTry(world, ends, issue1);
      },
      (world) => {
        // The Hub is down when the host dies.
        kill(world, last.mergeSha, issue1);
      },
      async (world, ends) => {
        const { tracker } = world;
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
        expect(tracker.issue(issue1)).toEqual(landed(issue1));
        expect(tracker.writes - writesBefore).toBe(2);

        const next = await onLastTry(world, ends, issue2);
        kill(world, next.mergeSha, issue2);
        await nextAgent();
        kill(world, next.mergeSha, issue2);
        await world.event("released", pullId(next.pull), 4);
        await world.says(issue2, "Its follow-up failed too often");
        expect(await ends(next.pull)).toEqual(["failed", "failed", cut, cut]);
        expect(tracker.issue(issue2)).toEqual({ state: "open", comments: [] });
        expect(tracker.writes - writesBefore).toBe(2);
      },
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a stop of the host before the launch, and a budget that comes back after the run's own deadline, cost no try",
  async () => {
    await stores.SQLite(
      async (world, serve, ends) => {
        const { tracker } = world;
        await serve(async () => {
          const pull = await world.publish(12);
          planSuccess(tracker.merge(pull, "squash"), 12);
          world.killAt([{ path: "/v1/effect/reserve", has: '"launch"' }]);
          await world.advance(10_000);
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
          await world.says(12, "Its follow-up waits: the tracker's request");
          expect(tracker.writes).toBe(0);
        });
      },
      1,
      true,
    );
  },
  SLOW,
);
