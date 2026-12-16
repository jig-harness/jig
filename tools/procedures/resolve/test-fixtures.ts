/**
 * Synthetic local fixtures for procedure resolution and offline Exchange
 * preview tests: an isolated Git catalog repository (`example/maintenance`)
 * holding `ci/efficiency` and an equivalent inline study directory.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ScratchRepo, scratch, scratchRepo } from "../test-repo.ts";

export const CATALOG_REPO = "example/maintenance";
export const CONSUMER_REPO = "example/app";

export const CHECK_HELPER_SOURCE = `export function summarizeScope(paths: readonly string[]): string {
  return paths.join(",");
}
`;

export const CHECK_PROGRAM_SOURCE = `import { summarizeScope } from "./helper.ts";
export const marker = summarizeScope(["services/**"]);
`;

export const JUDGE_PROMPT_SOURCE = `# CI Efficiency Judge
Review the baseline findings against the frozen evidence snapshot.
`;

export const DOCS_SOURCE = `# Find unnecessary full test runs

Identifies changes that select every test because no area owns them.
`;

export const EXAMPLE_REPORT_SOURCE = `# Example report

Sample finding on synthetic case \`sample-a\`.
`;

export interface CatalogFixtureOptions {
  /** Override `procedure.yaml` YAML content completely. */
  procedureYaml?: string;
  /** Override `catalog.yaml` YAML content completely. */
  catalogYaml?: string;
  /** Omit the optional `discovery` block. */
  withoutDiscovery?: boolean;
  /** Replace `discovery.topics` list. */
  topics?: readonly string[];
  /** Replace `discovery.summary` text. */
  summary?: string;
  /** Override `check.ts` source. */
  checkSource?: string;
  /** Override `helper.ts` source. */
  helperSource?: string;
  /** Override `judge.md` source. */
  judgeSource?: string;
  /** Omit `examples/report.md`. */
  omitExampleFile?: boolean;
  /** Omit `discovery.example` field. */
  omitExampleField?: boolean;
  /** Override `budget.timeout` in procedure.yaml. */
  timeout?: string;
  /** Override `access` list in procedure.yaml. */
  access?: readonly string[];
  /** Git object hash format. */
  format?: "sha1" | "sha256";
}

export function buildCiEfficiencyYaml(
  options: CatalogFixtureOptions = {},
): string {
  if (options.procedureYaml !== undefined) return options.procedureYaml;
  const timeout = options.timeout ?? "10m";
  const access = options.access ?? ["snapshot.read"];
  const topics = options.topics ?? ["testing"];
  const summary =
    options.summary ??
    "Identify changes that would select every test because no area owns them.";
  const discoveryLines = options.withoutDiscovery
    ? []
    : [
        "discovery:",
        "  version: 1",
        "  title: Find unnecessary full test runs",
        `  summary: ${JSON.stringify(summary)}`,
        `  topics: [${topics.join(", ")}]`,
        "  docs: README.md",
        ...(options.omitExampleField ? [] : ["  example: examples/report.md"]),
      ];
  return [
    "version: 1",
    "name: ci/efficiency",
    "requires:",
    "  procedure_api: 1",
    "parameters:",
    "  paths:",
    "    type: paths",
    "    required: true",
    "overridable:",
    "  - budget.timeout",
    "triggers:",
    "  - manual",
    "selection:",
    "  source: changes",
    "  paths_from: paths",
    "context:",
    "  - changed_paths",
    "  - test_ownership",
    "  - validation_plan",
    "  - workflow_scope",
    "check:",
    "  program: check.ts",
    "  runtime: bun",
    "agent:",
    "  profile: investigator",
    "  instructions: judge.md",
    "access:",
    ...access.map((entry) => `  - ${entry}`),
    "budget:",
    `  timeout: ${timeout}`,
    "outputs:",
    "  - local",
    "outcomes:",
    "  metric: runner_minutes_per_merge",
    ...discoveryLines,
    "",
  ].join("\n");
}

export interface CatalogFixture {
  repo: ScratchRepo;
  revision: string;
  repository: string;
}

export function createCatalogFixture(
  options: CatalogFixtureOptions = {},
): CatalogFixture {
  const repo = scratchRepo({
    name: "maintenance-catalog",
    ...(options.format === undefined ? {} : { format: options.format }),
  });
  repo.write(
    "catalog.yaml",
    options.catalogYaml ??
      [
        "version: 1",
        "procedures:",
        "  ci/efficiency: ci/efficiency/procedure.yaml",
        "",
      ].join("\n"),
  );
  repo.write("ci/efficiency/procedure.yaml", buildCiEfficiencyYaml(options));
  repo.write(
    "ci/efficiency/check.ts",
    options.checkSource ?? CHECK_PROGRAM_SOURCE,
  );
  repo.write(
    "ci/efficiency/helper.ts",
    options.helperSource ?? CHECK_HELPER_SOURCE,
  );
  repo.write(
    "ci/efficiency/judge.md",
    options.judgeSource ?? JUDGE_PROMPT_SOURCE,
  );
  repo.write("ci/efficiency/README.md", DOCS_SOURCE);
  if (!options.omitExampleFile) {
    repo.write("ci/efficiency/examples/report.md", EXAMPLE_REPORT_SOURCE);
  }
  const revision = repo.commit("add ci/efficiency procedure");
  return { repo, revision, repository: CATALOG_REPO };
}

export function createInlineStudyDir(options: {
  studyYaml: string;
  files?: Record<string, string>;
}): { dir: string; studyFile: string } {
  const dir = scratch("procedures-study");
  const studyFile = join(dir, "study.yaml");
  writeFileSync(studyFile, options.studyYaml);
  for (const [rel, content] of Object.entries(options.files ?? {})) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { dir, studyFile };
}
