// Scope: the first run as its owner sees it, through the installed programs:
// an offered issue becomes an attempt, a proposal, an approval and one draft
// pull request, and then the next issue does. Whatever is killed, stopped or
// held on the way, there are never two agents, two pushes or two pull requests.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSignIn } from "./harness/codex-account.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import { type FirstRun, openFirstRun, REPO } from "./first-run-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import {
  agentEvent,
  agentLog,
  ancestorsOf,
  isolatedAgents,
  isolatedProcesses,
  namespaceOf,
  planAgent,
  signalIsolatedAgent,
  USAGE_LINE,
} from "./harness/session.ts";
import { TOKENS } from "./hub-sources-fixture.ts";
import { tokenIssuer, tokenRenewer } from "./token-issuer-fixture.ts";
import { SIGN_IN, startSuite, type Suite } from "./harness/suite.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";

const SLOW = 240_000;
/** What the check inside an isolation says when each of its properties holds. */
const VERIFIED =
  "jig: isolation verified: process boundary, file system view, private places, environment, network";
/** The Hub admits nothing in its first six minutes. */
const HOLD_MS = 360_000;

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("the first run");

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

const started = () =>
  agentLog(suite).filter(({ event }) => event === "started").length;

/** What the agent leaves of an issue, at once or when it is told to. */
function plan(world: FirstRun, text: string, stays = false, base = "main") {
  planAgent(suite, {
    files: {
      "a.patch": world.forge.patchOf(text, base),
      "pr.json": JSON.stringify({
        title: text.trim(),
        body: "Why.",
        draft: true,
      }),
      "jig-result.json": JSON.stringify({
        schema: "jig-worker-result/v1",
        summary: "Said more.",
        artifacts: [
          { artifactId: "patch", kind: "patch", relativePath: "a.patch" },
          { artifactId: "pr", kind: "pr-draft", relativePath: "pr.json" },
        ],
        proposedBranch: "main",
      }),
    },
    stdout: USAGE_LINE,
    ...(stays ? { stays: "until signalled" } : {}),
  });
}

/** The programs whose host joins with `slots`, whatever its limit is. */
const enrolling = (program: Program, slots: number): Program => ({
  ...program,
  enrollment(...place) {
    const programs = program.enrollment(...place);
    return {
      ...programs,
      join: () =>
        programs.join({
          role: "dispatcher",
          label: "runner",
          scope: { repositories: [REPO], queues: ["default"] },
          slots,
        }),
    };
  },
});

/** Everything set up, with the Hub's first minutes over. */
async function withFirstRun(
  run: (
    world: FirstRun,
    serve: (
      walk: () => Promise<void>,
      options?: { crash?: boolean; clockOffsetMs?: number },
    ) => Promise<unknown>,
    program: Program,
  ) => Promise<void>,
  baseBranch?: string,
  extra?: Parameters<typeof openFirstRun>[3],
  enrolledSlots = 1,
) {
  await withProgram(async (program: Program) => {
    const { config, clock } = program;
    await using world = await openFirstRun(
      suite,
      enrolling(program, enrolledSlots),
      {},
      extra,
    );
    const { sources } = world;
    if (baseBranch !== undefined)
      for (const repo of sources.github.repositories)
        Object.assign(repo, { baseBranch });
    await using anchor = await provisionAnchor(postgres ?? "");
    writeFileSync(config.recoveryUrlFile, anchor.writer);
    writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
    program.run("provision", { sources });
    clock.set(-HOLD_MS);
    await run(
      world,
      (walk, { clockOffsetMs = 0, ...options } = {}) =>
        program.serve(
          async (listeners) => {
            world.hubIsAt(listeners);
            clock.set(clockOffsetMs);
            await walk();
          },
          { ...world.apis.start, overrides: { sources }, ...options },
        ),
      program,
    );
  });
}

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

        // The dispatcher restarts while GitHub refuses its token. The attempt
        // is over, and what its agent made is still there.
        world.openIssue(15);
        plan(world, "The sample, kept.\n");
        forge.refusesToken = true;
        await world.dispatch(15);
        await world.event("waiting", 15);
        world.restartUnit();
        await world.event("released", 15);
        expect(world.unpublished()).toContainEqual(
          expect.stringContaining("+The sample, kept."),
        );
        expect(forge.pushes).toBe(3);
      });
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

