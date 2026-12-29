// Scope: a repair round whose lease ends while it waits for the Hub, through the
// installed programs. The Hub offers the pull request once more.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventually } from "./dispatcher-host-fixture.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import {
  isSkipped,
  PULL,
  replyOf,
  roundsOf,
  SLOW,
} from "./repair-rounds-fixture.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { planAnswer, withPull } = roundsOf(() => suite);

test.skipIf(isSkipped)(
  "a repair round waiting for evidence lapses and is offered once more",
  async () => {
    await withPull(async (world, serve) => {
      const preload = join(world.cwd, "lapse-sooner.js");
      // Shorten the sweep's first wait. The Hub still decides expiry from its clock.
      writeFileSync(
        preload,
        `import ${JSON.stringify(world.apis.start.preload)};
const wait = globalThis.setTimeout;
globalThis.setTimeout = Object.assign(
  (run, ms, ...args) => wait(run, ms === 360_000 ? 15_000 : ms, ...args),
  wait,
);
`,
      );
      await serve(
        async () => {
          const { review, program } = world;
          const thread = "PRRT_lapsed";
          const pid = world.mainPid();
          review.check("SUCCESS");
          review.open(thread, "Please clarify the example.");
          planAnswer(world, thread, "Clarified it.");
          {
            using reads = world.holdHubReads();
            await world.tell();
            await eventually(
              "the round asks for evidence",
              () => reads.attempts() > 0,
            );
            world.expireLease();
            expect((await world.event("stopping", PULL)).reason).toBe(
              "lease-expired",
            );
            await eventually("the host ends the round locally", () =>
              world
                .events()
                .find(
                  ({ event, workId }) =>
                    workId === PULL &&
                    (event === "left-to-lapse" || event === "released"),
                ),
            );
            expect(world.attempts(PULL)).toEqual([null]);
          }
          program.clock.set(380_000);
          await eventually(
            "the Hub records the lapse",
            () => world.attempts(PULL)[0] === "released:lease-lapsed",
            65_000,
          );
          await world.event("released", PULL);
          expect(world.attempts(PULL)).toEqual([
            "released:lease-lapsed",
            "completed",
          ]);
          expect(world.mainPid()).toBe(pid);
          expect(world.effects(PULL)).toEqual([
            "2 launch settled",
            "2 forge.write confirmed-applied",
          ]);
          expect(review.replies()).toEqual([replyOf(thread, "Clarified it.")]);
        },
        { preload },
      );
    });
  },
  SLOW,
);
