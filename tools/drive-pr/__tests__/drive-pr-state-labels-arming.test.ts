import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_NOOP } from "./drive-loop-harness.ts";
import { CONVERGED_CI_PHASE } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-values.ts";
import { parseLedger } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { drive, labelled } from "./state-labels-fixture.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";

useDrivePrSuite();
// The end-to-end budget the suite's other driver cases declare (see
// state-labels-fixture.ts).
setDefaultTimeout(120_000);

describe("a drive writes its own state label", () => {
  it("arms an unlabelled pull request with driving, without drive, before its first round", async () => {
    const run = labelled(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      ["jig:drive", "area:docs"],
    );
    const seen = join(run.bin, "labels-at-pass.json");
    const pass = [
      "sh",
      "-c",
      `cp "${join(run.bin, "labels.json")}" "${seen}"; : pass for 999`,
    ];
    const r = await drive(run, pass, ["--max-rounds", "1"]);
    expectSpawnExit({ ...r, stdout: null }, 6);
    // What the pull request carried when the first round's pass ran.
    expect(JSON.parse(readFileSync(seen, "utf8")).sort()).toEqual([
      "area:docs",
      "jig:driving",
    ]);
    expect(run.edits().slice(0, 2)).toEqual([
      { add: ["jig:driving"], remove: [] },
      { add: [], remove: ["jig:drive"] },
    ]);
    expect(r.stderr).toContain(
      "labels: PR #999's state label written: +jig:driving -jig:drive",
    );
    // MAX_ROUNDS is a stop only a person settles: parked replaces driving.
    expect(run.labels().sort()).toEqual(["area:docs", "jig:parked"]);
  });

  it("replaces the state label with converged when it stops CONVERGED", async () => {
    const run = labelled({ threads: [] }, ["jig:stale"]);
    const r = await drive(run, PASS_NOOP);
    expectSpawnExit({ ...r, stdout: null }, 0);
    expect(run.labels()).toEqual(["jig:converged"]);
    const comments: Array<{ body: string }> = JSON.parse(
      readFileSync(join(run.bin, "comments-at-converged.json"), "utf8"),
    );
    const ledger = comments
      .map(({ body }) => parseLedger(body))
      .findLast((comment) => comment?.kind === "ledger");
    expect(ledger?.ledger.driver.state).toBe("running");
    expect(ledger?.ledger.phase).toBe(CONVERGED_CI_PHASE);
    // The head's CI, read again after the write, is still green.
    expect(r.stderr).toContain("converged CI: the converged label stands");
    expect(run.edits()).toEqual([
      { add: ["jig:driving"], remove: [] },
      { add: [], remove: ["jig:stale"] },
      { add: ["jig:converged"], remove: [] },
      { add: [], remove: ["jig:driving"] },
    ]);
  });

  it("leaves the labels when the head moved past the head it verified", async () => {
    const run = labelled({ threads: [] }, []);
    // The label read sees a head the drive did not verify: a push since, or a stale written by a workflow.
    writeFileSync(
      join(run.bin, "head"),
      "7bd2ca906c111111111111111111111111111111",
    );
    const r = await drive(run, PASS_NOOP);
    expectSpawnExit({ ...r, stdout: null }, 0);
    expect(run.labels()).toEqual(["jig:driving"]);
    expect(r.stderr).toContain(
      "labels: PR #999's labels are left as they are: its head 7bd2ca906c111111111111111111111111111111 is not the head",
    );
  });
});
