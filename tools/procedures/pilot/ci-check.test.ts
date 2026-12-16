/**
 * What the catalog's check finds in the evidence the readers give for a
 * change. Each test runs the program itself, on a case as a run stages it.
 */
import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { changedPathsReader, type EvidenceReader } from "../readers.ts";
import type { Finding } from "../responses.ts";
import { type Comparison, scratch } from "../test-repo.ts";
import {
  testOwnershipReader,
  validationPlanReader,
} from "./routing-readers.ts";
import {
  CATALOG,
  CATALOG_TEXT,
  factsOf,
  readChange,
  routedChange,
  WORKFLOW,
  WORKFLOW_TEXT,
} from "./test-routing.ts";
import { workflowScopeReader } from "./workflow-reader.ts";

const PROGRAM = join(import.meta.dir, "catalog/ci/efficiency/check.ts");
const EDIT = "export const changed = 2;\n";
const LEDGER = { "services/ledger/book.ts": EDIT };

const READERS: EvidenceReader[] = [
  changedPathsReader,
  testOwnershipReader,
  validationPlanReader,
  workflowScopeReader(),
];

type Facts = Record<string, unknown>;

async function evidenceOf(change: Comparison): Promise<Facts> {
  const facts: Facts = {};
  for (const reader of READERS)
    facts[reader.name] = factsOf(await readChange(reader, change));
  return facts;
}

interface Answer {
  status: string;
  findings: Finding[];
}

const EVERYWHERE = { source: "changes", paths: ["**"] };

