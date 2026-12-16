/**
 * What the `workflow_scope` reader says of a workflow: which job runs each
 * suite a change selects, that none does, or that it cannot tell.
 */
import { describe, expect, it } from "bun:test";
import type { Comparison } from "../test-repo.ts";
import {
  factsOf,
  readChange,
  routedChange,
  WORKFLOW,
  WORKFLOW_TEXT,
} from "./test-routing.ts";
import { workflowScopeReader } from "./workflow-reader.ts";

const EDIT = "export const changed = 2;\n";
/** A change that is owed every test, so the browser suite too. */
const EVERYTHING = { "release/version.json": "{ }\n" };
const BROWSER_JOB = /\n {2}browser-suite:\n[\s\S]*?(?=\n {2}gates:)/;
const ORDINARY = ["not-held:ci:hold", "not-mirrored:ci:hold"];

interface Facts {
  pull_request: string;
  jobs: { job: string; suites: string[]; when: string[] }[];
  suites: Record<string, unknown>[];
  [field: string]: unknown;
}

async function scope(change: Comparison): Promise<Facts> {
  const result = await readChange(workflowScopeReader(), change);
  expect(result).toMatchObject({ coverage: "complete" });
  return factsOf(result) as Facts;
}

/** The scope of a change owed everything, under the workflow as `edit` leaves it. */
async function under(
  edit: (text: string) => string,
  change: Record<string, string> = EVERYTHING,
): Promise<Facts> {
  const text = edit(WORKFLOW_TEXT);
  if (text === WORKFLOW_TEXT) throw new Error("the edit changed nothing");
  return scope(routedChange(change, { [WORKFLOW]: text }));
}

