// GitHub job logs have already been masked by Actions. Select their text as
// evidence for the snapshot, which the worker is told to treat as untrusted.
import { clip, CUT } from "./issue.ts";

const LOG_LIMIT = 16_384;
const LINE_LIMIT = 512;
const TAIL = "[Log tail]";

const BUN_FAIL = /^\(fail\) /;
const ESLINT = /^\d+:\d+\s+error\s/;
const LINT_ROW = /^\d+:\d+\s+(?:warning|error)\s/;
const LINT_FILE = /^[\w./\\:-].*\.[\w-]+$/;
const DIAGNOSTICS = [
  BUN_FAIL,
  ESLINT,
  /^(?:FAIL\s|[×✕]\s|●\s)/, // Vitest and Jest
  /^\d+\) .* › /, // Playwright
  /^(?:(?:.+\(\d+,\d+\):|.+:\d+:\d+\s+-)\s+)?error TS\d+:/,
  /^(?:.+: line \d+.*\bError - |.+:\d+:\d+: .*\[Error(?:\/[^\]]+)?\])/,
  /^(?:FAILED\s+\S|ERROR\s+\S+\.py|_{3,} (?:test_|ERROR ).* _{3,}$|E\s{2,}\S)/,
];
const PASS = /^(?:[✓✔√]|PASS\b|\(pass\)|.*\bPASSED(?:\s*\[|$))/;
const ERROR =
  /^(?:##\[error\]|::error\b|(?:[\w.]*Error|fatal|panic|npm (?:ERR!|error))[:\s]|Traceback \()/i;
const FILE_ERROR = /^.+:\d+(?::\d+)?:\s*(?:fatal )?error:/i;
const STEP_EXIT = /^##\[error\](?:Process completed with exit code|Exit \d)/;

export type JobLog = {
  log: string;
  name?: string;
  failedSteps?: readonly string[];
};

function logText(log: string): string {
  return Bun.stripANSI(log)
    .replace(/\r\n?/g, "\n")
    .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "")
    .trimEnd();
}

function label(value: string): string {
  return clip(
    Bun.stripANSI(value)
      .replace(/[\r\n]+/g, " ")
      .trim(),
    128,
    CUT,
  );
}

function contextAfter(lines: readonly string[], index: number): string[] {
  const context: string[] = [];
  for (const raw of lines.slice(index + 1, index + 7)) {
    const line = raw.trim();
    if (
      PASS.test(line) ||
      STEP_EXIT.test(line) ||
      DIAGNOSTICS.some((pattern) => pattern.test(line))
    )
      break;
    if (line) context.push(line);
  }
  return context;
}

function bunMessage(lines: readonly string[], index: number): string[] {
  // Bun prints the assertion and diff before the test result. Stop at the
  // previous result so even a long diff only visits lines from this test.
  for (let previous = index - 1; previous >= 0; previous--) {
    const line = lines[previous]?.trim() ?? "";
    if (PASS.test(line) || BUN_FAIL.test(line)) break;
    if (ERROR.test(line))
      return lines.slice(previous, Math.min(index, previous + 6));
  }
  return [];
}

function diagnostic(
  lines: readonly string[],
  index: number,
  line: string,
  lintFile: string,
): string[] {
  if (BUN_FAIL.test(line)) return [line, ...bunMessage(lines, index)];
  if (ESLINT.test(line)) return [lintFile, line];
  return [line, ...contextAfter(lines, index)];
}

function runnerDiagnostics(lines: readonly string[], limit: number): string {
  const diagnostics = new Set<string>();
  let size = 0;
  let lintFile = "";
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!LINT_ROW.test(line)) lintFile = LINT_FILE.test(line) ? line : "";
    if (!DIAGNOSTICS.some((pattern) => pattern.test(line))) continue;
    const block = diagnostic(lines, index, line, lintFile)
      .map((part) => clip(part.trim(), LINE_LIMIT, CUT))
      .filter(Boolean)
      .join("\n");
    const kept = clip(block, 1_024, CUT);
    if (diagnostics.has(kept)) continue;
    diagnostics.add(kept);
    size += kept.length + 2;
    if (size >= limit) break;
  }
  return clip([...diagnostics].join("\n\n"), limit, CUT);
}

/** In plain output, show recent errors and the final Actions exit notice.
 * The notice has its own slot so it cannot hide a substantive error. */
function lastErrors(lines: readonly string[], diagnostics: string): number[] {
  const errors: number[] = [];
  let exit = -1;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (STEP_EXIT.test(line)) exit = index;
    else if (
      (ERROR.test(line) || FILE_ERROR.test(line)) &&
      !diagnostics.includes(line)
    ) {
      errors.push(index);
      if (errors.length > 2) errors.shift();
    }
  }
  if (!diagnostics && exit !== -1) errors.push(exit);
  return errors;
}

function errorContext(
  lines: readonly string[],
  errors: readonly number[],
  limit: number,
): string {
  if (!errors.length) return "";
  const nearby = new Set<number>();
  for (const index of errors)
    for (
      let line = Math.max(0, index - 2);
      line < Math.min(lines.length, index + 3);
      line++
    )
      nearby.add(line);
  const lineLimit = Math.min(LINE_LIMIT, Math.floor(limit / nearby.size) - 1);
  return [...nearby]
    .sort((a, b) => a - b)
    .map((index) => clip(lines[index] ?? "", lineLimit, CUT))
    .join("\n");
}

function failureDetails(text: string, limit: number): string {
  const lines = text.split("\n");
  const plainLimit = Math.floor(limit / 4);
  const diagnostics = runnerDiagnostics(lines, limit - plainLimit - 2);
  const plain = errorContext(
    lines,
    lastErrors(lines, diagnostics),
    diagnostics ? plainLimit : limit,
  );
  return [diagnostics, plain].filter(Boolean).join("\n\n");
}

function partsOf({ log, name, failedSteps = [] }: JobLog, limit: number) {
  const text = logText(log);
  const job = name ? `[Failed job: ${label(name)}]` : "";
  const steps = clip(
    failedSteps.map((step) => `Failed step: ${label(step)}`).join("\n"),
    Math.floor(limit / 8),
    CUT,
  );
  const heading = [job, steps].filter(Boolean).join("\n");
  const details = failureDetails(text, Math.floor(limit / 3));
  if (
    text.length + heading.length + 1 <= limit &&
    (!details || text.trimStart().startsWith(details))
  )
    return {
      failure: [heading, text.trim()].filter(Boolean).join("\n"),
      tail: "",
    };

  const failure = [heading, details].filter(Boolean).join("\n");
  const tail = text
    .slice(-(limit - failure.length - job.length - TAIL.length - 5))
    .trimStart();
  return {
    failure,
    tail: tail && [job, TAIL, tail].filter(Boolean).join("\n"),
  };
}

export function logExcerpt(logs: readonly JobLog[]): string {
  // Leave room for the separators between jobs.
  const limit = Math.floor(LOG_LIMIT / logs.length) - 2;
  const parts = logs.map((log) => partsOf(log, limit));
  return [
    ...parts.map(({ failure }) => failure),
    ...parts.map(({ tail }) => tail),
  ]
    .filter(Boolean)
    .join("\n\n")
    .toWellFormed();
}
