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
import { drive, labelled, LEDGER_ON } from "./state-labels-fixture.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";

useDrivePrSuite();
// The end-to-end budget the suite's other driver cases declare (see
// state-labels-fixture.ts).
setDefaultTimeout(120_000);

describe("a drive writes its own state label", () => {
  it("parks a converged stop whose CI its own label write left red", async () => {
    const run = labelled({ threads: [] }, ["jig:stale"]);
    // The converged label's write starts CI that a commit status reports failing.
    writeFileSync(
      join(run.bin, "status-after-converged.json"),
      JSON.stringify({
        state: "failure",
        statuses: [
          { context: "ci/legacy", state: "failure", description: "failed" },
        ],
      }),
    );
    const r = await drive(run, PASS_NOOP);
    expectSpawnExit({ ...r, stdout: null }, 8);
    expect(r.stderr).toContain(
      "converged CI: parking: commit status ci/legacy failed on head",
    );
    expect(run.edits()).toEqual([
      { add: ["jig:driving"], remove: [] },
      { add: [], remove: ["jig:stale"] },
      { add: ["jig:converged"], remove: [] },
      { add: [], remove: ["jig:driving"] },
      { add: ["jig:parked"], remove: [] },
      { add: [], remove: ["jig:converged"] },
    ]);
    const parked = readState(run.stateDir, "999")?.parked as
      | Array<{ key: string }>
      | undefined;
    expect(parked?.map((p) => p.key)).toEqual(["converged-ci"]);
  });

  for (const successfulPolls of [0, 1]) {
    it(`records the forge reset after ${successfulPolls} successful CI watch polls`, async () => {
      const run = labelled({ threads: [] }, ["jig:stale"]);
      writeFileSync(
        join(run.bin, "limit-watch-after"),
        String(successfulPolls),
      );
      writeFileSync(
        join(run.bin, "status-after-converged.json"),
        JSON.stringify({
          state: "pending",
          statuses: [{ context: "ci/legacy", state: "pending" }],
        }),
      );
      const before = currentMs();
      const r = await drive(run, PASS_NOOP, [], {
        ...LEDGER_ON,
        DRIVE_PR_RATE_LIMIT_WAIT: "0",
      });
      expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.FORGE_RATE_LIMITED);
      const state = readState(run.stateDir, "999");
      const events = state?.events as DriveEvent[];
      const stop = events.findLast(({ kind }) => kind === "stop");
      expect(stop?.cause).toBe(String(DRIVE_EXIT.FORGE_RATE_LIMITED));
      expect(parseMs(stop ? (stopInstant(stop) ?? "") : "")).toBeGreaterThan(
        before,
      );
      expect(state?.parked).toEqual([]);
      expect(readFileSync(join(run.bin, "watch-reads"), "utf8")).toBe(
        String(successfulPolls + 1),
      );
    });
  }
  it("records the reset when the stopped-ledger helper's comment read is rate-limited", async () => {
    const run = labelled({ threads: [] }, ["jig:stale"]);
    writeFileSync(join(run.bin, "limit-stopped-ledger-read"), "");
    const before = currentMs();
    const r = await drive(run, PASS_NOOP, [], {
      ...LEDGER_ON,
      DRIVE_PR_RATE_LIMIT_WAIT: "0",
    });
    expectSpawnExit({ ...r, stdout: null }, DRIVE_EXIT.FORGE_RATE_LIMITED);
    const events = readState(run.stateDir, "999")?.events as DriveEvent[];
    const stop = events.findLast(({ kind }) => kind === "stop");
    expect(stop?.cause).toBe(String(DRIVE_EXIT.FORGE_RATE_LIMITED));
    expect(parseMs(stop ? (stopInstant(stop) ?? "") : "")).toBeGreaterThan(
      before,
    );
  });
});
