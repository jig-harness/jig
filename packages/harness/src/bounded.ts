// Scope: reading the files a verification trusts from the machine: the
// checkout's metadata and objects, and an agent's program and plugin. Each is
// opened without blocking and without following a link (unless the caller
// follows one), must be a regular file within the caller's size bound, and is
// read in chunks that check the caller's checkpoint and yield to pending
// input between them.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import { errorName } from "./refusal.ts";
import { type Checkpoint, checkPoint, Stopped, yieldInput } from "./time.ts";

const CHUNK = 64 * 1024;

const NONBLOCK = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const DIRECT = NONBLOCK | (constants.O_NOFOLLOW ?? 0);

export interface ReadProblem {
  readonly ok: false;
  readonly problem: string;
  /** The file was not there, so an optional one may be left out. */
  readonly missing?: boolean;
}

export type FileRead =
  | { readonly ok: true; readonly bytes: Buffer; readonly stat: Stats }
  | ReadProblem;

export interface OpenFile {
  readonly ok: true;
  readonly fd: number;
  readonly stat: Stats;
}

/** Opens a regular file without waiting on a pipe, within `most` bytes. */
export function openRegularFile(
  path: string,
  what: string,
  most: number | undefined,
  follow: boolean,
): OpenFile | ReadProblem {
  let fd: number;
  try {
    fd = openSync(path, follow ? NONBLOCK : DIRECT);
  } catch (error) {
    const problem = errorName(error);
    return {
      ok: false,
      problem: `cannot read ${what} (${problem})`,
      ...(problem === "ENOENT" || problem === "ENOTDIR"
        ? { missing: true }
        : {}),
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      closeSync(fd);
      return {
        ok: false,
        problem: `cannot read ${what} (it is not a regular file)`,
      };
    }
    if (most !== undefined && stat.size > most) {
      closeSync(fd);
      return {
        ok: false,
        problem: `cannot read ${what} (it is larger than ${most} bytes)`,
      };
    }
    return { ok: true, fd, stat };
  } catch (error) {
    closeSync(fd);
    return {
      ok: false,
      problem: `cannot read ${what} (${errorName(error)})`,
    };
  }
}

/** Reads all of an opened file, pausing after each chunk for its caller. */
function* readOpenFile(
  { fd, stat }: OpenFile,
  what: string,
  most: number | undefined,
  checkpoint?: Checkpoint,
): Generator<void, FileRead, void> {
  const refused = (why: string): ReadProblem => ({
    ok: false,
    problem: `cannot read ${what} (${why})`,
  });
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      checkPoint(checkpoint);
      const chunk = Buffer.allocUnsafe(CHUNK);
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      total += count;
      if (most !== undefined && total > most)
        return refused(`it is larger than ${most} bytes`);
      chunks.push(chunk.subarray(0, count));
      yield;
    }
    return total === stat.size
      ? { ok: true, bytes: Buffer.concat(chunks, total), stat }
      : refused("it changed while read");
  } catch (error) {
    if (error instanceof Stopped) throw error;
    return refused(errorName(error));
  } finally {
    closeSync(fd);
  }
}

/** Reads a regular file without yielding the event loop. */
export function readRegularSync(
  path: string,
  what: string,
  most: number | undefined,
  follow = false,
  checkpoint?: Checkpoint,
): FileRead {
  checkPoint(checkpoint);
  const opened = openRegularFile(path, what, most, follow);
  if (!opened.ok) return opened;
  const reading = readOpenFile(opened, what, most, checkpoint);
  for (;;) {
    const step = reading.next();
    if (step.done === true) return step.value;
  }
}

/** Reads a regular file, letting pending input run every few chunks. */
export async function readRegular(
  path: string,
  what: string,
  most: number | undefined,
  follow = false,
  checkpoint?: Checkpoint,
): Promise<FileRead> {
  checkPoint(checkpoint);
  const opened = openRegularFile(path, what, most, follow);
  if (!opened.ok) return opened;
  const reading = readOpenFile(opened, what, most, checkpoint);
  for (let reads = 1; ; reads += 1) {
    const step = reading.next();
    if (step.done === true) return step.value;
    if (reads % 16 === 0) await yieldInput();
  }
}
