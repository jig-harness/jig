/**
 * Replay recurring rework over a line's delivery evidence, read-only: it reads
 * local files, writes nothing and calls nothing. Exit 0 with the report; exit 2
 * for a usage error, or evidence or a protocol that cannot be read or is
 * invalid.
 *
 *   bun tools/recurring-rework/replay.ts --evidence <file> [--protocol <file>] [--json]
 *   bun tools/recurring-rework/replay.ts --scenario <name> [--json]
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { type Evidence, parseEvidence } from "./evidence.ts";
import { replay } from "./findings.ts";
import {
  DEFAULT_PROTOCOL,
  digest,
  parseProtocol,
  type Protocol,
} from "./protocol.ts";
import { report, type Source } from "./report.ts";
import { SCENARIO_NAMES, SCENARIOS } from "./scenarios.ts";

const USAGE = `usage: bun tools/recurring-rework/replay.ts (--evidence <file> | --scenario ${SCENARIO_NAMES.join("|")}) [--protocol <file>] [--json]
  --evidence <file>   recurring-rework-evidence/v1 JSON (an observation)
  --scenario <name>   a demonstration on synthetic evidence
  --protocol <file>   replace the default protocol as a whole (every field)
  --json              print the replay as JSON`;

const CONFIG = {
  options: {
    evidence: { type: "string" },
    scenario: { type: "string" },
    protocol: { type: "string" },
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

function evidenceOf(raw: unknown, where: string): Evidence {
  const { evidence, errors } = parseEvidence(raw);
  return (
    evidence ??
    usage(`${where} is invalid:\n${errors.map((e) => `  ${e}`).join("\n")}`)
  );
}

/** The evidence a run reads: a scenario's, or a file's. */
function load(values: {
  evidence?: string | undefined;
  scenario?: string | undefined;
}): {
  evidence: Evidence;
  source: Source;
} {
  const { evidence: file, scenario: name } = values;
  if ((file === undefined) === (name === undefined))
    usage("give exactly one of --evidence and --scenario");
  if (file !== undefined)
    return {
      evidence: evidenceOf(readJson(file), file),
      source: { kind: "observation", label: file },
    };
  const scenario = SCENARIOS[name as string];
  if (!scenario) usage(`unknown scenario ${name}`);
  return {
    evidence: evidenceOf(scenario.build().evidence(), `scenario ${name}`),
    source: {
      kind: "demonstration",
      label: `scenario ${name}: ${scenario.about}`,
    },
  };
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

function main(): number {
  const { values } = strictOptions(CONFIG, USAGE);
  const { evidence, source } = load(values);
  const protocol = protocolOf(values.protocol);
  const result = replay(evidence, protocol);
  if (values.json === true)
    console.log(
      JSON.stringify(
        { source, protocol, digest: digest(protocol), ...result },
        null,
        2,
      ),
    );
  else console.log(report(evidence, protocol, result, source));
  return 0;
}

if (import.meta.main) cli(main);
