// What one nightly test invocation's failures mean against the known-failure
// baseline (baseline.ts): a failing test the baseline records for this
// platform is known, and a failing hook, `(unnamed)`, when the baseline
// records it there with a failure text its message holds; any other is new.
// The invocation passes when it failed only on known tests, and bun's report
// and its closing summary agree that those were all its failures, and the
// invocation exited with bun's status for failing tests; any other status (a
// signal, a crash) is never excused. A failure the report cannot explain (a
// crash, a lock that refused to admit the run, a test file that failed to
// load, which bun counts but leaves out of its JUnit report, an error
// between tests) keeps the invocation's own status: the baseline excuses
// failures the report lists, never one outside it.
//
// A recorded test that passed here is stale: its entry should go. So is one
// whose file's results no longer name it (renamed, moved or removed), when
// the report is shown complete and no hook in the file failed, since bun
// leaves the tests under a failed hook out. Only what ran in this invocation
// counts, so a shard never calls another shard's entries stale. A recorded
// hook failure, `(unnamed)`, is stale when a test in
// its scope ran and no hook in its file failed; the report does not say which
// hooks ran, so a scope with no test that ran is left alone.
import {
  caseResult,
  type CaseResult,
  type JunitReport,
} from "../../plugin/shared/junit-report.ts";
import {
  accountsFor,
  type BaselineEntry,
  isUnnamed,
  type Platform,
  type TestId,
  testKey,
} from "./baseline.ts";

/** One test case's result, under bun's name for it, with its failure message when it failed. */
export interface Outcome extends TestId {
  result: CaseResult;
  message: string;
}

/**
 * Every case in a bun JUnit report, named as bun's console names it. bun
 * writes a suite per test file, named by its path from the working
 * directory, and a nested suite per `describe` block; a case's `classname`
 * is not used, since bun writes its blocks there innermost first.
 */
export function outcomes(report: JunitReport): Outcome[] {
  return report.cases.map((c) => {
    const [file, ...blocks] = c.suites.map((i) => report.suites[i]?.name ?? "");
    return {
      file: (file ?? "").replaceAll("\\", "/"),
      name: [...blocks, c.name].join(" > "),
      result: caseResult(c),
      message: c.message ?? "",
    };
  });
}

/** The status bun exits with when tests fail, the only one the baseline can excuse. */
const TEST_FAILURE_STATUS = 1;

/** A terminal colour code, which bun writes only to a terminal. */
const COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** bun's closing summary: the failures and the errors outside any test it counted. */
export interface Summary {
  fail: number;
  error: number;
}

/**
 * The counts of bun's closing summary, the block of ` <n> <what>` lines that
 * ends at `Ran <n> tests across <n> files.`, from the end of its output; none
 * when the output holds no such block, which callers read as unexplained.
 */
export function readSummary(output: string): Summary | undefined {
  const lines = output.replace(COLOUR, "").split(/\r?\n/);
  let end = lines.length - 1;
  while (
    end >= 0 &&
    !/^Ran \d+ tests? across \d+ files?\b/.test(lines[end] ?? "")
  )
    end--;
  if (end < 0) return undefined;
  const counts: Record<string, number> = {};
  for (let i = end - 1; i >= 0; i--) {
    const count = /^\s*(\d+) (\S.*?)\s*$/.exec(lines[i] ?? "");
    if (!count) break;
    counts[count[2] ?? ""] = Number(count[1]);
  }
  return { fail: counts.fail ?? 0, error: counts.error ?? counts.errors ?? 0 };
}

/** A recorded test that passed or is gone: its entry is ready to go. */
export interface StaleEntry extends TestId {
  issue: string;
}

/** What one invocation found, as the workflow's report job reads it. */
export interface NightlyResult {
  job: string;
  platform: Platform;
  /** The status the invocation exits with. */
  status: number;
  /** passed: no failure; known: recorded failures only; new: at least one unrecorded; unexplained: see `detail`. */
  verdict: "passed" | "known" | "new" | "unexplained";
  detail?: string;
  newFailures: TestId[];
  knownFailures: TestId[];
  stale: StaleEntry[];
}

export interface ClassifyInput {
  job: string;
  platform: Platform;
  /** The suite's own exit status. */
  status: number;
  /** The invocation's report, or why there is none. */
  report: JunitReport | { error: string };
  /** bun's closing summary, when its output held one. */
  summary: Summary | undefined;
  entries: readonly BaselineEntry[];
}

