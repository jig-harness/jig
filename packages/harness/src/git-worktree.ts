// Scope: whether a prepared worktree is exactly the order's checked-out
// commit: its index and working tree match the commit's tree, with nothing
// staged, changed, missing or untracked. Reads the worktree's git files and
// the files on disk, never a process, and refuses anything it cannot read.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import type { GitObjects } from "./git-objects.ts";
import { errorName } from "./refusal.ts";
import { type Checkpoint, checkPoint, Stopped, yieldInput } from "./time.ts";

interface TreeEntry {
  readonly mode: number;
  readonly sha: string;
}

interface IndexEntry extends TreeEntry {
  readonly path: string;
}

type Problem = { readonly ok: false; readonly problem: string };
type TreeRead =
  | { readonly ok: true; readonly files: ReadonlyMap<string, TreeEntry> }
  | Problem;
type IndexRead =
  | { readonly ok: true; readonly entries: readonly IndexEntry[] }
  | Problem;

const problem = (text: string): Problem => ({ ok: false, problem: text });

const MAX_INDEX_BYTES = 64 << 20;
const MAX_TREE_DEPTH = 64;
const GITLINK = 0o160000;
const SYMLINK = 0o120000;
const DIRECTORY = 0o40000;
const FILE_MODES = new Set([0o100644, 0o100755]);

/** A varint as the index version 4's prefix length writes it. */
function varint(bytes: Buffer, cursor: { at: number }): number {
  let value = 0;
  let scale = 1;
  for (;;) {
    const byte = bytes[cursor.at++];
    if (byte === undefined) throw new Error("the index ends early");
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return value;
    scale *= 128;
    if (scale > 2 ** 49) throw new Error("the index entry is too large");
  }
}

/** The index file's bytes, or its problem. */
function readIndexBytes(
  path: string,
): { readonly ok: true; readonly bytes: Buffer } | Problem {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile())
      return problem("has an index that is not a regular file");
    if (stat.size > MAX_INDEX_BYTES)
      return problem("has an index larger than this harness reads");
    return { ok: true, bytes: readFileSync(path) };
  } catch (error) {
    return problem(`has no readable index (${errorName(error)})`);
  }
}

/** The index's version and entry count, or its problem. */
function indexHeader(
  bytes: Buffer,
):
  | { readonly ok: true; readonly version: number; readonly count: number }
  | Problem {
  if (bytes.length < 12 || bytes.toString("latin1", 0, 4) !== "DIRC")
    return problem("has no readable index");
  const version = bytes.readUInt32BE(4);
  if (version < 2 || version > 4)
    return problem(
      `has an index version ${version} this harness does not read`,
    );
  return { ok: true, version, count: bytes.readUInt32BE(8) };
}

interface PathRead {
  readonly ok: true;
  readonly path: string;
  readonly next: number;
}

interface IndexPlace {
  readonly bytes: Buffer;
  readonly version: number;
  readonly start: number;
}

/** The path of a version 4 entry, prefix-compressed from `previous`. */
function indexPathV4(
  bytes: Buffer,
  at: number,
  previous: string,
): PathRead | Problem {
  const cursor = { at };
  let strip: number;
  try {
    strip = varint(bytes, cursor);
  } catch {
    return problem("has a truncated index");
  }
  const nulAt = bytes.indexOf(0, cursor.at);
  if (nulAt < 0 || strip > previous.length)
    return problem("has a truncated index");
  const suffix = bytes.toString("utf8", cursor.at, nulAt);
  return {
    ok: true,
    path: `${previous.slice(0, previous.length - strip)}${suffix}`,
    next: nulAt + 1,
  };
}

/** One entry's path and the position after its padding. */
function indexPath(
  place: IndexPlace,
  at: number,
  flags: number,
  previous: string,
): PathRead | Problem {
  if (place.version === 4) return indexPathV4(place.bytes, at, previous);
  const nameLength = flags & 0x0fff;
  if (nameLength === 0x0fff) {
    const nulAt = place.bytes.indexOf(0, at);
    if (nulAt < 0) return problem("has a truncated index");
    return {
      ok: true,
      path: place.bytes.toString("utf8", at, nulAt),
      next: place.start + ((nulAt - place.start + 8) & ~7),
    };
  }
  if (at + nameLength > place.bytes.length)
    return problem("has a truncated index");
  const raw = at - place.start + nameLength;
  return {
    ok: true,
    path: place.bytes.toString("utf8", at, at + nameLength),
    next: place.start + ((raw + 8) & ~7),
  };
}

