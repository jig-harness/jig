// Scope: the Hub's storage tests once more, on PostgreSQL, in parts. Each
// `hub-postgres-storage-<number>.test.ts` runs one part, and there are as many
// parts as there are such files. Each storage test runs in a process of its
// own, since the switch to the other engine holds for a whole process
// (`hub-postgres-engine.ts`).
import { expect, test } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { HubFixtureError } from "./hub-server-data.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const root = join(import.meta.dir, "../..");
const filesOf = (pattern: string) =>
  [...new Bun.Glob(pattern).scanSync(root)].sort();
const partFiles = filesOf("tools/packages/hub-postgres-storage-[0-9].test.ts");

/** The hosted runner has four cores, and two halves of a shard at once. */
const TOGETHER = 3;
/** All of them end before the test's own limit, which would leave them behind. */
const LIMIT_MS = 180_000;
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
  "measurement-lineage": 32,
  outbound: 27,
  clock: 26,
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
  const parts = Array.from({ length: count }, () => ({
    files: [] as string[],
    seconds: 0,
  }));
  for (const file of files.toSorted((a, b) => secondsOf(b) - secondsOf(a))) {
    const least = parts.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    least.files.push(file);
    least.seconds += secondsOf(file);
  }
  return parts.map((part) => part.files);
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

async function runFile(
  file: string,
  deadline: AbortSignal,
  output: string,
): Promise<FileRun> {
  const start = performance.now();
  // A file takes the output, not a pipe: a process that an ended test leaves
  // behind would keep a pipe open, and the reader waiting.
  const log = openSync(output, "a");
  const child = Bun.spawn(
    [process.execPath, "test", "--timeout", "60000", file],
    {
      cwd: root,
      env: { ...process.env, JIG_HUB_STORAGE_TEST_ENGINE: "postgres" },
      stdout: log,
      stderr: log,
      signal: deadline,
      killSignal: "SIGKILL",
    },
  );
  closeSync(log);
  const exitCode = await child.exited;
  const seconds = (performance.now() - start) / 1000;
  const said = readFileSync(output, "utf8");
  const tests = [...said.matchAll(/^ *([1-9]\d* (?:pass|skip|fail))$/gm)]
    .map(([, count]) => count)
    .join(", ");
  const run = { file, seconds, tests };
  if (deadline.aborted && child.signalCode === "SIGKILL")
    return { ...run, end: "still running", why: said };
  try {
    expectSpawnExit({ exitCode, stdout: said, stderr: "" }, 0, file);
    return { ...run, end: "passed", why: "" };
  } catch (error) {
    return { ...run, end: "failed", why: String(error) };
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

/** The part of one test file, by its own path. */
export function storagePartCases(testFile: string) {
  const part = partFiles.findIndex(
    (file) => basename(file) === basename(testFile),
  );
  test.skipIf(!address)(
    `every storage test of part ${part + 1} passes on PostgreSQL`,
    async () => {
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
    },
    LIMIT_MS,
  );
}
