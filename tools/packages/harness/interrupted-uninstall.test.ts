// Scope: an uninstall killed at every change it makes to the disk. As long as
// the installation record is there, the whole set is in force and starts. Once
// it is gone nothing starts any more, and the same uninstall, run with the
// release's own program, removes the rest.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  type Changing,
  cuts,
  expectWhole,
  interruptedMachines,
  startDispatcher,
} from "./interrupted-fixture.ts";
import { buildName } from "./release.ts";
import type { SwitchMachine } from "./switch-fixture.ts";

const REMOVE = ["uninstall", "--machine", "--yes"];
const UNINSTALL: Changing = {
  command: "uninstall",
  from: "on-three",
  change: (m) => m.jig(REMOVE),
};

/** The installed program of release 3, or the one it was installed with once that is gone. */
function programLeft(m: SwitchMachine): string {
  const installed = existsSync(m.harness)
    ? readdirSync(m.harness)
        .map((name) => join(m.harness, name, "jig"))
        .filter((path) => /^[0-9a-f]{64}$/.test(basename(dirname(path))))
        .find(
          (path) =>
            existsSync(path) &&
            readFileSync(path, "utf8").includes("release three"),
        )
    : undefined;
  return installed ?? m.at("releases", "three", buildName());
}

describe.skipIf(
  skipsOnWindows("process-lifecycle", "a kill that cannot be caught"),
)("an uninstall that is killed at each step", () => {
  let rig: Awaited<ReturnType<typeof interruptedMachines>>;
  beforeAll(async () => {
    rig = await interruptedMachines();
  }, 60_000);
  afterAll(() => rig?.[Symbol.dispose]());

  test("leaves a whole set, or one that the same program finishes removing", async () => {
    const steps = await rig.stepsOf(UNINSTALL);
    const ends = steps.findIndex(
      (step) =>
        step.startsWith("rmSync") && step.endsWith("/installation.json"),
    );
    expect(ends).toBeGreaterThan(-1);
    await rig.atEach(cuts(steps), UNINSTALL, async (m, { at }, where) => {
      expect(existsSync(m.recordFile), where).toBe(at <= ends);
      if (at <= ends) {
        expectSpawnExit(await m.command(["verify"]), 0, where);
        expect(await startDispatcher(m), where).toBe("three");
        await expectWhole(m, 3, where);
      }
      const ran = await m.run(programLeft(m), REMOVE);
      expectSpawnExit(ran, 0, `${where}: once more`);
      expect(existsSync(m.harness), where).toBe(false);
      expect(
        Object.keys(m.contents()).filter((name) => name.includes("jig")),
        where,
      ).toEqual([]);
    });
  }, 300_000);
});
