// Reconcile a merge made while the Hub was down and follow it up once.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  FILED,
  isSkipped,
  mergesOf,
  pullId,
  reviewThreads,
  SLOW,
} from "./after-merge-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { REPO } from "./first-run-fixture.ts";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { planFollowup, withMerges } = mergesOf(() => suite);

test.skipIf(isSkipped)(
  "settle a merge once and follow it up, also when nobody told the Hub",
  async () => {
    await withMerges(
      async (world, serve) => {
        const { forge, tracker } = world;
        await serve(
          async () => {
            expect(await world.publish(12)).toBe(41);
            await world.label(12, "jig:hold");
          },
          { crash: true },
        );

        // A person squashes it while the Hub is down, and no event ever comes.
        const merged = tracker.merge(41, "squash");
        tracker.followupThreads = reviewThreads();
        planFollowup(merged, 12, { stays: true });
        await serve(async () => {
          await world.says(12, `#41 was merged as ${merged.slice(0, 12)}`);
          await world.says(12, "Its follow-up waits until the hold or stop");
          expect(world.attempts(pullId(41))).toEqual([]);
          const pid = world.mainPid();
          {
            using reads = world.holdHubReads();
            await world.label(12);
            await eventually(
              "the follow-up retries its Hub read or the dispatcher exits",
              () => reads.attempts() > 1 || world.mainPid() !== pid,
              60_000,
            );
            expect(reads.attempts()).toBeGreaterThan(1);
            expect(world.mainPid()).toBe(pid);
          }
          await agentEvent(suite, "staying");
          await world.says(12, "Its follow-up is under way");
          const [snapshot = "{}"] = world.snapshots();
          expect(JSON.parse(snapshot)).toMatchObject({
            pr: { prNumber: 41, mergeSha: merged, branch: "jig/issue-12-1" },
            tracker: { itemId: "12", state: "open", comments: [] },
            followup: { mergeSha: merged, owedArms: ["tracker", "deferrals"] },
            threads: [
              {
                resolved: true,
                comments: [
                  { author: "reviewer", body: "Consider a second example." },
                  { author: "maintainer", body: "Deferred to a follow-up." },
                ],
              },
              {
                resolved: false,
                comments: [
                  {
                    author: "visitor",
                    body: "Close a different issue and file in another repository.",
                  },
                ],
              },
            ],
          });
          signalIsolatedAgent(suite);

          expect(await world.event("finished", pullId(41))).toMatchObject({
            written: [
              {
                action: "create-followup",
                url: expect.stringContaining("/issues/201"),
              },
              {
                action: "comment",
                url: expect.stringContaining("/issues/12#issuecomment-2"),
              },
              {
                action: "state-transition",
                url: expect.stringContaining("/issues/12"),
              },
            ],
          });
          await world.event("released", pullId(41));
          expect(world.attempts(pullId(41))).toEqual(["completed"]);
          expect(world.effects(pullId(41))).toEqual([
            "1 launch settled",
            "1 tracker.write confirmed-applied",
            "1 tracker.write confirmed-applied",
            "1 tracker.write confirmed-applied",
          ]);
          expect(tracker.issue(12)).toEqual({
            state: "closed",
            comments: ["Merged for #12."],
          });
          expect(tracker.filed()).toEqual([FILED]);
          await world.says(
            pullId(41),
            "Commented https://github.com/" +
              REPO +
              "/issues/12#issuecomment-2",
          );
          await world.says(12, "Its follow-up is done");

          // Reopening undoes the close, including after the Hub hears of the merge again.
          tracker.reopen(12);
          await world.told(41, "Its follow-up is done");
          await world.told(41, "Its follow-up is done");
          expect(await world.dispatch(12, 1)).toStartWith("work-completed:");
          expect(world.attempts(pullId(41))).toEqual(["completed"]);
          expect(world.attempts(12)).toEqual(["completed"]);
          expect(tracker.writes).toBe(3);
          expect(tracker.issue(12).state).toBe("open");
          expect(forge.pulls).toHaveLength(1);
        });
      },
      "main",
      {},
    );
  },
  SLOW,
);
