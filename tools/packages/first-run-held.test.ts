// Scope: a first run that may not go on, through the installed programs: its
// owner holds it, or its managed base cannot be used.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { HELD, recoveryCases } from "./first-run-recovery-cases.ts";
import { firstRunOf, isSkipped, SLOW } from "./first-run-walkthrough.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { withFirstRun } = firstRunOf(() => suite);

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
