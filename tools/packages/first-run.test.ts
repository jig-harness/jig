// Scope: the first run as its owner sees it, through the installed programs:
// an offered issue becomes an attempt, a proposal, an approval and one draft
// pull request, also through an outage, and then the next issue does. Whatever
// is stopped or held on the way, there are never two agents, two pushes or two
// pull requests.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { eventually } from "./dispatcher-host-fixture.ts";
import { firstRunOf, isSkipped, SLOW } from "./first-run-walkthrough.ts";
import { writeSignIn } from "./harness/codex-account.ts";
import {
  agentEvent,
  ancestorsOf,
  isolatedAgents,
  isolatedProcesses,
  namespaceOf,
  signalIsolatedAgent,
} from "./harness/session.ts";
import { SIGN_IN, startSuite, type Suite } from "./harness/suite.ts";

/** What the check inside an isolation says when each of its properties holds. */
const VERIFIED =
  "jig: isolation verified: process boundary, file system view, private places, environment, network";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { plan, started, withFirstRun } = firstRunOf(() => suite);

const withLimitedCodex = (run: Parameters<typeof withFirstRun>[0]) => {
  const signIn = join(suite.scratch, "limited-codex");
  mkdirSync(signIn, { mode: 0o700 });
  writeSignIn(signIn, {
    limits: {
      ordinaryUsageAllowed: false,
      rateLimits: {
        secondary: {
          usedPercent: 100,
          resetsAt: Math.ceil(Date.now() / 1_000) + 3600,
        },
      },
    },
  });
  return withFirstRun(run, undefined, {
    tools: ["claude-code", "codex"],
    runner: {
      name: "limited",
      kind: "codex",
      model: "gpt-6.2-sol",
      procedure: "do-item",
      minutes: 5,
      slots: 1,
      signIn,
    },
  });
};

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
  "take an issue from dispatch to one draft pull request, and then the next issue",
  async () => {
    await withLimitedCodex(async (world, serve) => {
      const { forge } = world;
      const waits = (issue: number) =>
        world
          .events()
          .filter(
            ({ event, workId }) =>
              event === "waiting" && String(workId).endsWith(`:${issue}`),
          )
          .map((event) => event.for)
          // How a hold first shows depends on who hears of it first.
          .filter((reason) => reason !== "evidence");
      await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");

        // One issue, held before the push and between push and pull request.
        world.openIssue(12);
        plan(world, "The sample, and more.\n");
        await world.dispatch(12);
        const proposal = await world.waiting(12, "approval");
        expect(started()).toBe(1);
        expect(await world.event("started", 12)).toMatchObject({
          runner: "claude",
        });
        const events = world.events();
        const claim = events.findIndex(({ event }) => event === "claimed");
        expect(events.slice(0, claim)).toContainEqual(
          expect.objectContaining({
            event: "runner-skipped",
            runner: "limited",
            why: "limit",
          }),
        );
        expect(world.passedOver()).toEqual(["unsigned", "limited"]);
        expect(world.ghEnvironment()).not.toContain(SIGN_IN);
        await world.control("hold", 12);
        world.approve(proposal);
        await world.waiting(12, "release");
        expect(forge.branches()).toEqual([]);
        forge.afterPush = () => world.control("hold", 12);
        await world.control("release", 12);
        await eventually("the push", () => forge.pushes === 1);
        await eventually("a second hold", () => waits(12).length === 3);
        expect(waits(12)).toEqual(["approval", "release", "release"]);
        expect(forge.pulls).toEqual([]);
        forge.afterPush = () => undefined;
        await world.control("release", 12);
        await world.event("released", 12);
        expect(forge.pulls).toMatchObject([
          {
            draft: true,
            title: "The sample, and more.",
            head: "jig/issue-12-1",
            base: "main",
          },
        ]);
        expect(forge.show("jig/issue-12-1:README.md")).toBe(
          "The sample, and more.",
        );
        expect(world.attempts(12)).toEqual(["completed"]);
        expect(world.effects(12)).toEqual([
          "1 launch settled",
          "1 git.push confirmed-applied",
          "1 forge.write confirmed-applied",
        ]);
        expect(await world.dispatch(12, 1)).toStartWith("work-completed:");

        // The push of the next one is lost. Its owner finds that it never
        // arrived, and the approved proposal is sent once more.
        world.openIssue(13);
        plan(world, "The sample, again.\n");
        await world.dispatch(13);
        forge.losesPush = true;
        world.approve(await world.waiting(13, "approval"));
        await world.waiting(13, "decision");
        expect(forge.pushes).toBe(1);
        await world.decideAbsent();
        await world.event("released", 13);
        expect(world.attempts(13)).toEqual(["completed"]);
        expect(forge.pushes).toBe(2);
        expect(forge.pulls).toHaveLength(2);

        // One is stopped while it waits, so its approval is too late.
        world.openIssue(14);
        plan(world, "The sample, stopped.\n");
        await world.dispatch(14);
        const late = await world.waiting(14, "approval");
        await world.control("stop", 14);
        await world.event("released", 14);
        world.approve(late, 1);
        expect(world.attempts(14)).toEqual(["released:stopped"]);

        // And one is stopped while its agent works.
        world.openIssue(15);
        plan(world, "The sample, once more.\n", true);
        await world.dispatch(15);
        await agentEvent(suite, "staying");
        // Each launch so far was a real one: the agent runs below the process
        // on the launch record, in namespaces of its own, and the check inside
        // found the isolation whole before it started.
        const { underWay, verdicts } = world.launches();
        expect(underWay).toMatchObject([
          { workId: "issue:github.com:1001:15" },
        ]);
        const [agent] = isolatedAgents(suite);
        const launched = underWay[0]?.agent?.pid;
        assert(agent && launched, "the agent is on the launch record");
        expect(ancestorsOf(agent)).toContain(launched);
        for (const kind of ["mnt", "net", "pid", "user"] as const)
          expect(namespaceOf(agent, kind)).not.toBe(
            namespaceOf(process.pid, kind),
          );
        // One verdict for each of the four issues whose agent was started.
        expect(verdicts).toEqual(Array(4).fill(VERIFIED));
        await world.control("stop", 15);
        await world.event("released", 15);
        expect(isolatedProcesses(suite)).toEqual([]);
        expect(world.attempts(15)).toEqual(["released:stopped"]);
        expect(world.proposals()).toEqual([]);
        expect(forge.branches()).toEqual(["jig/issue-12-1", "jig/issue-13-1"]);
        expect(forge.pulls).toHaveLength(2);
      });
    });
  },
  SLOW,
);
