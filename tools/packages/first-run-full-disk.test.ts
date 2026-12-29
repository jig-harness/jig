// Scope: a disk that takes no writes at the moment an agent finishes, through
// the installed programs. The finished work waits for the disk, the host says
// so and takes nothing new, the other attempt works on, and what was finished
// is published once.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eventually } from "./dispatcher-host-fixture.ts";
import type { RefusedWrites } from "./first-run-fixture.ts";
import {
  dispatched,
  finishRefused,
  isSkipped,
  LATER,
  outputs,
  plan,
  publishOnce,
  RUNNING,
  saysFull,
  SLOW,
  withRunning,
  workOf,
} from "./first-run-full-disk-fixture.ts";
import { isolatedAgents, signalIsolatedAgent } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

let suite: Suite;
beforeAll(async () => {
  if (isSkipped) return;
  suite = await startSuite({ managed: true });
}, SLOW);
afterAll(() => suite?.stop());

const POINTS: readonly RefusedWrites[] = [
  // The publisher's copy of the repository. Only the first result makes it.
  { code: "ENOSPC", only: "^publisher/repositories" },
  // Every write, for want of space and as read only.
  { code: "ENOSPC" },
  { code: "EROFS" },
  // The move of the output, the journal and the prepared publication.
  { code: "EROFS", only: "^unpublished" },
  { code: "ENOSPC", only: "effects[.]sqlite" },
  { code: "EIO", only: "^publisher/publications" },
];

test.skipIf(isSkipped)(
  "a finished result waits out a full disk, whichever write it refuses, and is published once",
  async () => {
    await withRunning(suite, async (world) => {
      const pid = world.mainPid();
      for (const [earlier, refused] of POINTS.entries()) {
        const issue = 40 + earlier;
        const before = world.refusedWrites().length;
        const letGo = await finishRefused(suite, world, issue, refused);
        try {
          await saysFull(world, issue);
          if (earlier === 0) {
            world.openIssue(LATER);
            expect(await world.dispatch(LATER, 1)).toStartWith("hosts-busy:");
          }
          // Longer than one try.
          await eventually(
            `the writes of ${issue} are tried again`,
            () => world.refusedWrites().length > before + 1,
          );
          expect(world.attempts(issue)).toEqual([null]);
          expect(world.attempts(RUNNING)).toEqual([null]);
          expect(isolatedAgents(suite)).toHaveLength(1);
          expect(outputs(world)).toContain(
            world.forge.patchOf(workOf(issue), "main"),
          );
        } finally {
          letGo();
        }
        await world.event("disk-takes-writes", issue);
        await publishOnce(world, issue, earlier);
        expect(
          world
            .events()
            .filter(
              ({ event, workId }) =>
                event === "waiting-for-disk" &&
                String(workId).endsWith(`:${issue}`),
            ),
        ).toHaveLength(1);
      }
      // The same process, and it takes work again.
      expect(world.mainPid()).toBe(pid);
      expect(world.attempts(LATER)).toEqual([]);
      plan(suite, world, workOf(LATER));
      await dispatched(world, LATER);
      await world.waiting(LATER, "approval");
      expect(world.attempts(RUNNING)).toEqual([null]);
      signalIsolatedAgent(suite);
      await world.waiting(RUNNING, "approval");
      expect(world.limits()?.limitedBy).not.toBe("disk");
    });
  },
  SLOW,
);
