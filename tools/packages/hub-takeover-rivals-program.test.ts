// Scope: a pull request of a dependency bot that somebody else writes to after it
// is handed over, through the installed programs: neither the bot nor the
// earlier dispatcher and the Hub ever write to it at the same time.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { ledger } from "./hub-takeover-fixture.ts";
import { BRANCH, NUMBER, takeoverOf } from "./hub-takeover-walkthrough.ts";
import { isSkipped, PULL, SLOW } from "./repair-rounds-fixture.ts";

const FOLLOWUP = "<!-- jig-dispatch-followup -->\nIt is followed up.";
const heartbeat = () => Temporal.Now.instant().toString();

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { withBot, repairs, followsUp } = takeoverOf(() => suite);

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
