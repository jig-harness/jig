// Scope: a pull request of a dependency bot from the command that hands it over,
// or the list of authors that does, to its follow-up, through the installed
// programs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { REPO } from "./first-run-fixture.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { BRANCH, NUMBER, takeoverOf } from "./hub-takeover-walkthrough.ts";
import { isSkipped, PULL, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { withBot, repairs, followsUp } = takeoverOf(() => suite);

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
