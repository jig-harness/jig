// Scope: the Hub's storage tests once more, on PostgreSQL, in parts. Each
// `hub-postgres-storage-<number>.test.ts` runs one part, and there are as many
// parts as there are such files. Each storage test runs in a process of its
// own, since the switch to the other engine holds for a whole process
// (`hub-postgres-engine.ts`).
import { expect } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { HubFixtureError } from "./hub-server-data.ts";

export const isSkipped = !process.env.JIG_HUB_POSTGRES_TEST_URL;
const root = join(import.meta.dir, "../..");
const filesOf = (pattern: string) =>
  [...new Bun.Glob(pattern).scanSync(root)].sort((a, b) => (a < b ? -1 : 1));
const partFiles = filesOf("tools/packages/hub-postgres-storage-[0-9].test.ts");

/** The hosted runner has four cores, and two halves of a shard at once. */
const TOGETHER = 3;
/** All of them end before the test's own limit, which would leave them behind. */
export const LIMIT_MS = 180_000;
const CHILDREN_MS = LIMIT_MS - 20_000;
/** What to show of a file that the deadline ended: its last tests. */
const LAST_LINES = 20;

const DEFAULT_SECONDS = 6;
/** Warn in the part report when a file exceeds both this multiple of its
 * expected seconds and this floor, so stale table entries show up early
 * without turning a run red. */
const SLOW_MULTIPLE = 3;
const SLOW_FLOOR_SECONDS = 30;

/** Median seconds per file across the last eight main runs of `gates` with two
 * others beside them, measured on 2026-12-27. Unmeasured files default to
 * `DEFAULT_SECONDS`. */
const SECONDS: Readonly<Record<string, number>> = {
  "measurement-portions": 92,
  "measurement-charges": 71,
  "measurement-scope": 62,
  outbound: 59,
  "measurement-retention": 59,
  "spend-cap": 54,
  "jira-keys": 51,
  result: 48,
  "measurement-day-pages": 45,
  // This one and the three with "hosted" are from the first two to five hosted
  // runs that had them, not yet a median of eight.
  "jira-awaited": 45,
  // Reckoned from its time beside "spend-cap" on one machine, not yet measured.
  payer: 40,
  "returned-dispatch": 38,
  // From the first two hosted runs that had it, not yet a median.
  "jira-listing": 34,
  "jira-sick-site": 33,
  clock: 32,
  recovery: 28,
  quarantine: 27,
  "approval-reads": 27,
  "measurement-lineage": 27,
  "measurement-old-work": 27,
  "standing-waits": 26,
  "effect-outcomes": 21,
  // Hosted.
  "jira-awaited-links": 20,
  teams: 20,
  "hub-working-set": 19,
  inventory: 19,
  "run-out": 16,
  "owner-duty": 15,
  admission: 13,
  "stop-follows": 10,
  "source-reads": 10,
  "source-items": 9,
  shutdown: 8,
  "gathered-reads": 8,
  lapse: 8,
  "sent-text": 8,
  "viewer-groups": 8,
  "round-waits": 7,
  "gathered-crash": 7,
  reply: 7,
  // Reckoned from one run on one machine, not yet measured on a hosted one.
  "hub-export-usage": 12,
  "checkpoint-timing": 6,
  "source-replay": 6,
  "measurement-upkeep": 6,
  measurement: 5,
  "asked-retries": 5,
  handover: 4,
  "ended-work": 4,
  "host-day": 4,
  partitions: 4,
  "source-instance": 4,
  "gathered-waiting": 4,
  "closed-pulls": 4,
  failures: 4,
  source: 3,
  "disk-flush": 3,
  adapter: 3,
  "feed-admitted": 2,
  "source-links": 2,
  "report-trim-reads": 1,
  "consume-reads": 1,
  "first-start": 1,
};

export const secondsOf = (file: string) =>
  SECONDS[basename(file, ".test.ts").replace("hub-storage-", "")] ??
  DEFAULT_SECONDS;

/** Part 5 runs beside host-outage.test.ts (median 1.37x slower, 2026-12-27). */
const HUB_POSTGRES_PART = 5;
const HUB_POSTGRES_PART_MULTIPLIER = 1.4;

const partMultiplier = (partNumber: number): number =>
  partNumber === HUB_POSTGRES_PART ? HUB_POSTGRES_PART_MULTIPLIER : 1;

/** Deals the longest files first, accounting for the busier runner in part 5. */
export function dealt(files: readonly string[], count: number): string[][] {
  const parts = Array.from({ length: count }, (): string[] => []);
  const seconds = parts.map(() => 0);
  for (const file of files.toSorted((a, b) => secondsOf(b) - secondsOf(a))) {
    const least = seconds.indexOf(Math.min(...seconds));
    parts[least]?.push(file);
    seconds[least] =
      (seconds[least] ?? 0) + secondsOf(file) * partMultiplier(least + 1);
  }
  return parts;
}

export const storageParts: readonly (readonly string[])[] = dealt(
  [
    ...filesOf("tools/design/hub-storage*.test.ts"),
    // Whole Hubs on PostgreSQL, over their real listeners.
    "tools/packages/hub-working-set.test.ts",
    "tools/packages/hub-export-usage.test.ts",
  ],
  partFiles.length,
);

