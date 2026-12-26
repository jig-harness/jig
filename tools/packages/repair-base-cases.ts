// Scope: publish against an advancing base and preserve the round's push fence
// in the installed dispatcher, Hub and effect ledger.
import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import type { Suite } from "./harness/suite.ts";
import { cutsOf, REPO } from "./first-run-fixture.ts";
import { readHub } from "./hub-sources-fixture.ts";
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

const BASE_BRANCH = "hub-1.0";
const POLICY = "pull_requests: { publish: { protected_paths: [] } }";

const GUARD_README =
  "pull_requests: { publish: { protected_paths: ['README.md'] } }";
const DASHBOARD_PREVIEW = { dashboardApproval: true };

function recordBase({ forge, review }: Rounds, policy = POLICY) {
  const sha = forge.commit(BASE_BRANCH, policy, ".config/jig.yaml");
  forge.recordedBase = review.recordedBase = sha;
}

/** A repair whose agent is at work, in a round with a recorded base. */
async function repairAtWork(
  suite: Suite,
  world: Rounds,
  text: string,
  policy?: string,
) {
  recordBase(world, policy);
  world.review.check("FAILURE");
  planRepair(suite, world, text, true);
  await world.tell();
  await agentEvent(suite, "staying");
}

/** A round publishes against the base it was offered for. */
export function recordedBaseCases(getSuite: () => Suite) {
  test.skipIf(isSkipped).each(["advance", "rewrite", "retarget"])(
    "review repair with a recorded base SHA: %s",
    async (change) => {
      const suite = getSuite();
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
              assert(pull, "Missing pull request");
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
              expect(review.replies()).toMatchObject([
                { id: "PRRT_base", replies: ["Clarified it."] },
              ]);
              expect(world.attempts(PULL)).toEqual(["completed"]);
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
}

/** A host that loses its token goes on after the round. */
export function lostTokenCase(getSuite: () => Suite) {
  test.skipIf(isSkipped)(
    "a token that is lost during admission ends its own attempt and not the host",
    async () => {
      const suite = getSuite();
      await withPull(
        suite,
        async (world, serve) => {
          await serve(async () => {
            const { forge, review, publisherToken } = world;
            assert(publisherToken, "Missing publisher token");
            forge.recordedBase = review.recordedBase = forge.commit(
              BASE_BRANCH,
              "From the base.\n",
              "README.md",
            );
            const away = `${publisherToken}.away`;
            forge.beforeRoundRead = () => {
              if (!world.effects(PULL).includes("1 launch possibly-started"))
                return;
              forge.beforeRoundRead = () => undefined;
              renameSync(publisherToken, away);
            };
            planResolution(suite, "The sample, resolved.");
            const pid = world.mainPid();
            await world.tell();
            await world.event("released", PULL);
            renameSync(away, publisherToken);
            expect(world.effects(PULL)).toEqual(["1 launch confirmed-absent"]);
            expect(
              world.events().filter(({ event }) => event === "following"),
            ).toHaveLength(1);
            expect(world.mainPid()).toBe(pid);
          });
        },
        { approval: false },
        BASE_BRANCH,
      );
    },
    SLOW,
  );
}

/** A repair that may not be pushed as it is: a rule now protects its file, or its
 * branch is no longer its own. */
export function heldRepairCases(getSuite: () => Suite) {
  test.skipIf(isSkipped).each(["during the agent run", "after push admission"])(
    "a round waits when the live policy newly protects its file %s",
    async (when) => {
      const suite = getSuite();
      await withPull(
        suite,
        async (world, serve) => {
          await serve(async () => {
            const { forge } = world;
            await repairAtWork(suite, world, "The protected repair.\n");
            const protect = () =>
              forge.commit(BASE_BRANCH, GUARD_README, ".config/jig.yaml");
            if (when === "during the agent run") protect();
            else
              forge.beforeRoundRead = () => {
                if (!world.effects(PULL).includes("1 git.push possibly-sent"))
                  return;
                forge.beforeRoundRead = () => undefined;
                protect();
              };
            signalIsolatedAgent(suite);
            const waiting = await world.waiting(PULL, "approval");
            expect(waiting.waiting?.reason).toContain(
              "now protects a changed file",
            );
            expect(forge.pushes).toBe(1);
            if (when === "after push admission")
              expect(world.effects(PULL)).toContain(
                "1 git.push confirmed-absent",
              );
            expect(
              readHub(
                world.program.config.databasePath,
                (db) =>
                  db
                    .query<{ id: string }, [string]>(
                      "SELECT json_extract(proposal,'$.approvalId') AS id FROM attempt WHERE work_id=?",
                    )
                    .get(PULL)?.id,
              ),
            ).toBe(waiting.id);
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

  test
    .skipIf(isSkipped)
    .each(["before the Hub had the result", "while it waited for approval"])(
    "a round whose branch moved during a restart pushes nothing and says why: %s",
    async (when) => {
      const suite = getSuite();
      await withPull(
        suite,
        async (world, serve) => {
          await serve(async () => {
            const { forge } = world;
            await repairAtWork(
              suite,
              world,
              "The outrun repair.\n",
              GUARD_README,
            );
            let theirs = "";
            const move = () => {
              theirs = forge.commit(BRANCH, "By a person.\n");
            };
            if (when === "while it waited for approval") {
              signalIsolatedAgent(suite);
              await world.waiting(PULL, "approval");
              await world.whileStopped(move);
            } else {
              await world.duringCut(
                { path: "/v1/work/result", has: '"resultKind":"proposal"' },
                () => signalIsolatedAgent(suite),
                move,
              );
            }
            await world.event("released", PULL);
            expect(forge.head(BRANCH)).toBe(theirs);
            expect(forge.pushes).toBe(1);
            expect(world.attempts(PULL)).toEqual(["failed"]);
            expect(world.effects(PULL)).toEqual(["1 launch settled"]);
            expect(world.proposals()).toEqual([]);
            await world.tell();
            await world.says(
              "The pull request's branch moved while the round worked on it",
            );
          });
        },
        {},
        BASE_BRANCH,
      );
    },
    SLOW,
  );
}

/** A round whose offer no longer holds when it starts its agent. */
export function refusedRoundCases(getSuite: () => Suite) {
  test
    .skipIf(isSkipped)
    .each([
      "stale offer",
      "base advance during admission",
      "retarget during admission",
    ])(
    "a conflict never launches an agent for a %s",
    async (change) => {
      const suite = getSuite();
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
            const advance = () =>
              forge.commit(BASE_BRANCH, "More from the base.\n");
            if (change === "stale offer") advance();
            else
              forge.beforeRoundRead = () => {
                if (!world.effects(PULL).includes("1 launch possibly-started"))
                  return;
                forge.beforeRoundRead = () => undefined;
                if (change === "base advance during admission") advance();
                else {
                  const pull = forge.pulls[0];
                  assert(pull, "Missing pull request");
                  Object.assign(pull, { base: "main" });
                }
              };
            planResolution(suite, "The sample, resolved.");
            await world.tell();
            await world.event("released", PULL);
            expect(world.effects(PULL)).toEqual(
              change === "stale offer" ? [] : ["1 launch confirmed-absent"],
            );
            expect(
              world
                .events()
                .filter(
                  ({ event, workId }) => event === "started" && workId === PULL,
                ),
            ).toEqual([]);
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
}

/** Every kill of a repair until its push has arrived. */
export const UNTIL_PUSHED = [
  "before reservation",
  "before consume",
  "after consume",
  "after handover",
] as const;
/** Every kill of a repair after that. */
export const ONCE_PUSHED = [
  "after push",
  "before reconciliation",
  "before reporting the result",
] as const;

export function killedRepairCases(
  getSuite: () => Suite,
  cuts: readonly (
    | (typeof UNTIL_PUSHED)[number]
    | (typeof ONCE_PUSHED)[number]
  )[],
) {
  test.skipIf(isSkipped).each(cuts)(
    "a repair against an advancing base pushes once when killed %s",
    async (cut) => {
      const suite = getSuite();
      await withPull(
        suite,
        async (world, serve) => {
          await serve(async () => {
            const { forge } = world;
            await repairAtWork(
              suite,
              world,
              "The recovered repair.\n",
              GUARD_README,
            );
            forge.commit(BASE_BRANCH, "Unrelated change.\n");
            const kill = () => {
              const pid = world.mainPid();
              expect(pid).toBeGreaterThan(1);
              process.kill(pid, "SIGKILL");
            };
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
                forge.beforePush = () => false;
                kill();
                return false;
              };
            if (cut === "after push")
              forge.afterPush = () => {
                forge.afterPush = () => undefined;
                kill();
              };
            if (cut === "before reconciliation")
              world.killRoundPushBefore("reconcile");
            if (cut === "before reporting the result")
              world.killRoundPushBefore("work/result");
            signalIsolatedAgent(suite);
            const proposal = await world.waiting(PULL, "approval");
            if (cut === "before reservation") kill();
            else world.approve(proposal);
            await world.event("recovered", PULL);
            if (cut === "before reservation")
              world.approve(await world.waiting(PULL, "approval"));
            if (cut === "after handover") {
              // Nothing shows whether the push may still arrive, so the owner
              // says that it does not.
              await world.waiting(PULL, "decision");
              expect(forge.pushes).toBe(1);
              forge.beforePush = () => undefined;
              await world.decideAbsent();
            }
            await world.event("released", PULL);
            expect(forge.pushes).toBe(2);
            expect(forge.show(`${BRANCH}:README.md`)).toBe(
              "The recovered repair.",
            );
            expect(world.effects(PULL)).toContain(
              "1 git.push confirmed-applied",
            );
            expect(world.attempts(PULL)).toEqual(["completed"]);
          });
        },
        DASHBOARD_PREVIEW,
        BASE_BRANCH,
      );
    },
    SLOW,
  );
}

/** One run that is killed at every step after its agent. */
export function killedEveryStepCases(getSuite: () => Suite) {
  test.skipIf(isSkipped).each(["reserve", "consume"] as const)(
    "a round killed at every step after its agent pushes, replies and resolves once (%s)",
    async (admission) => {
      const suite = getSuite();
      await withPull(
        suite,
        async (world, serve) => {
          await serve(async () => {
            const { forge, review } = world;
            const kill = () => process.kill(world.mainPid(), "SIGKILL");
            // A push starts the checks of its commit.
            const checked: string[] = [];
            forge.afterPush = () => {
              checked.push(forge.head(BRANCH));
              kill();
            };
            review.afterReply = () => void kill();
            review.afterResolve = () => void kill();
            const cuts = cutsOf(
              [
                ["git.push", "git-push-applied"],
                ["reply-thread", "forge-write-applied"],
                ["resolve-thread", "forge-write-applied"],
              ],
              admission,
            );
            review.open("PRRT_cut", "Clarify the sample.");
            review.check("SUCCESS");
            planAnswer(suite, world, "PRRT_cut", "Clarified it.", {
              text: "The sample, repaired.\n",
              stays: true,
            });
            await world.tell();
            await agentEvent(suite, "staying");
            world.killAt(cuts);
            signalIsolatedAgent(suite);
            await world.event("recovered", PULL);
            await world.throughCuts(cuts.length);
            await world.event("released", PULL);
            expect(world.cutsLeft()).toEqual([]);
            expect(world.attempts(PULL)).toEqual(["completed"]);
            expect(
              world
                .events()
                .filter(
                  ({ event, workId }) => event === "started" && workId === PULL,
                ),
            ).toHaveLength(1);
            expect(forge.pushes).toBe(2);
            expect(checked).toEqual([forge.head(BRANCH)]);
            expect(forge.show(`${BRANCH}:README.md`)).toBe(
              "The sample, repaired.",
            );
            expect(review.replies()).toEqual([
              { id: "PRRT_cut", isResolved: true, replies: ["Clarified it."] },
            ]);
            expect(review.resolutions).toBe(1);
            expect(
              world
                .effects(PULL)
                .filter((effect) => effect.endsWith("confirmed-applied")),
            ).toEqual([
              "1 git.push confirmed-applied",
              "1 forge.write confirmed-applied",
              "1 forge.write confirmed-applied",
            ]);
            expect(world.locks(PULL)).toEqual([]);
            expect(world.unpublished()).toEqual([]);
          });
        },
        { approval: false, resolveThreads: [REPO] },
      );
    },
    SLOW,
  );
}
