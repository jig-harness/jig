/**
 * Read-only study CLI measuring investigation and repair costs against the
 * evidence behind review findings, and replaying an advisory evidence rule.
 * Reads local JSON files only, writes nothing, and calls nothing outside this
 * machine. Exit 0 with the report; exit 2 on usage or validation errors.
 *
 *   bun tools/review-finding-cost/study.ts --evidence <file> [--protocol <file>] [--json]
 *   bun tools/review-finding-cost/study.ts --scenario <name> [--protocol <file>] [--json]
 */
import { readFileSync, statSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { type EvidenceDataset, parseEvidence } from "./evidence.ts";
import { DEFAULT_PROTOCOL, parseProtocol, type Protocol } from "./protocol.ts";
import { formatTextReport, type ReportSource, runStudy } from "./report.ts";
import { SCENARIO_NAMES, SCENARIOS } from "./scenarios.ts";

const USAGE = [
  `usage: bun tools/review-finding-cost/study.ts (--evidence <file> | --scenario ${SCENARIO_NAMES.join("|")}) [--evidence-kind observation|synthetic] [--protocol <file>] [--json]`,
  "  --evidence <file>   review-finding-cost-evidence/v1 JSON (at most 1 MiB)",
  "  --evidence-kind     label an evidence file as observation (default) or synthetic",
  "  --scenario <name>   a demonstration on synthetic data",
  "  --protocol <file>   replace the default predeclared protocol as a whole",
  "  --json              print the complete report as JSON",
].join("\n");

const OPTIONS = {
  options: {
    evidence: { type: "string" },
    "evidence-kind": { type: "string" },
    scenario: { type: "string" },
    protocol: { type: "string" },
    json: { type: "boolean" },
  },
} as const;

function failUsage(detail: string, cause?: unknown): never {
  throw new ExitError(
    USAGE_EXIT,
    `${detail}\n${USAGE}`,
    cause === undefined ? undefined : { cause },
  );
}

const MAX_INPUT_BYTES = 1024 * 1024;

function loadJsonFile(filePath: string): unknown {
  let rawText: string;
  try {
    const size = statSync(filePath).size;
    if (size > MAX_INPUT_BYTES) {
      failUsage(`${filePath} exceeds the ${MAX_INPUT_BYTES}-byte input limit`);
    }
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    failUsage(
      `unable to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
  try {
    return JSON.parse(rawText);
  } catch (err) {
    failUsage(
      `invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
}

function resolveScenario(name: string): {
  raw: unknown;
  source: ReportSource;
} {
  const spec = SCENARIOS[name];
  if (spec === undefined) failUsage(`unknown scenario: ${name}`);
  return {
    raw: spec.build(),
    source: { kind: "demonstration", label: `scenario ${name}: ${spec.about}` },
  };
}

function resolveDataset(
  evidenceFile: string | undefined,
  scenarioName: string | undefined,
  evidenceKind: string | undefined,
): { dataset: EvidenceDataset; source: ReportSource } {
  if (Boolean(evidenceFile) === Boolean(scenarioName)) {
    failUsage("provide exactly one of --evidence or --scenario");
  }
  if (
    evidenceKind !== undefined &&
    evidenceKind !== "observation" &&
    evidenceKind !== "synthetic"
  ) {
    failUsage(`unknown evidence kind: ${evidenceKind}`);
  }
  const input =
    evidenceFile !== undefined
      ? {
          raw: loadJsonFile(evidenceFile),
          source:
            evidenceKind === "synthetic"
              ? { kind: "demonstration" as const, label: evidenceFile }
              : { kind: "observation" as const, label: evidenceFile },
        }
      : resolveScenario(scenarioName as string);
  const parsed = parseEvidence(input.raw);
  if (parsed.dataset === undefined) {
    failUsage(
      `${input.source.label} failed validation:\n  ${parsed.errors.join("\n  ")}`,
    );
  }
  return { dataset: parsed.dataset, source: input.source };
}

function resolveProtocol(protocolFile: string | undefined): Protocol {
  if (protocolFile === undefined) return DEFAULT_PROTOCOL;
  const parsed = parseProtocol(loadJsonFile(protocolFile));
  if (parsed.protocol === undefined) {
    failUsage(
      `${protocolFile} failed validation:\n  ${parsed.errors.join("\n  ")}`,
    );
  }
  return parsed.protocol;
}

function main(): number {
  const { values } = strictOptions(OPTIONS, USAGE);
  const { dataset, source } = resolveDataset(
    values.evidence,
    values.scenario,
    values["evidence-kind"],
  );
  const protocol = resolveProtocol(values.protocol);
  const report = runStudy(dataset, protocol, source);
  console.log(
    values.json === true
      ? JSON.stringify(report, null, 2)
      : formatTextReport(report),
  );
  return 0;
}

if (import.meta.main) cli(main);
