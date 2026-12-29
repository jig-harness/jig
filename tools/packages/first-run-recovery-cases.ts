// Scope: an approved attempt of a first run whose dispatcher is killed on the
// way to its draft, in the installed dispatcher, Hub and effect ledger.
import { expect, test } from "bun:test";
import { byCodeUnit } from "../../plugin/shared/code-unit-order.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import type { FirstRun } from "./first-run-fixture.ts";
import { firstRunOf, isSkipped, SLOW } from "./first-run-walkthrough.ts";
import type { Suite } from "./harness/suite.ts";

type Cut =
  | "beforeConsume"
  | "beforePush"
  | "afterPush"
  | "afterPull"
  | "beforeReport";
type Outcome = "published" | "missing" | "moved" | "stopped" | "held" | "lost";
type Recovery = readonly [name: string, cut: Cut, outcome: Outcome];

/** The forge has what the dead dispatcher left there, and the draft follows. */
export const LEFT_ALONE: readonly Recovery[] = [
  ["before the push was admitted", "beforeConsume", "published"],
  ["after the push", "afterPush", "published"],
  ["after the forge accepted the draft", "afterPull", "published"],
  ["before the Hub heard of the draft", "beforeReport", "published"],
];

/** The branch is not the approved one, or the work or its lease ended
 * meanwhile, and there is no draft. */
export const CHANGED: readonly Recovery[] = [
  ["before the push", "beforePush", "missing"],
  ["with the branch deleted", "afterPush", "missing"],
  ["with the branch replaced", "afterPush", "moved"],
  ["with a stop", "afterPush", "stopped"],
  ["with an expired lease", "afterPush", "lost"],
];

/** Its owner holds the work, and releases it. */
export const HELD: readonly Recovery[] = [["with a hold", "afterPush", "held"]];

const ISSUE = 12;
const PROPOSED = "jig/issue-12-1";

/** Kills the dispatcher at `cut`, and leaves the forge or the work as
 * `outcome` asks. */
function killAt(world: FirstRun, cut: Cut, outcome: Outcome) {
  const { forge } = world;
  const kill = async () => {
    expect(world.locks(ISSUE).length).toBeGreaterThan(0);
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
      expect(world.locks(ISSUE).length).toBeGreaterThan(0);
      return world.duringRestart(() => changeMeanwhile(world, outcome));
    };
  if (cut === "afterPull")
    forge.afterPull = () => {
      forge.hidePulls = true;
      return kill();
    };
  if (cut === "beforeReport") world.killBeforePullReport();
}

async function changeMeanwhile(world: FirstRun, outcome: Outcome) {
  const { forge } = world;
  if (outcome === "missing") forge.replaceBranch(PROPOSED);
  if (outcome === "moved") forge.replaceBranch(PROPOSED, forge.baseSha);
  if (outcome === "stopped") await world.control("stop", ISSUE);
  if (outcome === "held") await world.control("hold", ISSUE);
  if (outcome === "lost") world.expireLease();
}

/** Releases the held work, holds it once more while the publisher may already
 * have sent its draft, and releases it again. */
async function releaseHeldTwice(world: FirstRun) {
  const { forge } = world;
  await world.waiting(ISSUE, "release");
  expect(forge.pulls).toEqual([]);
  expect(world.locks(ISSUE).length).toBeGreaterThan(0);
  let heldAfterAdmission = false;
  forge.beforePullRead = async () => {
    if (
      heldAfterAdmission ||
      !world.effects(ISSUE).includes("1 forge.write possibly-sent")
    )
      return;
    heldAfterAdmission = true;
    await world.control("hold", ISSUE);
    // Wait for a post-hold renewal to commit, then a second one so
    // the dispatcher's sequential renewal loop has certainly applied
    // the held reply before this forge read returns.
    const afterHold = world.leaseExpiry(ISSUE);
    const firstHeld = await eventually(
      "the dispatcher renews the held lease",
      () => {
        const next = world.leaseExpiry(ISSUE);
        return next > afterHold ? next : false;
      },
    );
    await eventually(
      "the dispatcher applies the held lease renewal",
      () => world.leaseExpiry(ISSUE) > firstHeld,
    );
  };
  await world.control("release", ISSUE);
  await eventually(
    "the publisher waits after yielding the draft admission",
    () => world.effects(ISSUE).includes("1 forge.write confirmed-absent"),
  );
  expect(forge.pulls).toEqual([]);
  await world.control("release", ISSUE);
}