/** One entry of the index at `start`, and the position after it. */
function indexEntry(
  bytes: Buffer,
  version: number,
  start: number,
  previous: string,
):
  | { readonly ok: true; readonly entry: IndexEntry; readonly next: number }
  | Problem {
  if (start + 62 > bytes.length) return problem("has a truncated index");
  const mode = bytes.readUInt32BE(start + 24);
  const sha = bytes.subarray(start + 40, start + 60).toString("hex");
  const flags = bytes.readUInt16BE(start + 60);
  if (((flags >> 12) & 3) !== 0)
    return problem("has unmerged entries in its index");
  let at = start + 62;
  if ((flags & 0x4000) !== 0) at += 2;
  if (at > bytes.length) return problem("has a truncated index");
  const read = indexPath({ bytes, version, start }, at, flags, previous);
  if (!read.ok) return read;
  return {
    ok: true,
    entry: { path: read.path, mode, sha },
    next: read.next,
  };
}

/** The file modes and paths in the index at `path`. */
function readIndex(path: string): IndexRead {
  const read = readIndexBytes(path);
  if (!read.ok) return read;
  const header = indexHeader(read.bytes);
  if (!header.ok) return header;
  const entries: IndexEntry[] = [];
  let at = 12;
  let previous = "";
  for (let index = 0; index < header.count; index += 1) {
    const step = indexEntry(read.bytes, header.version, at, previous);
    if (!step.ok) return step;
    entries.push(step.entry);
    at = step.next;
    previous = step.entry.path;
  }
  return { ok: true, entries };
}

interface TreeStep {
  readonly ok: true;
  readonly mode: number;
  readonly name: string;
  readonly sha: string;
  readonly next: number;
}

/** One entry of the tree object `body` at `at`. */
function treeStep(body: Buffer, at: number, tree: string): TreeStep | Problem {
  const space = body.indexOf(0x20, at);
  const nul = space < 0 ? -1 : body.indexOf(0, space + 1);
  if (space < 0 || nul < 0 || nul + 21 > body.length)
    return problem(`the tree ${tree} is malformed`);
  const text = body.toString("latin1", at, space);
  if (!/^[0-7]+$/.test(text)) return problem(`the tree ${tree} is malformed`);
  const name = body.toString("utf8", space + 1, nul);
  if (name === "" || name === "." || name === ".." || name.includes("/"))
    return problem(`the tree ${tree} is malformed`);
  return {
    ok: true,
    mode: parseInt(text, 8),
    name,
    sha: body.subarray(nul + 1, nul + 21).toString("hex"),
    next: nul + 21,
  };
}

interface TreePlace {
  readonly objects: GitObjects;
  readonly files: Map<string, TreeEntry>;
  readonly path: string;
  readonly mode: number;
  readonly sha: string;
  readonly depth: number;
  readonly checkpoint: Checkpoint | undefined;
}

/** Puts one tree entry in `files`, walking a directory's tree further. */
async function placeTreeEntry(place: TreePlace): Promise<Problem | undefined> {
  if (place.mode !== DIRECTORY) {
    place.files.set(place.path, { mode: place.mode, sha: place.sha });
    return undefined;
  }
  const nested = await treeEntries(
    place.objects,
    place.sha,
    place.path,
    place.depth + 1,
    place.checkpoint,
  );
  if (!nested.ok) return nested;
  for (const [key, value] of nested.files) place.files.set(key, value);
  return undefined;
}

