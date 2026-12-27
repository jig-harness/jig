import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_NOOP } from "./drive-loop-harness.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";
import { currentMs, parseMs } from "../../../plugin/shared/time.ts";
import {
  type DriveEvent,
  stopInstant,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/events.ts";
import { readState } from "./state-rows.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { drive, labelled, LEDGER_ON } from "./state-labels-fixture.ts";

useDrivePrSuite();
// The end-to-end budget the suite's other driver cases declare (see
// state-labels-fixture.ts).
setDefaultTimeout(120_000);

describe("a drive writes its own state label", () => {
  it("records the forge's explicit reset after a converged-CI read", async () => {
    const run = labelled({ threads: [] }, ["jig:stale"]);
    writeFileSync(join(run.bin, "explicit-ci-limit"), "");
    const before = currentMs();
    const r = await drive(run, PASS_NOOP, [], {
      ...LEDGER_ON,
      DRIVE_PR_RATE_LIMIT_WAIT: "0",
      JIG_FORGE_BUDGET: "on",
      GH_TOKEN: "test-converged-ci-token",
      XDG_STATE_HOME: run.dir,
    });
    expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.FORGE_RATE_LIMITED);
    const events = readState(run.stateDir, "999")?.events as DriveEvent[];
    const stop = events.findLast(({ kind }) => kind === "stop");
    expect(stop?.cause).toBe(String(DRIVE_EXIT.FORGE_RATE_LIMITED));
    // The fixture writes the reset it sent; the stop records exactly it.
    const sent = Number(
      readFileSync(join(run.bin, "explicit-ci-reset"), "utf8"),
    );
    expect(sent * 1000).toBeGreaterThan(before + 24 * 60 * 60 * 1000 - 60_000);
    expect(parseMs(stopInstant(stop) ?? "")).toBe(sent * 1000);
  }, 90_000);
});
