// Scope: repair rounds while the Hub or the dispatcher is killed, through the
// installed programs. Nothing is pushed or answered twice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { REPO } from "./first-run-fixture.ts";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  BRANCH,
  isSkipped,
  parents,
  PULL,
  replyOf,
  roundsOf,
  SLOW,
} from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { planAnswer, planRepair, planResolution, started, withPull } = roundsOf(
  () => suite,
);

test.skipIf(isSkipped)(
  "repair a pull request once when the Hub or the dispatcher is killed",
  async () => {
    await withPull(
      async (world, serve) => {
        const { forge, review } = world;
        const kill = () => process.kill(world.mainPid(), "SIGKILL");
        await serve(
          async () => {
            // The host dies before its push: the round is over, and the next
            // one does the work.
            planRepair(world, "The sample, unsent.\n", true);
            review.check("FAILURE");
            await world.tell();
            await agentEvent(suite, "staying");
            kill();
            await world.event("released", PULL);
            expect(forge.pushes).toBe(1);

            // It dies when the push has arrived and nobody knows.
            planRepair(world, "The sample, repaired.\n");
            await world.tell();
            forge.afterPush = () => void kill();
            await world.event("released", PULL, 2);
            forge.afterPush = () => undefined;
            expect(started()).toBe(1);
            expect(forge.pushes).toBe(2);
            expect(forge.show(`${BRANCH}:README.md`)).toBe(
              "The sample, repaired.",
            );
            expect(world.effects(PULL)).toEqual([
              "1 launch settled",
              "2 launch settled",
              "2 git.push confirmed-applied",
            ]);

            // It dies when the reply is there and nobody knows.
            planAnswer(world, "PRRT_one", "Said it.");
            review.open("PRRT_one", "Why?");
            review.afterReply = () => void kill();
            review.check("SUCCESS");
            await world.tell();
            await world.event("released", PULL, 3);
            review.afterReply = () => undefined;
            expect(review.replies()).toEqual([replyOf("PRRT_one", "Said it.")]);

            // The Hub dies while the next round works.
            review.open("PRRT_two", "And this?");
            planAnswer(world, "PRRT_two", "Said that too.", {
              text: "The sample, twice.\n",
              stays: true,
            });
            await world.tell();
            await agentEvent(suite, "staying");
          },
          { crash: true },
        );
        signalIsolatedAgent(suite);
        await world.event("ended", PULL, 3);
        await serve(async () => {
          await world.event("released", PULL, 4);
          expect(started()).toBe(1);
          expect(world.attempts(PULL).at(-1)).toBe("completed");
          expect(forge.pushes).toBe(3);
          // The owner of this host lets a round resolve what it answered.
          expect(review.replies().at(-1)).toEqual({
            ...replyOf("PRRT_two", "Said that too."),
            isResolved: true,
          });
          expect(world.attempts(PULL)).toHaveLength(4);
          expect(forge.pulls).toHaveLength(1);
        });
      },
      { approval: false, resolveThreads: [REPO] },
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "resolve a conflict once when the Hub or the dispatcher is killed",
  async () => {
    await withPull(
      async (world, serve) => {
        const { forge } = world;
        const kill = () => process.kill(world.mainPid(), "SIGKILL");
        let second = "";
        await serve(
          async () => {
            const first = forge.head(BRANCH);
            // The host dies before its push, and the next round does the work.
            const base = forge.commit("hub-1.0", "Two samples.\n", "README.md");
            planResolution("The sample, unsent.", { stays: true });
            await world.tell();
            await agentEvent(suite, "staying");
            kill();
            await world.event("released", PULL);
            expect(forge.pushes).toBe(1);

            // It dies when the push has arrived and nobody knows.
            planResolution("Two samples, and more.");
            forge.afterPush = () => void kill();
            await world.tell();
            await world.event("released", PULL, 2);
            forge.afterPush = () => undefined;
            expect(parents(world)).toEqual([first, base]);
            expect(forge.pushes).toBe(2);
            expect(world.effects(PULL)).toEqual([
              "1 launch settled",
              "2 launch settled",
              "2 git.push confirmed-applied",
            ]);

            // The Hub dies while the next round works.
            second = forge.head(BRANCH);
            forge.commit("hub-1.0", "Three samples.\n", "README.md");
            planResolution("Three samples, and more.", { stays: true });
            await world.tell();
            await agentEvent(suite, "staying");
          },
          { crash: true },
        );
        signalIsolatedAgent(suite);
        await world.event("ended", PULL, 2);
        await serve(async () => {
          await world.event("released", PULL, 3);
          expect(started()).toBe(1);
          expect(world.attempts(PULL).at(-1)).toBe("completed");
          expect(world.attempts(PULL)).toHaveLength(3);
          expect(parents(world)).toEqual([second, forge.head("hub-1.0")]);
          expect(forge.pushes).toBe(3);
          expect(forge.pulls).toHaveLength(1);
        });
      },
      { approval: false },
      "hub-1.0",
    );
  },
  SLOW,
);
