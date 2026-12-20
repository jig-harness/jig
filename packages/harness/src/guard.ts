// Scope: what stands by an attempt in case its harness is killed. The harness
// records the attempt and starts a guard, a process of its own whose standard
// input is a pipe that only the harness holds. However the harness ends, the
// system closes that pipe; the guard then ends what the attempt left, unless
// the harness had settled it and removed the record.
import childProcess from "node:child_process";
import { rmSync } from "node:fs";
import type { Agent } from "./agent.ts";
import {
  attemptFile,
  type AttemptRecord,
  idOfFile,
  readAttempt,
  recordAttempt,
  removeSettingsDir,
  settingsDirOf,
} from "./attempts.ts";
import { SETTLE_MS, settleAttempt } from "./leftovers.ts";
import {
  carriers,
  endMarked,
  type Mark,
  markId,
  markOf,
  newMark,
} from "./marked.ts";
import { ifThere } from "./proc.ts";
import {
  errorName,
  EXIT,
  exitCodeOf,
  ok,
  type Outcome,
  refuse,
} from "./refusal.ts";
import { selfCommand } from "./self.ts";
import { now } from "./time.ts";

/** The internal command a guard runs as. */
export const GUARD_COMMAND = "guard-attempt";

/** Reads the channel until the harness is gone, and returns what it was told. */
async function toldUntilAlone(): Promise<string> {
  let told = "";
  try {
    for await (const chunk of process.stdin) told += chunk;
  } catch {
    // A channel that fails is one nobody holds any more.
  }
  return told;
}

/** The agent's process, when the harness had told it. */
function agentIn(told: string): number | undefined {
  const pid = Number(/^(\d+)\n/.exec(told)?.[1]);
  return pid > 1 ? pid : undefined;
}

/**
 * Kills the agent's group at once and returns what is being ended: the agent
 * and every process with the mark. They are listed first, since a killed
 * process no longer shows its mark, and the agent may have died with the
 * harness already.
 */
function killGroup(mark: Mark, agent: number | undefined): readonly number[] {
  try {
    return [
      ...new Set([...(agent === undefined ? [] : [agent]), ...carriers(mark)]),
    ];
  } finally {
    if (agent !== undefined) ifThere(() => process.kill(-agent, "SIGKILL"));
  }
}

/** Settles the attempt in `file`; its processes are ended even when the record cannot be read. */
async function standIn(
  file: string,
  mark: Mark,
  read: Outcome<AttemptRecord>,
  agent: number | undefined,
): Promise<number> {
  const dying = killGroup(mark, agent);
  const until = now() + SETTLE_MS;
  if (!read.ok) {
    await endMarked(mark, until, dying);
    return EXIT.refused;
  }
  const settled = await settleAttempt(file, read.value, "guard", until, dying);
  return settled.ok ? EXIT.done : exitCodeOf(settled.code);
}

/** `jig guard-attempt <record>`: waits for the harness to be gone, then settles the attempt. */
export async function guardAttempt(args: readonly string[]): Promise<number> {
  const [file = ""] = args;
  const id = idOfFile(file);
  if (id === undefined) return EXIT.malformed;
  const agent = agentIn(await toldUntilAlone());
  const read = readAttempt(file);
  if (!read.ok) return standIn(file, markOf(id), read, agent);
  // The harness settled the attempt itself.
  if (read.value === undefined) return EXIT.done;
  return standIn(file, markOf(id), ok(read.value), agent);
}

/** The end of what a guard wrote that is kept. */
const KEPT_CHARS = 2_000;

interface Guard {
  /** Tells the guard which process the agent is. */
  readonly tell: (pid: number) => void;
  /** Closes the channel: the attempt is settled and the guard may go. */
  readonly release: () => void;
}

/** Starts the guard of the attempt in `file`; one that ends while the attempt is under way is told to the person. */
function startGuard(file: string, say: (line: string) => void): Outcome<Guard> {
  const failed = (why: string) =>
    refuse(
      "dependency-unavailable",
      `the attempt's guard could not be started (${why})`,
    );
  try {
    const [program = "", ...args] = selfCommand([GUARD_COMMAND, file]);
    const guard = childProcess.spawn(program, args, {
      cwd: "/",
      // Without the mark, so that the guard is not among what it ends.
      env: {},
      shell: false,
      detached: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    // One that did not start has no process number, which is read below.
    guard.on("error", () => undefined);
    if (guard.pid === undefined) return failed("it has no process");
    // A guard that is gone closes the pipe; the next start stands in for it.
    guard.stdin.on("error", () => undefined);
    let isReleased = false;
    let wrote = "";
    guard.stderr.on("data", (chunk: Buffer) => {
      wrote = `${wrote}${chunk}`.slice(-KEPT_CHARS);
    });
    guard.once("exit", (code, signal) => {
      if (!isReleased)
        say(
          `the attempt's guard ended early (${signal ?? code}); the next start stands in for it ${wrote}`.trimEnd(),
        );
    });
    // Neither the guard nor its error output holds the harness open.
    guard.unref();
    if ("unref" in guard.stderr && typeof guard.stderr.unref === "function")
      guard.stderr.unref();
    return ok({
      tell: (pid) => guard.stdin.write(`${pid}\n`),
      release: () => {
        isReleased = true;
        guard.stdin.end();
      },
    });
  } catch (error) {
    return failed(errorName(error));
  }
}

/** An attempt that is on record and guarded. */
export interface GuardedAttempt {
  readonly mark: Mark;
  /** Where the agent's temporary settings go, when its tool has any. */
  readonly settingsDir: string | null;
  /** Tells the guard which process the agent is. */
  readonly started: (agent: Agent) => void;
  /**
   * Removes the settings directory and the record, then lets the guard go.
   * While something of the agent may be left, both stay, and the guard tries
   * again once the harness is gone.
   */
  readonly end: (agent?: Agent) => void;
}

/** Removes the attempt's settings directory and then its record; false when one of them stays. */
function removeTraces(
  file: string,
  record: Pick<AttemptRecord, "mark" | "settingsDir">,
  say: (line: string) => void,
): boolean {
  const removed = removeSettingsDir(record);
  if (!removed.ok) {
    say(removed.reason);
    return false;
  }
  try {
    rmSync(file, { force: true });
    return true;
  } catch (error) {
    say(
      `the attempt record ${file} stays (${errorName(error)}); the next start settles it`,
    );
    return false;
  }
}

/** Records the attempt and starts its guard, in one synchronous step. */
export function guardedAttempt(
  dir: string,
  order: { readonly workId: string; readonly attempt: number },
  hasSettings: boolean,
  say: (line: string) => void,
): Outcome<GuardedAttempt> {
  if (process.platform !== "linux")
    return refuse(
      "dependency-unavailable",
      "managed work starts on Linux alone, where what an agent leaves can be found and ended",
    );
  const mark = newMark();
  const id = markId(mark);
  const settingsDir = hasSettings ? settingsDirOf(mark) : null;
  const file = attemptFile(dir, id);
  const recorded = recordAttempt(file, {
    mark: id,
    workId: order.workId,
    attempt: order.attempt,
    settingsDir,
  });
  if (recorded !== undefined) return recorded;
  const guard = startGuard(file, say);
  if (!guard.ok) {
    rmSync(file, { force: true });
    return guard;
  }
  const { tell, release } = guard.value;
  return ok({
    mark,
    settingsDir,
    started: ({ pid }) => {
      if (pid !== undefined) tell(pid);
    },
    end: (agent) => {
      if (agent?.isCleared() === false) return;
      if (removeTraces(file, { mark: id, settingsDir }, say)) release();
    },
  });
}