interface FileRun {
  readonly file: string;
  readonly end: "passed" | "failed" | "still running" | "not started";
  readonly seconds: number;
  /** How many tests passed, failed and were left out, as Bun counts them. */
  readonly tests: string;
  /** Why the file did not pass, with what it said. */
  readonly why: string;
}

/** Starts a storage test on PostgreSQL that writes to `log`, and closes that. */
function startFile(file: string, deadline: AbortSignal, log: number) {
  try {
    return Bun.spawn([process.execPath, "test", "--timeout", "60000", file], {
      cwd: root,
      env: { ...process.env, JIG_HUB_STORAGE_TEST_ENGINE: "postgres" },
      stdout: log,
      stderr: log,
      signal: deadline,
      killSignal: "SIGKILL",
    });
  } finally {
    closeSync(log);
  }
}

interface Summary {
  /** Non-zero pass, skip and fail counts from Bun's closing block. */
  readonly tests: string;
  /** Why a zero-exit run still failed, or empty when Bun reported a clean run. */
  readonly problem: string;
}

/** Reads the `<count> <label>` block directly above Bun's `Ran` line at `end`. */
function closingCounts(
  lines: readonly string[],
  end: number,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = end - 1; i >= 0; i--) {
    const line = /^\s*(\d+) (\S.*?)\s*$/.exec(lines[i] ?? "");
    if (!line) break;
    const label = line[2];
    if (label && !counts.has(label)) counts.set(label, Number(line[1]));
  }
  return counts;
}

