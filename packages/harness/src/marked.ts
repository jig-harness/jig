// Scope: ending processes that left the agent's process group. Everything an
// attempt starts inherits a mark of its own in its environment, and on Linux
// `/proc` shows the environment each process was started with, so whatever
// carries the mark is found and killed, whichever group or session it moved
// to. A process started with an emptied environment is not found, and on
// other systems nothing is: there the group is all that is ended.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { errorName } from "./refusal.ts";
import { now, pause } from "./time.ts";

/** The variable that carries the mark; internal to the harness. */
const NAME = "JIG_WORKER_ATTEMPT";
export type Mark = Readonly<Record<typeof NAME, string>>;

export const newMark = (): Mark => ({ [NAME]: randomUUID() });

/** How long to wait before looking again. */
const AGAIN_MS = 10;
/** How often to look when nothing can be waited for: at the harness's own end. */
const LOOKS = 20;

/** What an operating system call gives, or undefined when the process is gone or not this user's to see. */
function ifThere<T>(act: () => T): T | undefined {
  try {
    return act();
  } catch (error) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(errorName(error)))
      return undefined;
    throw error;
  }
}

/** The processes that carry `mark`, this one excepted. */
function carriers(mark: Mark): number[] {
  if (process.platform !== "linux") return [];
  const entry = Buffer.from(`${NAME}=${mark[NAME]}\0`);
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
    .filter((name) =>
      ifThere(() => readFileSync(`/proc/${name}/environ`))?.includes(entry),
    )
    .map(Number);
}

/** Kills every carrier there is now, and says which those were. */
function killCarriers(mark: Mark): number[] {
  const pids = carriers(mark);
  for (const pid of pids) ifThere(() => process.kill(pid, "SIGKILL"));
  return pids;
}

/** Whether a killed process is done: gone, or only waiting for its parent to notice. */
function isOver(pid: number): boolean {
  const stat = ifThere(() => readFileSync(`/proc/${pid}/stat`, "utf8"));
  // The state follows the program's name, which may itself hold a parenthesis.
  return (
    stat === undefined || /^\) [ZX]/.test(stat.slice(stat.lastIndexOf(")")))
  );
}

/** Kills carriers without waiting, for a process that is ending itself. */
export function killMarked(mark: Mark): void {
  try {
    for (let look = 0; look < LOOKS && killCarriers(mark).length > 0; look++);
  } catch {
    // At process exit the caller cannot report a confirmed cleanup.
  }
}

/**
 * Kills carriers until none is left, until `until`: one may start another
 * while it is looked for. A killed process loses its environment before it is
 * over, so each one is also waited for.
 */
export async function endMarked(mark: Mark, until: number): Promise<boolean> {
  let found = killCarriers(mark);
  let dying = found;
  while ((found.length > 0 || dying.length > 0) && now() < until) {
    await pause(Math.min(AGAIN_MS, Math.max(0, until - now())));
    found = killCarriers(mark);
    dying = [...new Set([...dying, ...found])].filter((pid) => !isOver(pid));
  }
  return found.length === 0 && dying.length === 0;
}
