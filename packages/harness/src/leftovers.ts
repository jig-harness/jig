// Scope: settling attempts whose harness is gone: every process that still
// carries the attempt's mark is killed, its temporary directory is removed and
// what was ended is written down. The attempt's guard does it as soon as the
// harness is gone, and the next start does it for whatever the guard did not,
// before it takes new work. Several may settle one attempt at once, so each
// makes sure for itself that nothing is left.
import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type AttemptRecord,
  readAttempt,
  removeDirectory,
  writeWhole,
} from "./attempts.ts";
import { endMarked, MARK_ID, markOf } from "./marked.ts";
import {
  groupMembers,
  groupSurvives,
  ifThere,
  processIdentity,
  standingOf,
  thisProcess,
} from "./proc.ts";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import {
  closed,
  listOf,
  literal,
  oneOf,
  parseJson,
  type Read,
  text,
  that,
  whole,
} from "./shape.ts";
import { now } from "./time.ts";

/** How long a whole pass over what earlier attempts left may take. */
export const SETTLE_MS = 5_000;
/** How old an earlier harness's claim directory is once its maker must be dead. */
const STRANDED_MS = 1_000;
/** How many attempts that were cut off are kept on record. */
const KEPT_ENDED = 50;
const ENDED_SCHEMA = "jig-harness-ended-attempt/v1";
/** The process numbers a refusal names. */
const NAMED_PIDS = 10;

/** What ended in an attempt that was cut off. */
interface Ended {
  readonly pids: readonly number[];
  readonly directory: string | null;
}

/** A settled attempt: nothing of it runs any more. */
interface Settled extends Ended {
  /** Why its directory is still there; its record then stays too, for a later start. */
  readonly stays?: string;
}

const endedRecord = closed({
  schema: literal(ENDED_SCHEMA),
  mark: text(MARK_ID),
  workId: text(/^.+$/),
  attempt: whole(0),
  endedAtMs: whole(0),
  by: oneOf(["guard", "next-start"]),
  pids: listOf(whole(1), 0, Number.MAX_SAFE_INTEGER),
  directory: that(
    (value): value is string | null =>
      value === null || typeof value === "string",
  ),
});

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

const foundNothing = ({ pids, directory }: Ended): boolean =>
  pids.length === 0 && directory === null;

/** Enter the claim directory an earlier harness serializes on, so both
 * versions can run side by side. The caller holds the kernel lock, so an old
 * directory was left by a process that died. Its holder needs only
 * microseconds. */
function enterReclaim(reclaim: string): boolean {
  try {
    mkdirSync(reclaim);
    return true;
  } catch (error) {
    if (errorName(error) !== "EEXIST") throw error;
  }
  const since = ifThere(() => statSync(reclaim).mtimeMs);
  return since !== undefined && Math.abs(now() - since) >= STRANDED_MS;
}

/** Serialize the check and unlink of dead locks. The kernel releases this
 * lock when the reclaimer dies, so even SIGKILL cannot strand it. */
function reclaimGoneLock(lock: string): void {
  const directory = openSync(dirname(lock), "r");
  try {
    // The subprocess takes the lock on the same open file description that
    // this process keeps until close. The directory needs no lock file.
    const taken = spawnSync("/usr/bin/flock", ["-n", "-E", "75", "0"], {
      stdio: [directory, "ignore", "pipe"],
      encoding: "utf8",
    });
    if (taken.status === 75) return;
    if (taken.status !== 0)
      throw (
        taken.error ??
        new Error(
          taken.stderr.trim() || "could not lock the attempts directory",
        )
      );
    const reclaim = `${lock}.reclaim`;
    if (!enterReclaim(reclaim)) return;
    try {
      const current = ifThere(() => readFileSync(lock, "utf8"));
      const owner =
        current === undefined
          ? undefined
          : parseJson(current, processIdentity, "settling lock");
      if (owner?.ok && standingOf(owner.value) === "gone")
        rmSync(lock, { force: true });
    } finally {
      rmSync(reclaim, { recursive: true, force: true });
    }
  } finally {
    closeSync(directory);
  }
}

/** What is on record in `file` already, when it can be read. */
function earlierIn(file: string): Read<typeof endedRecord> | undefined {
  const written = ifThere(() => readFileSync(file, "utf8"));
  if (written === undefined) return undefined;
  const parsed = parseJson(written, endedRecord, "ended");
  return parsed.ok ? parsed.value : undefined;
}