/** Formats non-zero pass, skip and fail counts from Bun's closing block. */
function formatCounts(counts: ReadonlyMap<string, number>): string {
  return (["pass", "skip", "fail"] as const)
    .map((label) => [counts.get(label) ?? 0, label] as const)
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`)
    .join(", ");
}

/** Why a zero-exit run with a closing summary still failed, or empty if clean. */
function summaryProblem(
  file: string,
  said: string,
  ran: number,
  counts: ReadonlyMap<string, number>,
): string {
  if (!counts.has("pass") || !counts.has("fail"))
    return `${file} did not say how many tests it ran\n${said}`;
  const count = (label: string) => counts.get(label) ?? 0;
  if (count("fail") > 0 || count("error") + count("errors") > 0)
    return `${file} reported failures despite exiting 0\n${said}`;
  if (ran === 0 || count("pass") + count("skip") === 0)
    return `${file} ran no tests\n${said}`;
  return "";
}

/** Reads Bun's closing summary from a file's output, scanning backward for the
 * final `Ran` line so trailing output from a leftover descendant does not hide
 * it. A file that exits zero without counts, runs no tests, or reports failures
 * fails. */
export function summaryOf(file: string, said: string): Summary {
  const lines = stripVTControlCharacters(said).trimEnd().split(/\r?\n/);
  let end = lines.length - 1;
  let ran: RegExpExecArray | null = null;
  while (end >= 0) {
    ran = /^Ran (\d+) tests? across 1 file\./.exec(lines[end] ?? "");
    if (ran) break;
    end--;
  }
  if (!ran)
    return {
      tests: "",
      problem: `${file} did not say how many tests it ran\n${said}`,
    };
  const counts = closingCounts(lines, end);
  return {
    tests: formatCounts(counts),
    problem: summaryProblem(file, said, Number(ran[1]), counts),
  };
}

/** Never throws: a file that cannot be started or read has failed, and the
 * files beside it run on and are waited for. */
async function runFile(
  file: string,
  deadline: AbortSignal,
  output: string,
): Promise<FileRun> {
  const start = performance.now();
  let tests = "";
  const ended = (end: FileRun["end"], why = ""): FileRun => ({
    file,
    end,
    seconds: (performance.now() - start) / 1000,
    tests,
    why,
  });
  try {
    // A file takes the output, not a pipe: a process that an ended test leaves
    // behind would keep a pipe open, and the reader waiting.
    const log = openSync(output, "a");
    const child = startFile(file, deadline, log);
    const exitCode = await child.exited;
    const said = readFileSync(output, "utf8");
    const summary = summaryOf(file, said);
    tests = summary.tests;
    if (deadline.aborted && child.signalCode === "SIGKILL")
      return ended("still running", said);
    expectSpawnExit({ exitCode, stdout: said, stderr: "" }, 0, file);
    return summary.problem ? ended("failed", summary.problem) : ended("passed");
  } catch (error) {
    return ended("failed", String(error));
  }
}

/** One line for each file, the slowest first, also when all of them pass. */
function timesOf(runs: readonly FileRun[]): string {
  return runs
    .toSorted((a, b) => b.seconds - a.seconds)
    .map(({ file, end, seconds, tests }) => {
      const notes = [tests, end === "passed" ? "" : end].filter(Boolean);
      return `${seconds.toFixed(1).padStart(6)} s  ${file} (${notes.join(", ")})`;
    })
    .join("\n");
}

/** One-line part total comparing expected (with any part multiplier) to real
 * seconds so a shifted shard layout or stale multiplier stands out. */
export function timingSummary(
  runs: readonly Pick<FileRun, "file" | "seconds">[],
  wallSeconds: number,
  options?: {
    readonly expected?: (file: string) => number;
    readonly part?: number;
  },
): string {
  const expected = options?.expected ?? secondsOf;
  const part = options?.part;
  const factor = part === undefined ? 1 : partMultiplier(part);
  const raw = runs.reduce((sum, { file }) => sum + expected(file), 0);
  const weighted = raw * factor;
  const real = runs.reduce((sum, { seconds }) => sum + seconds, 0);
  const label = part === undefined ? "Total" : `Part ${part}`;
  const expectedNote =
    factor === 1
      ? `${weighted.toFixed(1)} s`
      : `${weighted.toFixed(1)} s (${raw.toFixed(1)} s x ${factor})`;
  const ratioNote = raw > 0 ? `${(real / raw).toFixed(2)}x; ` : "";
  return `${label}: expected ${expectedNote}, real ${real.toFixed(1)} s (${ratioNote}wall ${wallSeconds.toFixed(1)} s)`;
}

/** Warning lines for files that took far longer than `expected` predicts.
 * Exceeding both `SLOW_MULTIPLE` times the entry and `floor` seconds surfaces
 * a stale `SECONDS` entry before it hits the part deadline, without failing the
 * run. */
export function slowWarnings(
  runs: readonly Pick<FileRun, "file" | "seconds">[],
  expected: (file: string) => number = secondsOf,
  floor = SLOW_FLOOR_SECONDS,
): string[] {
  return runs
    .toSorted((a, b) => b.seconds - a.seconds)
    .flatMap(({ file, seconds }) => {
      const entry = expected(file);
      return seconds > entry * SLOW_MULTIPLE && seconds > floor
        ? [
            `warning: ${file} took ${seconds.toFixed(1)} s (expected ${entry} s; update SECONDS in tools/packages/hub-postgres-storage-parts.ts)`,
          ]
        : [];
    });
}

/** What went wrong, or nothing. A file that the deadline ended says nothing
 * about its tests, so it is not among those that failed. */
function problemsOf(runs: readonly FileRun[]): string {
  const files = (count: number) => (count === 1 ? "1 file" : `${count} files`);
  const section = (
    end: FileRun["end"],
    title: string,
    line: (run: FileRun) => string,
  ) => {
    const found = runs.filter((run) => run.end === end);
    return found.length
      ? [`${files(found.length)} ${title}:\n${found.map(line).join("\n")}`]
      : [];
  };
  return [
    ...section(
      "still running",
      "still ran at the deadline and was ended",
      ({ file, seconds, why }) =>
        `${file}, after ${seconds.toFixed(1)} s\n${why.trimEnd().split("\n").slice(-LAST_LINES).join("\n")}`,
    ),
    ...section(
      "not started",
      "never started, since the time was over",
      ({ file }) => file,
    ),
    ...section("failed", "failed", ({ why }) => why),
  ].join("\n\n");
}

/** Runs each file on PostgreSQL, `together` of them at once, until `deadline`. */
export async function runFiles(
  files: readonly string[],
  deadline: AbortSignal,
  together = TOGETHER,
  options?: {
    readonly expected?: (file: string) => number;
    readonly floor?: number;
    readonly part?: number;
  },
): Promise<{
  times: string;
  summary: string;
  warnings: readonly string[];
  problems: string;
}> {
  const outputs = mkdtempSync(join(tmpdir(), "jig-storage-part-"));
  const start = performance.now();
  try {
    const runs: FileRun[] = [];
    const waiting = files.entries();
    await Promise.all(
      Array.from({ length: together }, async () => {
        for (const [index, file] of waiting)
          runs.push(
            deadline.aborted
              ? { file, end: "not started", seconds: 0, tests: "", why: "" }
              : await runFile(file, deadline, join(outputs, `${index}.log`)),
          );
      }),
    );
    const wallSeconds = (performance.now() - start) / 1000;
    return {
      times: timesOf(runs),
      summary: timingSummary(runs, wallSeconds, options),
      warnings: slowWarnings(runs, options?.expected, options?.floor),
      problems: problemsOf(runs),
    };
  } finally {
    rmSync(outputs, { recursive: true, force: true });
  }
}

/** Runs the part of one test file, which the file's own path names. */
export async function runPart(testFile: string): Promise<void> {
  const part = partFiles.findIndex(
    (file) => basename(file) === basename(testFile),
  );
  const files = storageParts[part] ?? [];
  expect(files).not.toBeEmpty();
  const { times, summary, warnings, problems } = await runFiles(
    files,
    AbortSignal.timeout(CHILDREN_MS),
    TOGETHER,
    { part: part + 1 },
  );
  console.log(
    `Storage tests on PostgreSQL, part ${part + 1}, ${CHILDREN_MS / 1000} s at most:\n${times}\n${summary}`,
  );
  for (const warning of warnings) {
    console.warn(warning);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning::${warning}`);
  }
  if (problems) throw new HubFixtureError(problems);
}