test.skipIf(isSkipped)(
  "work on at the host's limit while finished results wait for a hold to end",
  async () => {
    const run: Parameters<typeof withFirstRun>[0] = async (world, serve) => {
      const { forge } = world;
      /** Bring an issue to an approved result that its hold keeps back. */
      const holdResult = async (issue: number) => {
        world.openIssue(issue);
        plan(world, `The sample, for ${issue}.\n`);
        await world.dispatch(issue);
        const proposal = await world.waiting(issue, "approval");
        await world.control("hold", issue);
        world.approve(proposal);
        await world.waiting(issue, "release");
      };
      await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");
        // The host's limit is one, and each result here is held.
        await holdResult(12);
        await holdResult(13);
        expect(forge.pushes).toBe(0);

        // One hold ends while no dispatcher runs, the other one stands.
        await world.duringRestart(() => world.control("release", 13));
        await world.event("released", 13);
        expect(forge.branches()).toEqual(["jig/issue-13-1"]);
        world.openIssue(14);
        plan(world, "The sample, while others wait.\n", true);
        await world.dispatch(14);
        await agentEvent(suite, "staying");
        // An agent that runs takes the one place.
        world.openIssue(15);
        expect(await world.dispatch(15, 1)).toStartWith("hosts-busy:");

        // The other result is published beside the agent, and once.
        await world.control("release", 12);
        await world.event("released", 12);
        expect(isolatedAgents(suite)).toHaveLength(1);
        expect(world.attempts(14)).toEqual([null]);
        for (const issue of [12, 13]) {
          expect(world.attempts(issue)).toEqual(["completed"]);
          expect(world.effects(issue)).toEqual([
            "1 launch settled",
            "1 git.push confirmed-applied",
            "1 forge.write confirmed-applied",
          ]);
        }
        expect(forge.pushes).toBe(2);
        expect(forge.pulls).toHaveLength(2);
        await world.control("stop", 14);
        await world.event("released", 14);
        expect(
          world.events().filter(({ event }) => event === "started"),
        ).toHaveLength(3);
      });
    };
    await withFirstRun(run, undefined, undefined, 4);
  },
  SLOW,
);

const recoveryCuts = [
  ["before the push was admitted", "beforeConsume", "published"],
  ["before the push", "beforePush", "missing"],
  ["after the push", "afterPush", "published"],
  ["after the forge accepted the draft", "afterPull", "published"],
  ["before the Hub heard of the draft", "beforeReport", "published"],
  ["with the branch deleted", "afterPush", "missing"],
  ["with the branch replaced", "afterPush", "moved"],
  ["with a stop", "afterPush", "stopped"],
  ["with a hold", "afterPush", "held"],
  ["with an expired lease", "afterPush", "lost"],
] as const;

