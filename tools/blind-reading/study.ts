/**
 * The blind reading study's command: freezes a historical sample, builds
 * blind packets, and (given frozen accounts, comparison claims, grader
 * verdicts, attempts and predeclared limits) grades the shuffled packet and
 * prints the study. It writes nothing, calls nothing outside this machine
 * and changes no review, merge gate or posting.
 *
 * Exit 0 with the report or packets; exit 2 for a usage error or a file it
 * cannot read.
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { readAccounts } from "./accounts.ts";
import { type Case, type Sample, selectSample } from "./cases.ts";
import { readClaims } from "./claims.ts";
import {
  type Attempt,
  type Limits,
  gradeStudy,
  readAttempts,
  readLimits,
} from "./grade.ts";
import {
  DEFAULT_PACKET_OPTIONS,
  type PacketOptions,
  blindPacket,
  type BlindPacket,
  reviewView,
} from "./packet.ts";
import { type ReportInput, reportJson, reportText } from "./report.ts";
import {
  SCENARIOS,
  type ScenarioName,
  buildScenario,
  isScenarioName,
} from "./scenarios.ts";
import { graderPacket, gradingPacket } from "./shuffle.ts";

const USAGE = `usage: bun tools/blind-reading/study.ts (--cases <file> --accounts <file> --claims <file> --verdicts <file> --attempts <file> --limits <file> | --scenario ${SCENARIOS.join("|")} | --cases <file> --packets) [options]
  --cases <file>          frozen historical candidates, one JSON object per line:
                          {"repo","number","head","base","mergedAt","closedAt","delegatedMerge","diff","descriptions","reviews","context","issue"}
  --accounts <file>       frozen independent accounts, one JSON object per line:
                          {"case","packet","frozenAt","text"}
  --claims <file>         comparison claims, one JSON object per line:
                          {"case","arm","class","claim","evidence","comparedAt"}
  --verdicts <file>       independent grader verdicts, one JSON object per line:
                          {"id","verdict","evidence"}
  --attempts <file>       run attempts, one JSON object per line:
                          {"case","stage","status","latencyMs","cost"}
  --limits <file>         predeclared limits, as JSON:
                          {"minCompleteSample","maxCost","maxLatencyMs","tolerableFalseAlarms","tolerableValidLost","minConfirmedAdditions"}
  --packets               print the frozen sample's blind packets and exit
  --review-views          print each case's ordinary and account review inputs and exit
                          (needs --cases and --accounts)
  --grading-packet        print the unlabeled shuffled grading packet and exit
  --scenario <name>       a demonstration on synthetic cases instead of files
  --context-lines <n>     context lines added on each side of a hunk (default 10)
  --context-bytes <n>     the most bytes of code context a packet carries (default 40000)
  --seed <n>              the grading packet's shuffle seed (default 1)
  --json                  print the study as JSON`;

const CONFIG = {
  allowPositionals: true,
  options: {
    cases: { type: "string" },
    accounts: { type: "string" },
    claims: { type: "string" },
    verdicts: { type: "string" },
    attempts: { type: "string" },
    limits: { type: "string" },
    packets: { type: "boolean" },
    "grading-packet": { type: "boolean" },
    "review-views": { type: "boolean" },
    scenario: { type: "string" },
    "context-lines": { type: "string" },
    "context-bytes": { type: "string" },
    seed: { type: "string" },
    json: { type: "boolean" },
  },
} as const;

type Values = ReturnType<typeof strictOptions<typeof CONFIG>>["values"];

function usage(message: string): never {
  throw new ExitError(USAGE_EXIT, `${message}\n${USAGE}`);
}

function whole(
  name: string,
  text: string | undefined,
  fallback: number,
): number {
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text)) {
    return usage(`--${name} must be a whole number of at least 0: ${text}`);
  }
  return Number(text);
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readText(path: string, label: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new ExitError(
      USAGE_EXIT,
      `cannot read the ${label} file ${path}: ${errorDetail(error)}`,
      { cause: error },
    );
  }
}

function jsonLines(path: string, label: string): unknown[] {
  const text = readText(path, label);
  const values: unknown[] = [];
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    try {
      values.push(JSON.parse(line));
    } catch (error) {
      throw new ExitError(
        USAGE_EXIT,
        `${label} file ${path} line ${index + 1} is not JSON: ${errorDetail(error)}`,
        { cause: error },
      );
    }
  });
  return values;
}

function jsonFile(path: string, label: string): unknown {
  const text = readText(path, label);
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw new ExitError(
      USAGE_EXIT,
      `${label} file ${path} is not JSON: ${errorDetail(error)}`,
      { cause: error },
    );
  }
}

function fileValue(name: string, file: string | undefined): string {
  if (file === undefined) usage(`--${name} is required`);
  return file;
}

function inventory(cases: readonly Case[]): Map<string, Case> {
  return new Map(cases.map((c) => [c.id, c]));
}

function observation(
  values: Values,
  options: PacketOptions,
  seed: number,
): ReportInput {
  const casesFile = fileValue("cases", values.cases);
  const rawCases = jsonLines(casesFile, "cases");
  const sample = selectSample(rawCases);
  const cases = inventory(sample.cases);
  const packets = new Map<string, BlindPacket>();
  for (const c of sample.cases) packets.set(c.id, blindPacket(c, options));

  const accountsFile = fileValue("accounts", values.accounts);
  const claimsFile = fileValue("claims", values.claims);
  const verdictsFile = fileValue("verdicts", values.verdicts);
  const attemptsFile = fileValue("attempts", values.attempts);
  const limitsFile = fileValue("limits", values.limits);
  const accountRaws = jsonLines(accountsFile, "accounts");
  const claimsRaws = jsonLines(claimsFile, "claims");
  const verdictsRaws = jsonLines(verdictsFile, "verdicts");
  const attemptsRaws = jsonLines(attemptsFile, "attempts");
  const limits: Limits = readLimits(jsonFile(limitsFile, "limits"));
  const accounts = readAccounts(accountRaws, cases, packets);
  const claims = readClaims(claimsRaws, cases, packets, accounts.accounts);
  const packet = gradingPacket(claims, seed);
  const excluded = new Set(sample.missing.map((entry) => entry.case));
  const attempts: Attempt[] = readAttempts(attemptsRaws, cases, excluded);
  const graded = gradeStudy(
    sample,
    accounts.accounts,
    claims,
    packet,
    verdictsRaws,
    attempts,
    limits,
  );
  return {
    kind: "observation",
    label: casesFile,
    sample,
    packets: [...packets.values()],
    accounts: accounts.accounts,
    accountProblems: accounts.problems,
    claims,
    gradingPacket: packet,
    graded,
    attempts,
    options,
  };
}

function optionValues(values: Values): {
  options: PacketOptions;
  seed: number;
} {
  const contextLines = whole(
    "context-lines",
    values["context-lines"],
    DEFAULT_PACKET_OPTIONS.contextLines,
  );
  const contextBytes = whole(
    "context-bytes",
    values["context-bytes"],
    DEFAULT_PACKET_OPTIONS.contextBytes,
  );
  return {
    options: { contextLines, contextBytes },
    seed: whole("seed", values.seed, 1),
  };
}

function printInput(input: ReportInput, json: boolean): number {
  if (json) {
    process.stdout.write(`${JSON.stringify(reportJson(input), null, 2)}\n`);
  } else {
    process.stdout.write(reportText(input));
  }
  return 0;
}

function printPackets(sample: Sample, options: PacketOptions): number {
  const packets: BlindPacket[] = [];
  for (const c of sample.cases) packets.push(blindPacket(c, options));
  process.stdout.write(
    `${JSON.stringify(
      {
        sample: sample.counts,
        missing: sample.missing,
        editedLater: sample.editedLater,
        packets,
      },
      null,
      2,
    )}\n`,
  );
  return 0;
}

function rejectScenarioOptions(values: Values): void {
  const conflicts: [string, unknown][] = [
    ["cases", values.cases],
    ["accounts", values.accounts],
    ["claims", values.claims],
    ["verdicts", values.verdicts],
    ["attempts", values.attempts],
    ["limits", values.limits],
    ["packets", values.packets === true ? true : undefined],
    ["grading-packet", values["grading-packet"] === true ? true : undefined],
    ["review-views", values["review-views"] === true ? true : undefined],
  ];
  for (const [flag, value] of conflicts) {
    if (value !== undefined) {
      usage(`--scenario and --${flag} cannot be combined`);
    }
  }
}

function printGradingPacket(
  values: Values,
  options: PacketOptions,
  seed: number,
): number {
  const casesFile = fileValue("cases", values.cases);
  const accountsFile = fileValue("accounts", values.accounts);
  const claimsFile = fileValue("claims", values.claims);
  const sample = selectSample(jsonLines(casesFile, "cases"));
  const cases = inventory(sample.cases);
  const packets = new Map<string, BlindPacket>();
  for (const c of sample.cases) packets.set(c.id, blindPacket(c, options));
  const accounts = readAccounts(
    jsonLines(accountsFile, "accounts"),
    cases,
    packets,
  );
  for (const problem of accounts.problems) {
    process.stderr.write(`${problem}\n`);
  }
  const claims = readClaims(
    jsonLines(claimsFile, "claims"),
    cases,
    packets,
    accounts.accounts,
  );
  const packet = gradingPacket(claims, seed);
  process.stdout.write(
    `${JSON.stringify(graderPacket(packet, cases), null, 2)}\n`,
  );
  return 0;
}

function printReviewViews(values: Values, options: PacketOptions): number {
  const casesFile = fileValue("cases", values.cases);
  const accountsFile = fileValue("accounts", values.accounts);
  const sample = selectSample(jsonLines(casesFile, "cases"));
  const packets = new Map<string, BlindPacket>();
  for (const c of sample.cases) packets.set(c.id, blindPacket(c, options));
  const { accounts, problems } = readAccounts(
    jsonLines(accountsFile, "accounts"),
    inventory(sample.cases),
    packets,
  );
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  const views = sample.cases.map((c) => {
    const packet = packets.get(c.id) ?? blindPacket(c, options);
    const account = accounts.get(c.id);
    return {
      case: c.id,
      ordinary: reviewView(c, packet, null),
      account:
        account === undefined ? null : reviewView(c, packet, account.text),
    };
  });
  process.stdout.write(`${JSON.stringify(views, null, 2)}\n`);
  return 0;
}

function runScenario(values: Values): number {
  rejectScenarioOptions(values);
  const name = values.scenario ?? "";
  if (!isScenarioName(name)) {
    usage(`--scenario must be one of ${SCENARIOS.join(", ")}: ${name}`);
  }
  const scenario: ScenarioName = name;
  return printInput(buildScenario(scenario), values.json === true);
}

function runCli(): number {
  const { values, positionals } = strictOptions(CONFIG, USAGE);
  if (positionals.length > 0) {
    usage(`unexpected argument: ${positionals[0] ?? ""}`);
  }
  const { options, seed } = optionValues(values);
  if (values.scenario !== undefined) return runScenario(values);
  if (values["review-views"] === true) return printReviewViews(values, options);
  if (values["grading-packet"] === true) {
    return printGradingPacket(values, options, seed);
  }
  const casesFile = fileValue("cases", values.cases);
  const rawCases = jsonLines(casesFile, "cases");
  const sample = selectSample(rawCases);
  if (values.packets === true) return printPackets(sample, options);
  return printInput(observation(values, options, seed), values.json === true);
}

cli(runCli);
