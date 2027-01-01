// A repair stops when its branch moved during the restart.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  BASE_BRANCH,
  GUARD_README,
  repairAtWork,
} from "./repair-base-cases.ts";
import {
  BRANCH,
  isSkipped,
  PULL,
  SLOW,
  withPull,
} from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

test
  .skipIf(isSkipped)
  .each(["before the Hub had the result", "while it waited for approval"])(
  "a round whose branch moved during a restart pushes nothing and says why: %s",
  async (when) => {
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