/** Run the program on a case that holds `facts`: its answer, and what it says beside it. */
async function runOn(
  facts: Facts,
  selection: unknown = EVERYWHERE,
): Promise<{ answer: Answer; said: string }> {
  const dir = scratch("ci-check");
  const evidence: Record<string, string> = {};
  for (const [name, value] of Object.entries(facts)) {
    evidence[name] = join(dir, `${name}.json`);
    writeFileSync(evidence[name], JSON.stringify(value));
  }
  const request = {
    version: 1,
    case: "T",
    scope: "repository",
    parameters: { paths: ["**"] },
    selection,
    manifest: join(dir, "manifest.json"),
    evidence,
  };
  const child = Bun.spawn([process.execPath, PROGRAM], {
    cwd: dir,
    stdin: new TextEncoder().encode(JSON.stringify(request)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expectSpawnExit({ stdout, stderr, exitCode: await child.exited }, 0);
  const { version, case: name, ...answer } = JSON.parse(stdout);
  expect({ version, name }).toEqual({ version: 1, name: "T" });
  return { answer, said: stderr.trim() };
}

const answerTo = async (...of: Parameters<typeof runOn>): Promise<Answer> =>
  (await runOn(...of)).answer;

/** The findings about a change. */
async function findings(
  edit: Parameters<typeof routedChange>[0],
  files?: Record<string, string>,
): Promise<Finding[]> {
  const answer = await answerTo(await evidenceOf(routedChange(edit, files)));
  expect(answer.status).toBe("complete");
  return answer.findings;
}

/** The one finding there is. */
async function only(...of: Parameters<typeof findings>): Promise<Finding> {
  const [finding, ...others] = await findings(...of);
  if (finding === undefined) throw new Defect("there is no finding");
  expect(others).toEqual([]);
  return finding;
}

const NARROW = "select fewer tests";
const STAYS = "Keep every test for this change";

describe("a missing test owner", () => {
  it("is found as the only cause, and an owner would let the selection narrow", async () => {
    const finding = await only({
      ...LEDGER,
      "services/orders/main.ts": EDIT,
    });
    expect(finding).toMatchObject({
      id: "owner-1",
      kind: "full-suite",
      scope: "services/ledger/",
      cause: "missing-test-owner",
      evidence: ["changed_paths", "test_ownership", "validation_plan"],
    });
    expect(finding.claim).toContain("simulated");
    expect(finding.recommendation).toContain(NARROW);
    expect(finding.recommendation).not.toContain(STAYS);
  });

  it("is kept beside another cause, whose run it does not ask to narrow", async () => {
    const beside: [Record<string, string>, string, Record<string, string>?][] =
      [
        [{ "bunfig.toml": "[test]\npreload = []\n" }, "bunfig.toml"],
        [{ "scripts/test.ts": EDIT }, "scripts/test.ts"],
        [{ "release/version.json": "{ }\n" }, "release"],
        [
          { "services/billing/bill.ts": EDIT },
          "odd name.test.ts",
          {
            "services/ledger/odd name.test.ts":
              'import "../billing/bill.ts";\n',
          },
        ],
      ];
    for (const [other, named, files] of beside) {
      const finding = await only({ ...LEDGER, ...other }, files);
      expect(finding).toMatchObject({
        scope: "services/ledger/",
        cause: "missing-test-owner",
      });
      expect(finding.claim).toContain(named);
      expect(finding.recommendation).toContain(STAYS);
      expect(finding.recommendation).not.toContain(NARROW);
    }
  });

  it("is told from a path that no area holds", async () => {
    const [missing, none, ...others] = await findings({
      ...LEDGER,
      "stray/file.txt": "x\n",
    });
    expect(others).toEqual([]);
    expect(missing).toMatchObject({
      id: "owner-1",
      cause: "missing-test-owner",
    });
    expect(none).toMatchObject({
      id: "owner-2",
      kind: "full-suite",
      scope: "stray/",
      cause: "no-area",
    });
    // Both have to be put right before anything narrows.
    expect(none?.recommendation).toContain("the other paths without an owner");
  });

  it("is one finding for a place whose files are in different areas", async () => {
    const notes = `  notes:
    title: Notes
    category: tooling
    paths: ["**/*.txt"]
    workspace: []
    deployTier: none
    impliedBy: []
    validation: {profile: area}
`;
    const finding = await only(
      { ...LEDGER, "services/ledger/notes.txt": "x\n" },
      { [CATALOG]: CATALOG_TEXT + notes },
    );
    expect(finding).toMatchObject({ id: "owner-1", scope: "services/ledger/" });
    expect(finding.claim).toContain("services, notes");
    // It is the only gap, so an owner is enough.
    expect(finding.recommendation).not.toContain("the other paths");
  });

  it("names the areas of its own files, and not of another gap or of prose beside them", async () => {
    const extra = (id: string, glob: string, profile: string) =>
      `  ${id}:
    title: ${id}
    category: tooling
    paths: ["${glob}"]
    workspace: []
    deployTier: none
    impliedBy: []
    validation: {profile: ${profile}}
`;
    const found = await findings(
      {
        ...LEDGER,
        "lib/a.ts": EDIT,
        "lib/b.md": "# B\n",
        "lib/c.md": "# C\n",
      },
      {
        [CATALOG]:
          CATALOG_TEXT +
          extra("library", "lib/**/*.ts", "area") +
          extra("prose", "lib/**/*.md", "docs"),
      },
    );
    expect(found.map(({ claim }) => claim.split(" names")[0])).toEqual([
      "No area of lib/ (library)",
      "No area of services/ledger/ (services)",
    ]);
  });

  it("is found for the new name of a file that left its owner", async () => {
    const text = Array.from({ length: 20 }, (_, i) => `// row ${i}\n`).join("");
    const finding = await only(
      (repo) =>
        repo.git("mv", "services/billing/rows.ts", "services/ledger/rows.ts"),
      { "services/billing/rows.ts": text },
    );
    expect(finding).toMatchObject({ scope: "services/ledger/" });
  });

  it("is one finding for all when there are many places", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`services/part${i}/a.ts`, EDIT]),
    );
    const finding = await only(many);
    expect(finding).toMatchObject({ scope: "repository" });
    for (let i = 0; i < 9; i++)
      expect(finding.claim).toContain(`services/part${i}/`);
  });

  it("is only looked for in the paths the procedure is asked about", async () => {
    const facts = await evidenceOf(
      routedChange({ ...LEDGER, "stray/file.txt": "x\n" }),
    );
    const about = async (paths: string[]) => {
      const answer = await answerTo(facts, { source: "changes", paths });
      return answer.findings.map(({ scope }) => scope);
    };
    expect(await about(["services/**"])).toEqual(["services/ledger/"]);
    expect(await about(["docs/**"])).toEqual([]);
    expect(await about([])).toEqual(["services/ledger/", "stray/"]);
  });
});

