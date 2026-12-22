// Scope: the planning, audit and authoring skills' scripts read the
// repository's own values (its configuration, taxonomy, catalog, schema and
// records) when they run from the installed harness, with no plugin beside them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { spawnSync } from "../../../plugin/shared/guarded-git-spawn.ts";
import {
  installInto,
  type Ran,
  runProgram,
  type Suite,
  startSuite,
} from "./suite.ts";

const ROOT = resolve(import.meta.dir, "../../..");

describe.skipIf(
  skipsOnWindows("file-system", "the harness is installed on POSIX only"),
)("a repository's own values, read by the installed harness", () => {
  let suite: Suite;
  let program: string;
  let scratch: string;

  beforeAll(async () => {
    suite = await startSuite();
    const installed = await installInto(suite, "planning-values");
    expectSpawnExit(installed.ran, 0, "installing the harness");
    program = installed.record().harness.path;
    scratch = realpathSync.native(
      mkdtempSync(join(tmpdir(), "jig-planning-values-")),
    );
  }, 600_000);
  afterAll(() => {
    suite?.stop();
    if (scratch !== undefined)
      rmSync(scratch, { recursive: true, force: true });
  });

  const environment = (): Record<string, string> => ({
    HOME: join(scratch, "home"),
    JIG_HOME: join(scratch, "home", ".jig"),
    PATH: process.env.PATH ?? "",
    TMPDIR: scratch,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  });

  /** A committed repository holding `files`, with `config` as its Jig configuration. */
  function repository(
    name: string,
    config: string,
    files: Record<string, string> = {},
  ): string {
    const repo = join(scratch, name);
    for (const [path, text] of Object.entries({
      ".config/jig.yaml": config,
      ...files,
    })) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["add", "-A"],
      ["commit", "-q", "-m", "start"],
    ]) {
      const git = spawnSync("git", args, { cwd: repo, env: environment() });
      expectSpawnExit({ ...git, exitCode: git.status }, 0);
    }
    return repo;
  }

  const skill = (
    cwd: string,
    args: string[],
    more: { input?: string; env?: Record<string, string> } = {},
  ): Promise<Ran> =>
    runProgram(program, ["skill", ...args], {
      cwd,
      env: { ...environment(), ...more.env },
      ...(more.input === undefined ? {} : { input: more.input }),
    });

  test("adr reads the configured decisions directory", async () => {
    const repo = repository("adr", "adr:\n  directory: records/decisions\n", {
      "records/decisions/ADR-0007-cache.md": "# ADR-0007\n",
    });
    const ran = await skill(repo, ["adr", "locate"]);
    expectSpawnExit(ran, 0);
    expect(JSON.parse(ran.stdout)).toMatchObject({
      directory: "records/decisions",
      next: "0008",
    });
  });

  test("code-stats reads the configured areas", async () => {
    const repo = repository(
      "code-stats",
      `code_stats:
  areas:
    - name: product
      paths: ["app/**"]
  default_area: leftover
`,
      { "README.md": "# Shop\n", "app/main.ts": "export const x = 1;\n" },
    );
    const ran = await skill(repo, ["code-stats", "code-stats", "--json"]);
    expectSpawnExit(ran, 0);
    const { byArea } = JSON.parse(ran.stdout) as {
      byArea: Record<string, { files: number }>;
    };
    expect(Object.keys(byArea)).toEqual(["product", "leftover"]);
    expect(byArea.product?.files).toBe(1);
  });

  test("file-issue reads the configured taxonomy from a directory below the root", async () => {
    const repo = repository(
      "file-issue",
      "issue_tracker:\n  team: TASK\n  taxonomy: docs/labels.yaml\n",
      {
        "docs/labels.yaml": `version: 1
types: [{id: feature}, {id: bug}]
statuses: [{id: todo}, {id: done}]
groups:
  - {id: size, required: true, labels: [{id: small}, {id: large}]}
categories:
  - {id: area, prefix: "area:", labels: [{id: api}]}
`,
      },
    );
    const run = (...args: string[]) =>
      skill(join(repo, "docs"), ["file-issue", ...args]);
    const lint = await run("check-label-taxonomy");
    expectSpawnExit(lint, 0);
    expect(lint.stdout).toContain("groups=1, categories=1");
    expectSpawnExit(
      await run("validate-labels", "feature", "small", "area:api"),
      0,
    );
    expectSpawnExit(
      await run("validate-labels", "feature", "small", "large"),
      3,
    );
  });

  test("work-batch reads the repository's labels and catalog", async () => {
    const repo = repository(
      "work-batch",
      `issue_tracker:
  labels:
    hitl: needs-human
do_item:
  agents:
    codearea_areas: { "area:api": api, "area:web": web }
drive:
  change_areas_catalog: .config/change-areas.yaml
work_batch:
  solo_flags: [privacy-review]
`,
      {
        ".config/change-areas.yaml": `areas:
  api:
    paths: ["src/api/**"]
    tracker:
      labels: [area:api]
      flags: [contract-review]
  web:
    paths: ["src/web/**"]
    tracker:
      labels: [area:web]
`,
      },
    );
    const issue = (identifier: string, labels: string[]) => ({
      identifier,
      title: identifier,
      url: null,
      priority: 3,
      createdAt: "2026-01-01T00:00:00Z",
      state: { id: "s", name: "Backlog", type: "backlog" },
      assignee: null,
      labels,
      hasOpenChildren: false,
      truncated: [],
    });
    const ran = await skill(
      repo,
      ["work-batch", "candidates", "--eligibility"],
      {
        input: JSON.stringify([
          issue("TASK-1", ["small", "area:web"]),
          issue("TASK-2", ["small", "area:api", "contract-review"]),
          issue("TASK-3", ["small", "area:web", "needs-human:legal"]),
          issue("TASK-4", ["small", "area:api"]),
        ]),
      },
    );
    expectSpawnExit(ran, 0);
    const report = JSON.parse(ran.stdout) as {
      policy: { soloFlags: string[] };
      verdicts: { eligible: boolean; reason: { kind: string } }[];
    };
    expect(report.policy.soloFlags).toEqual([
      "contract-review",
      "manual-ops",
      "needs-human",
      "privacy-review",
    ]);
    expect(report.verdicts.map((v) => v.eligible)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(report.verdicts[3]?.reason.kind).toBe("solo-area");
  });

  test("the audit holds its schema, criteria and version inside the program", async () => {
    const repo = repository("audit", "gates:\n  comand: make check\n");
    const fit = await skill(repo, [
      "audit",
      "config-fit",
      "--offline",
      "--json",
    ]);
    const { findings } = JSON.parse(fit.stdout) as {
      findings: { id: string }[];
    };
    expect(findings.map((f) => f.id)).toContain("unknown:gates.comand");
    expectSpawnExit(await skill(repo, ["audit", "score", "--check"]), 0);
    const draft = join(scratch, "audit-draft.yaml");
    expectSpawnExit(await skill(repo, ["audit", "score", "--draft", draft]), 0);
    const { version } = JSON.parse(
      readFileSync(join(ROOT, "plugin/.claude-plugin/plugin.json"), "utf8"),
    ) as { version: string };
    expect(readFileSync(draft, "utf8")).toContain(
      `plugin_version: ${version}\n`,
    );
  });

  test("decide reads the configured decisions and policy files, and explain renders a sheet", async () => {
    const repo = repository(
      "sheets",
      "adr:\n  directory: docs/decisions\ndecide:\n  policy_files: [CLAUDE.md]\n",
      {
        "docs/decisions/ADR-0001-cache-eviction.md":
          "# ADR-0001: Cache eviction\nThe catalogue cache evicts by age.\n",
        "CLAUDE.md": "## Caching\nCache reads only.\n",
        "explainer.json": JSON.stringify({
          schema: "explainer-sheet/v1",
          id: "cache-reads",
          title: "How the catalogue cache is read",
          verifiedAt: { date: "2026-10-04", commit: "abcdef1" },
          summary: "Reads go through the cache.",
          scope: { covers: ["Cache reads"] },
          sections: [
            {
              id: "reads",
              title: "Reads",
              claims: [
                { text: "The cache evicts by age.", source: "CLAUDE.md" },
              ],
            },
          ],
        }),
      },
    );
    const precedent = await skill(repo, [
      "decide",
      "resolve-precedent",
      "cache eviction by age",
      "--json",
    ]);
    expectSpawnExit(precedent, 0);
    const report = JSON.parse(precedent.stdout) as {
      sources: { adrDirectory: string; policyFiles: string[] };
      candidates: { file: string }[];
    };
    expect(report.sources).toMatchObject({
      adrDirectory: "docs/decisions",
      policyFiles: ["CLAUDE.md"],
    });
    expect(report.candidates[0]?.file).toBe(
      "docs/decisions/ADR-0001-cache-eviction.md",
    );
    expectSpawnExit(
      await skill(repo, [
        "explain",
        "explainer-sheet",
        "render",
        "explainer.json",
        "--out",
        "out",
      ]),
      0,
    );
    const sheet = readFileSync(
      join(repo, "out", "cache-reads-explainer.html"),
      "utf8",
    );
    expect(sheet.startsWith("<!doctype html>")).toBe(true);
    expect(sheet).toContain("The cache evicts by age.");
  });

  test("docs checks the configured tree against the repository's own schema", async () => {
    const page = (status: string) =>
      `---\ntitle: Page\ntype: guide\nstatus: ${status}\nlifecycle: permanent\nlast_updated: 2026-10-01\nowner: engineering\ntags: [backend]\n---\n\n# Page\n`;
    const schema = "handbook/schema/frontmatter-schema.yaml";
    const repo = repository("docs", "docs:\n  root: handbook\n", {
      [schema]: readFileSync(
        join(import.meta.dir, "docs/fixtures/frontmatter-check/schema.yaml"),
        "utf8",
      ),
      "handbook/good.md": page("active"),
      "handbook/bad.md": page("completed"),
    });
    const pass = await skill(repo, ["docs", "docs", "--json"]);
    expectSpawnExit(pass, 1);
    expect(JSON.parse(pass.stdout)).toMatchObject({
      root: "handbook",
      frontmatterSchema: schema,
      findings: [{ file: "handbook/bad.md", check: "frontmatter" }],
    });
    // The gate on its own, as a hook calls it.
    const gate = await skill(
      repo,
      ["docs", "frontmatter-check", "handbook/good.md"],
      { env: { SCHEMA: schema } },
    );
    expectSpawnExit(gate, 0);
    expect(gate.stdout).toContain("OK — frontmatter valid");
  });
});
