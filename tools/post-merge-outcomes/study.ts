/**
 * Measure how often a merged change is reverted or repaired afterwards,
 * read-only: it reads local files and the local git history, writes nothing,
 * calls nothing and starts nothing. Exit 0 with the report; exit 2 for a usage
 * error or input it cannot read or is invalid.
 *
 *   bun tools/post-merge-outcomes/study.ts --repo <dir> [--branch <name>]
 *     [--until <instant>] [--since <instant>] [--attributes <file>]
 *     [--grades <file>] [--protocol <file>] [--repository <name>] [--json]
 *   bun tools/post-merge-outcomes/study.ts --scenario <name> [--protocol <file>] [--json]
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { currentMs, isoFromMs, parseMs } from "../../plugin/shared/time.ts";
import { type Analysis, analyze } from "./analysis.ts";
import { buildAudit, type GradesFile, parseGrades } from "./audit.ts";
import {
  applyEvidence,
  type EvidenceFile,
  parseEvidenceFile,
} from "./evidence.ts";
import { readGitHistory } from "./git-history.ts";
import type { History, MergeMapping } from "./model.ts";
import {
  DEFAULT_PROTOCOL,
  digest,
  parseProtocol,
  type Protocol,
} from "./protocol.ts";
import { report, type Source, type StudyResult } from "./report.ts";
import { SCENARIO_NAMES, SCENARIOS } from "./scenarios.ts";

const USAGE = `usage: bun tools/post-merge-outcomes/study.ts (--repo <dir> | --scenario ${SCENARIO_NAMES.join("|")}) [options]
  --repo <dir>        read this local git repository's history
  --scenario <name>   a demonstration on synthetic history
  --branch <name>     the integration branch or commit (defaults to the local record)
  --until <instant>   the cut where evidence ends (default now)
  --since <instant>   score changes merged on or after this instant
  --attributes <file> post-merge-outcomes-evidence/v1 JSON (optional attributes)
  --grades <file>     post-merge-outcomes-grades/v1 JSON bound to the audit sheet
  --protocol <file>   replace the default protocol as a whole (every field)
  --repository <name> the repository label printed in the report
  --json              print the study as JSON`;

const CONFIG = {
  options: {
    repo: { type: "string" },
    scenario: { type: "string" },
    branch: { type: "string" },
    until: { type: "string" },
    since: { type: "string" },
    attributes: { type: "string" },
    grades: { type: "string" },
    protocol: { type: "string" },
    repository: { type: "string" },
    json: { type: "boolean" },
  },
} as const;

type CliValues = Record<string, string | boolean | undefined>;

function failUsage(message: string): never {
  throw new ExitError(USAGE_EXIT, `${message}\n${USAGE}`);
}

function loadValidatedJson<T>(
  file: string,
  parser: (raw: unknown) => { errors: string[]; value?: T | undefined },
): T {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    failUsage(
      `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = parser(raw);
  if (parsed.errors.length > 0 || parsed.value === undefined) {
    const detail = parsed.errors.map((e) => `  ${e}`).join("\n");
    failUsage(`${file} is invalid:\n${detail}`);
  }
  return parsed.value;
}

function loadProtocol(file: string | undefined): Protocol {
  if (file === undefined) return DEFAULT_PROTOCOL;
  return loadValidatedJson(file, (raw) => {
    const res = parseProtocol(raw);
    return { errors: res.errors, value: res.protocol };
  });
}

function loadEvidence(file: string | undefined): EvidenceFile | undefined {
  if (file === undefined) return undefined;
  return loadValidatedJson(file, (raw) => {
    const res = parseEvidenceFile(raw);
    return { errors: res.errors, value: res.evidence };
  });
}

function loadGrades(file: string | undefined): GradesFile | undefined {
  if (file === undefined) return undefined;
  return loadValidatedJson(file, (raw) => {
    const res = parseGrades(raw);
    return { errors: res.errors, value: res.grades };
  });
}

function parseInstant(
  value: string | undefined,
  fallback: number,
  flag: string,
): number {
  if (value === undefined) return fallback;
  const ms = parseMs(value);
  if (Number.isNaN(ms)) failUsage(`${flag}: is not an ISO 8601 instant`);
  return ms;
}

function loadScenario(
  scenarioName: string,
  values: CliValues,
): { history: History; source: Source } {
  const repoOnly = ["branch", "until", "since", "repository", "attributes"];
  if (repoOnly.some((flag) => values[flag] !== undefined))
    failUsage(
      "--branch, --until, --since, --repository and --attributes apply to --repo",
    );
  const scenario = SCENARIOS[scenarioName];
  if (!scenario) failUsage(`unknown scenario ${scenarioName}`);
  return {
    history: scenario.build().history(),
    source: {
      kind: "demonstration",
      label: `scenario ${scenarioName}: ${scenario.about}`,
    },
  };
}

async function loadRepository(
  repo: string,
  values: CliValues,
): Promise<{ history: History; source: Source }> {
  const until = parseInstant(
    values.until as string | undefined,
    currentMs(),
    "--until",
  );
  const since =
    values.since === undefined
      ? undefined
      : parseInstant(values.since as string, Number.NaN, "--since");
  if (since !== undefined && since > until)
    failUsage("--since must not be after --until");
  const history = await readGitHistory({
    repo,
    ...(values.branch !== undefined ? { branch: values.branch as string } : {}),
    until,
    ...(since !== undefined ? { since } : {}),
    ...(values.repository !== undefined
      ? { repository: values.repository as string }
      : {}),
  });
  return {
    history,
    source: { kind: "observation", label: history.repository },
  };
}

function countMappings(history: History): Record<MergeMapping, number> {
  const counts: Record<MergeMapping, number> = {
    squash: 0,
    merge: 0,
    rebase: 0,
    direct: 0,
  };
  for (const change of history.changes) {
    if (!change.replayOnly) counts[change.mapping]++;
  }
  return counts;
}

function summarize(
  history: History,
  protocol: Protocol,
  analysis: Analysis,
  source: Source,
  grades: GradesFile | undefined,
  evidenceResult: {
    unmatched: string[];
    ambiguous: { id: string; count: number }[];
  },
): StudyResult {
  const primary = analysis.readings[0];
  const audit = buildAudit(primary?.pairs ?? [], protocol, grades);
  return {
    source,
    repository: history.repository,
    branch: history.branch,
    cut: isoFromMs(history.cut),
    protocol,
    digest: digest(protocol),
    changes: analysis.changes,
    adjudication: "unadjudicated",
    mappings: countMappings(history),
    readings: analysis.readings.map(({ pairs: _pairs, ...reading }) => reading),
    unmatched: analysis.unmatched,
    evidenceUnmatched: evidenceResult.unmatched,
    evidenceAmbiguous: evidenceResult.ambiguous,
    audit,
  };
}

async function main(): Promise<number> {
  const { values } = strictOptions(CONFIG, USAGE);
  const repo = values.repo as string | undefined;
  const scenarioName = values.scenario as string | undefined;
  if ((repo === undefined) === (scenarioName === undefined))
    failUsage("give exactly one of --repo and --scenario");
  const protocol = loadProtocol(values.protocol as string | undefined);
  const evidence = loadEvidence(values.attributes as string | undefined);
  const grades = loadGrades(values.grades as string | undefined);
  const { history, source } =
    scenarioName !== undefined
      ? loadScenario(scenarioName, values)
      : await loadRepository(repo as string, values);
  const evidenceResult = evidence
    ? applyEvidence(history, evidence)
    : { unmatched: [], ambiguous: [] };
  const analysis = analyze(history, protocol);
  const result = summarize(
    history,
    protocol,
    analysis,
    source,
    grades,
    evidenceResult,
  );
  if (values.json === true) console.log(JSON.stringify(result, null, 2));
  else console.log(report(result));
  return 0;
}

if (import.meta.main) cli(main);