function unique(tests: TestId[]): TestId[] {
  const seen = new Map<string, TestId>();
  for (const { file, name } of tests)
    seen.set(testKey({ file, name }), { file, name });
  return [...seen.values()];
}

/** The recorded entries, by test key. */
function byKey(recorded: readonly BaselineEntry[]) {
  const entries = new Map<string, BaselineEntry[]>();
  for (const entry of recorded) {
    const bucket = entries.get(testKey(entry));
    if (bucket) bucket.push(entry);
    else entries.set(testKey(entry), [entry]);
  }
  return entries;
}

function staleEntries(
  recorded: readonly BaselineEntry[],
  ran: readonly Outcome[],
  complete: boolean,
): StaleEntry[] {
  const failed = new Set(
    ran.filter((o) => o.result === "failed").map((o) => testKey(o)),
  );
  const reported = new Set(ran.map((o) => testKey(o)));
  const reportedFiles = new Set(ran.map((o) => o.file));
  const passed = new Set(
    ran.filter((o) => o.result === "passed").map((o) => testKey(o)),
  );
  const ranTests = ran.filter((o) => o.result !== "skipped");
  const failedHookFiles = new Set(
    ran
      .filter((o) => o.result === "failed" && isUnnamed(o.name))
      .map((o) => o.file),
  );
  // Whether a test ran in the scope an `(unnamed)` entry's name opens: the
  // block before it, or the whole file.
  const scopeRan = (entry: BaselineEntry) => {
    const blocks = entry.name.split(" > ").slice(0, -1).join(" > ");
    return ranTests.some(
      (o) =>
        o.file === entry.file && (!blocks || o.name.startsWith(`${blocks} > `)),
    );
  };
  const gone = (entry: BaselineEntry) =>
    complete &&
    reportedFiles.has(entry.file) &&
    !failedHookFiles.has(entry.file) &&
    !reported.has(testKey(entry));
  const testStale = (entry: BaselineEntry) =>
    !failed.has(testKey(entry)) && (passed.has(testKey(entry)) || gone(entry));
  return recorded
    .filter((entry) =>
      isUnnamed(entry.name)
        ? scopeRan(entry) && !failedHookFiles.has(entry.file)
        : testStale(entry),
    )
    .map(({ file, name, issue }) => ({ file, name, issue }));
}

/** Why a failed run's failures are not all accounted for, if they are not. */
function unexplained(
  status: number,
  failedCases: number,
  summary: Summary | undefined,
): string | undefined {
  if (status !== TEST_FAILURE_STATUS)
    return `the suite exited ${status}, not ${TEST_FAILURE_STATUS}, the status of failing tests: it was stopped or crashed`;
  if (!failedCases)
    return `the suite exited ${status} but its report records no failing test`;
  if (!summary)
    return "bun's closing summary is missing from its output, so the report cannot be shown complete";
  if (summary.error)
    return `bun reported ${summary.error} error(s) outside any test, such as a test file that failed to load`;
  if (summary.fail !== failedCases)
    return `bun counted ${summary.fail} failure(s) but its report lists ${failedCases}: a failure outside the report, such as a test file that failed to load`;
  return undefined;
}

/** Classify one invocation's failures against the baseline's entries for its platform. */
export function classify(input: ClassifyInput): NightlyResult {
  const { job, platform, status } = input;
  const recorded = input.entries.filter((e) => e.platform === platform);
  const base = { job, platform, newFailures: [], knownFailures: [], stale: [] };
  if ("error" in input.report)
    return status
      ? {
          ...base,
          status,
          verdict: "unexplained",
          detail: `no readable test report: ${input.report.error}`,
        }
      : { ...base, status, verdict: "passed" };
  const ran = outcomes(input.report);
  const entries = byKey(recorded);
  const isRecorded = (o: Outcome) =>
    (entries.get(testKey(o)) ?? []).some((e) => accountsFor(e, o.message));
  const failing = ran.filter((o) => o.result === "failed");
  const newFailures = unique(failing.filter((o) => !isRecorded(o)));
  const knownFailures = unique(failing.filter((o) => isRecorded(o)));
  const detail = status
    ? unexplained(status, failing.length, input.summary)
    : undefined;
  const stale = staleEntries(recorded, ran, !detail);
  const found = { ...base, newFailures, knownFailures, stale };
  if (!status) return { ...found, status, verdict: "passed" };
  if (newFailures.length)
    return { ...found, status, verdict: "new", ...(detail ? { detail } : {}) };
  if (detail) return { ...found, status, verdict: "unexplained", detail };
  return { ...found, status: 0, verdict: "known" };
}
