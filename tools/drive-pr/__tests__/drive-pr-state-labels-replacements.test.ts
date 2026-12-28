import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_NOOP } from "./drive-loop-harness.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";
import { drive, labelled } from "./state-labels-fixture.ts";
import { binDir, park, useDrivePrSuite } from "./drive-pr-harness.ts";

useDrivePrSuite();
// The end-to-end budget the suite's other driver cases declare (see
// state-labels-fixture.ts).
setDefaultTimeout(120_000);

describe("a drive writes its own state label", () => {
  it("replaces the state label with parked when it parks", async () => {
    const run = labelled(
      { threads: [{ id: "PRRT_parked", path: "a.ts", bot: true }] },
      ["jig:converged"],
    );
    await park(run.stateDir, "PRRT_parked", "thread");
    const r = await drive(run, PASS_NOOP);
    expectSpawnExit({ ...r, stdout: null }, 8);
    expect(run.labels()).toEqual(["jig:parked"]);
  });

  it("keeps the carried state label when adding the replacement is refused", async () => {
    const run = labelled({ threads: [] }, ["jig:stale"]);
    writeFileSync(join(run.bin, "refuse-add"), "");
    const r = await drive(run, PASS_NOOP);
    expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.INDETERMINATE);
    // The refused addition left the old state label in place: no removal was sent with it.
    expect(run.labels()).toEqual(["jig:stale"]);
    expect(run.edits().every((e) => e.remove.length === 0)).toBe(true);
    expect(run.edits().some((e) => e.add.includes("jig:driving"))).toBe(true);
  });

  for (const { name, signals, labels } of [
    {
      name: "a push workflow replaces converged with stale",
      signals: ["push-after-converged", "replace-converged-with-stale"],
      labels: ["jig:stale"],
    },
    {
      name: "the head moves before the push workflow runs",
      signals: ["push-after-converged"],
      labels: ["jig:stale", "jig:converged"],
    },
    {
      name: "another writer removes the replacement at the same head",
      signals: ["replace-converged-with-stale"],
      labels: ["jig:stale"],
    },
  ]) {
    it(`keeps stale when ${name} between label edits`, () => {
      const run = labelled({ threads: [] }, ["jig:stale"]);
      for (const signal of signals) writeFileSync(join(run.bin, signal), "");
      const script = `
        import { labelForge } from ${JSON.stringify(import.meta.resolve("../../../packages/harness/src/shared/pr-labels/forge.ts"))};
        import { writeOwnState } from ${JSON.stringify(import.meta.resolve("../../../packages/harness/src/shared/pr-labels/write.ts"))};
        console.log(JSON.stringify(await writeOwnState({
          config: { enabled: true, prefix: "jig:", onlyLabeled: false },
          pr: 999,
          writer: "drive",
          projected: { state: "converged" },
          forge: labelForge("example/project"),
        })));
      `;
      const result = Bun.spawnSync([process.execPath, "-e", script], {
        cwd: run.tree,
        env: {
          ...process.env,
          PATH: [run.bin, binDir, process.env.PATH].join(delimiter),
        },
      });
      expectSpawnExit(result, 0);
      expect(run.labels()).toEqual(labels);
      expect(run.edits()).toEqual([{ add: ["jig:converged"], remove: [] }]);
      expect(JSON.parse(result.stdout.toString()).outcome).toBe("refused");
    });
  }
});
