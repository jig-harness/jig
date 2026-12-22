/**
 * CLI for the experimental, advisory pre-PR simplification and fresh-reader
 * comprehension study. Reads local frozen JSONL/JSON inputs, writes nothing,
 * calls no forge or model, and changes no review or merge policy.
 *
 * Exit 0 with report or packets; exit 2 on usage or unreadable input errors.
 */
import { readFileSync } from "node:fs";
import { cli, strictOptions } from "../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { LensConfigError } from "../../packages/harness/src/shared/review-lenses/lens-file.ts";
import { selectSample } from "./cases.ts";
import { readExplanations, readFindings } from "./findings.ts";
import {
  GradeInputError,
  gradeStudy,
  readAttempts,
  readLimits,
} from "./grade.ts";
import {
  DEFAULT_LENS_PATH,
  DEFAULT_PACKET_OPTIONS,
  type PacketOptions,
  buildCasePackets,
  loadStudyLens,
  selfReviewLensView,
} from "./packet.ts";
import { type ReportInput, reportJson, reportText } from "./report.ts";
import { SCENARIOS, buildScenario, isScenarioName } from "./scenarios.ts";
import { buildGradingPacket, graderView } from "./shuffle.ts";

const USAGE = `usage: bun tools/pre-pr-simplification/study.ts (--cases <file> --findings <file> --explanations <file> --verdicts <file> --attempts <file> --limits <file> | --scenario ${SCENARIOS.join("|")} | --cases <file> --reader-packets | --cases <file> --lens-views) [options]
  --cases <file>          frozen changes, one JSON object per line
  --findings <file>       simplification findings from ordinary and self-review arms (JSONL)
  --explanations <file>   fresh-reader explanations bound to packet digests (JSONL)
  --verdicts <file>       independent grader verdicts (JSONL)
  --attempts <file>       run attempts with latencyMs and cost (JSONL)
  --limits <file>         predeclared study limits (JSON)
  --lens <file>           repository lens file (default: built-in LENS-001)
  --reader-packets        print whitelisted fresh-reader packets (opaque item tokens) and exit
  --lens-views            print ordinary and review-lens self-review views and exit
  --grading-packet        print unlabeled shuffled grading packet and exit
  --scenario <name>       run a synthetic demonstration (${SCENARIOS.join(" | ")})
  --kind <kind>           report input as observation or demonstration (default observation)
  --context-lines <n>     context lines around each diff hunk (default 10)
  --context-bytes <n>     byte cap for bounded context and local explanation (default 40000)
  --seed <n>              deterministic shuffle seed (default 1)
  --json                  print output as JSON`;

const CONFIG = {
  allowPositionals: true,
  options: {
    cases: { type: "string" },
    findings: { type: "string" },
    explanations: { type: "string" },
    verdicts: { type: "string" },
    attempts: { type: "string" },
    limits: { type: "string" },
    lens: { type: "string" },
    "reader-packets": { type: "boolean" },
    "lens-views": { type: "boolean" },
    "grading-packet": { type: "boolean" },
    scenario: { type: "string" },
    kind: { type: "string" },
    "context-lines": { type: "string" },
    "context-bytes": { type: "string" },
    seed: { type: "string" },
    json: { type: "boolean" },
  },
} as const;

type Values = ReturnType<typeof strictOptions<typeof CONFIG>>["values"];

function failUsage(message: string): never {
  throw new ExitError(USAGE_EXIT, `${message}\n${USAGE}`);
}

function parseNonNegInt(
  flag: string,
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    return failUsage(`--${flag} must be a whole number of at least 0: ${raw}`);
  }
  return Number(raw);
}