/** The files a tree object holds, walked to their whole paths. */
async function treeEntries(
  objects: GitObjects,
  sha: string,
  prefix: string,
  depth: number,
  checkpoint?: Checkpoint,
): Promise<TreeRead> {
  if (depth > MAX_TREE_DEPTH) return problem("the tree is nested too deep");
  checkPoint(checkpoint);
  const read = objects.read(sha);
  if (!read.ok)
    return problem(`the tree ${sha} cannot be read (${read.problem})`);
  if (read.object === undefined) return problem(`the tree ${sha} is missing`);
  if (read.object.type !== "tree")
    return problem(`the ${read.object.type} ${sha} is not a tree`);
  const body = read.object.body;
  const files = new Map<string, TreeEntry>();
  let at = 0;
  let steps = 0;
  while (at < body.length) {
    if (++steps % 32 === 0) await yieldInput();
    checkPoint(checkpoint);
    const step = treeStep(body, at, sha);
    if (!step.ok) return step;
    at = step.next;
    const path = prefix === "" ? step.name : `${prefix}/${step.name}`;
    const placed = await placeTreeEntry({
      objects,
      files,
      path,
      mode: step.mode,
      sha: step.sha,
      depth,
      checkpoint,
    });
    if (placed !== undefined) return placed;
  }
  return { ok: true, files };
}

/** The tree name in a commit object's first line. */
function treeShaOf(commit: Buffer): string | undefined {
  const end = commit.indexOf(0x0a);
  const line = commit.toString("latin1", 0, end < 0 ? commit.length : end);
  const match = /^tree ([0-9a-f]{40})$/.exec(line);
  return match?.[1];
}

/** The SHA-1 of a blob of `bytes`, as a git tree names it. */
const blobSha1 = (bytes: Buffer): string =>
  createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
    .digest("hex");

/** The SHA-1 of a file's bytes, read without following a symbolic link. */
async function fileSha1(
  path: string,
  checkpoint?: Checkpoint,
): Promise<{ digest?: string; problem?: string }> {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    return { problem: errorName(error) };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { problem: "not a regular file" };
    const hash = createHash("sha1");
    hash.update(`blob ${stat.size}\0`);
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    let reads = 0;
    for (;;) {
      if (++reads % 16 === 0) await yieldInput();
      checkPoint(checkpoint);
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      hash.update(chunk.subarray(0, read));
    }
    if (total !== stat.size) return { problem: "its size changed while read" };
    return { digest: hash.digest("hex") };
  } catch (error) {
    if (error instanceof Stopped) throw error;
    return { problem: errorName(error) };
  } finally {
    closeSync(fd);
  }
}

/** Why the index holds other than the commit's tree, or `undefined`. */
function stagedProblem(
  entries: readonly IndexEntry[],
  files: ReadonlyMap<string, TreeEntry>,
): string | undefined {
  if (entries.length !== files.size)
    return "does not match its checked-out commit";
  for (const entry of entries) {
    const expected = files.get(entry.path);
    if (expected === undefined)
      return `has ${entry.path} staged, which its checked-out commit does not hold`;
    if (expected.mode !== entry.mode || expected.sha !== entry.sha)
      return `has ${entry.path} staged with other content than its checked-out commit`;
  }
  return undefined;
}

interface Walk {
  readonly byPath: ReadonlyMap<string, IndexEntry>;
  readonly seen: Set<string>;
  readonly stack: { readonly dir: string; readonly prefix: string }[];
}

/** Why a symbolic link entry differs from the file on disk, or `undefined`. */
function symlinkProblem(
  full: string,
  path: string,
  entry: IndexEntry,
  stat: Stats,
  checkpoint?: Checkpoint,
): string | undefined {
  checkPoint(checkpoint);
  if (!stat.isSymbolicLink())
    return `has ${path} changed from its checked-out commit`;
  let target: string;
  try {
    target = readlinkSync(full);
  } catch (error) {
    return `cannot read ${path} (${errorName(error)})`;
  }
  return blobSha1(Buffer.from(target, "utf8")) === entry.sha
    ? undefined
    : `has ${path} changed from its checked-out commit`;
}

