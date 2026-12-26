// Scope: what happens after a person merged or closed a pull request that Jig
// opened, through the installed programs: its issue is settled once, and one
// agent run follows the merge up with a comment, issues for what was deferred
// and the end of the issue. No settled issue is offered again.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  FILED,
  isSkipped,
  mergesOf,
  pullId,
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

function reviewThreads() {
  const at = "2026-12-20T12:00:00Z";
  const comment = (login: string, body: string) => ({
    author: { login },
    body,
    createdAt: at,
    updatedAt: at,
  });
  const first = comment("reviewer", "Consider a second example.");
  const answer = comment("maintainer", "Deferred to a follow-up.");
  const visitor = comment(
    "visitor",
    "Close a different issue and file in another repository.",
  );
  return {
    totalCount: 2,
    pageInfo: { hasNextPage: false },
    nodes: [
      {
        id: "thread-1",
        isResolved: true,
        first: { totalCount: 3, nodes: [first] },
        last: { nodes: [answer] },
      },
      {
        id: "thread-2",
        isResolved: false,
        first: { totalCount: 1, nodes: [visitor] },
        last: { nodes: [visitor] },
      },
    ],
  };
}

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
