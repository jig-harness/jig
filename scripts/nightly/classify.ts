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
// hook failure, `(unnamed)`, is judged only when the report is shown
// complete, its scope ran a named test that was not skipped, no failed hook
// in its file is one the baseline does not record, and no failed hook in
// that scope has a message containing its recorded text. It is then stale
// when no hook in its scope failed, and unconfirmed when another did: a hook
// that throws makes bun skip later hooks of its kind in that scope, and the
// report never names a skipped hook, so the recorded one may not have run.
// The scope is read from the report's own suites, not from the joined name,
// and an entry whose scope more than one chain of suites could spell is left
// alone.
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
  /** The titles of the blocks that hold it, outermost first, as the report's suites give them. */
  blocks: string[];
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
      blocks,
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

/** A recorded failure this invocation did not see, as its baseline entry records it. */
export interface StaleEntry extends TestId {
  issue: string;
  failure?: string;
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
  /** Recorded failures whose entries are ready to remove. */
  stale: StaleEntry[];
  /** Recorded hook failures not seen, whose hook may have been skipped: to verify, not to remove. Absent when there are none. */
  unconfirmed?: StaleEntry[];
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

/** The recorded failures this invocation did not see: those shown gone, and those whose hook may not have run. */
function unseenEntries(
  recorded: readonly BaselineEntry[],
  ran: readonly Outcome[],
  complete: boolean,
): { stale: StaleEntry[]; unconfirmed: StaleEntry[] } {
  const failed = new Set(
    ran.filter((o) => o.result === "failed").map((o) => testKey(o)),
  );
  const reported = new Set(ran.map((o) => testKey(o)));
  const reportedFiles = new Set(ran.map((o) => o.file));
  const passed = new Set(
    ran.filter((o) => o.result === "passed").map((o) => testKey(o)),
  );
  const failedHooks = ran.filter(
    (o) => o.result === "failed" && isUnnamed(o.name),
  );
  const failedHookFiles = new Set(failedHooks.map((o) => o.file));
  // A failed hook no entry records: the run is not one the baseline explains.
  const unrecordedHookFiles = new Set(
    failedHooks
      .filter(
        (o) =>
          !recorded.some(
            (e) => testKey(e) === testKey(o) && accountsFor(e, o.message),
          ),
      )
      .map((o) => o.file),
  );
  // The one chain of suites the entry's scope names in its file, or none when
  // the report shows no such chain or more than one chain that joins to it.
  const scopeOf = (entry: BaselineEntry): string[] | undefined => {
    const scope = entry.name.split(" > ").slice(0, -1).join(" > ");
    if (!scope) return [];
    const chains = new Map<string, string[]>();
    for (const o of ran) {
      if (o.file !== entry.file) continue;
      for (let i = 1; i <= o.blocks.length; i++) {
        const chain = o.blocks.slice(0, i);
        if (chain.join(" > ") === scope)
          chains.set(JSON.stringify(chain), chain);
      }
    }
    return chains.size === 1 ? [...chains.values()][0] : undefined;
  };
  // A named test that ran in the scope's chain, nested blocks included.
  const scopeRan = (entry: BaselineEntry) => {
    const chain = scopeOf(entry);
    return (
      chain !== undefined &&
      ran.some(
        (o) =>
          o.file === entry.file &&
          o.result !== "skipped" &&
          !isUnnamed(o.name) &&
          chain.every((title, i) => o.blocks[i] === title),
      )
    );
  };
  const gone = (entry: BaselineEntry) =>
    complete &&
    reportedFiles.has(entry.file) &&
    !failedHookFiles.has(entry.file) &&
    !reported.has(testKey(entry));
  const testStale = (entry: BaselineEntry) =>
    !failed.has(testKey(entry)) && (passed.has(testKey(entry)) || gone(entry));
  const hookUnseen = (entry: BaselineEntry) =>
    complete &&
    !unrecordedHookFiles.has(entry.file) &&
    scopeRan(entry) &&
    !failedHooks.some(
      (o) => testKey(o) === testKey(entry) && accountsFor(entry, o.message),
    );
  // A failed hook in the entry's own scope may have kept its hook from running.
  const maybeSkipped = (entry: BaselineEntry) =>
    isUnnamed(entry.name) && failed.has(testKey(entry));
  const listed = ({ file, name, issue, failure }: BaselineEntry) => ({
    file,
    name,
    issue,
    ...(failure === undefined ? {} : { failure }),
  });
  const unseen = recorded.filter((entry) =>
    isUnnamed(entry.name) ? hookUnseen(entry) : testStale(entry),
  );
  return {
    stale: unseen.filter((e) => !maybeSkipped(e)).map(listed),
    unconfirmed: unseen.filter(maybeSkipped).map(listed),
  };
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
  const { stale, unconfirmed } = unseenEntries(recorded, ran, !detail);
  const found = {
    ...base,
    newFailures,
    knownFailures,
    stale,
    ...(unconfirmed.length ? { unconfirmed } : {}),
  };
  if (!status) return { ...found, status, verdict: "passed" };
  if (newFailures.length)
    return { ...found, status, verdict: "new", ...(detail ? { detail } : {}) };
  if (detail) return { ...found, status, verdict: "unexplained", detail };
  return { ...found, status: 0, verdict: "known" };
}
