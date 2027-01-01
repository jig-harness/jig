// Scope: what a worker sees of a failed job's log. The log is evidence for the
// snapshot, which the worker is told to treat as untrusted.
import { redactOAuthSecrets } from "../antigravity-adapter.ts";
import { clip, CUT } from "./issue.ts";

const LOG_LIMIT = 16_384;
const LINE_LIMIT = 512;
/** What is kept of a log after the error that ended its last failed step. */
const AFTER_ERROR = 2_048;
const TAIL = "[Log tail]";
/** A line that would read as one of the excerpt's own headings. */
const HEADING =
  /^[ \t]*(?=\[(?:Failed job|Job log unavailable|Log tail)\b|Failed step:)/gm;

/** The rest of a credential on the next line: alone there, or a run that has a
 * digit or is longer than most words. */
const NEXT = String.raw`\n[ \t]*(?:[\w+/=.-]{4,}(?=\n|$)|(?=[\w+/=-]*\d)[\w+/=-]{8,}|[\w+/=-]{16,})`;
/** What a credential starts with. Its length counts over all its lines. */
const CREDENTIALS = [
  String.raw`(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_|glpat-|npm_(?![a-z]+_)|lin_(?:api|oauth|wh)_|xox[abprs]-|AKIA|AIza|ya29\.|1\/\/|eyJ|sk-(?:ant-|proj-)?)`,
  String.raw`\b[Bb]earer\s+`,
  String.raw`\b(?:access_token|refresh_token|id_token|client_secret|oauth_token)\\?["']?\s*[:=]\s*\\?["']?`,
].map(
  (start) =>
    new RegExp(
      String.raw`${start}(?:[\w+/=.~-]{8,}|[\w+/=.~-]*(?=${NEXT}))(?:${NEXT})*`,
      "g",
    ),
);
const KEY_BLOCK = new RegExp(
  String.raw`-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:\\n|[\w+/=])*(?:${NEXT})*`,
  "g",
);
const ADDRESS_LOGIN =
  /(:\/\/)[^/\s:@]{0,256}:[^/\s@]{1,1024}(?:\n[ \t]*[^/\s@]{1,1024})?@/g;

const BUN_FAIL = /^\(fail\) /;
const ESLINT = /^\d+:\d+\s+error\s/;
const LINT_ROW = /^\d+:\d+\s+(?:warning|error)\s/;
const LINT_FILE = /^[\w./\\:-].*\.[\w-]+$/;
const DIAGNOSTICS = [
  BUN_FAIL,
  ESLINT,
  // Vitest and Jest. Other tools start the headings of a report with a bullet.
  /^(?:FAIL\s|[×✕]\s|● (?:.* › |Test suite failed))/,
  /^\d+\) .* › /, // Playwright
  /^(?:(?:.+\(\d+,\d+\):|.+:\d+:\d+\s+-)\s+)?error TS\d+:/,
  /^(?:.+: line \d+.*\bError - |.+:\d+:\d+: .*\[Error(?:\/[^\]]+)?\])/,
  /^(?:FAILED\s+\S|ERROR\s+\S+\.py|_{3,} (?:test_|ERROR ).* _{3,}$|E\s{2,}\S)/,
];
const PASS = /^(?:[✓✔√]|PASS\b|\(pass\)|.*\bPASSED(?:\s*\[|$))/;
const ERROR =
  /^(?:##\[error\]|::error\b|(?:[\w.]*Error|fatal|panic|npm (?:ERR!|error))[:\s]|Traceback \()/i;
/** The same words after the name of a file, a tool or a test. */
const NAMED_ERROR =
  /\b(?:[Ee]rror|ERROR)(?::|\[)|\bError \d|\b(?:[Ff]ailed|FAILED|FAIL|panicked)\b/;
const NO_ERROR = /\b(?:0|no) (?:\w+ )?(?:failed|errors?)\b/i;
const STEP_EXIT = /^##\[error\](?:Process completed with exit code|Exit \d)/;

export type JobLog = {
  log: string | undefined;
  name?: string;
  failedSteps?: readonly string[];
};

/** Actions masks the values it knows. It misses one with a color inside, and one
 * nobody told it, so known shapes go before anything is selected or cut. */
export const maskedLog = (text: string) =>
  redactOAuthSecrets(
    [KEY_BLOCK, ...CREDENTIALS].reduce(
      (left, shape) => left.replace(shape, "***"),
      text.replace(ADDRESS_LOGIN, "$1***@"),
    ),
  );

function logText(log: string): string {
  const text = Bun.stripANSI(log)
    .replace(/\r\n?/g, "\n")
    .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "");
  return maskedLog(text).replace(HEADING, "> ").trimEnd();
}

function label(value: string): string {
  return clip(
    maskedLog(Bun.stripANSI(value))
      .replace(/[\r\n]+/g, " ")
      .trim(),
    128,
    CUT,
  );
}

const TIME = String.raw`(?: \(?\[?[\d.]+ ?m?s\]?\)?)?$`;
const TEST_NAMES = [
  new RegExp(String.raw`^\(fail\) (.+?)${TIME}`),
  new RegExp(String.raw`^(?:FAIL|[×✕]|--- FAIL:)\s+(.+?)${TIME}`),
  /^● (.* › .+)$/,
  /^\d+\) (.* › .+?)(?:\s─+)?$/,
  /^FAILED (\S+::\S+)/,
];

/** The tests that a log names as failed, in the words of their runner. */
export const failedTests = (log: string): string[] =>
  log.split("\n").flatMap((raw) => {
    const line = matched(raw);
    const name = TEST_NAMES.map((shape) => shape.exec(line)?.[1]).find(Boolean);
    return name ? [name] : [];
  });

/** The part of a line that patterns see: some of them take quadratic time. */
const matched = (line = "") => line.slice(0, LINE_LIMIT).trim();

function contextAfter(lines: readonly string[], index: number): string[] {
  const context: string[] = [];
  for (const raw of lines.slice(index + 1, index + 7)) {
    const line = matched(raw);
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

/** Bun prints the error and its stack before the test's result, and on GitHub
 * once more as an annotation that leaves the message out. */
function bunMessage(lines: readonly string[], index: number): string[] {
  let first = -1;
  let annotation = -1;
  for (let previous = index - 1; previous >= 0; previous--) {
    const line = matched(lines[previous]);
    if (PASS.test(line) || BUN_FAIL.test(line)) break;
    if (line.startsWith("##[error]")) annotation = previous;
    else if (ERROR.test(line)) first = previous;
  }
  const from = first === -1 ? annotation : first;
  return from === -1 ? [] : lines.slice(from, Math.min(index, from + 10));
}

function diagnostic(
  lines: readonly string[],
  index: number,
  line: string,
  lintFile: string,
): string[] {
  if (BUN_FAIL.test(line)) {
    // A test that ran out of time says so below its result.
    const note = matched(lines[index + 1]);
    return [
      line,
      ...(note.startsWith("^ ") ? [note] : []),
      ...bunMessage(lines, index),
    ];
  }
  if (ESLINT.test(line)) return [lintFile, line];
  return [line, ...contextAfter(lines, index)];
}

function runnerDiagnostics(lines: readonly string[], limit: number): string {
  const diagnostics = new Set<string>();
  let size = 0;
  let lintFile = "";
  for (const [index, raw] of lines.entries()) {
    const line = matched(raw);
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

const isError = (line: string) =>
  ERROR.test(line) ||
  (NAMED_ERROR.test(line) && !NO_ERROR.test(line) && !PASS.test(line));

/** The last errors that no runner's diagnostic holds, with what is around them.
 * The exit notice of a step says nothing, and the tail has it. */
function lastErrors(
  lines: readonly string[],
  diagnostics: string,
  limit: number,
): string {
  const known = new Set(diagnostics.split("\n"));
  const kept = new Map<number, string>();
  let left = limit;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = matched(lines[index]);
    if (STEP_EXIT.test(line) || known.has(line) || !isError(line)) continue;
    const from = Math.max(0, index - 2);
    const block = lines
      .slice(from, index + 3)
      .map((text, at) => [from + at, clip(text, LINE_LIMIT, CUT)] as const)
      .filter(([at, text]) => text.trim() && !kept.has(at));
    // The error itself comes first when there is no room for all of it.
    block.sort(([a], [b]) => Number(b === index) - Number(a === index));
    for (const [at, text] of block) {
      if (text.length >= left) continue;
      kept.set(at, text);
      left -= text.length + 1;
    }
    if (left < LINE_LIMIT / 4) break;
  }
  return [...kept]
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text)
    .join("\n");
}

function failureDetails(text: string, limit: number): string {
  const lines = text.split("\n");
  const diagnostics = runnerDiagnostics(lines, limit);
  const plain = lastErrors(
    lines,
    diagnostics,
    diagnostics ? Math.floor(limit / 4) : limit,
  );
  const room = limit - (plain ? plain.length + 2 : 0);
  return [clip(diagnostics, room, CUT), plain].filter(Boolean).join("\n\n");
}

function partsOf({ log, name, failedSteps = [] }: JobLog, limit: number) {
  const text = log === undefined ? "[Job log unavailable]" : logText(log);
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
  // Steps that run after a failure can print more than the tail holds.
  const error = text.lastIndexOf("##[error]");
  const tail = text
    .slice(0, error === -1 ? text.length : error + AFTER_ERROR)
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