/** Writes down what was ended, together with what another start or guard ended of the same attempt. */
function recordEnded(
  dir: string,
  { mark, workId, attempt }: AttemptRecord,
  by: "guard" | "next-start",
  what: Ended,
): void {
  const file = join(dir, "ended", `${mark}.json`);
  const record: Read<typeof endedRecord> = {
    schema: ENDED_SCHEMA,
    ...{ mark, workId, attempt, by },
    endedAtMs: now(),
    ...what,
  };
  if (!writeWhole(file, record, false) && !foundNothing(what)) {
    const earlier = earlierIn(file);
    const merged =
      earlier === undefined
        ? record
        : {
            ...record,
            by: foundNothing(earlier) ? by : earlier.by,
            pids: [...new Set([...earlier.pids, ...what.pids])],
            directory: what.directory ?? earlier.directory,
          };
    writeWhole(file, merged, true);
  }
  prune(join(dir, "ended"));
}

/**
 * Waits for the settling lock at `lock` for the attempt in `record`, or
 * reclaims it when its owner is gone; returns the refusal that stops the
 * wait within `until`, or undefined once `owner` holds the lock.
 */
async function takeSettlingLock(
  lock: string,
  owner: string,
  record: AttemptRecord,
  until: number,
): Promise<Refusal | undefined> {
  const name = `attempt ${record.attempt} of ${record.workId}`;
  for (;;) {
    try {
      linkSync(owner, lock);
      return undefined;
    } catch (error) {
      if (errorName(error) !== "EEXIST") throw error;
      const refusal = await heldSettlingLock(lock, name, until);
      if (refusal !== "wait") return refusal;
    }
  }
}

/**
 * Makes a pass over a settling lock another process holds: reclaims a gone
 * owner's lock, or waits one tick for a live owner. Returns `"wait"` when
 * the caller should try the lock again, else the refusal to wait.
 */
