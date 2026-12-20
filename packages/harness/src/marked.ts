// Scope: ending processes that left the agent's process group. Everything an
// attempt starts inherits a mark of its own in its environment, and on Linux
// `/proc` shows the environment each process was started with, so whatever
// carries the mark is found and killed, whichever group or session it moved
// to. A process started with an emptied environment is not found, and on
// other systems nothing is: there the group is all that is ended.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { ifThere, isOver } from "./proc.ts";
import { now, pause } from "./time.ts";

/** The variable that carries the mark; internal to the harness. */
const NAME = "JIG_WORKER_ATTEMPT";
export type Mark = Readonly<Record<typeof NAME, string>>;

export const newMark = (): Mark => ({ [NAME]: randomUUID() });

/** The mark's own part, which names an attempt's files. */
export const markId = (mark: Mark): string => mark[NAME];
export const markOf = (id: string): Mark => ({ [NAME]: id });
/** What a mark's own part looks like. */
export const MARK_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** How long to wait before looking again. */
const AGAIN_MS = 10;
/** How often to look when nothing can be waited for: at the harness's own end. */
const LOOKS = 20;

/** The processes that carry `mark`, this one excepted. */
export function carriers(mark: Mark): number[] {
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

/** Kills carriers without waiting, for a process that is ending itself. */
export function killMarked(mark: Mark): void {
  try {
    for (let look = 0; look < LOOKS && killCarriers(mark).length > 0; look++);
  } catch {
    // At process exit the caller cannot report a confirmed cleanup.
  }
}

/** Which processes were ended, and which of them are not over yet. */
export interface Cleared {
  readonly ended: readonly number[];
  readonly left: readonly number[];
}

/**
 * Kills carriers until none is left, until `until`: one may start another
 * while it is looked for. A killed process loses its environment before it is
 * over, so each one is also waited for, and so are the processes in `dying`,
 * which the caller ended. One that may not be signalled is left, not ended.
 */
export async function endMarked(
  mark: Mark,
  until: number,
  dying: readonly number[] = [],
): Promise<Cleared> {
  let found = killCarriers(mark);
  const seen = new Set([...dying, ...found]);
  const left = (): number[] =>
    [...seen].filter((pid) => found.includes(pid) || !isOver(pid));
  while (left().length > 0 && now() < until) {
    await pause(Math.min(AGAIN_MS, Math.max(0, until - now())));
    found = killCarriers(mark);
    for (const pid of found) seen.add(pid);
  }
  const remaining = left();
  return {
    ended: [...seen].filter((pid) => !remaining.includes(pid)),
    left: remaining,
  };
}
