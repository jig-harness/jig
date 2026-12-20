// Scope: settling attempts whose harness is gone: every process that still
// carries the attempt's mark is killed, its settings directory is removed and
// what was ended is written down. The attempt's guard does it as soon as the
// harness is gone, and the next start does it for whatever the guard did not,
// before it takes new work. Several may settle one attempt at once, so each
// makes sure for itself that nothing is left.
import { readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AttemptRecord,
  readAttempt,
  removeSettingsDir,
  writeWhole,
} from "./attempts.ts";
import { endMarked, markOf } from "./marked.ts";
import { ifThere, standingOf } from "./proc.ts";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { now } from "./time.ts";

/** How long a whole pass over what earlier attempts left may take. */
export const SETTLE_MS = 5_000;
/** How many attempts that were cut off are kept on record. */
const KEPT_ENDED = 50;
const ENDED_SCHEMA = "jig-harness-ended-attempt/v1";
/** The process numbers a refusal names. */
const NAMED_PIDS = 10;

/** What ended in an attempt that was cut off. */
interface Ended {
  readonly pids: readonly number[];
  readonly settingsDir: string | null;
}

/** Keeps the newest records of ended attempts. */
function prune(dir: string): void {
  const newestFirst = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const file = join(dir, name);
      return { file, at: ifThere(() => statSync(file).mtimeMs) ?? 0 };
    })
    .sort((a, b) => b.at - a.at);
  for (const { file } of newestFirst.slice(KEPT_ENDED))
    rmSync(file, { force: true });
}

/** Writes down what was ended; who found nothing leaves the record of who did. */
function recordEnded(
  dir: string,
  { mark, workId, attempt }: AttemptRecord,
  by: "guard" | "next-start",
  { pids, settingsDir }: Ended,
): void {
  writeWhole(
    join(dir, "ended", `${mark}.json`),
    {
      schema: ENDED_SCHEMA,
      mark,
      workId,
      attempt,
      endedAtMs: now(),
      by,
      pids,
      settingsDir,
    },
    pids.length > 0 || settingsDir !== null,
  );
  prune(join(dir, "ended"));
}

/** Ends what the attempt in `file` left, until `until`; `dying` are processes the caller ended already. */
export async function settleAttempt(
  file: string,
  record: AttemptRecord,
  by: "guard" | "next-start",
  until: number,
  dying: readonly number[] = [],
): Promise<Outcome<Ended>> {
  const { workId, attempt, mark } = record;
  const { ended, left } = await endMarked(markOf(mark), until, dying);
  if (left.length > 0)
    return refuse(
      "dependency-unavailable",
      `process ${left.slice(0, NAMED_PIDS).join(", ")} left by attempt ${attempt} of ${workId} could not be ended`,
    );
  const removed = removeSettingsDir(record);
  if (!removed.ok) return removed;
  const what = { pids: ended, settingsDir: removed.value };
  try {
    recordEnded(dirname(file), record, by, what);
    rmSync(file, { force: true });
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `what attempt ${attempt} of ${workId} left was ended but not recorded below ${dirname(file)} (${errorName(error)})`,
    );
  }
  return ok(what);
}

/** Settles the attempt in `file` unless its harness still runs, or runs where this process cannot see it. */
async function settleLeftover(
  file: string,
  until: number,
  say: (line: string) => void,
): Promise<Refusal | undefined> {
  const read = readAttempt(file);
  if (!read.ok) return read;
  const record = read.value;
  if (record === undefined || standingOf(record.harness) !== "gone")
    return undefined;
  const settled = await settleAttempt(file, record, "next-start", until);
  if (!settled.ok) return settled;
  const { length } = settled.value.pids;
  say(
    `ended ${length} ${length === 1 ? "process" : "processes"} left by attempt ${record.attempt} of ${record.workId}`,
  );
  return undefined;
}

/**
 * Ends what earlier attempts left, and returns why new work may not start
 * beside something that could not be ended. Managed work starts on Linux
 * alone, so elsewhere there is nothing to end.
 */
export async function settleLeftovers(
  dir: string,
  say: (line: string) => void,
  limitMs: number = SETTLE_MS,
): Promise<Refusal | undefined> {
  if (process.platform !== "linux") return undefined;
  const until = now() + limitMs;
  try {
    const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
    const problems = await Promise.all(
      files.map((name) => settleLeftover(join(dir, name), until, say)),
    );
    return problems.find((problem) => problem !== undefined);
  } catch (error) {
    return errorName(error) === "ENOENT"
      ? undefined
      : refuse(
          "dependency-unavailable",
          `what earlier attempts left could not be looked up in ${dir} (${errorName(error)})`,
        );
  }
}