function expectPublished(
  world: FirstRun,
  cut: Cut,
  outcome: Outcome,
  baseBranch: string,
  priorBranches: readonly string[],
) {
  const { forge } = world;
  expect(forge.pulls).toMatchObject([
    { draft: true, head: PROPOSED, base: baseBranch },
  ]);
  expect(forge.branches()).toEqual(
    [...priorBranches, PROPOSED].sort(byCodeUnit),
  );
  expect(world.attempts(ISSUE)).toEqual(["completed"]);
  expect(world.effects(ISSUE)).toEqual([
    "1 launch settled",
    ...(cut === "beforeConsume" ? ["1 git.push abandoned"] : []),
    "1 git.push confirmed-applied",
    ...(outcome === "held" ? ["1 forge.write confirmed-absent"] : []),
    "1 forge.write confirmed-applied",
  ]);
  expect(world.locks(ISSUE)).toEqual([]);
}

/** The branch of the approved change is gone or another one. */
async function expectRefused(world: FirstRun, outcome: "missing" | "moved") {
  expect(world.attempts(ISSUE)).toEqual(["refused"]);
  const shown = JSON.stringify(await world.work(ISSUE));
  expect(shown).toContain(
    outcome === "missing"
      ? "The approved branch is missing"
      : "The approved branch no longer points to the approved commit",
  );
  expect(world.locks(ISSUE).length).toBeGreaterThan(0);
}

async function expectReleased(world: FirstRun, outcome: Outcome) {
  expect(world.attempts(ISSUE)).toEqual([
    outcome === "stopped" ? "released:stopped" : "released:host-shutdown",
  ]);
  expect((await world.event("stopping", ISSUE)).reason).toBe(
    outcome === "stopped" ? "work-stopped" : "lease-expired",
  );
}

export function recoveryCases(
  getSuite: () => Suite,
  cuts: readonly Recovery[],
) {
  const { plan, withFirstRun } = firstRunOf(getSuite);

  test.skipIf(isSkipped).each(cuts)(
    "recover an approved attempt after SIGKILL %s",
    async (name, cut, outcome) => {
      const baseBranch = name === "after the push" ? "hub-1.0" : "main";
      await withFirstRun(
        async (world, serve) => {
          const { forge } = world;
          if (baseBranch !== "main")
            world.apis.state.branches = {
              [baseBranch]: forge.fork(baseBranch, "The integration branch.\n"),
            };
          await serve(async () => {
            await world.enroll();
            world.startUnit();
            await world.event("following");
            const priorBranches = forge.branches();
            killAt(world, cut, outcome);

            world.openIssue(ISSUE);
            plan(world, "The approved change.\n", false, baseBranch);
            await world.dispatch(ISSUE);
            const proposal = await world.waiting(ISSUE, "approval");
            if (cut === "beforeConsume") world.killRoundPushBefore("consume");
            world.approve(proposal);
            await world.event("recovered", ISSUE);

            if (cut === "afterPull") {
              await world.waiting(ISSUE, "decision");
              expect(forge.pulls).toHaveLength(1);
              expect(world.locks(ISSUE).length).toBeGreaterThan(0);
              forge.hidePulls = false;
            }
            if (outcome === "held") await releaseHeldTwice(world);
            await world.event("released", ISSUE);
            expect(
              world.events().filter(({ event }) => event === "started"),
            ).toHaveLength(1);
            expect(forge.pushes).toBe(cut === "beforePush" ? 0 : 1);

            if (outcome === "published" || outcome === "held")
              return expectPublished(
                world,
                cut,
                outcome,
                baseBranch,
                priorBranches,
              );
            expect(forge.pulls).toEqual([]);
            if (outcome === "missing" || outcome === "moved")
              await expectRefused(world, outcome);
            else await expectReleased(world, outcome);
          });
        },
        baseBranch === "main" ? undefined : baseBranch,
      );
    },
    SLOW,
  );
}
