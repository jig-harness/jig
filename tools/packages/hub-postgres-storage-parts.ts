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

/** The seconds of the slowest ones with two others beside them, measured on
 * 2026-12-25. A file that is not here takes less than ten. */
const SECONDS: Readonly<Record<string, number>> = {
  "measurement-charges": 60,
  "measurement-retention": 46,
  "measurement-scope": 39,
  "spend-cap": 35,
  "approval-reads": 35,
  "returned-dispatch": 32,
  "measurement-lineage": 32,
  outbound: 27,
  clock: 26,
  "measurement-portions": 25,
  result: 22,
  admission: 21,
  "standing-waits": 20,
  "effect-outcomes": 19,
  inventory: 17,
  quarantine: 16,
  recovery: 14,
  "asked-retries": 12,
  adapter: 12,
  "source-reads": 11,
  "run-out": 11,
  "owner-duty": 10,
};
const secondsOf = (file: string) =>
  SECONDS[basename(file, ".test.ts").replace("hub-storage-", "")] ?? 6;

/** Deals the files into parts of about the same length: the slowest one first,
 * and each to the part that has the least so far. */
export function dealt(files: readonly string[], count: number): string[][] {
  const parts = Array.from({ length: count }, (): string[] => []);
  const seconds = parts.map(() => 0);
  for (const file of files.toSorted((a, b) => secondsOf(b) - secondsOf(a))) {
    const least = seconds.indexOf(Math.min(...seconds));
    parts[least]?.push(file);
    seconds[least] = (seconds[least] ?? 0) + secondsOf(file);
  }
  return parts;
}

export const storageParts: readonly (readonly string[])[] = dealt(
  filesOf("tools/design/hub-storage*.test.ts"),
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

/** Reads the `<count> <label>` block directly above Bun's closing `Ran` line. */
function closingCounts(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = lines.length - 2; i >= 0; i--) {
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

/** Reads Bun's closing summary at the end of a file's output. A file that exits
 * zero before Bun prints its counts, runs no tests, or reports failures fails. */
export function summaryOf(file: string, said: string): Summary {
  const lines = stripVTControlCharacters(said).trimEnd().split(/\r?\n/);
  const ran = /^Ran (\d+) tests? across 1 file\./.exec(lines.at(-1) ?? "");
  if (!ran)
    return {
      tests: "",
      problem: `${file} did not say how many tests it ran\n${said}`,
    };
  const counts = closingCounts(lines);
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
): Promise<{ times: string; problems: string }> {
  const outputs = mkdtempSync(join(tmpdir(), "jig-storage-part-"));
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
    return { times: timesOf(runs), problems: problemsOf(runs) };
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
  const { times, problems } = await runFiles(
    files,
    AbortSignal.timeout(CHILDREN_MS),
  );
  console.log(
    `Storage tests on PostgreSQL, part ${part + 1}, ${CHILDREN_MS / 1000} s at most:\n${times}`,
  );
  if (problems) throw new HubFixtureError(problems);
}