test.skipIf(isSkipped).each(recoveryCuts)(
  "recover an approved attempt after SIGKILL %s",
  async (name, cut, outcome) => {
    const baseBranch = name === "after the push" ? "hub-1.0" : "main";
    await withFirstRun(
      async (world, serve) => {
        if (baseBranch !== "main")
          world.apis.state.branches = {
            [baseBranch]: world.forge.fork(
              baseBranch,
              "The integration branch.\n",
            ),
          };
        await serve(async () => {
          await world.enroll();
          world.startUnit();
          await world.event("following");
          const issue = 12;
          const branch = "jig/issue-12-1";
          const { forge } = world;
          const priorBranches = forge.branches();
          const kill = async () => {
            expect(world.locks(issue).length).toBeGreaterThan(0);
            process.kill(world.mainPid(), "SIGKILL");
          };
          if (cut === "beforePush")
            forge.beforePush = async () => {
              await kill();
              // The request died before the forge accepted its write.
              return false;
            };
          if (cut === "afterPush")
            forge.afterPush = () => {
              expect(world.locks(issue).length).toBeGreaterThan(0);
              return world.duringRestart(async () => {
                if (outcome === "missing") forge.replaceBranch(branch);
                if (outcome === "moved")
                  forge.replaceBranch(branch, forge.baseSha);
                if (outcome === "stopped") await world.control("stop", issue);
                if (outcome === "held") await world.control("hold", issue);
                if (outcome === "lost") world.expireLease();
              });
            };
          if (cut === "afterPull")
            forge.afterPull = () => {
              forge.hidePulls = true;
              return kill();
            };
          if (cut === "beforeReport") world.killBeforePullReport();

          world.openIssue(issue);
          plan(world, "The approved change.\n", false, baseBranch);
          await world.dispatch(issue);
          const proposal = await world.waiting(issue, "approval");
          if (cut === "beforeConsume") world.killRoundPushBefore("consume");
          world.approve(proposal);
          await world.event("recovered", issue);

          if (cut === "afterPull") {
            await world.waiting(issue, "decision");
            expect(forge.pulls).toHaveLength(1);
            expect(world.locks(issue).length).toBeGreaterThan(0);
            forge.hidePulls = false;
          }
          if (outcome === "held") {
            await world.waiting(issue, "release");
            expect(forge.pulls).toEqual([]);
            expect(world.locks(issue).length).toBeGreaterThan(0);
            let heldAfterAdmission = false;
            forge.beforePullRead = async () => {
              if (
                heldAfterAdmission ||
                !world.effects(issue).includes("1 forge.write possibly-sent")
              )
                return;
              heldAfterAdmission = true;
              await world.control("hold", issue);
              // Wait for a post-hold renewal to commit, then a second one so
              // the dispatcher's sequential renewal loop has certainly applied
              // the held reply before this forge read returns.
              const afterHold = world.leaseExpiry(issue);
              const firstHeld = await eventually(
                "the dispatcher renews the held lease",
                () => {
                  const next = world.leaseExpiry(issue);
                  return next > afterHold ? next : false;
                },
              );
              await eventually(
                "the dispatcher applies the held lease renewal",
                () => world.leaseExpiry(issue) > firstHeld,
              );
            };
            await world.control("release", issue);
            await eventually(
              "the publisher waits after yielding the draft admission",
              () =>
                world.effects(issue).includes("1 forge.write confirmed-absent"),
            );
            expect(forge.pulls).toEqual([]);
            await world.control("release", issue);
          }
          await world.event("released", issue);
          expect(
            world.events().filter(({ event }) => event === "started"),
          ).toHaveLength(1);
          expect(forge.pushes).toBe(cut === "beforePush" ? 0 : 1);

          if (outcome === "published" || outcome === "held") {
            expect(forge.pulls).toMatchObject([
              { draft: true, head: branch, base: baseBranch },
            ]);
            expect(forge.branches()).toEqual([...priorBranches, branch].sort());
            expect(world.attempts(issue)).toEqual(["completed"]);
            expect(world.effects(issue)).toEqual([
              "1 launch settled",
              ...(cut === "beforeConsume" ? ["1 git.push abandoned"] : []),
              "1 git.push confirmed-applied",
              ...(outcome === "held" ? ["1 forge.write confirmed-absent"] : []),
              "1 forge.write confirmed-applied",
            ]);
            expect(world.locks(issue)).toEqual([]);
            return;
          }

          expect(forge.pulls).toEqual([]);
          if (outcome === "missing" || outcome === "moved") {
            expect(world.attempts(issue)).toEqual(["refused"]);
            const shown = JSON.stringify(await world.work(issue));
            expect(shown).toContain(
              outcome === "missing"
                ? "The approved branch is missing"
                : "The approved branch no longer points to the approved commit",
            );
            expect(world.locks(issue).length).toBeGreaterThan(0);
          } else {
            expect(world.attempts(issue)).toEqual([
              outcome === "stopped"
                ? "released:stopped"
                : "released:host-shutdown",
            ]);
            expect((await world.event("stopping", issue)).reason).toBe(
              outcome === "stopped" ? "work-stopped" : "lease-expired",
            );
          }
        });
      },
      baseBranch === "main" ? undefined : baseBranch,
    );
  },
  SLOW,
);

/** Longer than the minute in which a token starts nothing more. */
const TOKEN_MS = 75_000;

