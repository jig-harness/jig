import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_NOOP } from "./drive-loop-harness.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";
import { driverRecordRow } from "./state-rows.ts";
import { drive, labelled, LEDGER_ON } from "./state-labels-fixture.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";

useDrivePrSuite();
// The end-to-end budget the suite's other driver cases declare (see
// state-labels-fixture.ts).
setDefaultTimeout(120_000);

describe("a drive writes its own state label", () => {
  it("keeps the new state label when removing the old one is refused", async () => {
    const run = labelled({ threads: [] }, ["jig:stale"]);
    writeFileSync(join(run.bin, "refuse-remove"), "");
    const r = await drive(run, PASS_NOOP);
    expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.INDETERMINATE);
    // The addition landed before the removal was refused: the pull request keeps both labels.
    expect(run.labels()).toContain("jig:stale");
    expect(run.labels()).toContain("jig:driving");
    expect(run.labels()).toContain("jig:converged");
    // Every edit sends one side alone, additions before removals.
    expect(
      run.edits().every((e) => e.add.length === 0 || e.remove.length === 0),
    ).toBe(true);
    expect(run.edits().some((e) => e.remove.includes("jig:stale"))).toBe(true);
  });

  it("returns indeterminate when the converged label write is refused", async () => {
    const run = labelled({ threads: [] }, []);
    writeFileSync(join(run.bin, "edit-refused"), "");
    const r = await drive(run, PASS_NOOP);
    expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.INDETERMINATE);
    expect(r.stderr).toContain(
      "labels: PR #999's state label could not be written",
    );
    expect(r.stderr).toContain(
      "retrying the converged label requires a new drive to watch its CI",
    );
    // The arm and provisional label were both attempted.
    expect(run.edits().length).toBeGreaterThanOrEqual(2);
    expect(run.labels()).toEqual([]);
  });

  it("returns indeterminate when the converged label operation is unavailable", async () => {
    const run = labelled({ threads: [] }, []);
    writeFileSync(join(run.bin, "malformed-label-read-after-first"), "");
    const r = await drive(run, PASS_NOOP);
    expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.INDETERMINATE);
    expect(r.stderr).toContain(
      "retrying the converged label requires a new drive to watch its CI",
    );
    expect(run.labels()).not.toContain("jig:converged");
    expect(driverRecordRow(run.stateDir, "999")?.released).toBe(1);
  });

  for (const stand of ["jig:hold", "jig:held"])
    it(`writes no label on a pull request carrying ${stand}`, async () => {
      const run = labelled({ threads: [] }, [stand, "jig:stale"]);
      const r = await drive(run, PASS_NOOP);
      expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.CONVERGED);
      expect(run.edits()).toEqual([]);
      expect(run.labels()).toEqual([stand, "jig:stale"]);
      expect(r.stderr).toContain(`it carries ${stand}`);
    });

  it("reads and writes no label while dispatch.labels is off on the default branch, whatever the checkout says", async () => {
    const run = labelled({ threads: [] }, ["jig:stale"]);
    writeFileSync(
      join(run.bin, "jig.yaml"),
      "dispatch:\n  stalled_after: 30m\n",
    );
    const r = await drive(run, PASS_NOOP, [], {
      ...LEDGER_ON,
      // A checkout's own layer turning them on does not count.
      JIG__DISPATCH__LABELS__ENABLED: "true",
    });
    expectSpawnExit({ ...r, stdout: null }, 0);
    expect(run.edits()).toEqual([]);
    expect(r.stderr).not.toContain("labels: ");
  });
});
