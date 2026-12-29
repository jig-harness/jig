// Scope: follow-ups that wait, through the installed programs: several for one
// slot of the host, and one for its approval while the host is upgraded. Each
// is written once, and an issue that a person reopened stays open.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  FILED,
  isSkipped,
  mergesOf,
  pullId,
  SLOW,
} from "./after-merge-fixture.ts";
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

test.skipIf(isSkipped)(
  "an upgrade writes a follow-up that waited for approval once, and a reopened issue stays open",
  async () => {
    await withMerges(async (world, serve) => {
      const { tracker } = world;
      await serve(async () => {
        expect(await world.publish(12)).toBe(41);
        planFollowup(tracker.merge(41, "squash"), 12);
        await world.told(41, "was merged as");
        await world.waiting(pullId(41), "approval");
        expect(tracker.writes).toBe(0);

        // The host comes back without the setting, as after an upgrade.
        const file = join(dirname(world.publisherToken), "publisher.json");
        const { followupApproval, ...settings } = JSON.parse(
          readFileSync(file, "utf8"),
        );
        expect(followupApproval).toBe(true);
        writeFileSync(file, JSON.stringify({ ...settings, approval: true }));
        world.restartUnit();
        await world.event("released", pullId(41));
        expect(world.attempts(pullId(41))).toEqual(["completed"]);
        expect(tracker.issue(12)).toEqual({
          state: "closed",
          comments: ["Merged for #12."],
        });
        expect(tracker.filed()).toEqual([FILED]);
        expect(tracker.writes).toBe(3);

        // A person reopens the next one before its follow-up starts.
        expect(await world.publish(13)).toBe(42);
        await world.label(13, "jig:hold");
        planFollowup(tracker.merge(42, "squash"), 13, { files: [] });
        await world.told(42, "Its follow-up waits until the hold or stop");
        tracker.reopen(13);
        await world.label(13);
        await world.event("released", pullId(42));
        expect(tracker.issue(13)).toEqual({
          state: "open",
          comments: ["Merged for #13."],
        });
        await world.says(pullId(42), "reopened after the merge");
      });
    });
  },
  SLOW,
);