async function heldSettlingLock(
  lock: string,
  name: string,
  until: number,
): Promise<Refusal | "wait"> {
  let written: string;
  try {
    written = readFileSync(lock, "utf8");
  } catch (error) {
    // The owner could have finished since link reported EEXIST.
    if (errorName(error) === "ENOENT") return "wait";
    return refuse(
      "dependency-unavailable",
      `${name} has an unreadable settling lock`,
    );
  }
  const held = parseJson(written, processIdentity, "settling lock");
  if (!held.ok)
    return refuse(
      "dependency-unavailable",
      `${name} has an unreadable settling lock`,
    );
  const standing = standingOf(held.value);
  if (standing === "hidden")
    return refuse(
      "dependency-unavailable",
      `${name} has a settling lock in another pid namespace`,
    );
  if (standing === "gone") {
    if (now() >= until)
      return refuse(
        "dependency-unavailable",
        `${name} has a reclaiming process that did not finish`,
      );
    try {
      reclaimGoneLock(lock);
    } catch (error) {
      return refuse(
        "dependency-unavailable",
        `${name} could not reclaim its settling lock (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    return "wait";
  }
  if (now() >= until)
    return refuse(
      "dependency-unavailable",
      `${name} is being settled by another process`,
    );
  await new Promise((resolve) => setTimeout(resolve, 10));
  return "wait";
}

/** The processes to end, with the attempt's recorded agent group added while it survives. */
function endingAgentGroup(
  record: AttemptRecord,
  dying: readonly number[],
): { readonly dying: readonly number[]; readonly refusal?: Refusal } {
  const leader = record.agent;
  if (leader === undefined || !groupSurvives(leader)) return { dying };
  // A guard may have already ended the leader while a child in its group
  // survives. The record owns that group until its settlement removes it.
  // SIGKILL only starts the group's teardown. Keep every member in the
  // witness set so clearSettled cannot remove the attempt while an unmarked
  // child is still alive.
  const ended = [...new Set([...dying, ...groupMembers(leader.pid)])];
  try {
    process.kill(-leader.pid, "SIGKILL");
  } catch (error) {
    if (errorName(error) !== "ESRCH")
      return {
        dying: ended,
        refusal: refuse(
          "dependency-unavailable",
          `the process group of attempt ${record.attempt} of ${record.workId} could not be ended (${errorName(error)})`,
        ),
      };
  }
  return { dying: ended };
}

/** Removes the settled attempt's directory and writes down what was ended. */
function clearSettled(
  file: string,
  record: AttemptRecord,
  by: "guard" | "next-start",
  pids: readonly number[],
  until: number,
): Outcome<Settled> {
  const removed = removeDirectory(record, until);
  const what = { pids, directory: removed.ok ? removed.value : null };
  try {
    recordEnded(dirname(file), record, by, what);
    if (!removed.ok) return ok({ ...what, stays: removed.reason });
    rmSync(file, { force: true });
  } catch (error) {
    const stays = removed.ok ? "" : `; ${removed.reason}`;
    return refuse(
      "dependency-unavailable",
      `the processes attempt ${record.attempt} of ${record.workId} left were ended but not recorded below ${dirname(file)} (${errorName(error)})${stays}`,
    );
  }
  return ok(what);
}

/** Ends what the attempt in `file` left while its settling lock is held. */
async function settleLocked(
  file: string,
  record: AttemptRecord,
  by: "guard" | "next-start",
  until: number,
  dying: readonly number[],
): Promise<Outcome<Settled>> {
  const current = readAttempt(file);
  if (!current.ok) return current;
  if (current.value === undefined) return ok({ pids: [], directory: null });
  record = current.value;
  const { workId, attempt, mark } = record;
  const ending = endingAgentGroup(record, dying);
  const { ended, left } = await endMarked(markOf(mark), until, ending.dying);
  if (ending.refusal !== undefined) return ending.refusal;
  if (left.length > 0)
    return refuse(
      "dependency-unavailable",
      `process ${left.slice(0, NAMED_PIDS).join(", ")} left by attempt ${attempt} of ${workId} could not be ended`,
    );
  return clearSettled(file, record, by, ended, until);
}

/**
 * Ends what the attempt in `file` left, until `until`; `dying` are processes
 * the caller ended already. Refuses while a process is left. A directory that
 * cannot be removed harms no later attempt, so it is only reported.
 */
export async function settleAttempt(
  file: string,
  record: AttemptRecord,
  by: "guard" | "next-start",
  until: number,
  dying: readonly number[] = [],
): Promise<Outcome<Settled>> {
  const lock = `${file}.settling`;
  const owner = `${lock}.${process.pid}-${now()}-${Math.random().toString(36).slice(2)}`;
  let ownsLock = false;
  try {
    if (!writeWhole(owner, thisProcess(), false))
      return refuse(
        "dependency-unavailable",
        `could not create a settling owner for ${file}`,
      );
    const refusal = await takeSettlingLock(lock, owner, record, until);
    if (refusal !== undefined) return refusal;
    ownsLock = true;
    return await settleLocked(file, record, by, until, dying);
  } finally {
    if (ownsLock) rmSync(lock, { force: true });
    rmSync(owner, { force: true });
  }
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
  if (record === undefined) return undefined;
  const standing = standingOf(record.harness);
  const name = `attempt ${record.attempt} of ${record.workId}`;
  if (standing === "hidden")
    return refuse(
      "dependency-unavailable",
      `${name} cannot be verified because its harness was started in another pid namespace`,
    );
  if (standing !== "gone") return undefined;
  const settled = await settleAttempt(file, record, "next-start", until);
  if (!settled.ok) return settled;
  const { pids, stays } = settled.value;
  const { length } = pids;
  say(
    `ended ${length} ${length === 1 ? "process" : "processes"} left by ${name}`,
  );
  if (stays !== undefined) say(stays);
  return undefined;
}

/** The records in `dir`, which must be a directory new attempts can be recorded in. */
function recordsIn(dir: string): Outcome<string[]> {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    accessSync(dir, constants.W_OK | constants.X_OK);
    return ok(
      readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => join(dir, name)),
    );
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `attempts cannot be recorded and looked up in ${dir} (${errorName(error)})`,
    );
  }
}

/**
 * Ends what earlier attempts left, and returns why new work may not start:
 * something could not be ended, or no attempt can be recorded. What else
 * stands in the way is said. Managed work starts on Linux alone, so elsewhere
 * there is nothing to end.
 */
export async function settleLeftovers(
  dir: string,
  say: (line: string) => void,
  limitMs: number = SETTLE_MS,
): Promise<Refusal | undefined> {
  if (process.platform !== "linux") return undefined;
  const until = now() + limitMs;
  const files = recordsIn(dir);
  if (!files.ok) return files;
  const settled = await Promise.all(
    files.value.map((file) => settleLeftover(file, until, say)),
  );
  const [first, ...others] = settled.filter((one) => one !== undefined);
  for (const { reason } of others) say(reason);
  return first;
}
