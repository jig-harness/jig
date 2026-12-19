/**
 * What the `workflow_scope` reader says of a workflow: which job runs each
 * suite a change selects, that none does, or that it cannot tell.
 */
import { describe, expect, it } from "bun:test";
import { REPOSITORY } from "../test-host.ts";
import type { Comparison } from "../test-repo.ts";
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

const EDIT = "export const changed = 2;\n";
/** A change that is owed every test, so the browser suite too. */
const EVERYTHING = { "release/version.json": "{ }\n" };
const BROWSER_JOB = /\n {2}browser-suite:\n[\s\S]*?(?=\n {2}gates:)/;
/** The step that runs the browser suite, as the workflow writes it. */
const BROWSER_STEP = `- run: bun run test --shard=\${{ matrix.shard }}/2 ./browser/`;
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
      job: "browser-suite",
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

  it("trusts the router's outputs only from a step that resolves the pull request", async () => {
    const resolve = `          if [ "$EVENT" = pull_request ]; then
            bun scripts/change-areas.ts --base HEAD^1
          else
            bun scripts/change-areas.ts --all
          fi`;
    const edits: [string, (text: string) => string][] = [
      [
        "with another source for its areas",
        (text) =>
          text.replace(
            `      areas: \${{ steps.resolve.outputs.areas }}`,
            "      areas: ''",
          ),
      ],
      [
        "with another source for its matrix",
        (text) =>
          text.replace(
            `      matrix: \${{ steps.resolve.outputs.matrix }}`,
            `      matrix: \${{ steps.other.outputs.matrix }}`,
          ),
      ],
      [
        "without its step's id",
        (text) =>
          text.replace("      - id: resolve\n        env:", "      - env:"),
      ],
      [
        "with its command behind another condition",
        (text) =>
          text.replace(
            resolve,
            `          if [ "$EVENT" = pull_request ]; then
            if false; then
              bun scripts/change-areas.ts --base HEAD^1
            fi
          else
            bun scripts/change-areas.ts --all
          fi`,
          ),
      ],
      [
        "with another event variable",
        (text) =>
          text.replace(
            `          EVENT: \${{ github.event_name }}`,
            `          EVENT: \${{ github.event.action }}`,
          ),
      ],
      [
        "when its step is switched off",
        (text) =>
          text.replace(
            "      - id: resolve\n",
            "      - id: resolve\n        if: false\n",
          ),
      ],
      [
        "with its checkout at another ref",
        (text) =>
          text.replace(
            "    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n      - id: resolve",
            "    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n          ref: main\n      - id: resolve",
          ),
      ],
      [
        "with the default checkout",
        (text) =>
          text.replace(
            "    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n      - id: resolve",
            "    steps:\n      - uses: actions/checkout@v7\n      - id: resolve",
          ),
      ],
      [
        "with a shallow checkout",
        (text) =>
          text.replace("          fetch-depth: 0", "          fetch-depth: 1"),
      ],
      [
        "with a checkout whose depth is unknown",
        (text) =>
          text.replace(
            "          fetch-depth: 0",
            `          fetch-depth: \${{ vars.DEPTH }}`,
          ),
      ],
      [
        "with a step changing the tree before it",
        (text) =>
          text.replace(
            "    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n      - id: resolve",
            "    steps:\n      - uses: actions/checkout@v7\n      - run: git checkout main\n      - id: resolve",
          ),
      ],
      [
        "without its checkout",
        (text) =>
          text.replace(
            "    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n      - id: resolve",
            "    steps:\n      - id: resolve",
          ),
      ],
    ];
    for (const [what, edit] of edits) {
      const facts = await under(edit, {
        "services/orders/main.ts": EDIT,
        "release/version.json": "{ }\n",
      });
      expect([what, facts.suites.map(({ state }) => state)]).toEqual([
        what,
        ["unknown", "unknown"],
      ]);
    }
    const parent = await under(
      (text) =>
        text.replace("          fetch-depth: 0", "          fetch-depth: 2"),
      { "services/orders/main.ts": EDIT, "release/version.json": "{ }\n" },
    );
    expect(parent.suites.map(({ state }) => state)).toEqual(["runs", "runs"]);
    const setUp = await under(
      (text) =>
        text.replace(
          "    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n      - id: resolve",
          "    steps:\n      - uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n      - uses: jdx/mise-action@v5\n      - id: resolve",
        ),
      { "services/orders/main.ts": EDIT, "release/version.json": "{ }\n" },
    );
    expect(setUp.suites.map(({ state }) => state)).toEqual(["runs", "runs"]);
  });

  it("counts a step's explicit tests against the tests the gate set selects", async () => {
    const runs = (command: string) => (text: string) =>
      text.replace("        run: bun run gates", `        run: ${command}`);
    const narrow = { "services/orders/main.ts": EDIT };
    const gateSet = (facts: Facts) =>
      facts.suites.find(({ suite }) => suite === "gate-set");
    expect(
      gateSet(
        await under(
          runs("bun run test ./services/billing/ ./services/orders/"),
          narrow,
        ),
      ),
    ).toEqual({ suite: "gate-set", state: "runs", job: "gate-set" });
    expect(
      gateSet(
        await under(
          runs("bun run test ./services/orders/main.test.ts"),
          narrow,
        ),
      ),
    ).toMatchObject({ suite: "gate-set", state: "unknown" });
    expect(gateSet(await under(runs("bun run test ./docs/"), narrow))).toEqual({
      suite: "gate-set",
      state: "no-job",
    });
  });

  it("takes the environment an earlier step writes to GITHUB_ENV", async () => {
    const edit = (line: string) => (text: string) =>
      text
        .replace(
          "      - name: Run gate set",
          `      - name: Export the environment\n        run: |\n          ${line}\n      - name: Run gate set`,
        )
        .replace('          JIG_GATES_SKIP_SEPARATE_SUITES: "1"\n', "")
        .replace(BROWSER_JOB, "");
    const browser = (facts: Facts) =>
      facts.suites.find(({ suite }) => suite === "browser");
    const literal = await under(
      edit('echo "JIG_GATES_SKIP_SEPARATE_SUITES=1" >> "$GITHUB_ENV"'),
    );
    expect(browser(literal)).toEqual({ suite: "browser", state: "no-job" });
    const dynamic = await under(
      edit('echo "JIG_GATES_SKIP_SEPARATE_SUITES=$SKIP" >> "$GITHUB_ENV"'),
    );
    expect(browser(dynamic)).toMatchObject({
      suite: "browser",
      state: "unknown",
      job: "gate-set",
      because: "which tests the step runs",
    });
  });

  it("leaves the environment unknown where an earlier write may not happen", async () => {
    const write = 'echo "JIG_GATES_SKIP_SEPARATE_SUITES=1" >> "$GITHUB_ENV"';
    const step = (head: string) => (text: string) =>
      text.replace(
        "      - name: Run gate set",
        `      - name: Export the environment\n${head}\n        run: |\n          ${write}\n      - name: Run gate set`,
      );
    const cases: [string, (text: string) => string, Record<string, unknown>][] =
      [
        [
          "a step that is switched off",
          step("        if: false"),
          { suite: "browser", state: "runs", job: "gate-set" },
        ],
        [
          "a step that runs on some legs",
          step("        if: matrix.part == 'tests'"),
          {
            suite: "browser",
            state: "unknown",
            job: "gate-set",
            because: "which tests the step runs",
          },
        ],
        [
          "a write inside a shell condition",
          (text) =>
            text.replace(
              "      - name: Run gate set",
              `      - name: Export the environment\n        run: |\n          if [ "$SKIP" = "1" ]; then\n            ${write}\n          fi\n      - name: Run gate set`,
            ),
          {
            suite: "browser",
            state: "unknown",
            job: "gate-set",
            because: "which tests the step runs",
          },
        ],
      ];
    for (const [what, edit, expected] of cases) {
      const facts = await under((text) =>
        edit(text)
          .replace('          JIG_GATES_SKIP_SEPARATE_SUITES: "1"\n', "")
          .replace(BROWSER_JOB, ""),
      );
      const browser = facts.suites.find(({ suite }) => suite === "browser");
      expect([what, browser]).toEqual([what, expected]);
    }
  });

  it("counts a step with a leg's condition as run only where every leg it needs meets it", async () => {
    const gates = (condition: string) => (text: string) =>
      text.replace(
        "- name: Run gate set\n",
        `- name: Run gate set\n        if: ${condition}\n`,
      );
    const browser = (condition: string) => (text: string) =>
      text.replace(
        "- run: bun run test --shard",
        `- if: ${condition}\n        run: bun run test --shard`,
      );
    const cases: [number, (text: string) => string, string][] = [
      [0, gates("matrix.part == 'checks'"), "skipped"],
      [0, gates("matrix.part == 'tests'"), "runs"],
      [0, gates("matrix.part == 'tests' && matrix.shard == '1/8'"), "unknown"],
      [0, gates("matrix.part == 'checks' && matrix.shard == '1/8'"), "skipped"],
      [1, browser("matrix.shard == '1'"), "unknown"],
      [1, browser("matrix.shard == '9'"), "skipped"],
      [1, browser("matrix.other == '1'"), "skipped"],
    ];
    for (const [index, edit, state] of cases)
      expect((await under(edit)).suites[index]).toMatchObject({ state });
  });

  /** The browser suite's state when its job runs the step `lines` describe in place of its own. */
  const withStep = async (lines: string) =>
    (await under((text) => text.replace(BROWSER_STEP, lines))).suites[1];

  it("takes a test command for run only as a whole line of a script that has no other way to go", async () => {
    const command = "bun run test ./browser/";
    for (const plain of [
      `- run: ${command}`,
      `- run: |\n          set -euo pipefail\n          # All of it.\n          bun install --frozen-lockfile\n          ${command}`,
      `- run: ${command}\n        working-directory: ./`,
      `- run: |\n          bun run test \\\n            ./browser/`,
    ])
      expect(await withStep(plain)).toMatchObject({ state: "runs" });
    for (const silent of [
      `- run: |\n          # ${command}\n          echo off`,
      `- run: echo ${command}`,
    ])
      expect(await withStep(silent)).toEqual({
        suite: "browser",
        state: "no-job",
      });
    for (const open of [
      `- run: |\n          exit 0\n          ${command}`,
      `- run: |\n          cd website\n          ${command}`,
      `- run: ${command} || true`,
      `- run: ${command}\n        working-directory: website`,
      `- run: ${command}\n        shell: python`,
      `- run: bun run test .`,
    ])
      expect(await withStep(open)).toMatchObject({
        state: "unknown",
        job: "browser-suite",
        because: "which tests the step runs",
      });
    expect(await withStep("- run: bun run test ./browser/unit/")).toMatchObject(
      { state: "unknown", because: "a part of the suite" },
    );
    const away = await under((text) =>
      text.replace(
        "\njobs:\n",
        "\ndefaults: {run: {working-directory: website}}\njobs:\n",
      ),
    );
    expect(away.suites[0]).toMatchObject({ state: "unknown" });
  });

  it("matches an argument without ./ against the paths of the suite's test files, as Bun does", async () => {
    const dir = "apps/skills/browser/";
    const files = {
      [CATALOG]: CATALOG_TEXT.replace("browser/**", `${dir}**`).replace(
        "./browser/",
        `./${dir}`,
      ),
      [`${dir}page.test.ts`]: "export {};\n",
      [`${dir}unit/tab.test.ts`]: "export {};\n",
    };
    const state = async (argument: string) => {
      const text = WORKFLOW_TEXT.replace("./browser/", argument);
      const facts = await scope(
        routedChange(
          { [`${dir}page.ts`]: EDIT },
          { ...files, [WORKFLOW]: text },
        ),
      );
      return facts.suites.find(({ suite }) => suite === "browser")?.state;
    };
    // Beside an argument with ./, Bun reads the others as paths too.
    expect(await state("./services/ brow")).toBe("no-job");
    expect(await state(`./services/ ${dir}`)).toBe("runs");
    for (const all of [
      `./${dir}`,
      "./apps",
      dir,
      "browser/",
      "skills/brow",
      ".test.ts",
    ])
      expect([all, await state(all)]).toEqual([all, "runs"]);
    for (const part of ["page", "unit/", `${dir}page.test.ts`, `./${dir}unit/`])
      expect([part, await state(part)]).toEqual([part, "unknown"]);
    for (const none of ["./browser/", "./apps/skills/brow", "website/"])
      expect([none, await state(none)]).toEqual([none, "no-job"]);
  });

  it("cannot tell whether a gate set holds a separate suite where an expression decides what it leaves out", async () => {
    const gates = (variable: string) => (text: string) =>
      text
        .replace('JIG_GATES_SKIP_SEPARATE_SUITES: "1"', () => variable)
        .replace(BROWSER_JOB, "");
    const facts = await under(
      gates(`JIG_GATES_SKIP_SEPARATE_SUITES: \${{ vars.SKIP }}`),
    );
    expect(facts.suites).toEqual([
      { suite: "gate-set", state: "runs", job: "gate-set" },
      {
        suite: "browser",
        state: "unknown",
        job: "gate-set",
        because: "whether the step leaves separate suites out",
      },
    ]);
    const single = await under((text) =>
      gates(`JIG_GATES_PART: \${{ vars.PART }}`)(text)
        .replace(/ {4}strategy:\n {6}matrix: [^\n]*fromJSON[^\n]*\n/, "")
        .replace(
          / {10}JIG_GATES_(?:PART: \$\{\{ matrix|TEST_\w+:)[^\n]*\n/g,
          "",
        ),
    );
    expect(single.suites.map(({ state }) => state)).toEqual([
      "unknown",
      "unknown",
    ]);
  });

  it("cannot tell what a gate set runs whose variables are one whole expression", async () => {
    const computed = `env: \${{ fromJSON(vars.GATE_ENV) }}`;
    const places: ((text: string) => string)[] = [
      (text) => text.replace("\njobs:\n", `\n${computed}\njobs:\n`),
      (text) =>
        text.replace("\n  gate-set:\n", `\n  gate-set:\n    ${computed}\n`),
    ];
    for (const place of places) {
      const facts = await under((text) => place(text).replace(BROWSER_JOB, ""));
      expect(facts.suites.map(({ state }) => state)).toEqual([
        "unknown",
        "unknown",
      ]);
    }
  });

  it("does not know the legs of a job whose whole strategy is an expression", async () => {
    const computed = (step: string) => (text: string) =>
      text
        .replace(
          "strategy:\n      matrix:\n        shard: [1, 2]",
          () => `strategy: \${{ fromJSON(vars.STRATEGY) }}`,
        )
        .replace(BROWSER_STEP, () => step);
    const part =
      "- if: matrix.shard == '1'\n        run: bun run test ./browser/";
    expect((await under(computed(part))).suites[1]).toMatchObject({
      state: "unknown",
      because: "leg:shard=1",
    });
    const change = routedChange(EVERYTHING, {
      [WORKFLOW]: computed(BROWSER_STEP)(WORKFLOW_TEXT),
    });
    const archive = archiveOf(change, [["browser suite (linux, 1/2)"]]);
    const result = await readChange(workflowScopeReader({ archive }), change);
    expect((factsOf(result) as Facts).execution).toMatchObject({
      because: expect.arrayContaining(["unreadable:jobs.browser-suite.legs"]),
    });
    const unnamed = routedChange(EVERYTHING, {
      [WORKFLOW]: computed(BROWSER_STEP)(WORKFLOW_TEXT).replace(
        /\n {4}name: browser suite[^\n]*/,
        "",
      ),
    });
    const legs = await readChange(
      workflowScopeReader({
        archive: archiveOf(unnamed, [["browser-suite (1)"]]),
      }),
      unnamed,
    );
    expect((factsOf(legs) as Facts).execution).toMatchObject({
      because: expect.arrayContaining(["unreadable:jobs.browser-suite.legs"]),
    });
  });

  it("cannot tell that no job runs a suite beside a step it does not know", async () => {
    for (const step of [
      "- run: bash scripts/browser-suite.sh",
      "- run: bun scripts/test.ts ./browser/",
      "- run: bun --cwd . run test ./browser/",
      "- run: npm test -- ./browser/",
      "- run: just browser",
      "- run: CI=1 bun run test ./browser/",
      "- uses: example/browser-tests@v1",
      "- uses: ./.github/actions/browser",
    ])
      expect(await withStep(step)).toMatchObject({
        suite: "browser",
        state: "unknown",
        job: "browser-suite",
      });
    const beside = await under((text) =>
      text
        .replace(`'"browser"'`, `'"docs"'`)
        .replace(
          "\n  gates:\n",
          "\n  other:\n    uses: ./.github/workflows/all.yml\n  gates:\n",
        ),
    );
    expect(beside.suites[1]).toEqual({
      suite: "browser",
      state: "unknown",
      job: "other",
      because: "a job or step this reader cannot follow",
      may: ["browser-suite"],
    });
    // One that does not run for the change leaves nothing open.
    const idle = await withStep(
      "- run: just browser\n        if: matrix.shard == '9'",
    );
    expect(idle).toEqual({ suite: "browser", state: "no-job" });
  });

  it("knows the set-up of a job for what runs no test", async () => {
    const setUp = `- run: |
          set -euo pipefail
          dir="$RUNNER_TEMP/tool"
          expected=$(tr -d '[:space:]' < tool.sha256)
          if [ ! -d "$dir" ]; then
            mkdir -p "$dir"
            # Only over HTTPS.
            curl -fsSL --proto '=https' \\
              "https://example.org/tool-\${VERSION}.tar.zst" -o "$dir/tool.tar"
            printf '%s  %s\\n' "$expected" "$dir/tool.tar" | sha256sum -c -
          fi
          sudo tee /etc/apparmor.d/tool > /dev/null <<'EOF'
          profile tool /usr/bin/tool flags=(unconfined) {
            userns,
          }
          EOF
          sudo loginctl enable-linger "$(id -un)"
          {
            echo "RUNTIME=/run/user"
          } >> "$GITHUB_ENV"`;
    expect(await withStep(setUp)).toEqual({
      suite: "browser",
      state: "no-job",
    });
    expect(await withStep(`${setUp}\n          just browser`)).toMatchObject({
      state: "unknown",
    });
    const routing = `- run: |
          required=true
          if [ "$EVENT" = pull_request ]; then
            catalog=$(git diff --name-only HEAD^1 HEAD -- .config/change-areas.yaml)
            if [ -z "$catalog" ]; then
              required=false
            fi
          fi
          echo "required=$required" >> "$GITHUB_OUTPUT"`;
    expect(await withStep(routing)).toEqual({
      suite: "browser",
      state: "no-job",
    });
    expect(await withStep(`${routing}\n          just browser`)).toMatchObject({
      state: "unknown",
    });
  });

  it("names every other job that runs a suite, and apart from them those that may", async () => {
    const twice = await under((text) =>
      text.replace(
        "\n  gates:\n",
        `
  again:
    steps:
      - run: bun run test ./browser/
  perhaps:
    steps:
      - uses: actions/checkout@v7
      - run: just browser
  idle:
    if: false
    steps:
      - uses: actions/checkout@v7
      - run: just browser
  gates:
`,
      ),
    );
    expect(twice.suites[1]).toEqual({
      suite: "browser",
      state: "runs",
      job: "browser-suite",
      also: ["again"],
      may: ["perhaps"],
    });
  });

  it("trusts the areas of the router's job alone, and one hold label", async () => {
    const said = async (from: string, to: string) =>
      (await under((text) => text.replace(from, to))).suites[1];
    expect(
      await said("contains(needs.areas.outputs", "contains(needs.x.outputs"),
    ).toMatchObject({
      state: "unknown",
      because: `unknown:contains(needs.x.outputs.areas, '"browser"')`,
    });
    const label =
      "!contains(github.event.pull_request.labels.*.name, 'no-browser')";
    expect(
      await said(`'"browser"') &&`, `'"browser"') && ${label} &&`),
    ).toMatchObject({ state: "unknown", because: `unknown:${label}` });
    // GitHub compares texts without regard to case.
    expect(
      await said(
        `'"browser"') &&`,
        `'"browser"') && github.event_name == 'Pull_Request' &&`,
      ),
    ).toMatchObject({ state: "runs" });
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
    expect(await reads(routedChange({ [WORKFLOW]: "jobs: [\n" }))).toEqual({
      coverage: "unavailable",
      gap: expect.stringMatching(
        /^the workflow at the head is not YAML: \S[^\n]+$/,
      ),
    });
    for (const text of ["name: gates\n", "on: push\njobs: 3\n"])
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

/** The records of the run of `change`, one job for each of `names` as `<conclusion>` or success. */
function archiveOf(
  { repo, base, head }: Comparison,
  names: [string, string?][],
) {
  const [merge, pull] = ["5".repeat(40), "4".repeat(40)];
  const run = { id: 7, attempt: 1 };
  return {
    version: 1,
    runs: [
      {
        run,
        event: { name: "pull_request", label: null, labels: [] },
        pull_request: {
          repository: REPOSITORY,
          base,
          head: pull,
          merged_as: head,
        },
        merge: {
          commit: merge,
          base,
          head: pull,
          tree: repo.git("rev-parse", `${head}^{tree}`),
        },
        workflow: { path: WORKFLOW, revision: merge },
        jobs: names.map(([name, conclusion = "success"]) => ({
          name,
          conclusion,
          seconds: 1,
          run_id: run.id,
          run_attempt: run.attempt,
        })),
      },
    ],
  };
}

describe("the execution", () => {
  const CHECKS = "gates (linux, checks)";
  const TESTS = "gates (linux, tests 1/1)";
  const [ONE, TWO] = [
    "browser suite (linux, 1/2)",
    "browser suite (linux, 2/2)",
  ];
  const WHOLE: [string, string?][] = [
    ["change areas"],
    [CHECKS],
    [TESTS],
    [ONE],
    [TWO],
    ["gates"],
  ];
  const change = routedChange({
    "services/orders/main.ts": EDIT,
    "browser/page.ts": EDIT,
  });
  const executed = async (names: [string, string?][]) => {
    const archive = archiveOf(change, names);
    const result = await readChange(workflowScopeReader({ archive }), change);
    return (factsOf(result) as Facts).execution;
  };
  const without = (name: string) => WHOLE.filter(([one]) => one !== name);

  it("is recorded with every leg the selection has, and still not known to be full on purpose", async () => {
    expect(await executed(WHOLE)).toEqual({
      state: "recorded",
      held: false,
      mirrored: false,
      jobs: [
        { job: "areas", needs: [], results: { success: 1 }, seconds: 1 },
        {
          job: "gate-set",
          needs: ["areas"],
          results: { success: 2 },
          seconds: 2,
        },
        {
          job: "browser-suite",
          needs: ["areas"],
          results: { success: 2 },
          seconds: 2,
        },
        {
          job: "gates",
          needs: ["areas", "gate-set", "browser-suite"],
          results: { success: 1 },
          seconds: 1,
        },
      ],
      unknown: ["deliberately-full", "savings"],
    });
  });

  it("is recorded where a job with a matrix was skipped as a whole", async () => {
    const name = "browser suite (linux, $" + "{{ matrix.shard }}/2)";
    const skipped = [
      ...without(ONE).filter(([one]) => one !== TWO),
      [name, "skipped"] as [string, string],
    ];
    expect(await executed(skipped)).toMatchObject({ state: "recorded" });
  });

  it("stays unknown for one skipped leg of a job whose others are missing", async () => {
    const one: [string, string?][] = [...without(ONE), [ONE, "skipped"]];
    expect(await executed(one.filter(([name]) => name !== TWO))).toMatchObject({
      state: "unknown",
      because: ["missing:jobs.browser-suite.legs"],
    });
  });

  const wrong: [string, [string, string?][], string][] = [
    ["without a tests leg", without(TESTS), "missing:jobs.gate-set.legs"],
    ["without a shard", without(TWO), "missing:jobs.browser-suite.legs"],
    [
      "with a job twice",
      [...WHOLE, ["gates", "failure"]],
      "several:jobs.gates",
    ],
    ["with a shard twice", [...WHOLE, [ONE]], "several:jobs.browser-suite"],
    [
      "with a shard there cannot be",
      [...WHOLE, ["browser suite (linux, 9/2)"]],
      "mismatch:jobs.browser-suite.legs",
    ],
    [
      "with the legs of another selection",
      [...without(TESTS), ["gates (linux, tests 1/4)"]],
      "mismatch:jobs.gate-set.legs",
    ],
  ];
  for (const [what, names, because] of wrong)
    it(`stays unknown for a record ${what}`, async () => {
      const execution = await executed(names);
      expect(execution).toMatchObject({ state: "unknown" });
      expect((execution as { because: string[] }).because).toContain(because);
    });
});
