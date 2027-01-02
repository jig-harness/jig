// Scope: an upgrade killed at every change it makes to the disk, one run for
// each, and once more halfway through each write. Until the rename of the
// record the earlier set is in force, byte for byte, and from then on the new
// one. Whoever comes first repairs what is left: the next `jig` command, or the
// dispatcher at its start. Either way a whole set that passes its checks is in
// use, and the same upgrade succeeds afterwards.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  activation,
  cuts,
  expectNothingLeft,
  expectNothingUnused,
  expectWhole,
  interruptedMachines,
  REPAIRS,
  UPGRADE,
  upgrade,
} from "./interrupted-fixture.ts";

describe.skipIf(
  skipsOnWindows("process-lifecycle", "a kill that cannot be caught"),
)("an upgrade that is killed at each step", () => {
  let rig: Awaited<ReturnType<typeof interruptedMachines>>;
  beforeAll(async () => {
    rig = await interruptedMachines();
  }, 60_000);
  afterAll(() => rig?.[Symbol.dispose]());

  for (const [repairer, repair] of REPAIRS) {
    test(`an upgrade, repaired by ${repairer}`, async () => {
      const steps = await rig.stepsOf(UPGRADE);
      const activates = activation(steps);
      // The copy and the record of the change come before the switch.
      expect(activates).toBeGreaterThan(20);
      expect(
        steps.findIndex((step) => step.endsWith("/upgrade.json")),
      ).toBeLessThan(activates);
      await rig.atEach(cuts(steps), UPGRADE, async (m, { at }, where) => {
        const isSwitched = at > activates;
        expect(m.record().sequence, where).toBe(isSwitched ? 3 : 2);
        // What came before is for the scheduled collection.
        const isBegun = m.pending() !== undefined;
        await repair(m, where);
        expect(m.pending(), where).toBeUndefined();
        if (isBegun) expectNothingUnused(m, where);
        await expectWhole(m, isSwitched ? 3 : 2, where);
        expectSpawnExit(await upgrade(m), 0, `${where}: the upgrade again`);
        await expectWhole(m, 3, where);
        expectNothingLeft(m, where);
      });
    }, 300_000);
  }
});
