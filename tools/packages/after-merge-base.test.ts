// Only a merge into the base that owned the attempt settles its issue.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { isSkipped, mergesOf, pullId, SLOW } from "./after-merge-fixture.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { planFollowup, withMerges } = mergesOf(() => suite);

test.skipIf(isSkipped)(
  "a merge into the managed base ends its issue, and one into another base settles nothing",
  async () => {
    await withMerges(async (world, serve) => {
      const { forge, tracker } = world;
      await serve(async () => {
        const main = forge.head("main");
        expect(await world.publish(12)).toBe(41);
        planFollowup(tracker.merge(41, "squash"), 12, { files: [] });
        await world.told(41, "was merged as");
        await world.approveFollowup(41);
        await world.event("released", pullId(41));
        expect(tracker.issue(12)).toEqual({
          state: "closed",
          comments: ["Merged for #12."],
        });
        expect(forge.head("main")).toBe(main);

        // A person points the next one at the default branch and merges it.
        expect(await world.publish(13)).toBe(42);
        Object.assign(forge.pulls.at(-1) ?? {}, { base: "main" });
        planFollowup(tracker.merge(42, "merge"), 13);
        await world.told(42, "Merged into a different base than the attempt");
        // The one after it is followed up, so this one had its turn.
        expect(await world.publish(14)).toBe(43);
        planFollowup(tracker.merge(43, "squash"), 14, { files: [] });
        await world.told(43, "was merged as");
        await world.waiting(pullId(43), "approval");
        expect(world.attempts(pullId(42))).toEqual([]);
        expect(tracker.issue(13)).toEqual({ state: "open", comments: [] });
      });
    }, "hub-1.0");
  },
  SLOW,
);
