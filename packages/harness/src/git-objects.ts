// Scope: the git objects a work order's checkout is checked against: what
// kind each commit the order names is, and the tree its checked-out commit
// points at. Reads the worktree's own repository files, loose objects and
// pack index and files, never a process; a delta is followed to its base,
// and a missing, corrupt or unreadable object is a refusal.
import { closeSync, readSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { constants as zlib, inflateSync } from "node:zlib";
import { openRegularFile, readRegularSync } from "./bounded.ts";
import { errorName } from "./refusal.ts";
import { Malformed } from "./malformed.ts";
import { type Checkpoint, checkPoint, Stopped } from "./time.ts";

export type GitObjectType = "commit" | "tree" | "blob" | "tag";

export interface GitObject {
  readonly type: GitObjectType;
  readonly body: Buffer;
}

export type ObjectRead =
  | { readonly ok: true; readonly object: GitObject | undefined }
  | { readonly ok: false; readonly problem: string };

const okObject = (object: GitObject | undefined): ObjectRead => ({
  ok: true,
  object,
});
const failed = (problem: string): ObjectRead => ({ ok: false, problem });

/** No object a checkout check reads is larger than this. */
const MAX_OBJECT_BYTES = 64 << 20;
/** A pack index a check reads is no larger than this. */
const MAX_INDEX_BYTES = 64 << 20;
/** No pack file a check opens is larger than this. */
const MAX_PACK_BYTES = 64 * 1024 ** 3;
/** A delta chain longer than this is refused rather than followed. */
const MAX_DEPTH = 64;
/** The pack index's own magic for version 2. */
const PACK_INDEX_MAGIC = 0xff744f63;
/** A 32-bit pack offset above this names the 64-bit table. */
const LARGE_OFFSET = 0x80000000;
const TYPES: Readonly<Record<number, GitObjectType>> = {
  1: "commit",
  2: "tree",
  3: "blob",
  4: "tag",
};
const OBJECT_TYPES: readonly string[] = ["commit", "tree", "blob", "tag"];

const isType = (value: string): value is GitObjectType =>
  OBJECT_TYPES.includes(value);

const problemOf = (error: unknown): string =>
  error instanceof Error &&
  typeof (error as NodeJS.ErrnoException).code !== "string"
    ? error.message
    : errorName(error);

/** Whether a zlib overflow refused the inflate before it allocated past its bound. */
const overflowed = (error: unknown): boolean =>
  error instanceof Error &&
  (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE";

/** The SHA-1 of a git object's bytes, as git names its objects. */
function gitObjectSha(type: GitObjectType, body: Buffer): string {
  return createHash("sha1") // NOSONAR: git names objects by SHA-1 by its repository format.
    .update(`${type} ${body.length}\0`)
    .update(body)
    .digest("hex");
}

type Problem = { readonly ok: false; readonly problem: string };
const problem = (text: string): Problem => ({ ok: false, problem: text });

/** Reads up to `length` bytes at `position`, stopping at the end of the file. */
function readAt(
  fd: number,
  buffer: Buffer,
  length: number,
  position: number,
  checkpoint?: Checkpoint,
): number {
  let got = 0;
  while (got < length) {
    checkPoint(checkpoint);
    const read = readSync(fd, buffer, got, length - got, position + got);
    if (read === 0) break;
    got += read;
  }
  return got;
}

/** The zlib stream's bytes in `chunk` at `size`, or a refusal when its output overruns `size`. */
function inflatePacked(chunk: Buffer, size: number): Buffer {
  let out: Buffer | undefined;
  try {
    out = inflateSync(chunk, {
      finishFlush: zlib.Z_SYNC_FLUSH,
      maxOutputLength: Math.max(size, 1),
    });
  } catch (error) {
    if (!overflowed(error)) throw error;
  }
  if (out === undefined || out.length > size)
    throw new Malformed("the packed object is larger than its header says");
  return out;
}

/** The first `size` uncompressed bytes of the zlib stream at `start` before `end`. */
function inflateFrom(
  fd: number,
  start: number,
  end: number,
  size: number,
  checkpoint?: Checkpoint,
): Buffer {
  if (start >= end) throw new Malformed("the packed object is empty");
  let length = 4096;
  for (;;) {
    checkPoint(checkpoint);
    const at = Math.min(start + length, end);
    const chunk = Buffer.allocUnsafe(at - start);
    const got = readAt(fd, chunk, chunk.length, start, checkpoint);
    const out = inflatePacked(chunk.subarray(0, got), size);
    if (out.length === size) return out;
    if (got < chunk.length || at >= end)
      throw new Malformed("the packed object is not complete");
    length *= 2;
    if (length > MAX_OBJECT_BYTES * 2)
      throw new Malformed("the packed object is too large");
  }
}

/** An object's header and body, split at the first null byte. */
function splitObject(sha: string, inflated: Buffer): ObjectRead {
  const nullAt = inflated.indexOf(0);
  if (nullAt < 0 || nullAt > 32)
    return failed(`the object ${sha} has no readable header`);
  const header = inflated.subarray(0, nullAt).toString("latin1");
  const space = header.indexOf(" ");
  const type = space < 0 ? "" : header.slice(0, space);
  const written = space < 0 ? "" : header.slice(space + 1);
  const body = inflated.subarray(nullAt + 1);
  if (
    !isType(type) ||
    !/^[0-9]+$/.test(written) ||
    Number(written) !== body.length
  )
    return failed(`the object ${sha} has a header that does not fit its bytes`);
  if (body.length > MAX_OBJECT_BYTES)
    return failed(`the object ${sha} is larger than ${MAX_OBJECT_BYTES} bytes`);
  return okObject({ type, body });
}

/** The bytes of the pack index at `path`, or its problem. */
function readIndexFile(
  path: string,
  name: string,
  checkpoint?: Checkpoint,
): { readonly ok: true; readonly bytes: Buffer } | Problem {
  const read = readRegularSync(
    path,
    `the pack index ${name}`,
    MAX_INDEX_BYTES,
    false,
    checkpoint,
  );
  return read.ok ? { ok: true, bytes: read.bytes } : problem(read.problem);
}

interface IndexShape {
  readonly count: number;
  readonly version2: boolean;
  readonly fanoutAt: number;
}

/** A pack index's version and fanout table address, or its problem. */
function indexShape(
  bytes: Buffer,
): { readonly ok: true; readonly shape: IndexShape } | Problem {
  if (bytes.length < 8) return problem("is too short");
  const version2 = bytes.readUInt32BE(0) === PACK_INDEX_MAGIC;
  if (version2 && bytes.readUInt32BE(4) !== 2)
    return problem(`has version ${bytes.readUInt32BE(4)}`);
  const fanoutAt = version2 ? 8 : 0;
  if (bytes.length < fanoutAt + 1024) return problem("is too short");
  return {
    ok: true,
    shape: {
      count: bytes.readUInt32BE(fanoutAt + 1020),
      version2,
      fanoutAt,
    },
  };
}

/** The `[low, high)` index range the fanout table gives the first byte of `sha`. */
function fanoutRange(
  bytes: Buffer,
  shape: IndexShape,
  sha: string,
):
  | { readonly ok: true; readonly low: number; readonly high: number }
  | Problem {
  const first = Number.parseInt(sha.slice(0, 2), 16);
  const low =
    first === 0 ? 0 : bytes.readUInt32BE(shape.fanoutAt + (first - 1) * 4);
  const high = bytes.readUInt32BE(shape.fanoutAt + first * 4);
  return high > shape.count
    ? problem("outruns its count")
    : { ok: true, low, high };
}

/** Where the index entry for `at` keeps its name, as the version writes it. */
function indexNameAt(shape: IndexShape, at: number): number {
  return shape.version2 ? shape.fanoutAt + 1024 + at * 20 : 1024 + at * 24 + 4;
}

/** The entry index `sha` sits at, or `undefined`. */
function findInFanout(
  bytes: Buffer,
  shape: IndexShape,
  sha: string,
  low: number,
  high: number,
): { readonly ok: true; readonly at: number | undefined } | Problem {
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const at = indexNameAt(shape, middle);
    if (at + 20 > bytes.length) return problem("is too short");
    const seen = bytes.subarray(at, at + 20).toString("hex");
    if (seen === sha) return { ok: true, at: middle };
    if (seen < sha) low = middle + 1;
    else high = middle;
  }
  return { ok: true, at: undefined };
}

/** The pack offset of entry `index` in the index bytes, or its problem. */
function offsetOfEntry(
  bytes: Buffer,
  shape: IndexShape,
  index: number,
): { readonly ok: true; readonly offset: number } | Problem {
  if (!shape.version2) {
    const at = 1024 + index * 24;
    return at + 4 > bytes.length
      ? problem("is too short")
      : { ok: true, offset: bytes.readUInt32BE(at) };
  }
  const offsetsAt = shape.fanoutAt + 1024 + shape.count * 20 + shape.count * 4;
  const at = offsetsAt + index * 4;
  if (at + 4 > bytes.length) return problem("is too short");
  const short = bytes.readUInt32BE(at);
  if (short < LARGE_OFFSET) return { ok: true, offset: short };
  const largeAt = offsetsAt + shape.count * 4 + (short & ~LARGE_OFFSET) * 8;
  if (largeAt + 8 > bytes.length) return problem("is too short");
  return { ok: true, offset: Number(bytes.readBigUInt64BE(largeAt)) };
}

/** The offset of `sha` in the pack index bytes, or `undefined`. */
function offsetInIndex(
  bytes: Buffer,
  sha: string,
): { readonly ok: true; readonly offset: number | undefined } | Problem {
  const shaped = indexShape(bytes);
  if (!shaped.ok) return shaped;
  const range = fanoutRange(bytes, shaped.shape, sha);
  if (!range.ok) return range;
  const found = findInFanout(bytes, shaped.shape, sha, range.low, range.high);
  if (!found.ok) return found;
  if (found.at === undefined) return { ok: true, offset: undefined };
  const offset = offsetOfEntry(bytes, shaped.shape, found.at);
  return offset.ok ? { ok: true, offset: offset.offset } : offset;
}

function deltaVarint(delta: Buffer, cursor: { at: number }): number {
  let value = 0;
  let scale = 1;
  for (;;) {
    const byte = delta[cursor.at++];
    if (byte === undefined) throw new Malformed("the delta ends early");
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return value;
    scale *= 128;
    if (scale > 2 ** 49) throw new Malformed("the delta is too large");
  }
}

interface Span {
  readonly offset: number;
  readonly length: number;
}

/** The copy span a delta's copy instruction names, and its next position. */
function copySpan(
  delta: Buffer,
  cursor: { at: number },
  command: number,
): { readonly span: Span; readonly at: number } {
  const next = (): number => delta[cursor.at++] as number;
  let offset = 0;
  let length = 0;
  if ((command & 0x01) !== 0) offset += next();
  if ((command & 0x02) !== 0) offset += next() * 2 ** 8;
  if ((command & 0x04) !== 0) offset += next() * 2 ** 16;
  if ((command & 0x08) !== 0) offset += next() * 2 ** 24;
  if ((command & 0x10) !== 0) length += next();
  if ((command & 0x20) !== 0) length += next() * 2 ** 8;
  if ((command & 0x40) !== 0) length += next() * 2 ** 16;
  if (cursor.at > delta.length) throw new Malformed("the delta ends early");
  return {
    span: { offset, length: length === 0 ? 0x10000 : length },
    at: cursor.at,
  };
}

/** Copies one delta span from the base into `out`. */
function copyDelta(
  base: Buffer,
  delta: Buffer,
  cursor: { at: number },
  command: number,
  out: Buffer,
  written: number,
): number {
  const copied = copySpan(delta, cursor, command);
  cursor.at = copied.at;
  const { offset, length } = copied.span;
  if (offset + length > base.length || written + length > out.length)
    throw new Malformed("the delta copies past its bounds");
  base.copy(out, written, offset, offset + length);
  return written + length;
}

/** Inserts one delta run of literal bytes into `out`. */
function insertDelta(
  delta: Buffer,
  cursor: { at: number },
  command: number,
  out: Buffer,
  written: number,
): number {
  if (cursor.at + command > delta.length || written + command > out.length)
    throw new Malformed("the delta inserts past its bounds");
  delta.copy(out, written, cursor.at, cursor.at + command);
  cursor.at += command;
  return written + command;
}

/** Writes a delta's instructions into `out`, in order, and returns its length. */
function writeDelta(
  base: Buffer,
  delta: Buffer,
  cursor: { at: number },
  out: Buffer,
): number {
  let written = 0;
  while (cursor.at < delta.length) {
    const command = delta[cursor.at++] as number;
    if ((command & 0x80) !== 0)
      written = copyDelta(base, delta, cursor, command, out, written);
    else if (command !== 0)
      written = insertDelta(delta, cursor, command, out, written);
    else throw new Malformed("the delta has an empty instruction");
  }
  return written;
}

/** Applies a git delta to its base, as the pack stores it. */
function applyDelta(base: Buffer, delta: Buffer): Buffer {
  const cursor = { at: 0 };
  const source = deltaVarint(delta, cursor);
  const target = deltaVarint(delta, cursor);
  if (source !== base.length)
    throw new Malformed("the delta's base does not fit its source size");
  if (target > MAX_OBJECT_BYTES) throw new Malformed("the delta is too large");
  const out = Buffer.allocUnsafe(target);
  const written = writeDelta(base, delta, cursor, out);
  if (written !== target)
    throw new Malformed("the delta writes other than its target size");
  return out;
}

interface PackHead {
  readonly kind: number;
  readonly size: number;
  readonly at: number;
  readonly bytes: Buffer;
  readonly got: number;
}

/** A pack entry's kind, uncompressed size and header end, or its problem. */
function parsePackHead(
  bytes: Buffer,
  got: number,
): { readonly ok: true; readonly head: PackHead } | Problem {
  let at = 0;
  let byte = bytes[at++];
  if (byte === undefined) return problem("a pack entry has no header");
  const kind = (byte >> 4) & 7;
  let size = byte & 0x0f;
  let scale = 16;
  while ((byte & 0x80) !== 0) {
    byte = bytes[at++];
    if (byte === undefined) return problem("a pack entry has no header");
    if (scale > 2 ** 49) return problem("a pack entry is too large");
    size += (byte & 0x7f) * scale;
    scale *= 128;
  }
  if (size > MAX_OBJECT_BYTES)
    return problem("a pack entry is larger than this harness reads");
  return { ok: true, head: { kind, size, at, bytes, got } };
}

/** Reads the pack entry at `offset` in `fd` and parses its header. */
function readPackHead(
  fd: number,
  offset: number,
  end: number,
  checkpoint?: Checkpoint,
): { readonly ok: true; readonly head: PackHead } | Problem {
  if (offset < 12 || offset >= end)
    return problem("a pack offset lies outside its pack");
  const bytes = Buffer.allocUnsafe(32);
  const got = readAt(fd, bytes, Math.min(32, end - offset), offset, checkpoint);
  return parsePackHead(bytes, got);
}

/** The distance from an OFS_DELTA entry's own offset to its base, and its end. */
function offsetDelta(
  head: PackHead,
):
  | { readonly ok: true; readonly distance: number; readonly at: number }
  | Problem {
  let at = head.at;
  let byte = head.bytes[at++];
  if (byte === undefined) return problem("a pack delta has no base");
  let distance = byte & 0x7f;
  while ((byte & 0x80) !== 0) {
    byte = head.bytes[at++];
    if (byte === undefined) return problem("a pack delta has no base");
    distance = (distance + 1) * 128 + (byte & 0x7f);
  }
  return { ok: true, distance, at };
}

/** One repository's objects, read from its own files with a per-check cache. */
export class GitObjects {
  readonly #commonDir: string;
  readonly #objects = new Map<string, ObjectRead>();
  readonly #indexes = new Map<string, Buffer>();

  constructor(commonDir: string) {
    this.#commonDir = commonDir;
  }

  /** The object named `sha`, or `undefined` when the repository holds none. */
  read(sha: string, checkpoint?: Checkpoint): ObjectRead {
    const known = this.#objects.get(sha);
    if (known !== undefined) return known;
    const read = this.#read(sha, 0, checkpoint);
    if (read.ok) this.#objects.set(sha, read);
    return read;
  }

  /** The pack index file names in the repository, sorted, or the reason none can be read. */
  #indexNames(
    checkpoint?: Checkpoint,
  ): { readonly ok: true; readonly names: readonly string[] } | Problem {
    checkPoint(checkpoint);
    try {
      const names = readdirSync(join(this.#commonDir, "objects", "pack"))
        .filter((name) => name.endsWith(".idx"))
        .sort();
      return { ok: true, names };
    } catch (error) {
      if (errorName(error) === "ENOENT") return { ok: true, names: [] };
      return problem(`the pack directory cannot be read (${errorName(error)})`);
    }
  }

  /** The cached bytes of the pack index at `index`, read on first use. */
  #indexBytes(
    index: string,
    name: string,
    checkpoint?: Checkpoint,
  ): { readonly ok: true; readonly bytes: Buffer } | Problem {
    const known = this.#indexes.get(index);
    if (known !== undefined) return { ok: true, bytes: known };
    const read = readIndexFile(index, name, checkpoint);
    if (!read.ok) return read;
    this.#indexes.set(index, read.bytes);
    return read;
  }

  /** The object `sha` in the pack index `name`, or `undefined` when it is in another. */
  #inPack(
    name: string,
    sha: string,
    depth: number,
    checkpoint?: Checkpoint,
  ): ObjectRead | undefined {
    const index = join(this.#commonDir, "objects", "pack", name);
    const bytes = this.#indexBytes(index, name, checkpoint);
    if (!bytes.ok) return failed(bytes.problem);
    const found = offsetInIndex(bytes.bytes, sha);
    if (!found.ok)
      return failed(`the pack index ${name} cannot be read (${found.problem})`);
    if (found.offset === undefined) return undefined;
    return this.#packed(
      `${index.slice(0, -4)}.pack`,
      found.offset,
      depth,
      checkpoint,
    );
  }

  #read(sha: string, depth: number, checkpoint?: Checkpoint): ObjectRead {
    checkPoint(checkpoint);
    if (depth > MAX_DEPTH)
      return failed("a delta chain is longer than this harness follows");
    if (!/^[0-9a-f]{40}$/.test(sha))
      return failed(`the object name ${sha} is not a commit name`);
    const found = this.#locate(sha, depth, checkpoint);
    if (!found.ok || found.object === undefined) return found;
    const actual = gitObjectSha(found.object.type, found.object.body);
    return actual === sha
      ? found
      : failed(`the object ${sha} is corrupt (its bytes are ${actual})`);
  }

  #locate(sha: string, depth: number, checkpoint?: Checkpoint): ObjectRead {
    checkPoint(checkpoint);
    const loose = this.#loose(sha, checkpoint);
    if (loose !== undefined) return loose;
    const indexes = this.#indexNames(checkpoint);
    if (!indexes.ok) return failed(indexes.problem);
    for (const name of indexes.names) {
      const found = this.#inPack(name, sha, depth, checkpoint);
      if (found !== undefined) return found;
    }
    return okObject(undefined);
  }

  /** A loose object of `sha`, or `undefined` when the repository holds none. */
  #loose(sha: string, checkpoint?: Checkpoint): ObjectRead | undefined {
    const path = join(
      this.#commonDir,
      "objects",
      sha.slice(0, 2),
      sha.slice(2),
    );
    const read = readRegularSync(
      path,
      `the loose object ${sha}`,
      MAX_OBJECT_BYTES,
      false,
      checkpoint,
    );
    if (!read.ok)
      return read.missing === true ? undefined : failed(read.problem);
    let inflated: Buffer;
    try {
      inflated = inflateSync(read.bytes, {
        maxOutputLength: MAX_OBJECT_BYTES + 64,
      });
    } catch (error) {
      if (overflowed(error))
        return failed(
          `the object ${sha} is larger than ${MAX_OBJECT_BYTES} bytes`,
        );
      return failed(
        `the object ${sha} is not readable as a git object (${problemOf(error)})`,
      );
    }
    return splitObject(sha, inflated);
  }

  /** A delta entry's base object, its kind and bytes, or the problem. */
  #base(
    base: ObjectRead,
    delta: Buffer,
    missing: string,
    checkpoint?: Checkpoint,
  ): ObjectRead {
    checkPoint(checkpoint);
    if (!base.ok) return base;
    if (base.object === undefined) return failed(missing);
    try {
      return okObject({
        type: base.object.type,
        body: applyDelta(base.object.body, delta),
      });
    } catch (error) {
      if (error instanceof Stopped) throw error;
      return failed(`a pack delta cannot be applied (${problemOf(error)})`);
    }
  }

  /** An OFS_DELTA entry of the open pack `fd`. */
  #offsetDelta(
    fd: number,
    pack: string,
    offset: number,
    end: number,
    head: PackHead,
    depth: number,
    checkpoint?: Checkpoint,
  ): ObjectRead {
    const base = offsetDelta(head);
    if (!base.ok) return failed(base.problem);
    const delta = inflateFrom(fd, offset + base.at, end, head.size, checkpoint);
    const found = this.#packed(
      pack,
      offset - base.distance,
      depth + 1,
      checkpoint,
    );
    return this.#base(
      found,
      delta,
      "a pack delta's base is missing",
      checkpoint,
    );
  }

  /** A REF_DELTA entry of the open pack `fd`. */
  #refDelta(
    fd: number,
    offset: number,
    end: number,
    head: PackHead,
    depth: number,
    checkpoint?: Checkpoint,
  ): ObjectRead {
    if (head.at + 20 > head.got) return failed("a pack delta has no base name");
    const baseSha = head.bytes.subarray(head.at, head.at + 20).toString("hex");
    const delta = inflateFrom(
      fd,
      offset + head.at + 20,
      end,
      head.size,
      checkpoint,
    );
    const found = this.#read(baseSha, depth + 1, checkpoint);
    return this.#base(
      found,
      delta,
      `a pack delta's base ${baseSha} is missing`,
      checkpoint,
    );
  }

  /** The object at `offset` in the pack at `pack`, its delta followed to its base. */
  #packed(
    pack: string,
    offset: number,
    depth: number,
    checkpoint?: Checkpoint,
  ): ObjectRead {
    checkPoint(checkpoint);
    if (depth > MAX_DEPTH)
      return failed("a delta chain is longer than this harness follows");
    const opened = openRegularFile(pack, "the pack", MAX_PACK_BYTES, false);
    if (!opened.ok) return failed(opened.problem);
    const fd = opened.fd;
    try {
      const end = opened.stat.size;
      const parsed = readPackHead(fd, offset, end, checkpoint);
      if (!parsed.ok) return failed(parsed.problem);
      const simple = TYPES[parsed.head.kind];
      if (simple !== undefined)
        return okObject({
          type: simple,
          body: inflateFrom(
            fd,
            offset + parsed.head.at,
            end,
            parsed.head.size,
            checkpoint,
          ),
        });
      if (parsed.head.kind === 6)
        return this.#offsetDelta(
          fd,
          pack,
          offset,
          end,
          parsed.head,
          depth,
          checkpoint,
        );
      if (parsed.head.kind === 7)
        return this.#refDelta(fd, offset, end, parsed.head, depth, checkpoint);
      return failed(`a pack entry has an unknown kind ${parsed.head.kind}`);
    } catch (error) {
      if (error instanceof Stopped) throw error;
      return failed(`the pack cannot be read (${problemOf(error)})`);
    } finally {
      closeSync(fd);
    }
  }
}
