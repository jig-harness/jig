// Scope: repair rounds that resolve a conflict while the base or the branch
// moves, through the installed programs. Nobody's commit is overwritten.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { agentEvent, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  BRANCH,
  isSkipped,
  parents,
  PULL,
  roundsOf,
  SLOW,
} from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { planResolution, withPull } = roundsOf(() => suite);

test.skipIf(isSkipped)(
  "a conflict merge against an older base publishes after the base advances and starts no new round when it does not conflict",
  async () => {
    await withPull(async (world, serve) => {
      const { forge } = world;
      await serve(async () => {
        const first = forge.head(BRANCH);
        forge.commit("main", "Something else.\n");
        const older = forge.commit("main", "The other sample.\n", "README.md");

        planResolution("The sample, outdated.", { stays: true });
        await world.tell();
        await agentEvent(suite, "staying");
        const [snapshot = "{}"] = world.snapshots();
        expect(JSON.parse(snapshot).pr).toEqual({
          prNumber: 41,
          branch: BRANCH,
          headSha: first,
          baseSha: older,
          mergeableState: "dirty",
        });
        await world.says(
          "Resolving a conflict: round 1 of 5 (Claude, claude-sonnet-5-5) is running",
        );

        // The base moves while the round works. The round still merges the base
        // it was offered for, and the pushed merge does not conflict with the
        // newer base.
        forge.commit("main", "And more.\n", "MORE.md");
        signalIsolatedAgent(suite);
        world.approve(await world.waiting(PULL, "approval"));
        await world.event("released", PULL);
        expect(parents(world)).toEqual([first, older]);
        expect(forge.show(`${BRANCH}:README.md`)).toBe("The sample, outdated.");
        expect(forge.conflicts(BRANCH)).toBe(false);
        expect(forge.pushes).toBe(2);
        expect(world.attempts(PULL)).toEqual(["completed"]);
        await world.tell();
        expect(world.attempts(PULL)).toEqual(["completed"]);
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a conflict merge against an older base starts another round when the base still conflicts",
  async () => {
    await withPull(async (world, serve) => {
      const { forge } = world;
      await serve(async () => {
        const first = forge.head(BRANCH);
        const older = forge.commit("main", "The other sample.\n", "README.md");

        planResolution("The first resolution.", { stays: true });
        await world.tell();
        await agentEvent(suite, "staying");
        // The base changes the same file another way while the round works.
        const base = forge.commit("main", "A newer sample.\n", "README.md");
        signalIsolatedAgent(suite);
        world.approve(await world.waiting(PULL, "approval"));
        await world.event("released", PULL);
        const pushed = forge.head(BRANCH);
        expect(parents(world)).toEqual([first, older]);
        expect(pushed).not.toBe(first);
        expect(forge.conflicts(BRANCH)).toBe(true);
        expect(forge.pushes).toBe(2);

        // The forge reports the same commit still conflicts, so another round
        // starts from the pushed head and the newer base.
        planResolution("The newer sample, resolved.");
        await world.tell();
        await world.says(
          "Resolving a conflict: round 2 of 5 (Claude, claude-sonnet-5-5) is running",
        );
        world.approve(await world.waiting(PULL, "approval"));
        await world.event("released", PULL, 2);
        expect(parents(world)).toEqual([pushed, base]);
        expect(forge.show(`${BRANCH}:README.md`)).toBe(
          "The newer sample, resolved.",
        );
        expect(forge.conflicts(BRANCH)).toBe(false);
        expect(forge.pushes).toBe(3);
      });
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a conflict round whose branch moved while it worked pushes nothing",
  async () => {
    await withPull(async (world, serve) => {
      const { forge } = world;
      await serve(async () => {
        forge.commit("main", "The other sample.\n", "README.md");
        planResolution("The sample, resolved.", { stays: true });
        await world.tell();
        await agentEvent(suite, "staying");
        const theirs = forge.commit(BRANCH, "By a person.\n", "THEIRS.md");
        planResolution("The sample, resolved.");
        signalIsolatedAgent(suite);
        await world.event("released", PULL);
        expect(forge.head(BRANCH)).toBe(theirs);
        expect(forge.pushes).toBe(1);
        expect(world.attempts(PULL)).toEqual(["failed"]);
        await world.tell();
        await world.says(
          "The pull request's branch moved while the round worked on it",
        );
      });
    });
  },
  SLOW,
);