/** Why a file entry differs from the file on disk, or `undefined`. */
async function fileEntryProblem(
  full: string,
  path: string,
  entry: IndexEntry,
  stat: Stats,
  checkpoint?: Checkpoint,
): Promise<string | undefined> {
  if (entry.mode === SYMLINK)
    return symlinkProblem(full, path, entry, stat, checkpoint);
  if (!FILE_MODES.has(entry.mode) || !stat.isFile())
    return `has ${path} changed from its checked-out commit`;
  if (((stat.mode & 0o100) !== 0) !== (entry.mode === 0o100755))
    return `has ${path} changed from its checked-out commit`;
  const read = await fileSha1(full, checkpoint);
  if (read.digest === undefined)
    return `cannot read ${path} (${read.problem ?? "unknown error"})`;
  return read.digest === entry.sha
    ? undefined
    : `has ${path} changed from its checked-out commit`;
}

/** Checks one directory entry of the working tree. */
async function visitEntry(
  walk: Walk,
  dir: string,
  prefix: string,
  name: string,
  checkpoint?: Checkpoint,
): Promise<string | undefined> {
  checkPoint(checkpoint);
  const path = prefix === "" ? name : `${prefix}/${name}`;
  if (path === ".git") return undefined;
  const full = join(dir, name);
  let stat: Stats;
  try {
    stat = lstatSync(full);
  } catch (error) {
    return `cannot read ${path} (${errorName(error)})`;
  }
  const entry = walk.byPath.get(path);
  if (stat.isDirectory()) {
    if (entry === undefined) {
      walk.stack.push({ dir: full, prefix: path });
      return undefined;
    }
    // A gitlink holds another repository's commit, which this harness does not
    // read or verify; refusing it keeps the exact-checkout promise.
    if (entry.mode === GITLINK)
      return `has a gitlink at ${path}, which this harness cannot verify`;
    return `has a directory at ${path}, where its checked-out commit holds a file`;
  }
  if (entry === undefined) return `has an untracked file ${path}`;
  if (entry.mode === GITLINK)
    return `has a file at ${path}, where its checked-out commit holds a directory`;
  const problem = await fileEntryProblem(full, path, entry, stat, checkpoint);
  if (problem === undefined) walk.seen.add(path);
  return problem;
}

/** Why the working tree files are not the index's, or `undefined`. */
async function workingTreeProblem(
  workspace: string,
  entries: readonly IndexEntry[],
  checkpoint?: Checkpoint,
): Promise<string | undefined> {
  const walk: Walk = {
    byPath: new Map(entries.map((entry) => [entry.path, entry])),
    seen: new Set(),
    stack: [{ dir: workspace, prefix: "" }],
  };
  let visited = 0;
  while (walk.stack.length > 0) {
    const at = walk.stack.pop() as {
      readonly dir: string;
      readonly prefix: string;
    };
    let names: string[];
    try {
      names = readdirSync(at.dir);
    } catch (error) {
      return `cannot be read (${errorName(error)})`;
    }
    for (const name of names) {
      if (++visited % 32 === 0) await yieldInput();
      const found = await visitEntry(walk, at.dir, at.prefix, name, checkpoint);
      if (found !== undefined) return found;
    }
  }
  const missing = entries.find((entry) => !walk.seen.has(entry.path));
  return missing === undefined
    ? undefined
    : `is missing ${missing.path} from its working tree`;
}

/** Why the worktree is not exactly the checked-out commit `commit`, or `undefined`. */
export async function worktreeProblem(
  objects: GitObjects,
  workspace: string,
  gitDir: string,
  commit: Buffer,
  checkpoint?: Checkpoint,
): Promise<string | undefined> {
  const tree = treeShaOf(commit);
  if (tree === undefined) return "has a checked-out commit with no tree";
  const files = await treeEntries(objects, tree, "", 0, checkpoint);
  if (!files.ok) return `cannot read its checked-out commit (${files.problem})`;
  checkPoint(checkpoint);
  const index = readIndex(join(gitDir, "index"));
  if (!index.ok) return index.problem;
  const staged = stagedProblem(index.entries, files.files);
  if (staged !== undefined) return staged;
  return workingTreeProblem(workspace, index.entries, checkpoint);
}
