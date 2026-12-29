// Scope: repair rounds of a pull request whose base branch changes, or that a
// person merges meanwhile, through the installed programs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { openTracker } from "./after-merge-forge.ts";
import { REPO } from "./first-run-fixture.ts";
import { agentEvent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  BRANCH,
  ISSUE,
  isSkipped,
  PULL,
  roundsOf,
  SLOW,
} from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { plan, planAnswer, planRepair, withPull } = roundsOf(() => suite);

test.skipIf(isSkipped)(
  "repair the original base after changing the setting and refuse a retargeted pull",
  async () => {
    await withPull(
      async (world, serve) => {
        const { forge, review, sources } = world;
        await serve(
          async () => {
            expect(forge.pulls).toMatchObject([{ base: "hub-1.0" }]);
          },
          { crash: true },
        );
        for (const repo of sources.github.repositories)
          Object.assign(repo, { baseBranch: "main" });
        await serve(async () => {
          review.check("FAILURE");
          planRepair(world, "Fixed on the integration branch.\n");
          await world.tell();
          await world.approveRound();
          await world.event("released", PULL);
          expect(world.attempts(PULL)).toEqual(["completed"]);
          expect(forge.show(`${BRANCH}:README.md`)).toBe(
            "Fixed on the integration branch.",
          );

          review.baseBranch = "main";
          review.check("FAILURE");
          await world.tell();
          await world.says(
            "The pull request targets a different base than the attempt recorded.",
          );
          expect(world.attempts(PULL)).toEqual(["completed"]);
          expect(forge.pushes).toBe(2);

          review.state = "MERGED";
          await world.tell();
          await world.says(
            "Merged into a different base than the attempt recorded.",
          );
          expect(world.attempts(PULL)).toEqual(["completed"]);
        });
      },
      {},
      "hub-1.0",
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a retarget after repair approval was requested stops the push and replies",
  async () => {
    await withPull(
      async (world, serve) => {
        const { forge, review } = world;
        await serve(async () => {
          review.open("PRRT_retargeted", "Please update the wording.");
          review.check("SUCCESS");
          planAnswer(world, "PRRT_retargeted", "Updated.", {
            text: "Repaired.\n",
          });
          await world.tell();
          const approval = await world.waiting(PULL, "approval");
          const before = forge.head(BRANCH);
          const [pull] = forge.pulls;
          expect(pull?.base).toBe("hub-1.0");
          Object.assign(pull ?? {}, { base: "main" });
          // The forge changes the destination before the Hub sees a delivery.
          world.approve(approval);
          const finished = await world.event("finished", PULL);
          expect(finished).toMatchObject({
            state: "failed",
            reason: expect.stringContaining(
              "retargeted to a different base branch",
            ),
          });
          expect(forge.head(BRANCH)).toBe(before);
          expect(forge.pushes).toBe(1);
          expect(review.replies()).toMatchObject([{ replies: [] }]);
        });
      },
      {},
      "hub-1.0",
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "end a round when its pull request is merged, and follow the merge up",
  async () => {
    await withPull(async (world, serve) => {
      const { forge, review, apis } = world;
      await serve(async () => {
        planRepair(world, "The sample, too late.\n", true);
        review.check("FAILURE");
        await world.tell();
        await agentEvent(suite, "staying");
        await world.says(
          "Repairing: round 1 of 5 (Claude, claude-sonnet-5-5) is running",
        );

        // A person merges it as it is. The round ends and changes nothing.
        const tracker = openTracker(forge, REPO);
        tracker.open(ISSUE);
        const mergeSha = tracker.merge(41, "squash");
        const merged = { ...review.read(), ...tracker.read(41), number: 41 };
        apis.showPull(() => merged);
        // The first three follow-ups hand over nothing that can be used.
        plan({}, {}, false);
        await world.tell();
        await world.says("a person takes over or retries");
        expect(world.attempts(PULL)).toHaveLength(4);
        expect(world.proposals()).toEqual([]);
        expect(forge.pushes).toBe(1);
        expect(tracker.writes).toBe(0);

        const settledArms = ["tracker", "deferrals"].map((armId) => ({
          armId,
          status: "settled",
        }));
        const verdict = { mergeSha, settledArms, summary: "It is there." };
        plan({ "followup-verdict": JSON.stringify(verdict) }, {}, false);
        await world.control("retry", PULL);
        await world.event("released", PULL, 5);
        await world.says("Its follow-up is done");
        expect(world.attempts(PULL)).toHaveLength(5);
        expect(world.attempts(PULL).at(-1)).toBe("completed");
        expect(tracker.issue(ISSUE).comments).toEqual(["It is there."]);
        expect(tracker.writes).toBe(1);
      });
    });
  },
  SLOW,
);
