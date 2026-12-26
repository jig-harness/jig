// Scope: a first run whose host, Hub or dispatcher is away for a while, through
// the installed programs. The result is kept, and there is one draft of it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eventually } from "./dispatcher-host-fixture.ts";
import { firstRunOf, isSkipped, SLOW } from "./first-run-walkthrough.ts";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { plan, started, withFirstRun } = firstRunOf(() => suite);

test.skipIf(isSkipped).each(["host link", "Hub restart"] as const)(
  "publish one draft when the agent finishes during a %s outage",
  async (outage) => {
    const tenMinutes = 10 * 60_000;
    await withFirstRun(async (world, serve, program) => {
      const { forge } = world;
      const issue = 12;
      const text = "Kept through the outage.\n";
      const launch = async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");
        world.openIssue(issue);
        plan(world, text, true);
        await world.dispatch(issue);
        await agentEvent(suite, "staying");
        world.holdExitReport();
        // A person rewrites the description while the agent works.
        forge.tracker = async (_request, path) =>
          path === `/issues/${issue}`
            ? Response.json({ number: issue, state: "open", body: "Say less." })
            : undefined;
      };
      const finishOffline = async () => {
        signalIsolatedAgent(suite);
        try {
          await eventually(
            "the launch exit report is pending",
            world.exitReportWaiting,
          );
          expect(world.unpublished()).toEqual([forge.patchOf(text)]);
          expect(forge.pulls).toEqual([]);
        } finally {
          world.releaseExitReport();
        }
        await world.event("hub-disconnected");
        await world.waiting(issue, "hub");
      };
      const publish = async () => {
        world.approve(await world.waiting(issue, "approval"));
        await world.event("released", issue);
        await world.event("hub-reconnected");
        expect(world.attempts(issue)).toEqual(["completed"]);
        expect(forge.pushes).toBe(1);
        expect(forge.pulls).toMatchObject([
          {
            draft: true,
            head: "jig/issue-12-1",
            body: expect.stringContaining(
              "The issue's description changed after this attempt claimed it.",
            ),
          },
        ]);
        expect(world.unpublished()).toEqual([]);
        expect(
          world
            .events()
            .map(({ event }) => event)
            .filter(
              (event) =>
                event === "hub-disconnected" || event === "hub-reconnected",
            ),
        ).toEqual(["hub-disconnected", "hub-reconnected"]);
      };
      if (outage === "host link") {
        await serve(async () => {
          await launch();
          const pid = world.mainPid();
          program.hostConnection(false);
          try {
            await world.event("hub-disconnected");
            program.clock.set(120_000);
            expect(world.leaseExpiry(issue)).toBeGreaterThan(
              program.clock.now(),
            );
            expect(world.mainPid()).toBe(pid);
            expect(world.events().map(({ event }) => event)).not.toContain(
              "stopping",
            );
            await finishOffline();
            expect(await world.dispatch(issue, 1)).toStartWith(
              "already-claimed:",
            );
          } finally {
            program.hostConnection(true);
          }
          await publish();
          expect(world.mainPid()).toBe(pid);
        });
      } else {
        await serve(launch, { crash: true });
        await finishOffline();
        const leaseExpiry = world.leaseExpiry(issue);
        program.clock.set(tenMinutes);
        expect(program.clock.now()).toBeGreaterThan(leaseExpiry);
        await serve(publish, { clockOffsetMs: tenMinutes });
      }
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a result that waits for approval outlives a restart of the dispatcher",
  async () => {
    await withFirstRun(async (world, serve) => {
      const { forge } = world;
      await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");

        // It is approved after two restarts.
        world.openIssue(12);
        plan(world, "The sample, approved after.\n");
        await world.dispatch(12);
        await world.waiting(12, "approval");
        await world.whileStopped(() => undefined);
        await world.event("recovered", 12);
        await world.waiting(12, "approval");
        world.restartUnit();
        await world.event("recovered", 12, 2);
        const proposal = await world.waiting(12, "approval");
        expect(world.locks(12).length).toBeGreaterThan(0);
        expect(forge.pushes).toBe(0);
        world.approve(proposal);
        await world.event("released", 12);
        expect(started()).toBe(1);

        // It is approved while no dispatcher runs.
        world.openIssue(13);
        plan(world, "The sample, approved between.\n");
        await world.dispatch(13);
        const between = await world.waiting(13, "approval");
        await world.whileStopped(() => world.approve(between));
        await world.event("released", 13);

        for (const issue of [12, 13]) {
          expect(world.attempts(issue)).toEqual(["completed"]);
          expect(world.effects(issue)).toEqual([
            "1 launch settled",
            "1 git.push confirmed-applied",
            "1 forge.write confirmed-applied",
          ]);
        }
        expect(started()).toBe(1);
        expect(forge.pushes).toBe(2);
        expect(forge.pulls).toHaveLength(2);
        expect(world.unpublished()).toEqual([]);

        // It is stopped while no dispatcher runs.
        world.openIssue(14);
        plan(world, "The sample, stopped between.\n");
        await world.dispatch(14);
        await world.waiting(14, "approval");
        await world.whileStopped(() => world.control("stop", 14));
        await world.event("released", 14);
        expect(world.attempts(14)).toEqual(["released:stopped"]);
        expect(forge.pushes).toBe(2);
      });
    });
  },
  SLOW,
);
