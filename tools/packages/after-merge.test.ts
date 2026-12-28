// Scope: what happens after a person merged or closed a pull request that Jig
// opened, through the installed programs: its issue is settled once, and one
// agent run follows the merge up with a comment, issues for what was deferred
// and the end of the issue. Whatever dies, stops or is taken back on the way,
// nothing is written twice and no settled issue is offered again.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isSkipped,
  plan,
  planFollowup,
  pullId,
  reviewThreads,
  SLOW,
  withMerges,
} from "./after-merge-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { cutsOf, REPO } from "./first-run-fixture.ts";
import {
  agentEvent,
  isSleeping,
  signalIsolatedAgent,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

const FILED = {
  title: "Say even more",
  body: "Left for later.\n\nLeft over from #12, merged in #41.\n\nSuggested labels: docs",
};

test.skipIf(isSkipped)(
  "settle a merge once and follow it up, also when nobody told the Hub",
  async () => {
    await withMerges(
      suite,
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
        planFollowup(suite, merged, 12, { stays: true });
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
    await withMerges(
      suite,
      async (world, serve) => {
        const { forge, tracker } = world;
        await serve(async () => {
          const main = forge.head("main");
          expect(await world.publish(12)).toBe(41);
          planFollowup(suite, tracker.merge(41, "squash"), 12, { files: [] });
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
          planFollowup(suite, tracker.merge(42, "merge"), 13);
          await world.told(42, "Merged into a different base than the attempt");
          // The one after it is followed up, so this one had its turn.
          expect(await world.publish(14)).toBe(43);
          planFollowup(suite, tracker.merge(43, "squash"), 14, { files: [] });
          await world.told(43, "was merged as");
          await world.waiting(pullId(43), "approval");
          expect(world.attempts(pullId(42))).toEqual([]);
          expect(tracker.issue(13)).toEqual({ state: "open", comments: [] });
        });
      },
      "hub-1.0",
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "write nothing twice when the host dies, and nothing after a stop or a revert",
  async () => {
    await withMerges(suite, async (world, serve) => {
      const { forge, tracker } = world;
      const kill = () => process.kill(world.mainPid(), "SIGKILL");
      await serve(async () => {
        // The host dies while the agent works, and the next try begins anew. It
        // dies again when the comment is there and nobody knows, and the same
        // try goes on with what is left.
        expect(await world.publish(12)).toBe(41);
        const first = tracker.merge(41, "merge");
        planFollowup(suite, first, 12, { stays: true });
        await world.told(41, "was merged as");
        await agentEvent(suite, "staying");
        planFollowup(suite, first, 12);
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
        planFollowup(suite, tracker.merge(42, "squash"), 13, { stays: true });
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
        planFollowup(suite, third, 14, { stays: true, files: [] });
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
        planFollowup(suite, fourth, 15, { files: [] });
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
  "a follow-up whose agent never answers ends at its deadline, and the next one writes once",
  async () => {
    await withMerges(
      suite,
      async (world, serve) => {
        const { tracker } = world;
        // The shortest time that a host's owner can give an agent.
        const file = join(world.cwd, "host.json");
        const host = JSON.parse(readFileSync(file, "utf8"));
        for (const runner of host.runners) runner.minutes = 1;
        writeFileSync(file, JSON.stringify(host));
        await serve(async () => {
          expect(await world.publish(12)).toBe(41);
          const mergeSha = tracker.merge(41, "squash");
          planFollowup(suite, mergeSha, 12, { stays: true });
          await world.told(41, "was merged as");
          const { sleep } = await agentEvent(suite, "staying");
          // Only the next agent answers.
          planFollowup(suite, mergeSha, 12);
          expect(world.attempts(pullId(41))).toEqual([null]);
          await eventually(
            "the end of the first follow-up",
            () => world.attempts(pullId(41))[0] === "failed",
            120_000,
          );
          await eventually(
            "the end of the agent that never answers",
            () => !isSleeping(sleep),
          );
          await world.event("released", pullId(41), 2);
          expect(world.attempts(pullId(41))).toEqual(["failed", "completed"]);
          // The first one wrote nothing.
          expect(world.effects(pullId(41))).toEqual([
            "1 launch settled",
            "2 launch settled",
            "2 tracker.write confirmed-applied",
            "2 tracker.write confirmed-applied",
            "2 tracker.write confirmed-applied",
          ]);
          expect(tracker.issue(12)).toEqual({
            state: "closed",
            comments: ["Merged for #12."],
          });
          expect(tracker.filed()).toEqual([FILED]);
          expect(tracker.writes).toBe(3);
        });
      },
      "main",
      {},
    );
  },
  SLOW,
);

test.skipIf(isSkipped).each(["reserve", "consume"] as const)(
  "a follow-up killed at every step after its agent files, comments and closes once (%s)",
  async (admission) => {
    await withMerges(
      suite,
      async (world, serve) => {
        const { tracker } = world;
        await serve(async () => {
          expect(await world.publish(12)).toBe(41);
          planFollowup(suite, tracker.merge(41, "squash"), 12, { stays: true });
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
    await withMerges(suite, async (world, serve) => {
      const { tracker } = world;
      await serve(async () => {
        expect(await world.publish(12)).toBe(41);
        planFollowup(suite, tracker.merge(41, "squash"), 12);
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
        planFollowup(suite, tracker.merge(42, "squash"), 13, { files: [] });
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

test.skipIf(isSkipped)(
  "settle five queued merges through one host slot",
  async () => {
    await withMerges(
      suite,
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
            planFollowup(suite, merged, issue, { stays: true });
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
  "leave the issue of a pull request closed without a merge to a person",
  async () => {
    await withMerges(suite, async (world, serve) => {
      const { forge, tracker } = world;
      await serve(async () => {
        expect(await world.publish(12)).toBe(41);
        tracker.close(41);
        await world.told(41, "was closed without a merge");
        await world.says(12, "#41 was closed without a merge");
        expect(world.attempts(pullId(41))).toEqual([]);
        expect(world.attempts(12)).toEqual(["completed"]);

        // A person asks for another attempt, and it opens its own.
        expect(await world.dispatch(12, 1)).toStartWith("work-completed:");
        await world.control("retry", 12);
        plan(
          suite,
          {
            patch: forge.patchOf("The sample, once more.\n"),
            "pr-draft": JSON.stringify({
              title: "Once more",
              body: "Why.",
              draft: true,
            }),
          },
          { proposedBranch: "main" },
        );
        await world.dispatch(12);
        world.approve(await world.waiting(12, "approval"));
        await world.event("released", 12, 2);
        expect(world.attempts(12)).toEqual(["completed", "completed"]);
        expect(forge.pulls.map(({ head }) => head)).toEqual([
          "jig/issue-12-1",
          "jig/issue-12-2",
        ]);

        // That one is merged, and says that it is only a part.
        tracker.pullText = "Part of #12.";
        planFollowup(suite, tracker.merge(42, "squash"), 12, { files: [] });
        await world.told(42, "was merged as");
        await world.approveFollowup(42);
        await world.event("released", pullId(42));
        expect(tracker.issue(12)).toEqual({
          state: "open",
          comments: ["Merged for #12."],
        });
      });
    });
  },
  SLOW,
);
