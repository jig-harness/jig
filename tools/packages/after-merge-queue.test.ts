// Follow-ups take turns through one host slot. Each writes once.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { isSkipped, mergesOf, pullId, SLOW } from "./after-merge-fixture.ts";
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
  "settle five queued merges through one host slot",
  async () => {
    await withMerges(
      async (world, serve) => {
        const queued: { issue: number; pull: number; merged: string }[] = [];
        await serve(async () => {
          for (const issue of [12, 13, 14, 15, 16]) {
            const pull = await world.publish(issue);
            await world.label(issue, "jig:hold");
            queued.push({
              issue,
              pull,
              merged: world.tracker.merge(pull, "squash"),
            });
          }
        });
        // The Hub starts with five merged pull requests and no deliveries.
        await serve(async () => {
          for (const { pull } of queued)
            await world.says(pullId(pull), "was merged as");
          for (const { pull } of queued)
            expect(world.attempts(pullId(pull))).toEqual([]);
          const firstRead = world.apis.asked.filter(
            (operation) => operation === "JigFollowupThreads",
          ).length;
          for (const { issue, pull, merged } of queued) {
            planFollowup(merged, issue, { stays: true });
            await world.label(issue);
            await agentEvent(suite, "staying");
            const [snapshot = "{}"] = world.snapshots();
            expect(JSON.parse(snapshot)).toMatchObject({
              pr: { prNumber: pull },
              threads: [],
            });
            signalIsolatedAgent(suite);
            await world.event("released", pullId(pull));
            expect(world.attempts(pullId(pull))).toEqual(["completed"]);
            expect(world.tracker.issue(issue)).toEqual({
              state: "closed",
              comments: [`Merged for #${issue}.`],
            });
          }
          const reads =
            world.apis.asked.filter(
              (operation) => operation === "JigFollowupThreads",
            ).length - firstRead;
          // Admission can refresh the evidence once before the worker starts.
          expect(reads).toBeGreaterThanOrEqual(5);
          expect(reads).toBeLessThanOrEqual(10);
          expect(world.tracker.filed()).toHaveLength(5);
          expect(world.tracker.writes).toBe(15);
        });
      },
      "main",
      {},
    );
  },
  SLOW,
);
