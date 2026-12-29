// Scope: a first run that may not go on, through the installed programs: its
// owner holds it, or its managed base cannot be used.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { HELD, recoveryCases } from "./first-run-recovery-cases.ts";
import { firstRunOf, isSkipped, SLOW } from "./first-run-walkthrough.ts";
import { agentEvent, isolatedAgents } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { plan, withFirstRun } = firstRunOf(() => suite);

recoveryCases(() => suite, HELD);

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