describe("no finding", () => {
  it("is made of a narrowed change, or of prose", async () => {
    expect(await findings({ "services/orders/main.ts": EDIT })).toEqual([]);
    expect(await findings({ "docs/guide.md": "# Other\n" })).toEqual([]);
  });

  it("is made of a whole run that was asked for, or that nothing narrower can stand for", async () => {
    expect(await findings({ "release/version.json": "{ }\n" })).toEqual([]);
    expect(await findings({ "scripts/test.ts": EDIT })).toEqual([]);
    const odd = {
      "services/ledger/odd name.test.ts": 'import "../billing/bill.ts";\n',
    };
    expect(await findings({ "services/billing/bill.ts": EDIT }, odd)).toEqual(
      [],
    );
  });

  it("is made of a file that moved between two areas with owners", async () => {
    const text = Array.from({ length: 20 }, (_, i) => `// row ${i}\n`).join("");
    expect(
      await findings(
        (repo) =>
          repo.git("mv", "services/billing/rows.ts", "services/orders/rows.ts"),
        { "services/billing/rows.ts": text },
      ),
    ).toEqual([]);
  });
});

describe("a selected suite", () => {
  const under = (edit: (text: string) => string) =>
    findings(
      { "release/version.json": "{ }\n" },
      { [WORKFLOW]: edit(WORKFLOW_TEXT) },
    );

  it("is found where its job does not run for this change", async () => {
    const [finding, ...others] = await under((text) =>
      text.replace(`'"browser"'`, `'"docs"'`),
    );
    expect(others).toEqual([]);
    expect(finding).toMatchObject({
      id: "suite-1",
      kind: "coverage",
      scope: "browser",
      cause: "suite-not-run",
      evidence: ["validation_plan", "workflow_scope"],
    });
    expect(finding?.claim).toContain("browser-suite");
    expect(finding?.claim).toContain("area docs");
  });

  it("is found where no job runs it, or a path filter keeps the change out", async () => {
    const none = await under((text) =>
      text.replace(/\n {2}browser-suite:\n[\s\S]*?(?=\n {2}gates:)/, ""),
    );
    expect(none.map(({ scope }) => scope)).toEqual(["browser"]);
    const pushed = await under((text) =>
      text.replace(/ {2}pull_request:\n {4}types: [^\n]*\n/, ""),
    );
    expect(pushed.map(({ scope }) => scope)).toEqual(["gate-set", "browser"]);
    for (const { claim } of pushed) expect(claim).not.toContain("null");
    const filtered = await under((text) =>
      text.replace(
        "    types: [opened, synchronize, labeled]",
        '    paths: ["docs/**"]',
      ),
    );
    expect(filtered.map(({ scope }) => scope)).toEqual(["gate-set", "browser"]);
    expect(filtered[0]?.claim).toContain("path filter");
  });

  it("is no finding where the workflow cannot be understood, and is named as not known", async () => {
    const facts = await evidenceOf(
      routedChange(
        { "release/version.json": "{ }\n" },
        {
          [WORKFLOW]: WORKFLOW_TEXT.replace(
            `contains(needs.areas.outputs.areas, '"browser"')`,
            "vars.ON",
          ),
        },
      ),
    );
    expect(await runOn(facts)).toEqual({
      answer: { status: "complete", findings: [] },
      said: "the evidence does not settle whether these suites ran or would run: browser",
    });
  });

  /** The evidence of a change owed everything, with an archived run whose jobs ended as `results` says. */
  async function recordedCase() {
    const facts = await evidenceOf(
      routedChange({ "release/version.json": "{ }\n" }),
    );
    const scope = facts.workflow_scope as Facts & { suites: Facts[] };
    return (
      over: Facts,
      browser: Facts,
      {
        areas = { success: 1 },
        again,
        as = "also",
      }: { areas?: Facts; again?: Facts; as?: "also" | "may" } = {},
    ) => ({
      ...facts,
      workflow_scope: {
        ...scope,
        suites: scope.suites.map((suite) =>
          suite.suite === "browser" && again !== undefined
            ? { ...suite, [as]: ["again"] }
            : suite,
        ),
        execution: {
          state: "recorded",
          held: false,
          mirrored: false,
          unknown: ["deliberately-full", "savings"],
          jobs: [
            { job: "areas", needs: [], results: areas, seconds: 0 },
            { job: "between", needs: ["areas"], results: { skipped: 1 } },
            { job: "browser-suite", needs: ["between"], results: browser },
            ...(again === undefined
              ? []
              : [{ job: "again", needs: ["areas"], results: again }]),
          ],
          ...over,
        },
      },
    });
  }

  it("is no finding where a job before it failed or was cancelled, which is why it was skipped", async () => {
    const recorded = await recordedCase();
    for (const areas of [{ failure: 1 }, { cancelled: 1 }, { timed_out: 1 }])
      expect(await runOn(recorded({}, { skipped: 1 }, { areas }))).toEqual({
        answer: { status: "complete", findings: [] },
        said: "the evidence does not settle whether these suites ran or would run: browser",
      });
  });

  it("is found only where every job that runs it was skipped", async () => {
    const recorded = await recordedCase();
    const ran = { again: { success: 1 } };
    expect(await runOn(recorded({}, { skipped: 1 }, ran))).toEqual({
      answer: { status: "complete", findings: [] },
      said: "",
    });
    const { findings: both } = await answerTo(
      recorded({}, { skipped: 1 }, { again: { skipped: 1 } }),
    );
    expect(both).toHaveLength(1);
    expect(both[0]?.claim).toContain("browser-suite, again");
  });

  it("is not known to have run where the job that runs it was skipped and another only may", async () => {
    const recorded = await recordedCase();
    const ran = { again: { success: 1 }, as: "may" as const };
    expect(await runOn(recorded({}, { skipped: 1 }, ran))).toEqual({
      answer: { status: "complete", findings: [] },
      said: "the evidence does not settle whether these suites ran or would run: browser",
    });
    expect((await runOn(recorded({}, { success: 2 }, ran))).said).toBe("");
    const none = { again: { skipped: 1 }, as: "may" as const };
    const { findings: both } = await answerTo(
      recorded({}, { skipped: 1 }, none),
    );
    expect(both[0]?.claim).toContain("browser-suite, again");
  });

  it("is found in an archived run that skipped it, unless the run was held or a mirror", async () => {
    const recorded = await recordedCase();
    const skipped = await answerTo(recorded({}, { skipped: 1 }));
    expect(skipped.findings).toHaveLength(1);
    expect(skipped.findings[0]).toMatchObject({ scope: "browser" });
    expect(skipped.findings[0]?.claim).toContain("archived run");
    for (const quiet of [
      recorded({}, { success: 2 }),
      recorded({ held: true }, { skipped: 1 }),
      recorded({ mirrored: true }, { skipped: 1 }),
    ])
      expect(await answerTo(quiet)).toEqual({
        status: "complete",
        findings: [],
      });
  });
});

