// Scope: a merge whose host is killed at every step of the follow-up, or comes
// back after an upgrade, through the installed programs. Nothing is written
// twice, and an issue that a person reopened stays open.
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
