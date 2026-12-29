// Scope: a follow-up whose agent never answers, through the installed programs:
// it ends at its deadline, and the next one writes once.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FILED,
  isSkipped,
  mergesOf,
  pullId,
  SLOW,
} from "./after-merge-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { agentEvent, isSleeping } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());
const { planFollowup, withMerges } = mergesOf(() => suite);

test.skipIf(isSkipped)(
  "a follow-up whose agent never answers ends at its deadline, and the next one writes once",
  async () => {
    await withMerges(
      async (world, serve) => {
        const { tracker } = world;
        // The harness ends its agent by this machine's own clock. The Hub and
        // the dispatcher are half a minute behind it here, so half of the
        // agent's minute is over when it starts.
        const behind = { clockOffsetMs: -30_000 };
        // The shortest time that a host's owner can give an agent.
        const file = join(world.cwd, "host.json");
        const host = JSON.parse(readFileSync(file, "utf8"));
        for (const runner of host.runners) runner.minutes = 1;
        writeFileSync(file, JSON.stringify(host));
        await serve(async () => {
          expect(await world.publish(12)).toBe(41);
          const mergeSha = tracker.merge(41, "squash");
          planFollowup(mergeSha, 12, { stays: true });
          await world.told(41, "was merged as");
          const { sleep } = await agentEvent(suite, "staying");
          // Only the next agent answers.
          planFollowup(mergeSha, 12);
          expect(world.attempts(pullId(41))).toEqual([null]);
          await eventually(
            "the end of the first follow-up",
            () => world.attempts(pullId(41))[0] === "failed",
            120_000,
          );
          await eventually(
            "the end of the agent that never answers",
            () => !isSleeping(sleep),
          );
          await world.event("released", pullId(41), 2);
          expect(world.attempts(pullId(41))).toEqual(["failed", "completed"]);
          // The first one wrote nothing.
          expect(world.effects(pullId(41))).toEqual([
            "1 launch settled",
            "2 launch settled",
            "2 tracker.write confirmed-applied",
            "2 tracker.write confirmed-applied",
            "2 tracker.write confirmed-applied",
          ]);
          expect(tracker.issue(12)).toEqual({
            state: "closed",
            comments: ["Merged for #12."],
          });
          expect(tracker.filed()).toEqual([FILED]);
          expect(tracker.writes).toBe(3);
        }, behind);
      },
      "main",
      {},
    );
  },
  SLOW,
);
