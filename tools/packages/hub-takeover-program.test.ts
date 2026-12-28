// Scope: a pull request of a dependency bot from the command that hands it over
// to its follow-up, through the installed programs, and that neither the bot nor
// the earlier dispatcher and the Hub ever write to it at the same time.
import { spendBudget } from "./after-merge-fixture.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../plugin/shared/guards.ts";
import {
  openTracker,
  permissionAnswer,
  type Tracker,
} from "./after-merge-forge.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { type FirstRun, openFirstRun, REPO } from "./first-run-fixture.ts";
import {
  agentEvent,
  agentLog,
  signalIsolatedAgent,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";
import { list } from "./hub-read-fixture.ts";
import { readHub } from "./hub-sources-fixture.ts";
import { ledger } from "./hub-takeover-fixture.ts";
import { isSkipped, plan, PULL, SLOW } from "./repair-rounds-fixture.ts";
import { openReview, type Review } from "./repair-rounds-forge.ts";

/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;
const NUMBER = 41;
const BRANCH = "bot/update-parser";
const FOLLOWUP = "<!-- jig-dispatch-followup -->\nIt is followed up.";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

interface World extends FirstRun {
  readonly review: Review;
  readonly tracker: Tracker;
  tell(): Promise<void>;
  says(text: string): Promise<unknown>;
  /** The Hub's record of the pull request is so. */
  knows(what: string): Promise<unknown>;
  /** The bot makes its branch anew. */
  rebase(text: string): string;
}

/** An installed Hub and host, and a bot's open pull request with a red check. */
async function withBot(
  run: (
    world: World,
    serve: (
      walk: () => Promise<void>,
      options?: { crash: boolean },
    ) => Promise<unknown>,
  ) => Promise<void>,
  takeOverAuthors?: readonly string[],
) {
  await withProgram(async (program: Program) => {
    const { config, clock } = program;
    await using world = await openFirstRun(suite, program, {
      approval: false,
    });
    const { forge, apis } = world;
    const { github } = world.sources;
    const sources = {
      ...world.sources,
      github: {
        ...github,
        repositories: github.repositories.map((repository) => ({
          ...repository,
          ...(takeOverAuthors ? { takeOverAuthors } : {}),
        })),
      },
    };
    forge.fork(BRANCH, "The sample, updated.\n");
    forge.pulls.push({
      number: NUMBER,
      draft: false,
      title: "Update the parser",
      body: "Made by a bot.",
      head: BRANCH,
      base: "main",
    });
    await using anchor = await provisionAnchor(
      process.env.JIG_HUB_POSTGRES_TEST_URL ?? "",
    );
    writeFileSync(config.recoveryUrlFile, anchor.writer);
    writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
    program.run("provision", { sources });
    clock.set(-HOLD_MS);
    const tracker = openTracker(forge, REPO);
    tracker.open(NUMBER);
    writeFileSync(
      join(world.cwd, `issue-${NUMBER}.json`),
      JSON.stringify({
        number: NUMBER,
        state: "open",
        title: "Update the parser",
        body: "Made by a bot.",
        repository_url: `https://api.github.com/repos/${REPO}`,
        labels: [],
        pull_request: {},
      }),
    );
    const review = openReview({
      number: NUMBER,
      repo: REPO,
      base: () => forge.head("main"),
      head: () => forge.head(BRANCH),
      conflicts: () => forge.conflicts(BRANCH),
    });
    forge.graphql = review.graphql;
    apis.state.rest = (path) => {
      const asked = `repositories/${REPO_ID}/collaborators/`;
      return path.startsWith(asked)
        ? permissionAnswer(path.slice(asked.length).split("/")[0])
        : undefined;
    };
    const isOpen = () => tracker.openPulls().includes(NUMBER);
    apis.showPull(() => ({
      ...review.read(),
      ...(isOpen() ? {} : tracker.read(NUMBER)),
      number: NUMBER,
      author: { __typename: "Bot", login: "update-bot", databaseId: 77 },
      headRefName: BRANCH,
      headRepository: { databaseId: REPO_ID },
      isDraft: false,
      labels: list([]),
      witnessComments: list(tracker.comments(NUMBER)),
    }));
    review.check("FAILURE");
    const bot: World = Object.assign(world, {
      review,
      tracker,
      async tell() {
        review.publish(world.cwd, "##[error]It is red.");
        await world.tellOfPull(NUMBER);
      },
      knows: (what: string) =>
        eventually(
          what,
          () =>
            readHub(config.databasePath, (db) =>
              db
                .query(
                  `SELECT 1 FROM source_item WHERE pr_number=? AND ${what}`,
                )
                .all(NUMBER),
            ).length > 0,
        ),
      says: (text: string) =>
        eventually(`Work says "${text}"`, async () => {
          const shown = await world.work(PULL);
          const payload = isRecord(shown) ? shown.payload : undefined;
          const row = isRecord(payload) ? payload.row : undefined;
          return isRecord(row) && String(row.reason).includes(text) && row;
        }),
      rebase(text: string) {
        const fresh = forge.fork("bot/fresh", text);
        forge.replaceBranch(BRANCH, fresh);
        forge.replaceBranch("bot/fresh");
        return fresh;
      },
    });
    let isEnrolled = false;
    await run(bot, (walk, options) =>
      program.serve(
        async (listeners) => {
          world.hubIsAt(listeners);
          clock.set(0);
          if (!isEnrolled) {
            await world.enroll();
            world.startUnit();
            await world.event("following");
            isEnrolled = true;
          }
          await walk();
        },
        { ...world.apis.start, overrides: { sources }, ...options },
      ),
    );
  });
}

const repairs = ({ forge }: World, text: string, stays = false) =>
  plan(
    suite,
    { patch: forge.patchOf(text, BRANCH) },
    { checksPassed: true, unrelatedChecks: [] },
    stays,
  );

const followsUp = (mergeSha: string, stays = false) =>
  plan(
    suite,
    {
      "followup-verdict": JSON.stringify({
        mergeSha,
        settledArms: ["tracker", "deferrals"].map((armId) => ({
          armId,
          status: "settled",
        })),
        summary: "It is there.",
      }),
    },
    {},
    stays,
  );

const heartbeat = () => Temporal.Now.instant().toString();

test.skipIf(isSkipped)(
  "a bot's pull request gets a round on its own branch and one follow-up, whatever dies",
  async () => {
    await withBot(async (world, serve) => {
      const { forge, review, tracker } = world;
      const theirs = forge.head(BRANCH);
      await serve(
        async () => {
          await world.tell();
          repairs(world, "The sample, repaired.\n");
          // Nobody handed it over yet, and an older record stops nobody.
          expect(world.attempts(PULL)).toEqual([]);
          for (const [pull, issue] of [
            ["not a pull request"],
            [`${REPO}#0`],
            [`${REPO}#${NUMBER}`, "another-owner/sample#41"],
            [`${REPO}#${NUMBER}`, "41"],
          ] as const)
            expect(await world.takeOver(pull, 1, issue)).toContain(
              "<owner>/<repository>#<number>",
            );
          // The host dies after its push and before it can say so.
          world.killRoundPushBefore("reconcile");
          const taken = await world.takeOver(NUMBER);
          expect(taken).toMatchObject({
            workId: PULL,
            branch: BRANCH,
            issue: "issue:github.com:1001:41",
            recorded: true,
          });
          expect(await world.takeOver(NUMBER)).toEqual({
            ...taken,
            recorded: false,
          });
          await world.event("released", PULL);
        },
        { crash: true },
      );
      expect(forge.pushes).toBe(1);
      expect(forge.show("-s", "--format=%P", BRANCH)).toBe(theirs);
      expect(forge.show(`${BRANCH}:README.md`)).toBe("The sample, repaired.");
      expect(forge.branches()).toEqual([BRANCH]);

      review.check("SUCCESS");
      const mergeSha = tracker.merge(NUMBER, "squash");
      followsUp(mergeSha);
      await serve(async () => {
        await world.tell();
        await world.says("Its follow-up is done");
        // The same delivery again owes nothing more.
        await world.tell();
        await world.event("released", PULL, 2);
        expect(world.attempts(PULL)).toHaveLength(2);
        expect(tracker.issue(NUMBER).comments).toEqual(["It is there."]);
        expect(forge.pushes).toBe(1);
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a listed bot's pull request is taken over without a command, once it is red",
  async () => {
    await withBot(
      async (world, serve) => {
        const { forge, review, tracker } = world;
        const theirs = forge.head(BRANCH);
        review.check("SUCCESS");
        const logs = await serve(async () => {
          // The first read says who opened it, and the next one reads it whole.
          await world.tell();
          await world.knows("author='update-bot'");
          await world.tell();
          await world.knows("readiness_expires IS NOT NULL");
          repairs(world, "The sample, repaired.\n");
          expect(world.attempts(PULL)).toEqual([]);
          review.check("FAILURE");
          await world.tell();
          await world.event("released", PULL);
          expect(forge.show("-s", "--format=%P", BRANCH)).toBe(theirs);
          review.check("SUCCESS");
          followsUp(tracker.merge(NUMBER, "squash"));
          await world.tell();
          await world.event("released", PULL, 2);
          expect(tracker.issue(NUMBER).comments).toEqual(["It is there."]);
          expect(forge.pushes).toBe(1);
        });
        expect(logs).toContainEqual(
          expect.objectContaining({
            event: "hub.pull-taken-over",
            fields: { workId: PULL },
          }),
        );
      },
      ["update-bot[bot]"],
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "the first follow-up of a listed bot's merge waits for the request budget and lands",
  async () => {
    await withBot(
      async (world, serve) => {
        const { review, tracker } = world;
        review.check("SUCCESS");
        await serve(async () => {
          await world.tell();
          await world.knows("author='update-bot'");
          await world.tell();
          await world.knows("readiness_expires IS NOT NULL");
          followsUp(tracker.merge(NUMBER, "squash"), true);
          await world.tell();
          await eventually(
            "the agent of the follow-up",
            () => agentLog(suite).some(({ event }) => event === "staying"),
            90_000,
          );
          const budget = spendBudget(world, 20);
          signalIsolatedAgent(suite);
          await eventually(
            "the Hub asks GitHub in vain",
            () => budget.refusals() > 0,
          );
          await world.event("released", PULL);
          expect(Date.now()).toBeGreaterThanOrEqual(budget.resetAtMs);
          expect(tracker.issue(NUMBER).comments).toEqual(["It is there."]);
          await world.says("Its follow-up is done");
          expect(world.attempts(PULL)).toHaveLength(1);
        });
      },
      ["update-bot[bot]"],
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a bot that makes its branch anew under a round keeps it, and the next round starts there",
  async () => {
    await withBot(async (world, serve) => {
      const { forge, review } = world;
      await serve(async () => {
        repairs(world, "The sample, repaired.\n", true);
        await world.tell();
        await world.takeOver(NUMBER);
        await agentEvent(suite, "staying");
        const fresh = world.rebase("The sample, updated again.\n");
        repairs(world, "The sample, repaired again.\n");
        signalIsolatedAgent(suite);
        await world.event("released", PULL);
        expect(forge.head(BRANCH)).toBe(fresh);
        expect(forge.pushes).toBe(0);

        review.check("FAILURE");
        await world.tell();
        await world.event("released", PULL, 2);
        expect(forge.show("-s", "--format=%P", BRANCH)).toBe(fresh);
        expect(forge.show(`${BRANCH}:README.md`)).toBe(
          "The sample, repaired again.",
        );
        expect(forge.pushes).toBe(1);
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "the earlier dispatcher and the Hub never both write",
  async () => {
    await withBot(async (world, serve) => {
      const { forge, review, tracker } = world;
      await serve(async () => {
        repairs(world, "The sample, repaired.\n", true);
        await world.tell();
        await world.takeOver(NUMBER);
        await agentEvent(suite, "staying");
        // A drive starts after the last read of the Hub, which hears of nothing.
        tracker.comment(NUMBER, ledger(heartbeat()));
        signalIsolatedAgent(suite);
        await world.event("waiting", PULL);
        await Bun.sleep(3_000);
        expect(forge.pushes).toBe(0);
        // It ends in order, so its record says stopped. The push goes on.
        tracker.edit(NUMBER, 0, ledger(heartbeat(), { state: "stopped" }));
        await world.event("released", PULL);
        expect(forge.pushes).toBe(1);

        // It also takes the follow-up while the Hub's agent writes one.
        review.check("SUCCESS");
        const mergeSha = tracker.merge(NUMBER, "squash");
        followsUp(mergeSha, true);
        await world.tell();
        await agentEvent(suite, "staying");
        tracker.comment(NUMBER, FOLLOWUP);
        const { writes } = tracker;
        // A new comment alone does not end the run, and the Hub has not heard of
        // it. The host asks first who took the follow-up, and writes nothing.
        signalIsolatedAgent(suite);
        await world.event("released", PULL, 2);
        expect(tracker.writes).toBe(writes);
        await world.says("Its follow-up is done");
        await world.tell();
        await world.says("Its follow-up is done");
        expect(world.attempts(PULL)).toHaveLength(2);
      });
    });
  },
  SLOW,
);
