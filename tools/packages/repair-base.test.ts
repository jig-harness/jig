// Scope: publish against an advancing base and preserve the round's push fence
// in the installed dispatcher, Hub and effect ledger.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  BRANCH,
  PULL,
  SLOW,
  isSkipped,
  planAnswer,
  planRepair,
  planResolution,
  withPull,
  type Rounds,
} from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

const BASE_BRANCH = "hub-1.0";
const POLICY = "pull_requests: { merge: { protected_paths: [] } }";

const GUARD_README =
  "pull_requests: { merge: { protected_paths: ['README.md'] } }";
const DASHBOARD_PREVIEW = { dashboardApproval: true };

function recordBase({ forge, review }: Rounds, policy = POLICY) {
  const sha = forge.commit(BASE_BRANCH, policy, ".config/jig.yaml");
  forge.recordedBase = review.recordedBase = sha;
}

test.skipIf(isSkipped).each(["advance", "rewrite", "retarget"])(
  "review repair with a recorded base SHA: %s",
  async (change) => {
    await withPull(
      suite,
      async (world, serve) => {
        await serve(async () => {
          const { forge, review } = world;
          recordBase(world, GUARD_README);
          const head = forge.head(BRANCH);
          review.open("PRRT_base", "Clarify the sample.");
          review.check("FAILURE");
          planAnswer(suite, world, "PRRT_base", "Clarified it.", {
            text: "The sample, repaired.\n",
            stays: true,
          });
          await world.tell();
          await agentEvent(suite, "staying");
          if (change === "retarget") {
            const pull = forge.pulls[0];
            if (!pull) throw new Error("Missing pull request");
            forge.pulls[0] = { ...pull, base: "main" };
          } else if (change === "rewrite") {
            forge.replaceBranch(BASE_BRANCH, forge.baseSha);
          } else {
            forge.commit(BASE_BRANCH, "Unrelated change.\n");
          }
          signalIsolatedAgent(suite);
          if (change === "rewrite" || change === "retarget") {
            const finished = await world.event("finished", PULL);
            expect(finished.reason).toBe(
              change === "rewrite"
                ? "The base branch no longer contains the round's recorded base commit"
                : "The pull request was retargeted to a different base branch",
            );
            await world.event("released", PULL);
            // A fresh read still describes the same comparison to the Hub.
            await world.tell();
            await world.says("head or base changes");
            expect(world.attempts(PULL)).toHaveLength(1);
            expect(forge.head(BRANCH)).toBe(head);
            expect(forge.pushes).toBe(1);
          } else {
            await world.approveRound();
            await world.event("released", PULL);
            expect(forge.show(`${BRANCH}:README.md`)).toBe(
              "The sample, repaired.",
            );
            expect(forge.pushes).toBe(2);
            expect(
              world
                .effects(PULL)
                .filter((effect) => effect.includes("git.push")),
            ).toEqual(["1 git.push confirmed-applied"]);
          }
        });
      },
      DASHBOARD_PREVIEW,
      BASE_BRANCH,
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a conflict whose recorded base is stale never launches an agent",
  async () => {
    await withPull(
      suite,
      async (world, serve) => {
        await serve(async () => {
          const { forge, review } = world;
          const old = forge.commit(
            BASE_BRANCH,
            "From the base.\n",
            "README.md",
          );
          forge.recordedBase = review.recordedBase = old;
          forge.commit(BASE_BRANCH, "More from the base.\n");
          planResolution(suite, "The sample, resolved.");
          await world.tell();
          await world.event("released", PULL);
          expect(world.effects(PULL)).toEqual([]);
          await world.tell();
          await world.says("head or base changes");
          expect(world.attempts(PULL)).toHaveLength(1);
          expect(forge.pushes).toBe(1);
        });
      },
      { approval: false },
      BASE_BRANCH,
    );
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a round waits when the live policy newly protects its file",
  async () => {
    await withPull(
      suite,
      async (world, serve) => {
        await serve(async () => {
          const { forge, review } = world;
          recordBase(world);
          review.check("FAILURE");
          planRepair(suite, world, "The protected repair.\n", true);
          await world.tell();
          await agentEvent(suite, "staying");
          forge.beforeRoundRead = () => {
            if (!world.effects(PULL).includes("1 git.push possibly-sent"))
              return;
            forge.beforeRoundRead = () => undefined;
            forge.commit(BASE_BRANCH, GUARD_README, ".config/jig.yaml");
          };
          signalIsolatedAgent(suite);
          const waiting = await world.waiting(PULL, "approval");
          expect(waiting.waiting?.reason).toContain(
            "now protects a changed file",
          );
          expect(forge.pushes).toBe(1);
          world.approve(waiting);
          await world.event("released", PULL);
          expect(forge.show(`${BRANCH}:README.md`)).toBe(
            "The protected repair.",
          );
          expect(forge.pushes).toBe(2);
        });
      },
      { approval: false },
      BASE_BRANCH,
    );
  },
  SLOW,
);

const cuts = [
  ["before reservation", false],
  ["before consume", false],
  ["after consume", false],
  ["after handover", false],
  ["after push", true],
  ["before reconciliation", true],
  ["before reporting the result", true],
] as const;

test.skipIf(isSkipped).each(cuts)(
  "a repair against an advancing base pushes at most once when killed %s",
  async (cut, applied) => {
    await withPull(
      suite,
      async (world, serve) => {
        await serve(async () => {
          const { forge, review } = world;
          recordBase(world, GUARD_README);
          const head = forge.head(BRANCH);
          review.check("FAILURE");
          planRepair(suite, world, "The recovered repair.\n", true);
          await world.tell();
          await agentEvent(suite, "staying");
          forge.commit(BASE_BRANCH, "Unrelated change.\n");
          const kill = () => void process.kill(world.mainPid(), "SIGKILL");
          if (cut === "before consume") world.killRoundPushBefore("consume");
          if (cut === "after consume")
            forge.beforeRoundRead = () => {
              if (!world.effects(PULL).includes("1 git.push possibly-sent"))
                return;
              forge.beforeRoundRead = () => undefined;
              kill();
            };
          if (cut === "after handover")
            forge.beforePush = () => {
              kill();
              return false;
            };
          if (cut === "after push") forge.afterPush = kill;
          if (cut === "before reconciliation")
            world.killRoundPushBefore("reconcile");
          if (cut === "before reporting the result")
            world.killRoundPushBefore("work/result");
          signalIsolatedAgent(suite);
          const proposal = await world.waiting(PULL, "approval");
          if (cut === "before reservation") kill();
          else world.approve(proposal);
          await world.event("recovered", PULL);
          await world.event("released", PULL);
          expect(forge.pushes).toBe(applied ? 2 : 1);
          if (applied) {
            expect(forge.show(`${BRANCH}:README.md`)).toBe(
              "The recovered repair.",
            );
            expect(world.effects(PULL)).toContain(
              "1 git.push confirmed-applied",
            );
          } else {
            expect(forge.head(BRANCH)).toBe(head);
          }
          expect(world.attempts(PULL)).toHaveLength(1);
        });
      },
      DASHBOARD_PREVIEW,
      BASE_BRANCH,
    );
  },
  SLOW,
);
