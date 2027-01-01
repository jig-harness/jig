// Scope: the room on disk for what an agent answers. It is taken before the
// agent starts, because a disk that is full by then takes no new file, while it
// still takes other bytes in a file that is there.
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { diskRefusal } from "../disk-refusal.ts";
import { removePrivate, writePrivate } from "../private-file.ts";
import { digestOf } from "./proposal.ts";

/** One of the two parts. The second answer leaves the first one whole, should
 * the process end while it writes. */
const PART_BYTES = 256 << 10;
const ROOM_BYTES = 2 * PART_BYTES;

/** The length and the digest say whether an answer is whole. */
function framed(value: object) {
  const bytes = Buffer.from(JSON.stringify(value));
  return Buffer.concat([
    Buffer.from(`${bytes.length} ${digestOf(bytes)}\n`),
    bytes,
  ]);
}

function unframed(room: Buffer): unknown {
  const end = room.indexOf("\n");
  const [length, digest] = room
    .subarray(0, Math.max(0, end))
    .toString("latin1")
    .split(" ");
  const bytes = room.subarray(end + 1, end + 1 + Number(length));
  return end > 0 && digest === digestOf(bytes)
    ? (JSON.parse(bytes.toString("utf8")) as unknown)
    : undefined;
}

function overwrite(path: string, bytes: Buffer, from: number) {
  const file = openSync(path, "r+");
  try {
    for (let done = 0; done < bytes.length; )
      done += writeSync(file, bytes, done, bytes.length - done, from + done);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

export function answerRoom(path: string) {
  const isWhole = () => existsSync(path) && statSync(path).size === ROOM_BYTES;
  const next = `${path}.next`;
  function discardUnfinished() {
    if (lstatSync(next, { throwIfNoEntry: false })) removePrivate(next);
  }
  function replace(text: string) {
    try {
      writePrivate(path, text);
    } catch (error) {
      if (diskRefusal(error))
        try {
          discardUnfinished();
        } catch {
          // Keep the write error. Ending or recovering the attempt retries cleanup.
        }
      throw error;
    }
  }

  return {
    /** Take the room. Throws when the disk has none. */
    take: () => replace(" ".repeat(ROOM_BYTES)),

    /** Write the answer, `again` with more than the first time. One that does
     * not fit needs a new file, which a full disk refuses. */
    write(value: object, again: boolean) {
      const bytes = framed(value);
      if (bytes.length <= PART_BYTES && isWhole())
        overwrite(path, bytes, again ? PART_BYTES : 0);
      else {
        const text = bytes.toString("utf8");
        // An oversized answer must not look like the two reserved parts.
        replace(
          bytes.length > PART_BYTES ? text.padEnd(ROOM_BYTES + 1, " ") : text,
        );
      }
    },

    /** The last answer that is whole. */
    read(): unknown {
      if (!existsSync(path)) return undefined;
      const room = readFileSync(path);
      const later =
        room.length === ROOM_BYTES
          ? unframed(room.subarray(PART_BYTES))
          : undefined;
      return later ?? unframed(room);
    },

    discardUnfinished,
    clear() {
      discardUnfinished();
      if (existsSync(path)) removePrivate(path);
    },
  };
}
