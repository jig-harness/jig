// Scope: a first run whose Hub, dispatcher or harness is killed, through the
// installed programs. Nothing is done twice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { firstRunOf, isSkipped, SLOW } from "./first-run-walkthrough.ts";
import {
  agentEvent,
  isolatedProcesses,
  signalIsolatedAgent,
} from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { plan, started, withFirstRun } = firstRunOf(() => suite);

test.skipIf(isSkipped)(
  "do nothing twice when the Hub, the dispatcher or the harness is killed",
  async () => {
    await withFirstRun(async (world, serve) => {
      const { forge } = world;
      /** The Hub dies when the push has arrived and nobody told it. */
      const arrived = Promise.withResolvers<void>();
      const gone = Promise.withResolvers<void>();
      await serve(
        async () => {
          await world.enroll();
          world.startUnit();
          await world.event("following");
          world.openIssue(12);
          plan(world, "The sample, and more.\n");
          await world.dispatch(12);
          forge.afterPush = () => {
            arrived.resolve();
            return gone.promise;
          };
          world.approve(await world.waiting(12, "approval"));
          await arrived.promise;
        },
        { crash: true },
      );
      forge.afterPush = () => undefined;
      gone.resolve();
      await world.waiting(12, "hub");
      expect(forge.pulls).toEqual([]);

      // It dies again while the next agent works, which ends without it.
      await serve(
        async () => {
          await world.event("released", 12);
          expect(world.attempts(12)).toEqual(["completed"]);
          expect(forge.pushes).toBe(1);
          expect(forge.pulls).toHaveLength(1);
          expect(started()).toBe(1);
          world.openIssue(16);
          plan(world, "The sample, unheard.\n", true);
          await world.dispatch(16);
          await agentEvent(suite, "staying");
        },
        { crash: true },
      );
      signalIsolatedAgent(suite);
      await world.waiting(16, "hub");
      // And once more while its owner approves.
      await serve(
        async () => {
          await world.waiting(16, "approval");
        },
        { crash: true },
      );
      world.approve(await world.waiting(16, "approval"));
      await world.waiting(16, "hub");

      await serve(async () => {
        await world.event("released", 16);
        expect(world.attempts(16)).toEqual(["completed"]);
        expect(forge.pushes).toBe(2);
        expect(forge.pulls).toHaveLength(2);
        expect(world.unpublished()).toEqual([]);

        // The dispatcher dies when the pull request is open and nobody knows.
        world.openIssue(13);
        plan(world, "The sample, again.\n");
        forge.afterPull = () => {
          process.kill(world.mainPid(), "SIGKILL");
        };
        await world.dispatch(13);
        world.approve(await world.waiting(13, "approval"));
        await world.event("recovered", 13);
        await world.event("released", 13);
        forge.afterPull = () => undefined;
        expect(world.proposals()).toEqual([]);
        expect(await world.dispatch(13, 1)).toStartWith("work-completed:");
        expect(world.effects(13)).toEqual([
          "1 launch settled",
          "1 git.push confirmed-applied",
          "1 forge.write confirmed-applied",
        ]);
        expect(forge.pulls).toHaveLength(3);
        expect(started()).toBe(1);

        // The harness dies while its agent works. The dispatcher ends what is
        // left in the attempt's control group and tells the Hub.
        world.openIssue(14);
        plan(world, "The sample, once more.\n", true);
        await world.dispatch(14);
        await agentEvent(suite, "staying");
        const { process: pid } = await world.event("started", 14);
        process.kill(Number(pid), "SIGKILL");
        await world.event("released", 14);
        expect(isolatedProcesses(suite)).toEqual([]);
        expect(started()).toBe(1);
        expect(world.attempts(14)).toEqual(["failed"]);
        expect(world.effects(14)).toEqual(["1 launch settled"]);

        // So nothing holds the issue, but its one attempt is spent.
        expect(await world.dispatch(14, 1)).toStartWith("attempts-exhausted:");
        expect(forge.pushes).toBe(3);

        // The dispatcher restarts while GitHub refuses its token, so the Hub
        // has no result yet. What the agent made is published by the next one.
        world.openIssue(15);
        plan(world, "The sample, kept.\n");
        forge.refusesToken = true;
        await world.dispatch(15);
        await world.event("waiting", 15);
        world.restartUnit();
        await world.event("recovered", 15);
        expect(world.unpublished()).toContainEqual(
          expect.stringContaining("+The sample, kept."),
        );
        expect(world.attempts(15)).toEqual([null]);
        expect(forge.pushes).toBe(3);
        forge.refusesToken = false;
        world.approve(await world.waiting(15, "approval"));
        await world.event("released", 15);
        expect(world.attempts(15)).toEqual(["completed"]);
        expect(started()).toBe(1);
        expect(forge.pushes).toBe(4);
        expect(world.unpublished()).toEqual([]);
      });
    });
  },
  SLOW,
);
