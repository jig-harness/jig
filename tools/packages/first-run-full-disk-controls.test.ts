// Scope: controls and a restart while and after a finished result waits out a
// full disk, through the installed programs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  finishRefused,
  isSkipped,
  RUNNING,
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

test.skipIf(isSkipped)(
  "a stop, a hold and a restart count while and after a result waits for the disk",
  async () => {
    await withRunning(suite, async (world) => {
      const { forge } = world;
      const [stopped, held] = [40, 41];
      const beforeStopped = world.refusedWrites().length;
      const stoppedGo = await finishRefused(suite, world, stopped, {
        code: "EROFS",
        only: "^unpublished",
      });
      try {
        await eventually(
          `the writes of ${stopped} are tried again`,
          () => world.refusedWrites().length > beforeStopped + 1,
        );
        await world.control("stop", stopped);
        await world.event("released", stopped);
      } finally {
        stoppedGo();
      }
      expect(world.attempts(stopped)).toEqual(["released:stopped"]);
      const { files } = await world.event("files-kept", stopped);
      expect(readFileSync(join(String(files), "a.patch"), "utf8")).toBe(
        forge.patchOf(workOf(stopped), "main"),
      );
      expect(world.attempts(RUNNING)).toEqual([null]);
      expect(isolatedAgents(suite)).toHaveLength(1);

      const beforeHeld = world.refusedWrites().length;
      const heldGo = await finishRefused(suite, world, held, {
        code: "ENOSPC",
      });
      try {
        await eventually(
          `the writes of ${held} are tried again`,
          () => world.refusedWrites().length > beforeHeld + 1,
        );
        expect(world.attempts(RUNNING)).toEqual([null]);
        expect(isolatedAgents(suite)).toHaveLength(1);
        await world.control("hold", held);
      } finally {
        heldGo();
      }
      await world.event("disk-takes-writes", held);
      const approval = await world.waiting(held, "approval");
      signalIsolatedAgent(suite);
      await world.waiting(RUNNING, "approval");
      world.restartUnit();
      await world.event("recovered", held);
      world.approve(approval);
      await world.waiting(held, "release");
      await Bun.sleep(3_000);
      expect([forge.pushes, forge.pulls.length]).toEqual([0, 0]);
      await world.control("release", held);
      await world.event("released", held);
      expect(world.attempts(held)).toEqual(["completed"]);
      expect([forge.pushes, forge.pulls.length]).toEqual([1, 1]);
    });
  },
  SLOW,
);
