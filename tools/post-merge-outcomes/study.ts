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
import { type Grades, buildAudit, parseGrades } from "./audit.ts";
import {
  applyEvidence,
  type EvidenceFile,
  parseEvidenceFile,
} from "./evidence.ts";
import { readGitHistory } from "./git-history.ts";
import type { History } from "./model.ts";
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
  --branch <name>     the default or declared integration branch (default main, else HEAD)
  --until <instant>   the cut where evidence ends (default now)
  --since <instant>   leave out changes merged before this instant
  --attributes <file> post-merge-outcomes-evidence/v1 JSON (optional attributes)
  --grades <file>     audit grades, row id to true (real defect) or false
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

function usage(message: string): never {
  throw new ExitError(USAGE_EXIT, `${message}\n${USAGE}`);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return usage(
      `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function protocolOf(file: string | undefined): Protocol {
  if (file === undefined) return DEFAULT_PROTOCOL;
  const parsed = parseProtocol(readJson(file));
  return (
    parsed.protocol ??
    usage(
      `${file} is invalid:\n${parsed.errors.map((e) => `  ${e}`).join("\n")}`,
    )
  );
}

function evidenceOf(file: string | undefined): {
  evidence?: EvidenceFile;
  errors: string[];
} {
  if (file === undefined) return { errors: [] };
  const parsed = parseEvidenceFile(readJson(file));
  if (parsed.errors.length > 0)
    usage(
      `${file} is invalid:\n${parsed.errors.map((e) => `  ${e}`).join("\n")}`,
    );
  return parsed;
}

function gradesOf(file: string | undefined): Grades | undefined {
  if (file === undefined) return undefined;
  const parsed = parseGrades(readJson(file));
  if (parsed.errors.length > 0)
    usage(
      `${file} is invalid:\n${parsed.errors.map((e) => `  ${e}`).join("\n")}`,
    );
  return parsed.grades;
}

function instantOf(
  value: string | undefined,
  fallback: number,
  flag: string,
): number {
  if (value === undefined) return fallback;
  const ms = parseMs(value);
  if (Number.isNaN(ms)) usage(`${flag}: is not an ISO 8601 instant`);
  return ms;
}

function summarize(
  history: History,
  protocol: Protocol,
  analysis: Analysis,
  source: Source,
  grades: Grades | undefined,
  evidenceUnmatched: string[],
): StudyResult {
  const primary = analysis.readings[0];
  const audit = buildAudit(primary?.pairs ?? [], protocol, grades);
  const mappings = { squash: 0, merge: 0, rebase: 0 };
  for (const change of history.changes) mappings[change.mapping]++;
  return {
    source,
    repository: history.repository,
    branch: history.branch,
    cut: isoFromMs(history.cut),
    protocol,
    digest: digest(protocol),
    changes: analysis.changes,
    adjudication: "unadjudicated",
    mappings,
    readings: analysis.readings.map(({ pairs: _pairs, ...reading }) => reading),
    unmatched: analysis.unmatched,
    evidenceUnmatched,
    audit,
  };
}

async function main(): Promise<number> {
  const { values } = strictOptions(CONFIG, USAGE);
  const repo = values.repo as string | undefined;
  const scenarioName = values.scenario as string | undefined;
  if ((repo === undefined) === (scenarioName === undefined))
    usage("give exactly one of --repo and --scenario");
  const protocol = protocolOf(values.protocol as string | undefined);
  const attributes = evidenceOf(values.attributes as string | undefined);
  const grades = gradesOf(values.grades as string | undefined);
  let history: History;
  let source: Source;
  if (scenarioName !== undefined) {
    if (
      values.branch !== undefined ||
      values.until !== undefined ||
      values.since !== undefined ||
      values.repository !== undefined ||
      values.attributes !== undefined
    )
      usage(
        "--branch, --until, --since, --repository and --attributes apply to --repo",
      );
    const scenario = SCENARIOS[scenarioName];
    if (!scenario) usage(`unknown scenario ${scenarioName}`);
    history = scenario.build().history();
    source = {
      kind: "demonstration",
      label: `scenario ${scenarioName}: ${scenario.about}`,
    };
  } else {
    const until = instantOf(
      values.until as string | undefined,
      currentMs(),
      "--until",
    );
    const since =
      values.since === undefined
        ? undefined
        : instantOf(values.since as string, NaN, "--since");
    if (since !== undefined && since > until)
      usage("--since must not be after --until");
    history = await readGitHistory({
      repo: repo as string,
      ...(values.branch !== undefined
        ? { branch: values.branch as string }
        : {}),
      until,
      ...(since !== undefined ? { since } : {}),
      ...(values.repository !== undefined
        ? { repository: values.repository as string }
        : {}),
    });
    source = { kind: "observation", label: history.repository };
  }
  const evidenceUnmatched = attributes.evidence
    ? applyEvidence(history, attributes.evidence).unmatched
    : [];
  const analysis = analyze(history, protocol);
  const result = summarize(
    history,
    protocol,
    analysis,
    source,
    grades,
    evidenceUnmatched,
  );
  if (values.json === true) console.log(JSON.stringify(result, null, 2));
  else console.log(report(result));
  return 0;
}

if (import.meta.main) cli(main);