test.skipIf(isSkipped)(
  "outlive every token while a timer renews them, and wait when none does",
  async () => {
    await withFirstRun(async (world, serve, program) => {
      const { apis, forge, sources } = world;
      const app = tokenIssuer();
      app.lifeMs = TOKEN_MS;
      const files = {
        registry: sources.registryTokenFile,
        github: sources.github.tokenFile,
        publisher: world.publisherToken,
      };
      const { renew } = tokenRenewer(
        program.cwd,
        app,
        apis.start.env.JIG_TEST_SOURCES_URL,
        Object.entries(files).map(([name, file]) => ({
          file,
          repositories: [name],
          permissions: { contents: name === "publisher" ? "write" : "read" },
        })),
      );
      /** What a token that still lives was made for. */
      const purpose = (token: string) => {
        const found = app.issued.find((one) => one.token === token);
        return found && app.isLive(token)
          ? (found.asked as { repositories: string[] }).repositories[0]
          : undefined;
      };
      apis.state.app = app.answer;
      apis.state.standsFor = (authorization) => {
        if (authorization?.includes(TOKENS.linear)) return authorization;
        const name = purpose(authorization?.replace("Bearer ", "") ?? "");
        return name === "registry" || name === "github"
          ? `Bearer ${TOKENS[name]}`
          : null;
      };
      forge.isKnown = (token) => purpose(token) === "publisher";

      const runs = [await renew()];
      expect(runs[0]).toMatchObject({ exitCode: 0, stderr: "" });
      const stop = new AbortController();
      const timer = (async () => {
        while (!stop.signal.aborted) {
          await Bun.sleep(10_000);
          runs.push(await renew());
        }
      })();
      const logs = await serve(async () => {
        await world.enroll();
        world.startUnit();
        await world.event("following");
        world.openIssue(12);
        plan(world, "The sample, and more.\n");
        await world.dispatch(12);
        const proposal = await world.waiting(12, "approval");

        forge.afterPush = () => world.control("hold", 12);
        world.approve(proposal);
        await world.waiting(12, "release");
        expect(forge.pushes).toBe(1);

        // Nothing renews them now, between the push and the pull request.
        app.refuses = 500;
        await eventually(
          "the end of the last",
          () => app.issued.every(({ token }) => !app.isLive(token)),
          TOKEN_MS,
        );
        await world.control("release", 12);
        const { waiting } = await world.waiting(12, "forge");
        expect(waiting?.reason).toMatch(/^The forge token ends at 20/);
        await Bun.sleep(15_000);
        expect(world.proposals()[0]?.waiting?.for).toBe("forge");
        expect(forge.pulls).toEqual([]);

        app.refuses = undefined;
        await world.event("released", 12);
        expect(world.attempts(12)).toEqual(["completed"]);
        expect(world.effects(12)).toEqual([
          "1 launch settled",
          "1 git.push confirmed-applied",
          "1 forge.write confirmed-applied",
        ]);
        expect(forge.pulls).toHaveLength(1);
        expect(forge.pushes).toBe(1);
      });
      stop.abort();
      await timer;
      const failed = runs.filter(({ exitCode }) => exitCode !== 0);
      expect(failed.length).toBeGreaterThan(0);
      for (const { stderr } of failed) {
        expect(stderr).toContain('"reason":"GitHub answered 500"');
        expect(stderr).toMatch(/"currentTokenEndsAt":"20/);
      }
      expect(JSON.stringify([logs, runs, world.output()])).not.toMatch(
        /ghs_|PRIVATE KEY|eyJ/,
      );
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "claim and publish from the configured base after it changes",
  async () => {
    await withFirstRun(async (world, serve) => {
      const { forge, sources } = world;
      const main = forge.baseSha;
      const base = forge.fork("hub-1.0", "The integration branch.\n");
      world.apis.state.branches = { "hub-1.0": base };
      await serve(
        async () => {
          await world.enroll();
          world.startUnit();
          await world.event("following");
          world.openIssue(12);
          plan(world, "The integration branch, updated.\n", false, "hub-1.0");
          await world.dispatch(12);
          await world.waiting(12, "approval");
        },
        { crash: true },
      );
      for (const repo of sources.github.repositories)
        Object.assign(repo, { baseBranch: "main" });
      await serve(async () => {
        world.approve(await world.waiting(12, "approval"));
        await world.event("released", 12);
        expect(world.attempts(12)).toEqual(["completed"]);
        expect(forge.pulls).toMatchObject([
          { base: "hub-1.0", head: "jig/issue-12-1" },
        ]);
        expect(forge.show("-s", "--format=%P", "jig/issue-12-1")).toBe(base);
        expect(forge.head("hub-1.0")).toBe(base);
        expect(forge.head("main")).toBe(main);
      });
    }, "hub-1.0");
  },
  SLOW,
);

for (const [branch, reason] of [
  ["missing", "does not exist"],
  ["jig/issue-12-1", "reserved for managed work"],
] as const) {
  test.skipIf(isSkipped)(
    `refuse the managed base ${branch} before claim`,
    async () => {
      await withFirstRun(async (world, serve) => {
        await serve(async () => {
          await world.enroll();
          world.openIssue(12);
          expect(await world.dispatch(12, 1)).toContain(reason);
          expect(JSON.stringify(await world.work(12))).toContain(reason);
          expect(world.attempts(12)).toEqual([]);
          expect(world.effects(12)).toEqual([]);
        });
      }, branch);
    },
    SLOW,
  );
}