describe("evidence of another form", () => {
  it("makes the answer incomplete, and never an empty list", async () => {
    const facts = await evidenceOf(routedChange(LEDGER));
    const plan = facts.validation_plan as Facts;
    const scope = facts.workflow_scope as Facts;
    const { test_ownership: _, ...without } = facts;
    const odd: Facts[] = [
      { ...facts, workflow_scope: {} },
      { ...facts, changed_paths: [] },
      { ...facts, changed_paths: { changes: [{ path: 3 }] } },
      { ...facts, test_ownership: { paths: 1, groups: [{ owner: "who" }] } },
      // The plan counts paths without an owner that the ownership does not have.
      { ...facts, test_ownership: { paths: 1, groups: [] } },
      { ...facts, validation_plan: { ...plan, kind: "measured" } },
      { ...facts, validation_plan: { ...plan, causes: [] } },
      {
        ...facts,
        validation_plan: { ...plan, causes: [{ cause: "something-new" }] },
      },
      { ...facts, workflow_scope: { ...scope, suites: [{ suite: "x" }] } },
      {
        ...facts,
        workflow_scope: { ...scope, execution: { state: "likely" } },
      },
    ];
    for (const evidence of odd)
      expect(await answerTo(evidence)).toEqual({
        status: "incomplete",
        findings: [],
      });
    const named: [string, Facts][] = [
      ["changed_paths", { changed_paths: [], workflow_scope: 3 }],
      ["test_ownership", { test_ownership: { groups: 1 } }],
      ["validation_plan", { validation_plan: { ...plan, causes: [] } }],
      ["workflow_scope", { workflow_scope: { ...scope, suites: null } }],
    ];
    for (const [file, wrong] of named)
      expect((await runOn({ ...facts, ...wrong })).said).toBe(
        `the evidence ${file} has a form this check does not know`,
      );
    expect((await runOn(without)).said).toContain("test_ownership");
  });

  it("is not what an unusual name makes of it", async () => {
    const finding = await only({ "services/new\nline.ts": EDIT });
    expect(finding.scope).toBe("repository");
    const catalog = CATALOG_TEXT.replace("orders:\n", "orders-and-more:\n");
    expect(catalog).not.toBe(CATALOG_TEXT);
    expect(
      await findings(
        { "services/orders/main.ts": EDIT },
        { [CATALOG]: catalog.replace("[orders]", "[orders-and-more]") },
      ),
    ).toEqual([]);
  });
});
