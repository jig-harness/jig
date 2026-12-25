// Scope: several merges on one host, through the installed programs: each is
// followed up once, in turn, and nothing is written after a stop or a revert.
import { afterAll, beforeAll, expect, test } from "bun:test";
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
  "write nothing twice when the host dies, and nothing after a stop or a revert",
  async () => {
    await withMerges(async (world, serve) => {
      const { forge, tracker } = world;
      const kill = () => process.kill(world.mainPid(), "SIGKILL");
      await serve(async () => {
        // The host dies while the agent works, and the next try begins anew. It
        // dies again when the comment is there and nobody knows, and the same
        // try goes on with what is left.
        expect(await world.publish(12)).toBe(41);
        const first = tracker.merge(41, "merge");
        planFollowup(first, 12, { stays: true });
        await world.told(41, "was merged as");
        await agentEvent(suite, "staying");
        planFollowup(first, 12);
        kill();
        await world.event("released", pullId(41));
        expect(tracker.writes).toBe(0);
        tracker.afterComment = () => void kill();
        await world.approveFollowup(41);
        await world.event("released", pullId(41), 2);
        tracker.afterComment = () => undefined;
        expect(world.attempts(pullId(41))).toEqual([
          "released:host-shutdown",
          "completed",
        ]);
        expect(tracker.issue(12)).toEqual({
          state: "closed",
          comments: ["Merged for #12."],
        });
        expect(tracker.filed()).toEqual([FILED]);
        expect(tracker.writes).toBe(3);

        // One is stopped while its agent works, so nothing is written, and no
        // other one starts.
        expect(await world.publish(13)).toBe(42);
        planFollowup(tracker.merge(42, "squash"), 13, { stays: true });
        await world.told(42, "was merged as");
        await agentEvent(suite, "staying");
        await world.control("stop", pullId(42));
        await world.event("released", pullId(42));
        await world.says(13, "Its follow-up waits until the hold or stop");
        expect(world.attempts(pullId(42))).toEqual(["released:stopped"]);
        expect(tracker.issue(13)).toEqual({ state: "open", comments: [] });

        // One merge is taken back while the agent works, and one when the
        // comment is written. Neither issue is closed or offered again.
        expect(await world.publish(14)).toBe(43);
        const third = tracker.merge(43, "squash");
        planFollowup(third, 14, { stays: true, files: [] });
        await world.told(43, "was merged as");
        await agentEvent(suite, "staying");
        // Taken back, brought back, and taken back again.
        forge.revert(forge.revert(forge.revert(third)));
        signalIsolatedAgent(suite);
        await world.approveFollowup(43);
        await world.event("released", pullId(43));
        expect(tracker.issue(14)).toEqual({
          state: "open",
          comments: [
            expect.stringMatching(
              /^Merged for #14\.\n\nThe merge was reverted/,
            ),
          ],
        });
        expect(await world.dispatch(14, 1)).toStartWith("work-completed:");

        expect(await world.publish(15)).toBe(44);
        const fourth = tracker.merge(44, "squash");
        planFollowup(fourth, 15, { files: [] });
        tracker.afterComment = () => void forge.revert(fourth);
        await world.told(44, "was merged as");
        await world.approveFollowup(44);
        expect(await world.event("finished", pullId(44))).toMatchObject({
          state: "published",
          undone: expect.stringContaining("was reverted"),
        });
        await world.event("released", pullId(44));
        tracker.afterComment = () => undefined;
        expect(tracker.issue(15)).toEqual({
          state: "open",
          comments: ["Merged for #15."],
        });
        expect(world.attempts(pullId(44))).toEqual(["completed"]);
      });
    });
  },
  SLOW,
);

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
