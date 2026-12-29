// Scope: a follow-up of a listed dependency bot's merged pull request waiting
// for GitHub's request budget and landing once, through the installed programs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spendBudget } from "./after-merge-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { agentLog, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { NUMBER, takeoverOf } from "./hub-takeover-walkthrough.ts";
import { isSkipped, PULL, SLOW } from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { withBot, followsUp } = takeoverOf(() => suite);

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