function parseReportKind(
  value: string | undefined,
): "observation" | "demonstration" {
  if (value === undefined || value === "observation") return "observation";
  if (value === "demonstration") return "demonstration";
  return failUsage(`--kind must be observation or demonstration: ${value}`);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadInputFile<T>(
  path: string,
  kind: string,
  parse: (content: string) => T,
): T {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    throw new ExitError(
      USAGE_EXIT,
      `cannot read ${kind} file ${path}: ${describeError(error)}`,
      { cause: error },
    );
  }
  return parse(content);
}

function loadJsonl(path: string, kind: string): unknown[] {
  return loadInputFile(path, kind, (content) => {
    const rows: unknown[] = [];
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.trim() === "") continue;
      try {
        rows.push(JSON.parse(line));
      } catch (error) {
        throw new ExitError(
          USAGE_EXIT,
          `${kind} file ${path} line ${i + 1} is not valid JSON: ${describeError(error)}`,
          { cause: error },
        );
      }
    }
    return rows;
  });
}

function loadJson(path: string, kind: string): unknown {
  return loadInputFile(path, kind, (content) => {
    try {
      return JSON.parse(content) as unknown;
    } catch (error) {
      throw new ExitError(
        USAGE_EXIT,
        `${kind} file ${path} is not valid JSON: ${describeError(error)}`,
        { cause: error },
      );
    }
  });
}

function needOption(flag: string, value: string | undefined): string {
  if (value === undefined) return failUsage(`--${flag} is required`);
  return value;
}

function loadLensSafe(lensPath: string) {
  try {
    return loadStudyLens(lensPath);
  } catch (error) {
    if (error instanceof LensConfigError) {
      throw new ExitError(USAGE_EXIT, `invalid review lens: ${error.message}`, {
        cause: error,
      });
    }
    throw new ExitError(
      USAGE_EXIT,
      `cannot read lens file ${lensPath}: ${describeError(error)}`,
      { cause: error },
    );
  }
}

function loadCasesAndPackets(casesFile: string, options: PacketOptions) {
  const sample = selectSample(loadJsonl(casesFile, "cases"));
  const cases = new Map(sample.cases.map((c) => [c.id, c]));
  const packets = new Map(
    sample.cases.map((c) => [c.id, buildCasePackets(c, options)]),
  );
  return { sample, cases, packets };
}

function writeJson(value: unknown): number {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  return 0;
}

function runObservation(
  values: Values,
  options: PacketOptions,
  seed: number,
  lensPath: string,
  kind: "observation" | "demonstration",
): ReportInput {
  const casesFile = needOption("cases", values.cases);
  const findingsFile = needOption("findings", values.findings);
  const explanationsFile = needOption("explanations", values.explanations);
  const verdictsFile = needOption("verdicts", values.verdicts);
  const attemptsFile = needOption("attempts", values.attempts);
  const limitsFile = needOption("limits", values.limits);

  const { sample, cases, packets } = loadCasesAndPackets(casesFile, options);
  const { lens, text } = loadLensSafe(lensPath);
  const lensViews = sample.cases.map((c) =>
    selfReviewLensView(c, lens, text, options),
  );
  const findings = readFindings(
    loadJsonl(findingsFile, "findings"),
    cases,
    packets,
  );
  const explanations = readExplanations(
    loadJsonl(explanationsFile, "explanations"),
    cases,
    packets,
  );
  const grading = buildGradingPacket(
    findings.findings,
    explanations.explanations,
    cases,
    seed,
  );
  const excluded = new Set(sample.missing.map((m) => m.case));
  try {
    const { attempts, onExcluded } = readAttempts(
      loadJsonl(attemptsFile, "attempts"),
      cases,
      excluded,
    );
    const limits = readLimits(loadJson(limitsFile, "limits"));
    const graded = gradeStudy(
      sample,
      explanations.explanations,
      grading,
      loadJsonl(verdictsFile, "verdicts"),
      attempts,
      onExcluded,
      limits,
      findings.invalidCases,
    );
    return {
      kind,
      label: casesFile,
      sample,
      packets: [...packets.values()],
      lensViews,
      findings: findings.findings,
      findingProblems: findings.problems,
      explanations: explanations.explanations,
      explanationProblems: explanations.problems,
      gradingPacket: grading,
      graded,
      attempts,
      options,
    };
  } catch (error) {
    if (error instanceof GradeInputError) {
      throw new ExitError(USAGE_EXIT, error.message, { cause: error });
    }
    throw error;
  }
}

