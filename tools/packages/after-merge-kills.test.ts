// Scope: a merge whose host is killed at every step of the follow-up, through
// the installed programs. Nothing is written twice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  FILED,
  isSkipped,
  mergesOf,
  pullId,
  SLOW,
} from "./after-merge-fixture.ts";
import { cutsOf } from "./first-run-fixture.ts";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { planFollowup, withMerges } = mergesOf(() => suite);

test.skipIf(isSkipped).each(["reserve", "consume"] as const)(
  "a follow-up killed at every step after its agent files, comments and closes once (%s)",
  async (admission) => {
    await withMerges(
      async (world, serve) => {
        const { tracker } = world;
        await serve(async () => {
          expect(await world.publish(12)).toBe(41);
          planFollowup(tracker.merge(41, "squash"), 12, { stays: true });
          await world.told(41, "was merged as");
          await agentEvent(suite, "staying");
          const kill = () => void process.kill(world.mainPid(), "SIGKILL");
          tracker.afterFiling = kill;
          tracker.afterComment = kill;
          tracker.afterClose = kill;
          const cuts = cutsOf(
            [
              ["create-followup", "tracker-write-applied"],
              ['"action":"comment"', "tracker-write-applied"],
              ["state-transition", "tracker-write-applied"],
            ],
            admission,
          );
          world.killAt(cuts);
          signalIsolatedAgent(suite);
          await world.event("recovered", pullId(41));
          await world.throughCuts(cuts.length);
          await world.event("released", pullId(41));
          expect(world.cutsLeft()).toEqual([]);
          expect(world.attempts(pullId(41))).toEqual(["completed"]);
          expect(tracker.filed()).toEqual([FILED]);
          expect(tracker.issue(12)).toEqual({
            state: "closed",
            comments: ["Merged for #12."],
          });
          expect(tracker.writes).toBe(3);
          expect(
            world
              .effects(pullId(41))
              .filter((effect) => effect.endsWith("confirmed-applied")),
          ).toEqual(Array(3).fill("1 tracker.write confirmed-applied"));
          expect(world.locks(pullId(41))).toEqual([]);
        });
      },
      "main",
      {},
    );
  },
  SLOW,
);
