/**
 * A park is a framed decision: `drive-state.ts park` refuses a bare reason,
 * a missing or unknown class and a missing or incomplete decision record,
 * and records the class and the record when both are given. The record's
 * sections are checked mechanically (`lib/state/framed-park.ts`).
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { parseDecisionRecord } from "../../../packages/harness/src/skills/drive-pr/lib/state/framed-park.ts";
import { framedDecisionLines } from "../../../packages/harness/src/skills/drive-pr/lib/state/park-frame.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { decisionDigest } from "../../../packages/harness/src/shared/decisions/digest.ts";
import type { ParkedDecision } from "../../../plugin/shared/decisions/park.ts";
import { createStateDurabilityFixtures } from "./drive-pr-state-durability-fixtures.ts";
import {
  parkArgs,
  parkRecord,
  legacyParkRecord,
} from "./park-record-fixture.ts";

useDrivePrSuite();

// These cases spawn the real drive-state commands several times each.
// Measured on an idle machine, the slowest case takes about 1 s; a shared
// runner starved of CPU has taken these past the suite's 30s per-test default.
// This is the end-to-end budget the suite's other driver cases declare.
setDefaultTimeout(120_000);

const { stateDirFor, state } = createStateDurabilityFixtures();

const QUESTION = "Should the retention window stay at thirty days?";

describe("park refuses what is not a framed decision", () => {
  it("refuses a park with no class: decide and record it", async () => {
    const d = stateDirFor("park-no-class");
    const r = await state(
      d,
      ["park", "999", "--key", "PRRT_a", "--kind", "thread"],
      {},
      parkRecord(QUESTION),
    );
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("park requires --class: decide and record it");
    expect((await state(d, ["parked-keys", "999"])).stdout).toBe("");
  });

  it("refuses a class outside the park classes", async () => {
    const d = stateDirFor("park-unknown-class");
    const r = await state(
      d,
      parkArgs("PRRT_a", "thread", "style"),
      {},
      parkRecord(QUESTION, "style"),
    );
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("is not a park class: decide and record it");
    expect(r.stderr).toContain("human-decision");
  });

  it("refuses a park with no decision record on stdin", async () => {
    const d = stateDirFor("park-no-record");
    const r = await state(d, parkArgs("PRRT_a", "thread"));
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("decision record on stdin");
  });

  it("refuses the old bare --reason", async () => {
    const d = stateDirFor("park-bare-reason");
    const r = await state(
      d,
      [...parkArgs("PRRT_a", "thread"), "--reason", "needs a human"],
      {},
      parkRecord(QUESTION),
    );
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("no longer takes --reason");
  });

  it("refuses an incomplete record, naming each missing part", async () => {
    const d = stateDirFor("park-incomplete");
    const r = await state(
      d,
      parkArgs("PRRT_a", "thread"),
      {},
      "## Question\n\nShould it stay?\n",
    );
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("expected ParkedDecision JSON");
  });
});

describe("park records a framed decision", () => {
  it("keeps every --path for existing record-paths callers", async () => {
    const d = stateDirFor("record-multiple-paths");
    expectSpawnExit(await state(d, ["bump-round", "999", "--head", "aaa"]), 0);
    const result = await state(d, [
      "record-paths",
      "999",
      "--path",
      "api/route.ts",
      "--path",
      "web/view.ts",
    ]);
    expectSpawnExit(result, 0);
    const stored = await state(d, ["get", "999"]);
    expectSpawnExit(stored, 0);
    const parsed = JSON.parse(stored.stdout) as {
      roundPaths: { paths: string[] }[];
    };
    expect(parsed.roundPaths[0]?.paths).toEqual([
      "api/route.ts",
      "web/view.ts",
    ]);
  });
  it("infers a thread's area owner and otherwise stores the PR author", async () => {
    const d = stateDirFor("park-routed-person");
    const bin = mkdtempSync(join(tmpdir(), "park-forge-"));
    const overlay = join(bin, "jig.yaml");
    const catalog = join(bin, "areas.yaml");
    writeFileSync(
      catalog,
      'areas:\n  api:\n    paths: ["api/**"]\n    owner: api-owner\n',
    );
    writeFileSync(
      overlay,
      `drive:\n  change_areas_catalog: ${JSON.stringify(catalog)}\n`,
    );
    writeFakeProgram(
      join(bin, "gh"),
      `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "api" && args[1] === "graphql") {
  if (process.env.PARK_THREAD_FAIL) { console.error("offline"); process.exit(7); }
  console.log(process.env.PARK_THREAD_REPLY ?? JSON.stringify({data:{node:{path:"api/route.ts"}}}));
} else if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({author:{login:"pr-author"}}));
} else process.exit(1);
`,
    );
    const env = {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      JIG_OVERLAY: overlay,
      JIG_USER_LAYER: "off",
      JIG__dispatch__person: undefined,
    };
    expectSpawnExit(
      await state(
        d,
        parkArgs("PRRT_route", "thread"),
        env,
        parkRecord(QUESTION),
      ),
      0,
    );
    expectSpawnExit(
      await state(
        d,
        parkArgs("summary-key", "finding"),
        env,
        parkRecord(QUESTION),
      ),
      0,
    );
    expectSpawnExit(
      await state(
        d,
        [...parkArgs("anchored-summary", "finding"), "--path", "api/route.ts"],
        env,
        parkRecord(QUESTION),
      ),
      0,
    );
    const result = await state(d, ["get", "999"], env);
    expectSpawnExit(result, 0);
    const parks = (
      JSON.parse(result.stdout) as { parked: { key: string; person: string }[] }
    ).parked;
    expect(parks.map((p) => [p.key, p.person])).toEqual([
      ["PRRT_route", "api-owner"],
      ["summary-key", "pr-author"],
      ["anchored-summary", "api-owner"],
    ]);
    for (const broken of [
      { PARK_THREAD_REPLY: "{" },
      { PARK_THREAD_FAIL: "1" },
    ]) {
      const result = await state(
        d,
        parkArgs("PRRT_unreadable", "thread"),
        { ...env, ...broken },
        parkRecord(QUESTION),
      );
      expectSpawnExit(result, 0);
      expect(result.stderr).toContain("using recipient fallback");
      const stored = await state(d, ["get", "999"], env);
      expectSpawnExit(stored, 0);
      const park = (
        JSON.parse(stored.stdout) as {
          parked: { key: string; person: string }[];
        }
      ).parked.find((p) => p.key === "PRRT_unreadable");
      expect(park?.person).toBe("pr-author");
    }
  });
  for (const catalogValue of ["missing.yaml", 42, ["catalog.yaml"], ""])
    it(`persists a park with a diagnostic for advisory catalog ${JSON.stringify(catalogValue)}`, async () => {
      const d = stateDirFor("park-missing-catalog");
      const bin = mkdtempSync(join(tmpdir(), "park-catalog-"));
      const overlay = join(bin, "jig.yaml");
      writeFileSync(
        overlay,
        `drive:\n  change_areas_catalog: ${JSON.stringify(catalogValue === "missing.yaml" ? join(bin, catalogValue) : catalogValue)}\ndispatch:\n  person: maintainer\n`,
      );
      const env = {
        JIG_OVERLAY: overlay,
        JIG_USER_LAYER: "off",
        JIG__dispatch__person: undefined,
      };
      const result = await state(
        d,
        parkArgs("missing-catalog", "finding"),
        env,
        parkRecord(QUESTION),
      );
      expectSpawnExit(result, 0);
      expect(result.stderr).toContain("using recipient fallback");
      const stored = await state(d, ["get", "999"], env);
      expectSpawnExit(stored, 0);
      expect(JSON.parse(stored.stdout).parked[0].person).toBe("maintainer");
    });
  it("accepts a class and a complete record, and keeps both", async () => {
    const d = stateDirFor("park-framed");
    const r = await state(
      d,
      parkArgs("PRRT_a", "thread", "human-decision"),
      { DRIVE_PR_HANDOFF_DIR: join(d, "handoff") },
      parkRecord(QUESTION, "human-decision"),
    );
    expectSpawnExit(r, 0);
    const got = JSON.parse((await state(d, ["get", "999"])).stdout) as {
      parked: Array<{
        key: string;
        class: string;
        reason: string;
        decision: ParkedDecision;
        digest: string;
        person: string;
      }>;
    };
    expect(got.parked).toHaveLength(1);
    expect(got.parked[0]?.class).toBe("human-decision");
    expect(got.parked[0]?.person).toBe("maintainer");
    expect(got.parked[0]?.reason).toBe(QUESTION);
    expect(got.parked[0]?.decision.steps).toEqual([]);
    expect(got.parked[0]?.digest).toBe(
      decisionDigest(JSON.parse(parkRecord(QUESTION, "human-decision"))),
    );
    const handoff = readFileSync(join(d, "handoff", "pr-drive-999.md"), "utf8");
    expect(handoff).toContain("## Recommended");
    expect(handoff).toContain("**Keep it** — because");
  });

  it("accepts a class the repository adds in autonomy.park_classes", async () => {
    const d = stateDirFor("park-own-class");
    const overlay = join(
      mkdtempSync(join(tmpdir(), "park-overlay-")),
      "jig.yaml",
    );
    writeFileSync(
      overlay,
      "autonomy:\n  park_classes: [merge, data-retention]\n",
    );
    const r = await state(
      d,
      parkArgs("PRRT_a", "thread", "data-retention"),
      { JIG_OVERLAY: overlay },
      parkRecord(QUESTION, "data-retention"),
    );
    expectSpawnExit(r, 0);
  });
});

describe("the class is the arbiter's ruling", () => {
  const rule = (d: string, ruling: Record<string, unknown>) =>
    state(d, ["rule", "999"], {}, JSON.stringify(ruling));

  it("an escalate ruling needs its class", async () => {
    const r = await rule(stateDirFor("rule-no-class"), {
      key: "PRRT_a",
      verdict: "escalate",
    });
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("an escalate ruling needs its class");
  });

  it("a call touching a person's decision is always human-decision", async () => {
    const d = stateDirFor("rule-human-decision");
    const refused = await rule(d, {
      key: "PRRT_a",
      verdict: "escalate",
      class: "escalated",
      humanDecision: true,
    });
    expectSpawnExit(refused, 2);
    expect(refused.stderr).toContain("has the class human-decision");
    expectSpawnExit(
      await rule(d, {
        key: "PRRT_a",
        verdict: "escalate",
        humanDecision: true,
      }),
      0,
    );
    const got = JSON.parse((await state(d, ["get", "999"])).stdout) as {
      rulings: Array<{ class: string }>;
    };
    expect(got.rulings[0]?.class).toBe("human-decision");
    const park = await state(
      d,
      parkArgs("PRRT_a", "thread", "escalated"),
      {},
      parkRecord(QUESTION, "escalated"),
    );
    expectSpawnExit(park, 2);
    expect(park.stderr).toContain(
      "the arbiter ruled the class 'human-decision' for PRRT_a",
    );
    expectSpawnExit(
      await state(
        d,
        parkArgs("PRRT_a", "thread", "human-decision"),
        {},
        parkRecord(QUESTION, "human-decision"),
      ),
      0,
    );
  });

  it("a thread the arbiter ruled on with another verdict is not parked", async () => {
    const d = stateDirFor("rule-rejected");
    expectSpawnExit(await rule(d, { key: "PRRT_a", verdict: "rejected" }), 0);
    const park = await state(
      d,
      parkArgs("PRRT_a", "thread"),
      {},
      parkRecord(QUESTION),
    );
    expectSpawnExit(park, 2);
    expect(park.stderr).toContain("the arbiter ruled 'rejected'");
  });

  it("a ruling whose class the failed-closed policy no longer lists parks under human-decision", async () => {
    const d = stateDirFor("rule-class-gone");
    expectSpawnExit(
      await rule(d, { key: "PRRT_a", verdict: "escalate", class: "merge" }),
      0,
    );
    // A driver pass whose base-branch policy cannot be read: the park
    // classes are the kept ones only, and `merge` is not among them.
    const unreadable = { DRIVE_PR_TARGET: "999", DRIVE_PR_POLICY_BASE: "" };
    const asMerge = await state(
      d,
      parkArgs("PRRT_a", "thread", "merge"),
      unreadable,
      parkRecord(QUESTION, "merge"),
    );
    expectSpawnExit(asMerge, 2);
    expect(asMerge.stderr).toContain("'merge' is not a park class");
    const asEscalated = await state(
      d,
      parkArgs("PRRT_a", "thread", "escalated"),
      unreadable,
      parkRecord(QUESTION, "escalated"),
    );
    expectSpawnExit(asEscalated, 2);
    expect(asEscalated.stderr).toContain("the arbiter ruled the class 'merge'");
    expectSpawnExit(
      await state(
        d,
        parkArgs("PRRT_a", "thread", "human-decision"),
        unreadable,
        parkRecord(QUESTION, "human-decision"),
      ),
      0,
    );
  });

  it("a humanDecision or class that is not the right type is refused, not read as no", async () => {
    const d = stateDirFor("rule-wrong-type");
    for (const ruling of [
      { key: "PRRT_a", verdict: "fix-now", humanDecision: "yes" },
      { key: "PRRT_a", verdict: "escalate", class: "legal", humanDecision: 1 },
      { key: "PRRT_a", verdict: "rejected", class: 5 },
    ]) {
      const r = await rule(d, ruling);
      expectSpawnExit(r, 2);
      expect(r.stderr).toMatch(
        /must be (true or false|a class name) when given/,
      );
    }
  });
});

describe("the decision record's sections", () => {
  const complete = legacyParkRecord(QUESTION);
  const problems = (text: string, cls = "escalated") => {
    const parsed = parseDecisionRecord(text, cls);
    return "problems" in parsed ? parsed.problems : [];
  };

  it("a complete record has none", () => {
    expect(problems(complete)).toEqual([]);
  });

  it("the question is one line ending with a question mark", () => {
    expect(
      problems(
        complete.replace(QUESTION, "Should it keep, e.g. the thirty days?"),
      ),
    ).toEqual([]);
    expect(problems(complete.replace(QUESTION, "Keep the window"))).toContain(
      "Question must end with '?'",
    );
  });

  it("each option says what it changes and what it costs", () => {
    const text = complete.replace(
      " Costs: one more review round.",
      " It is quick.",
    );
    expect(problems(text)).toContain(
      "option 2 must say what it costs ('Costs: …')",
    );
  });

  it("one field's label is never the other field's value", () => {
    const emptyChanges = complete.replace(
      "Changes: nothing in the code. Costs:",
      "Changes: Costs:",
    );
    expect(problems(emptyChanges)).toEqual([
      "option 1 must say what it changes ('Changes: …')",
    ]);
    const emptyCosts = complete.replace(
      "Changes: the anchored function. Costs: one more review round.",
      "Costs: Changes: the anchored function.",
    );
    expect(problems(emptyCosts)).toEqual([
      "option 2 must say what it costs ('Costs: …')",
    ]);
    expect(
      problems(
        complete.replace(
          "Costs: one more review round.",
          "Costs: one more review round. Costs: a second one.",
        ),
      ),
    ).toEqual(["option 2 gives 'Costs:' more than once"]);
  });

  it("the recommendation names one option and says why", () => {
    expect(
      problems(
        complete.replace(
          "**Keep it**, because the current value matches the decision the pull request records.",
          "**Keep it**.",
        ),
      ),
    ).toContain("Recommended must say why, not only which");
    expect(
      problems(
        complete.replace("**Keep it**, because", "**Something else**, because"),
      ),
    ).toContain(
      "Recommended must name exactly one of the options by its **name**",
    );
  });

  it("the class matches --class", () => {
    expect(problems(complete, "legal")).toContain(
      "Class says 'escalated' but --class is 'legal'",
    );
  });

  it("the steps are None. or items, each a command or a named action", () => {
    expect(
      problems(complete.replace("None.", "Ask someone, maybe.")),
    ).toContain(
      "Steps for a person must be 'None.' or '- ' items, each a command or a named action",
    );
    expect(
      problems(
        complete.replace(
          "None.",
          "- `gh pr comment 999 --body 'answer PRRT_a: keep'`\n- Approve the retention change in the legal register",
        ),
      ),
    ).toEqual([]);
    for (const empty of ["- \n- \n- Approve it", "- Approve it\n- "])
      expect(problems(complete.replace("None.", empty))).toContain(
        "Steps for a person must be 'None.' or '- ' items, each a command or a named action",
      );
  });

  it("the sections come in order, each once", () => {
    const swapped = complete.replace("## Options", "## Recommended (x)");
    expect(problems(swapped).join("\n")).toContain("unknown section");
  });
});

describe("a parked decision printed in full", () => {
  it("carries its key, class and every section", () => {
    const lines = framedDecisionLines({
      key: "PRRT_a",
      kind: "thread",
      reason: QUESTION,
      class: "escalated",
      record: complete(),
      round: 3,
    }).join("\n");
    expect(lines).toContain("[thread] PRRT_a · class escalated");
    expect(lines).toContain("## Question");
    expect(lines).toContain("## Steps for a person");
  });

  function complete(): string {
    const parsed = parseDecisionRecord(legacyParkRecord(QUESTION), "escalated");
    if ("problems" in parsed) throw new Error(parsed.problems.join("; "));
    return Object.entries(parsed.record)
      .map(([s, t]) => `## ${s}\n\n${t}`)
      .join("\n\n");
  }
});