function emitGradingPacket(
  values: Values,
  options: PacketOptions,
  seed: number,
): number {
  const { sample, cases, packets } = loadCasesAndPackets(
    needOption("cases", values.cases),
    options,
  );
  const findings = readFindings(
    loadJsonl(needOption("findings", values.findings), "findings"),
    cases,
    packets,
  );
  const explanations = readExplanations(
    loadJsonl(needOption("explanations", values.explanations), "explanations"),
    cases,
    packets,
  );
  const packet = buildGradingPacket(
    findings.findings,
    explanations.explanations,
    cases,
    seed,
  );
  const diagnostics = [
    ...sample.missing.map((m) => `missing: ${m.case}: ${m.code}: ${m.detail}`),
    ...findings.problems.map((p) => `finding: ${p}`),
    ...explanations.problems.map((p) => `explanation: ${p}`),
  ];
  if (diagnostics.length > 0) {
    process.stderr.write(`${diagnostics.join("\n")}\n`);
  }
  return writeJson(graderView(packet));
}

function runMain(): number {
  const { values, positionals } = strictOptions(CONFIG, USAGE);
  if (positionals.length > 0) {
    failUsage(`unexpected argument: ${positionals[0]}`);
  }
  const options: PacketOptions = {
    contextLines: parseNonNegInt(
      "context-lines",
      values["context-lines"],
      DEFAULT_PACKET_OPTIONS.contextLines,
    ),
    contextBytes: parseNonNegInt(
      "context-bytes",
      values["context-bytes"],
      DEFAULT_PACKET_OPTIONS.contextBytes,
    ),
  };
  const seed = parseNonNegInt("seed", values.seed, 1);
  const lensPath = values.lens ?? DEFAULT_LENS_PATH;

  if (values.scenario !== undefined) {
    if (!isScenarioName(values.scenario)) {
      failUsage(
        `unknown scenario ${values.scenario} (expected ${SCENARIOS.join(", ")})`,
      );
    }
    const report = buildScenario(values.scenario);
    process.stdout.write(values.json ? reportJson(report) : reportText(report));
    return 0;
  }
  if (values["reader-packets"]) {
    const { sample, packets } = loadCasesAndPackets(
      needOption("cases", values.cases),
      options,
    );
    // Emit only opaque reader packets (baseline and optional simplified),
    // never exposing raw case IDs.
    return writeJson({
      missing: sample.missing,
      packets: [...packets.values()].map((p) => ({
        baseline: p.baseline,
        simplified: p.simplified,
      })),
    });
  }
  if (values["lens-views"]) {
    const { sample } = loadCasesAndPackets(
      needOption("cases", values.cases),
      options,
    );
    const { lens, text } = loadLensSafe(lensPath);
    return writeJson({
      missing: sample.missing,
      views: sample.cases.map((c) => {
        const view = selfReviewLensView(c, lens, text, options);
        return {
          item: view.item,
          head: view.head,
          ordinary: view.ordinary,
          lensId: view.lensId,
          lensVersion: view.lensVersion,
          lensSelected: view.lensSelected,
          selection: view.selection,
          brief: view.brief,
        };
      }),
    });
  }
  if (values["grading-packet"]) {
    return emitGradingPacket(values, options, seed);
  }
  const report = runObservation(
    values,
    options,
    seed,
    lensPath,
    parseReportKind(values.kind),
  );
  process.stdout.write(values.json ? reportJson(report) : reportText(report));
  return 0;
}

if (import.meta.main) {
  cli(() => runMain());
}