describe("workflow_scope", () => {
  it("says which job runs each selected suite, and under which conditions", async () => {
    expect(await scope(routedChange(EVERYTHING))).toEqual({
      workflow: WORKFLOW,
      events: ["pull_request", "push"],
      pull_request: "any-path",
      jobs: [
        { job: "gate-set", suites: ["gate-set"], when: ORDINARY },
        {
          job: "browser-suite",
          suites: ["browser/"],
          when: ["area:browser", ...ORDINARY],
        },
      ],
      suites: [
        { suite: "gate-set", state: "runs", job: "gate-set" },
        { suite: "browser", state: "runs", job: "browser-suite" },
      ],
      execution: {
        state: "unknown",
        because: ["missing:run"],
        unknown: ["held", "mirrored", "deliberately-full", "savings"],
      },
    });
  });

  it("asks only after the suites the change selects", async () => {
    const narrow = await scope(
      routedChange({ "services/orders/main.ts": EDIT }),
    );
    expect(narrow.suites).toEqual([
      { suite: "gate-set", state: "runs", job: "gate-set" },
    ]);
    const prose = await scope(routedChange({ "docs/guide.md": "# Other\n" }));
    expect(prose.suites).toEqual([]);
  });

  it("finds a selected suite whose job waits for another area", async () => {
    const facts = await under((text) =>
      text.replace(`'"browser"'`, `'"docs"'`),
    );
    expect(facts.suites).toEqual([
      { suite: "gate-set", state: "runs", job: "gate-set" },
      {
        suite: "browser",
        state: "skipped",
        job: "browser-suite",
        because: "area:docs",
      },
    ]);
  });

  it("finds a selected suite that no job runs", async () => {
    const facts = await under((text) => text.replace(BROWSER_JOB, ""));
    expect(facts.suites[1]).toEqual({ suite: "browser", state: "no-job" });
  });

  it("holds a path filter against both names of a rename", async () => {
    const filter = (lines: string) => (text: string) =>
      text.replace("    types: [opened, synchronize, labeled]", lines);
    const states = ({ pull_request, suites }: Facts) => [
      pull_request,
      ...new Set(suites.map(({ state }) => state)),
    ];
    const excluded = await under(
      filter('    paths: ["docs/**", "!release/**"]'),
    );
    expect(states(excluded)).toEqual(["no-path", "skipped"]);
    expect(excluded.suites[0]).toEqual({
      suite: "gate-set",
      state: "skipped",
      because: "paths",
    });
    const matched = await under(filter('    paths: ["docs/**", "release/*"]'));
    expect(states(matched)).toEqual(["some-path", "runs"]);
    const ignored = await under(filter('    paths-ignore: ["release/**"]'));
    expect(states(ignored)).toEqual(["no-path", "skipped"]);
    const odd = await under(filter('    paths: ["release/version.jso?"]'));
    expect(states(odd)).toEqual(["unknown", "unknown"]);
    const renamed = routedChange(
      (repo) => repo.git("mv", "release/version.json", "docs/version.json"),
      { [WORKFLOW]: filter('    paths: ["release/**"]')(WORKFLOW_TEXT) },
    );
    expect(states(await scope(renamed))).toEqual(["unknown", "unknown"]);
  });

  it("cannot tell for a base branch filter, or events no push sends", async () => {
    for (const lines of ["    branches: [main]", "    types: [labeled]"]) {
      const facts = await under((text) =>
        text.replace("    types: [opened, synchronize, labeled]", lines),
      );
      expect(facts.pull_request).toBe("unknown");
      expect(facts.suites[0]).toMatchObject({ state: "unknown" });
    }
  });

  it("runs nothing for a pull request the workflow does not wait for", async () => {
    const facts = await under((text) =>
      text.replace(/ {2}pull_request:\n.*\n/, ""),
    );
    expect(facts).toMatchObject({ events: ["push"], pull_request: "no-event" });
    expect(facts.suites[0]).toEqual({
      suite: "gate-set",
      state: "skipped",
      because: "event",
    });
  });

  it("keeps the text of a condition it does not understand, and leaves it unknown", async () => {
    for (const condition of [
      "vars.BROWSER == 'yes'",
      `contains(needs.areas.outputs.areas, '"browser"') || vars.BROWSER`,
      "failure()",
    ]) {
      const facts = await under((text) =>
        text.replace(
          /\n {4}if: [^\n]*browser[^\n]*/,
          `\n    if: \${{ ${condition} }}`,
        ),
      );
      expect(facts.suites[1]).toEqual({
        suite: "browser",
        state: "unknown",
        job: "browser-suite",
        because: `unknown:${condition}`,
      });
      expect(facts.jobs[1]?.when).toContain(`unknown:${condition}`);
    }
  });

  it("never runs a job that is switched off, or that needs one that does not run", async () => {
    const off = await under((text) =>
      text.replace(/\n {4}if: [^\n]*browser[^\n]*/, "\n    if: false"),
    );
    expect(off.suites[1]).toMatchObject({ state: "skipped", because: "never" });
    const before = (condition: string) => (text: string) =>
      text
        .replace(
          "\n  gate-set:\n",
          `\n  first:\n    if: \${{ contains(needs.areas.outputs.areas, '"docs"') }}\n    steps: []\n  gate-set:\n`,
        )
        .replace(
          /needs: areas\n {4}if: [^\n]*browser[^\n]*/,
          `needs: [areas, first]\n    if: \${{ ${condition} }}`,
        );
    const waits = await under(before("true"));
    expect(waits.suites[1]).toMatchObject({
      state: "skipped",
      because: "area:docs",
    });
    const outlasts = await under(before("!cancelled()"));
    expect(outlasts.suites[1]).toMatchObject({ state: "runs" });
  });

  it("cannot tell from a part of the shards, a shell's choice or a job written elsewhere", async () => {
    const edits: [string, (text: string) => string][] = [
      ["browser-suite", (text) => text.replace("shard: [1, 2]", "shard: [1]")],
      [
        "browser-suite",
        (text) =>
          text.replace(
            "- run: bun run test --shard",
            '- run: test -n "$SKIP" || bun run test --shard',
          ),
      ],
    ];
    for (const [job, edit] of edits)
      expect((await under(edit)).suites[1]).toMatchObject({
        suite: "browser",
        state: "unknown",
        job,
      });
    const elsewhere = await under((text) =>
      text.replace(
        BROWSER_JOB,
        "\n  browser-suite:\n    uses: ./.github/workflows/browser.yml",
      ),
    );
    expect(elsewhere.suites[1]).toEqual({
      suite: "browser",
      state: "unknown",
      because: "a job or step this reader cannot follow",
    });
  });

  it("knows a gate set that takes its legs from the router from one that does not", async () => {
    const every = await under(
      (text) =>
        text
          .replace(/ {4}strategy:\n {6}matrix: [^\n]*fromJSON[^\n]*\n/, "")
          .replace(/ {10}JIG_GATES_(?:PART|TEST_\w+): [^\n]*\n/g, "")
          .replace(
            '          JIG_GATES_SKIP_SEPARATE_SUITES: "1"\n',
            "          CI: 1\n",
          )
          .replace(BROWSER_JOB, ""),
      { "services/orders/main.ts": EDIT, "release/version.json": "{ }\n" },
    );
    expect(every.jobs).toEqual([
      { job: "gate-set", suites: ["every-test"], when: ORDINARY },
    ]);
    // With no suite left out, the same run holds the separate one.
    expect(every.suites).toEqual([
      { suite: "gate-set", state: "runs", job: "gate-set" },
      { suite: "browser", state: "runs", job: "gate-set" },
    ]);
    const odd = await under((text) =>
      text.replace("--base HEAD^1", "--base origin/main"),
    );
    expect(odd.suites[0]).toMatchObject({
      suite: "gate-set",
      state: "unknown",
    });
  });

  it("is unavailable without a workflow it can read", async () => {
    const reads = async (change: Comparison, workflow?: string) =>
      readChange(
        workflowScopeReader(workflow === undefined ? {} : { workflow }),
        change,
      );
    expect(await reads(routedChange({ [WORKFLOW]: null }))).toEqual({
      coverage: "unavailable",
      gap: "the workflow at the head is missing",
    });
    for (const text of ["jobs: [\n", "name: gates\n", "on: push\njobs: 3\n"])
      expect(await reads(routedChange({ [WORKFLOW]: text }))).toMatchObject({
        coverage: "unavailable",
        gap: expect.stringMatching(/^the workflow at the head is not /),
      });
    const other = ".github/workflows/other.yml";
    const moved = await reads(
      routedChange(EVERYTHING, { [other]: WORKFLOW_TEXT }),
      other,
    );
    expect(factsOf(moved)).toMatchObject({ workflow: other });
  });

  it("is unavailable where the selection is, and partial where that is", async () => {
    const gone = await readChange(
      workflowScopeReader(),
      routedChange({ ".config/change-areas.yaml": null }),
    );
    expect(gone.coverage).toBe("unavailable");
    const large = await readChange(
      workflowScopeReader(),
      routedChange({ "browser/page.ts": "// padding\n".repeat(800_000) }),
    );
    expect(large).toMatchObject({
      coverage: "partial",
      gap: "1 code file of the head could not be followed: browser/page.ts",
    });
  });
});
