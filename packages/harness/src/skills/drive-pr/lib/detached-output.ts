/**
 * The bound on a detached launch's console file. The drive and every pass
 * write to it through inherited descriptors, so it cannot be renamed away
 * from them: it is cut in place, which their append mode follows. The drive
 * that owns the file checks it for as long as it runs. A cut keeps the start
 * (where a launch says why it could not go on) and the latest output.
 */
import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  truncateSync,
} from "node:fs";
import { errnoCode, swallow } from "../../../../../../plugin/shared/errors.ts";

const KIB = 1024;
export const OUTPUT_MAX_BYTES = 10 * KIB * KIB;
/** What a new launch keeps of earlier ones: less than `HEAD_BYTES`, so a cut keeps the new launch's start. */
const HISTORY_BYTES = 256 * KIB;
const HEAD_BYTES = 512 * KIB;
const TAIL_BYTES = 4 * KIB * KIB;
const CHECK_MS = 5_000;

/** Names the console file to the drive that owns it; dropped before it starts any child. */
export const OUTPUT_VARIABLE = "DRIVE_PR_ARM_OUTPUT";

/** Up to `length` bytes of `path` from byte `from`, and its size; `from` counts back from the end when negative. */
function readRange(
  path: string,
  from: number,
  length: number,
): { bytes: Buffer; size: number } {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const start = from < 0 ? Math.max(0, size + from) : from;
    const bytes = Buffer.alloc(Math.max(0, Math.min(length, size - start)));
    const read = readSync(fd, bytes, 0, bytes.length, start);
    return { bytes: bytes.subarray(0, read), size };
  } finally {
    closeSync(fd);
  }
}

/** Cut `path` to its first `head` and last `tail` bytes once it is past `max`. */
export function cutOutput(
  path: string,
  max: number,
  head: number,
  tail: number,
): void {
  try {
    const start = readRange(path, 0, head);
    if (start.size <= max) return;
    const end = readRange(path, -tail, tail);
    const dropped = end.size - start.bytes.length - end.bytes.length;
    truncateSync(path, 0);
    appendFileSync(
      path,
      Buffer.concat([
        start.bytes,
        Buffer.from(`\n[${dropped} bytes of output left out]\n`),
        end.bytes,
      ]),
    );
  } catch (error) {
    if (errnoCode(error) !== "ENOENT")
      swallow(error, "a detached launch's output could not be cut");
  }
}

/** Keep the recent end of earlier launches' output before a new one appends. */
export const cutHistory = (path: string): void =>
  cutOutput(path, HISTORY_BYTES, 0, HISTORY_BYTES);

/** In a detached drive, keep its console file bounded while it runs; elsewhere do nothing. */
export function boundOwnOutput(): void {
  const path = process.env[OUTPUT_VARIABLE] ?? "";
  delete process.env[OUTPUT_VARIABLE];
  if (path === "") return;
  setInterval(
    () => cutOutput(path, OUTPUT_MAX_BYTES, HEAD_BYTES, TAIL_BYTES),
    CHECK_MS,
  ).unref();
}

/** The last lines a launch wrote to `path` after byte `from`. */
export function outputTail(path: string, from: number, lines = 20): string[] {
  try {
    const { size } = readRange(path, 0, 0);
    const start = Math.max(from, size - 16 * KIB);
    const text = readRange(path, start, 16 * KIB).bytes.toString("utf8");
    return text.trimEnd().split("\n").slice(-lines);
  } catch (error) {
    swallow(error, "a detached launch's output could not be read");
    return [];
  }
}
