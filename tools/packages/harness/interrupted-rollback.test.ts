// Scope: a way back and a first install killed at every change they make to
// the disk, as `interrupted-upgrade.test.ts` does with an upgrade.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  activation,
  back,
  type Changing,
  cuts,
  expectNothingLeft,
  expectNothingUnused,
  expectWhole,
  install,
  interruptedMachines,
  REPAIRS,
} from "./interrupted-fixture.ts";

const BACK: Changing = { command: "rollback", from: "on-three", change: back };
const INSTALL: Changing = {
  command: "install",
  from: "empty",
  change: install,
};

describe.skipIf(
  skipsOnWindows("process-lifecycle", "a kill that cannot be caught"),
)("a way back or a first install that is killed at each step", () => {
  let rig: Awaited<ReturnType<typeof interruptedMachines>>;
  beforeAll(async () => {
    rig = await interruptedMachines();
  }, 60_000);
  afterAll(() => rig?.[Symbol.dispose]());

  test("a way back, repaired by either", async () => {
    const steps = await rig.stepsOf(BACK);
    const activates = activation(steps);
    await rig.atEach(cuts(steps), BACK, async (m, { at }, where) => {
      const isSwitched = at > activates;
      expect(m.record().sequence, where).toBe(isSwitched ? 2 : 3);
      // What came before is for the scheduled collection.
      const isBegun = m.pending() !== undefined;
      await REPAIRS[at % 2]?.[1](m, where);
      expect(m.pending(), where).toBeUndefined();
      // The release that was left made the repair, so its folder is still in use then.
      if (isBegun && !isSwitched) expectNothingUnused(m, where);
      await expectWhole(m, isSwitched ? 2 : 3, where);
      if (!isSwitched) expectSpawnExit(await back(m), 0, where);
      await expectWhole(m, 2, where);
    });
  }, 300_000);

  test("a first install: nothing is in force until the record's rename", async () => {
    const steps = await rig.stepsOf(INSTALL);
    const activates = activation(steps);
    await rig.atEach(cuts(steps), INSTALL, async (m, { at }, where) => {
      expect(existsSync(m.recordFile), where).toBe(at > activates);
      expectSpawnExit(await install(m), 0, `${where}: the install again`);
      await expectWhole(m, 2, where);
      expectNothingLeft(m, where);
    });
  }, 300_000);
});
