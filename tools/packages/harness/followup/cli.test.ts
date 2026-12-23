/**
 * The script end to end, in scratch repositories, spawned with the scratch
 * repository as its working directory: a run started from facts, its arms
 * as the repository's configuration leaves them, verdicts recorded, and the
 * settle that refuses an unsettled arm.
 */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { planArms } from "../../../../packages/harness/src/shared/followup/arms.ts";
import {
  readRun,
  runPath,
  startRun,
} from "../../../../packages/harness/src/skills/followup/lib/run.ts";
import { factsOf, repository, runScript } from "./helpers.ts";

/** A scratch repository with a started run of PR 7. */
function started(config = "", mode: "post-merge" | "preview" = "post-merge") {
  const root = repository(config === "" ? {} : { ".config/jig.yaml": config });
  startRun(
    root,
    factsOf({ mode }),
    planArms({ mode, changelog: false, orca: false, off: [] }),
  );
  return root;
}

describe("followup.ts", () => {
  test.each([false, true])(
    "an archived manual-operations item leaves a failed report (ambiguous link: %s)",
    (ambiguous) => {
      const root = repository({
        ".config/jig.yaml":
          "followup:\n  off: [deferred-findings, out-of-tree, scaffolding, live-verification, next-step]\n",
      });
      startRun(
        root,
        factsOf({
          links: ambiguous
            ? [
                {
                  key: "ENG-13",
                  kind: "ambiguous",
                  closedBy: ["title"],
                  namedBy: ["description"],
                  reason: "conflicting links",
                },
              ]
            : [],
          outOfTree: {
            declared: true,
            steps: [{ text: "Verify release", done: false }],
          },
        }),
        { apply: ["tracker"], skipped: [] },
      );
      const file = join(root, "issue.json");
      writeFileSync(
        file,
        JSON.stringify({
          found: true,
          identifier: "ENG-12",
          labels: ["manual-ops"],
          state: { name: "ops_pending" },
          archivedAt: "2026-01-15T00:00:00Z",
        }),
      );
      const item = runScript(root, ["item", file]);
      expectSpawnExit(item, 0);
      expect(JSON.parse(item.stdout)).toMatchObject([
        {
          key: "ENG-12",
          state: "ops_pending",
          stepsHome: "own-items",
          fileSteps: true,
          reason: expect.stringMatching(/ENG-12.*archived.*checklist/),
        },
      ]);
      expectSpawnExit(
        runScript(root, [
          "record",
          "tracker",
          ambiguous ? "unread" : "owed",
          "--evidence",
          ambiguous ? "ENG-13 has conflicting links" : "Already in ops_pending",
        ]),
        0,
      );
      const settled = runScript(root, ["settle", "--json"]);
      expectSpawnExit(settled, 0);
      const report = JSON.parse(settled.stdout);
      expect(report.ending).toBe("failed");
      expect(report.rows[0]).toMatchObject({
        arm: "tracker",
        verdict: "unread",
        evidence: expect.stringMatching(/ENG-12.*archived.*checklist/),
      });
      if (ambiguous) expect(report.referenced[0].key).toBe("ENG-13");
    },
  );

  test("references preserves intervening verdicts and settles an archived Linear contribution", () => {
    const root = repository({
      ".config/jig.yaml":
        "issue_tracker: { adapter: linear, team: ENG }\nfollowup:\n  off: [deferred-findings, out-of-tree, scaffolding, live-verification]\n",
    });
    startRun(
      root,
      factsOf({
        item: null,
        items: [],
        links: [
          {
            key: "ENG-12",
            kind: "contributes",
            namedBy: ["description"],
            closedBy: [],
            reason: "referenced",
          },
        ],
      }),
      { apply: ["tracker", "next-step"], skipped: [] },
    );
    // Another arm records its verdict while the tracker read is in flight.
    writeFakeProgram(
      join(root, "linear"),
      `#!/usr/bin/env bun
const file = ${JSON.stringify(runPath(root, 7))};
const run = await Bun.file(file).json();
run.verdicts["next-step"] = { verdict: "not-owed", evidence: "No further steps", items: [], at: run.startedAt };
await Bun.write(file, JSON.stringify(run));
const page = { pageInfo: { hasNextPage: false }, nodes: [] };
console.log(JSON.stringify({ data: { issue: {
  id: "uuid-12", identifier: "ENG-12", title: "Test", priority: 2,
  state: { name: "Done", type: "completed" }, children: page, labels: page,
  archivedAt: "2026-01-15T00:00:00Z", completedAt: null,
} } }));
`,
    );
    const refs = runScript(root, ["references"], {
      HOME: root,
      USERPROFILE: root,
      JIG_HOME: join(root, ".jig"),
      PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
      LINEAR_API_KEY: "",
      LINEAR_API_TOKEN: "",
    });
    expectSpawnExit(refs, 0);
    expect(JSON.parse(refs.stdout)).toMatchObject([
      { key: "ENG-12", comment: null, marker: null },
    ]);
    expectSpawnExit(
      runScript(root, [
        "record",
        "tracker",
        "owed",
        "--evidence",
        "Checked references",
      ]),
      0,
    );
    const settled = runScript(root, ["settle", "--json"]);
    expectSpawnExit(settled, 0);
    expect(JSON.parse(settled.stdout)).toMatchObject({
      ending: "done",
      rows: expect.arrayContaining([
        expect.objectContaining({
          arm: "tracker",
          items: ["ENG-12"],
          evidence: expect.stringContaining("ENG-12 is archived"),
        }),
      ]),
    });
  });

  test("references records a missing Linear reference for settlement", () => {
    const root = repository({
      ".config/jig.yaml":
        "issue_tracker: { adapter: linear, team: ENG }\nfollowup:\n  off: [deferred-findings, out-of-tree, scaffolding, live-verification]\n",
    });
    startRun(
      root,
      factsOf({
        item: null,
        items: [],
        links: [
          {
            key: "ENG-404",
            kind: "contributes",
            namedBy: ["description"],
            closedBy: [],
            reason: "referenced",
          },
        ],
      }),
      { apply: ["tracker"], skipped: [] },
    );
    writeFakeProgram(
      join(root, "linear"),
      `#!/usr/bin/env bun
console.log(JSON.stringify({ data: { issue: null } }));
`,
    );
    const refs = runScript(root, ["references"], {
      HOME: root,
      USERPROFILE: root,
      JIG_HOME: join(root, ".jig"),
      PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
      LINEAR_API_KEY: "",
      LINEAR_API_TOKEN: "",
    });
    expectSpawnExit(refs, 10);
    expect(JSON.parse(refs.stdout)).toEqual([
      expect.objectContaining({
        key: "ENG-404",
        reason: "archive status unread (not-found): Issue ENG-404 not found",
      }),
    ]);
    const run = readRun(root, 7);
    expect(run.ok && run.value.archiveReferenceFailures).toEqual([
      {
        key: "ENG-404",
        code: "not-found",
        reason: "Issue ENG-404 not found",
      },
    ]);
  });

  test("record refuses empty evidence", () => {
    const root = started();
    const run = runScript(root, [
      "record",
      "tracker",
      "owed",
      "--evidence",
      "",
    ]);
    expectSpawnExit(run, 2);
    expect(run.stderr).toContain("needs its evidence");
  });

  test("settle refuses done while an arm has no verdict, naming it", () => {
    const root = started();
    const run = runScript(root, ["settle"]);
    expectSpawnExit(run, 1);
    expect(run.stderr).toContain("tracker");
    expect(run.stderr).toContain("no verdict");
  });

  test("a run with every arm recorded settles, with one row per arm", () => {
    const root = started();
    for (const arm of [
      "tracker",
      "deferred-findings",
      "out-of-tree",
      "scaffolding",
      "live-verification",
      "next-step",
    ]) {
      const recorded = runScript(root, [
        "record",
        arm,
        "not-owed",
        "--evidence",
        `${arm}: the fact that settled it`,
      ]);
      expectSpawnExit(recorded, 0, arm);
    }
    // The merged item must be planned before the run settles.
    expectSpawnExit(runScript(root, ["settle"]), 1);
    writeFileSync(
      join(root, "issue.json"),
      JSON.stringify({
        found: true,
        identifier: "ENG-12",
        labels: [],
        archivedAt: null,
      }),
    );
    expectSpawnExit(runScript(root, ["item", join(root, "issue.json")]), 0);
    const run = runScript(root, ["settle", "--json"]);
    expectSpawnExit(run, 0);
    const settled = JSON.parse(run.stdout) as {
      ending: string;
      rows: { arm: string; verdict: string }[];
    };
    expect(settled.ending).toBe("done");
    expect(settled.rows.find((r) => r.arm === "release")?.verdict).toBe(
      "skipped",
    );
  });

  test("followup.off in the configuration removes the arm", () => {
    const root = started("followup:\n  off: [live-verification, next-step]\n");
    const run = runScript(root, ["arms", "--json"]);
    expectSpawnExit(run, 0);
    const plan = JSON.parse(run.stdout) as {
      apply: string[];
      skipped: { id: string }[];
    };
    expect(plan.apply).not.toContain("live-verification");
    expect(plan.apply).not.toContain("next-step");
    expect(plan.skipped.map((s) => s.id)).toContain("next-step");
  });

  test("a configuration that loosens the authority table is refused", () => {
    const root = started("followup:\n  authority:\n    merge: ask\n");
    const run = runScript(root, ["authority"]);
    expectSpawnExit(run, 2);
    expect(run.stderr).toContain("would loosen it");
  });

  test("guard refuses a preview without asking the marker", () => {
    const root = started("", "preview");
    const run = runScript(root, ["guard", "7", "--comment", "42"]);
    expectSpawnExit(run, 4);
    expect(run.stderr).toContain("carries out nothing");
  });
});
