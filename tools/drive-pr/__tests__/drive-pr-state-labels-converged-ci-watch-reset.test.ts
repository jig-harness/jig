import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_NOOP } from "./drive-loop-harness.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";
import { readState } from "./state-rows.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { drive, labelled, LEDGER_ON } from "./state-labels-fixture.ts";

useDrivePrSuite();
// The end-to-end budget the suite's other driver cases declare (see
// state-labels-fixture.ts).
setDefaultTimeout(120_000);

describe("a drive writes its own state label", () => {
  it("reads CI again after a forge reset within the wait bound", async () => {
    const run = labelled({ threads: [] }, ["jig:stale"]);
    writeFileSync(join(run.bin, "short-ci-limit"), "");
    const r = await drive(run, PASS_NOOP, [], {
      ...LEDGER_ON,
      DRIVE_PR_RATE_LIMIT_WAIT: "10",
      JIG_FORGE_BUDGET: "on",
      GH_TOKEN: "test-converged-ci-token",
      XDG_STATE_HOME: run.dir,
    });
    expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.CONVERGED);
    expect(r.stderr).toContain("for the reset");
    expect(r.stderr).toContain("converged CI: the converged label stands");
    expect(readState(run.stateDir, "999")?.parked).toEqual([]);
  }, 90_000);
});
