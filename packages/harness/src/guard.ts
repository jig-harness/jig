// Scope: what stands by an attempt in case its harness is killed. The harness
// records the attempt and starts a guard, a process of its own whose standard
// input is a pipe that only the harness holds. However the harness ends, the
// system closes that pipe; the guard then ends what the attempt left, unless
// the harness had settled it and removed the record.
import childProcess from "node:child_process";
import { rmSync } from "node:fs";
import type { Agent } from "./agent.ts";
import {
  type AttemptClientInfo,
  attemptFile,
  type AttemptRecord,
  idOfFile,
  recordAgent,
  readAttempt,
  recordAttempt,
  removeDirectory,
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
import { groupExists, standingOf, startOf } from "./proc.ts";
import {
  errorName,
  EXIT,
  exitCodeOf,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { selfCommand } from "./self.ts";
import { GONE } from "./stdout.ts";
import { now, pause } from "./time.ts";

/** The internal command a guard runs as. */
export const GUARD_COMMAND = "guard-attempt";

/** How often a guard whose channel failed looks whether the harness is gone. */
const LOOK_MS = 100;

/** Reads the channel until the harness is gone, and returns what it was told. */
async function toldUntilAlone(
  read: Outcome<AttemptRecord | undefined>,
): Promise<string> {
  let told = "";
  try {
    for await (const chunk of process.stdin) told += chunk;
  } catch (error) {
    // Only the channel's end says that the harness is gone; a failure does not.
    console.error(`the channel failed (${errorName(error)})`);
    const harness = read.ok ? read.value?.harness : undefined;
    while (harness !== undefined && standingOf(harness) === "running")
      await pause(LOOK_MS);
  }
  return told;
}

/**
 * The agent's group leader while its recorded process identity still proves it.
 * A reused number must never select another group, even if another group now
 * happens to use the same numeric process-group id.
 */
function agentIn(told: string): number | undefined {
  const [, pid, start] =
    /^(\d+) (\d+)$/.exec(told.trimEnd().split("\n").at(-1) ?? "") ?? [];
  if (pid === undefined || Number(pid) <= 1) return undefined;
  const since = startOf(Number(pid));
  if (since !== undefined)
    return since === Number(start) ? Number(pid) : undefined;
  return groupExists(Number(pid)) ? Number(pid) : undefined;
}

/**
 * Kills the agent's group at once and returns what is being ended: the agent
 * and every process with the mark. They are listed first, since a killed
 * process no longer shows its mark, and the agent may have died with the
 * harness already.
 */
function killGroup(
  mark: Mark,
  agent: number | undefined,
): { readonly dying: readonly number[]; readonly refusal?: Refusal } {
  const dying = [
    ...new Set([...(agent === undefined ? [] : [agent]), ...carriers(mark)]),
  ];
  if (agent === undefined) return { dying };
  try {
    process.kill(-agent, "SIGKILL");
    return { dying };
  } catch (error) {
    if (errorName(error) === "ESRCH") return { dying };
    return {
      dying,
      refusal: refuse(
        "dependency-unavailable",
        `the attempt's process group could not be ended (${errorName(error)})`,
      ),
    };
  }
}

/** Settles the attempt in `file`, and returns what stayed; its processes are ended even when the record cannot be read. */
async function standIn(
  file: string,
  mark: Mark,
  read: Outcome<AttemptRecord>,
  agent: number | undefined,
): Promise<Refusal | undefined> {
  const { dying, refusal: groupRefusal } = killGroup(mark, agent);
  const until = now() + SETTLE_MS;
  if (!read.ok) {
    await endMarked(mark, until, dying);
    return read;
  }
  const settled = await settleAttempt(file, read.value, "guard", until, dying);
  if (!settled.ok) return settled;
  if (settled.value.stays !== undefined) console.error(settled.value.stays);
  return groupRefusal;
}

/** `jig guard-attempt <record>`: waits for the harness to be gone, then settles the attempt. */
export async function guardAttempt(args: readonly string[]): Promise<number> {
  const [file = ""] = args;
  const id = idOfFile(file);
  if (id === undefined) return EXIT.malformed;
  const agent = agentIn(await toldUntilAlone(readAttempt(file)));
  const read = readAttempt(file);
  const known = read.ok ? read.value && ok(read.value) : read;
  // The harness settled the attempt itself.
  if (known === undefined) return EXIT.done;
  const refusal = await standIn(file, markOf(id), known, agent);
  if (refusal === undefined) return EXIT.done;
  console.error(refusal.reason);
  return exitCodeOf(refusal.code);
}

/** The end of what a guard wrote that is kept. */
const KEPT_CHARS = 2_000;

interface Guard {
  /** Tells the guard which process group the agent will lead. */
  readonly tell: (pid: number, startTicks: number) => Promise<boolean>;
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
    guard.on("error", (error) =>
      say(`the attempt's guard failed (${errorName(error)})`),
    );
    if (guard.pid === undefined)
      return failed("no process; standard error says why");
    // A guard that is gone closes the pipe, which its own end reports.
    guard.stdin.on("error", (error) => {
      if (!GONE.includes(errorName(error)))
        say(`the channel to the attempt's guard failed (${errorName(error)})`);
    });
    let isReleased = false;
    let wrote = "";
    guard.stderr.on("data", (chunk: Buffer) => {
      wrote = `${wrote}${chunk}`.slice(-KEPT_CHARS);
    });
    guard.once("close", (code, signal) => {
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
      tell: async (pid, startTicks) => {
        try {
          return await new Promise<boolean>((resolve) =>
            guard.stdin.write(`${pid} ${startTicks}\n`, (error) =>
              resolve(error == null),
            ),
          );
        } catch (error) {
          void error;
          return false;
        }
      },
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
  /** Where the attempt's temporary files go; whoever needs it makes it. */
  readonly directory: string;
  /** Tells the guard which process group the agent will lead. */
  readonly registered: (pid: number) => Promise<boolean>;
  /** Retains the agent's cleanup result before its traces can be removed. */
  readonly started: (agent: Agent) => void;
  /**
   * Removes the temporary directory and the record, then lets the guard go.
   * While something of the agent may be left, both stay, and the guard tries
   * again once the harness is gone.
   */
  readonly end: () => void;
}

/** Removes the attempt's temporary directory and then its record; false when one of them stays. */
function removeTraces(
  file: string,
  record: Pick<AttemptRecord, "mark" | "directory">,
  say: (line: string) => void,
): boolean {
  const removed = removeDirectory(record, now() + SETTLE_MS);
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
  say: (line: string) => void,
  client?: AttemptClientInfo,
): Outcome<GuardedAttempt> {
  if (process.platform !== "linux")
    return refuse(
      "dependency-unavailable",
      "managed work starts on Linux alone, where what an agent leaves can be found and ended",
    );
  const mark = newMark();
  const id = markId(mark);
  const file = attemptFile(dir, id);
  const recorded = recordAttempt(file, mark, order, client);
  if (!recorded.ok) return recorded;
  const { directory } = recorded.value;
  const guard = startGuard(file, say);
  if (!guard.ok) {
    rmSync(file, { force: true });
    return guard;
  }
  const { tell, release } = guard.value;
  let agent: Agent | undefined;
  return ok({
    mark,
    directory,
    registered: async (pid) => {
      if (!recordAgent(file, recorded.value, pid)) return false;
      const start = startOf(pid);
      return start !== undefined && (await tell(pid, start));
    },
    started: (it) => {
      agent = it;
    },
    end: () => {
      if (agent?.isCleared() === false) return;
      if (removeTraces(file, { mark: id, directory }, say)) release();
    },
  });
}
