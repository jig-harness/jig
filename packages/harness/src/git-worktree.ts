// Scope: whether a prepared worktree is exactly the order's checked-out
// commit: its index and working tree match the commit's tree, with nothing
// staged, changed, missing or untracked except the installed dependency
// directories (dependencies.ts). Reads the worktree's git files and the files
// on disk, and uses Git in a private directory for built-in conversions.
// The scan captures one identity of every path it read, and its confirmation
// rechecks that identity synchronously before the agent starts.
import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  readSync,
  readlinkSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";
import { openRegularFile, readRegular, readRegularSync } from "./bounded.ts";
import { Dependencies } from "./dependencies.ts";
import { digestOf } from "./digest.ts";
import {
  type ExcludeKey,
  excludeProblem,
  gitIgnore,
  type GitIgnore,
} from "./git-ignore.ts";
import {
  checkoutConversions,
  type CheckoutConversions,
  type ConversionConfig,
} from "./git-conversions.ts";
import type { GitObjects } from "./git-objects.ts";
import { type Identity, identityOf, sameIdentity } from "./identity.ts";
import { listDirectory } from "./listing.ts";
import { Malformed } from "./malformed.ts";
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

const problem = (text: string): Problem => ({ ok: false, problem: text });

const MAX_INDEX_BYTES = 64 << 20;
const MAX_TREE_DEPTH = 64;
const GITLINK = 0o160000;
const SYMLINK = 0o120000;
const DIRECTORY = 0o40000;
const FILE_MODES = new Set([0o100644, 0o100755]);

/** The number of bytes a version 4 entry drops from the path before it, in git's offset encoding. */
function stripLength(bytes: Buffer, cursor: { at: number }): number {
  let value = -1;
  for (;;) {
    const byte = bytes[cursor.at++];
    if (byte === undefined) throw new Malformed("the index ends early");
    value = (value + 1) * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) return value;
    if (value > 2 ** 40) throw new Malformed("the index entry is too large");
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
    strip = stripLength(bytes, cursor);
  } catch {
    return problem("has a truncated index");
  }
  const nulAt = bytes.indexOf(0, cursor.at);
  const before = Buffer.from(previous, "utf8");
  if (nulAt < 0 || strip > before.length)
    return problem("has a truncated index");
  const kept = before.subarray(0, before.length - strip);
  const path = Buffer.concat([kept, bytes.subarray(cursor.at, nulAt)]);
  return { ok: true, path: path.toString("utf8"), next: nulAt + 1 };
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

interface IndexRead {
  readonly ok: true;
  readonly entries: readonly IndexEntry[];
  readonly digest: string;
}

/** The file modes, paths and digest of the index at `path`. */
async function readIndex(
  path: string,
  checkpoint?: Checkpoint,
): Promise<IndexRead | Problem> {
  const read = await readRegular(
    path,
    "the index",
    MAX_INDEX_BYTES,
    false,
    checkpoint,
  );
  if (!read.ok) return problem(read.problem);
  const header = indexHeader(read.bytes);
  if (!header.ok) return header;
  const entries: IndexEntry[] = [];
  let at = 12;
  let previous = "";
  for (let index = 0; index < header.count; index += 1) {
    checkPoint(checkpoint);
    if (index > 0 && index % 128 === 0) await yieldInput();
    const step = indexEntry(read.bytes, header.version, at, previous);
    if (!step.ok) return step;
    entries.push(step.entry);
    at = step.next;
    previous = step.entry.path;
  }
  return { ok: true, entries, digest: digestOf(read.bytes) };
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
    mode: Number.parseInt(text, 8),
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
  const read = objects.read(sha, checkpoint);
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

interface FileDigest {
  readonly digest?: string;
  readonly problem?: string;
  readonly identity?: Identity;
}

/** The SHA-1 of a file's bytes, read without following a symbolic link. */
async function fileSha1(
  path: string,
  what: string,
  chunk: Buffer,
  checkpoint?: Checkpoint,
): Promise<FileDigest> {
  checkPoint(checkpoint);
  const opened = openRegularFile(path, what, undefined, false);
  if (!opened.ok) return { problem: opened.problem };
  try {
    const stat = opened.stat;
    const big = fstatSync(opened.fd, { bigint: true });
    const hash = createHash("sha1");
    hash.update(`blob ${stat.size}\0`);
    let total = 0;
    let reads = 0;
    for (;;) {
      if (++reads % 16 === 0) await yieldInput();
      checkPoint(checkpoint);
      const read = readSync(opened.fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > stat.size)
        return { problem: `cannot read ${what} (it grew while read)` };
      hash.update(chunk.subarray(0, read));
    }
    if (total !== stat.size)
      return { problem: `cannot read ${what} (its size changed while read)` };
    return { digest: hash.digest("hex"), identity: identityOf(big) };
  } catch (error) {
    if (error instanceof Stopped) throw error;
    return { problem: `cannot read ${what} (${errorName(error)})` };
  } finally {
    closeSync(opened.fd);
  }
}

/** Why the index holds other than the commit's tree, or `undefined`. */
function stagedProblem(
  entries: readonly IndexEntry[],
  files: ReadonlyMap<string, TreeEntry>,
  checkpoint?: Checkpoint,
): string | undefined {
  if (entries.length !== files.size)
    return "does not match its checked-out commit";
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (index > 0 && index % 256 === 0) checkPoint(checkpoint);
    if (seen.has(entry.path))
      return `has duplicate index entries for ${entry.path}`;
    seen.add(entry.path);
    const expected = files.get(entry.path);
    if (expected === undefined)
      return `has ${entry.path} staged, which its checked-out commit does not hold`;
    if (expected.mode !== entry.mode || expected.sha !== entry.sha)
      return `has ${entry.path} staged with other content than its checked-out commit`;
  }
  return undefined;
}

interface EntryCheck {
  readonly problem?: string;
  readonly identity?: Identity;
  readonly target?: Uint8Array;
}

/** Why a symbolic link entry differs from the file on disk, or its target. */
function symlinkProblem(
  full: string,
  path: string,
  entry: IndexEntry,
  stat: BigIntStats,
  checkpoint?: Checkpoint,
): EntryCheck {
  checkPoint(checkpoint);
  if (!stat.isSymbolicLink())
    return { problem: `has ${path} changed from its checked-out commit` };
  let target: Buffer;
  try {
    target = readlinkSync(full, { encoding: "buffer" });
  } catch (error) {
    return { problem: `cannot read ${path} (${errorName(error)})` };
  }
  return blobSha1(target) === entry.sha
    ? { target }
    : { problem: `has ${path} changed from its checked-out commit` };
}

/** Why a file entry differs from the file on disk, or `undefined`. */
async function fileEntryProblem(
  full: string,
  path: string,
  entry: IndexEntry,
  stat: BigIntStats,
  walk: Walk,
  checkpoint?: Checkpoint,
): Promise<EntryCheck> {
  if (entry.mode === SYMLINK)
    return symlinkProblem(full, path, entry, stat, checkpoint);
  if (!FILE_MODES.has(entry.mode) || !stat.isFile())
    return { problem: `has ${path} changed from its checked-out commit` };
  if (((stat.mode & 0o100n) !== 0n) !== (entry.mode === 0o100755))
    return { problem: `has ${path} changed from its checked-out commit` };
  // Writing to it would change the file at its other name.
  if (stat.nlink > 1n)
    return {
      problem: `shares the file ${path} with another place by a hard link`,
    };
  const read = await fileSha1(full, `the file ${path}`, walk.chunk, checkpoint);
  if (read.digest === undefined)
    return {
      problem: read.problem ?? `cannot read ${path} (unknown error)`,
    };
  if (
    read.identity === undefined ||
    !sameIdentity(read.identity, identityOf(stat))
  )
    return { problem: `has ${path} changed from its checked-out commit` };
  return compareFile(walk, entry, read.digest, read.identity, checkpoint);
}

async function compareFile(
  { conversions, chunk }: Walk,
  { path, sha }: IndexEntry,
  digest: string,
  identity: Identity,
  checkpoint?: Checkpoint,
): Promise<EntryCheck> {
  const { directory, paths, filters } = conversions;
  const expected =
    directory !== undefined && paths.has(path)
      ? await fileSha1(
          join(directory, path),
          `Git's checkout of ${path}`,
          chunk,
          checkpoint,
        )
      : { digest: sha };
  if (digest === expected.digest) return { identity };
  const filter = filters.get(path);
  return {
    problem:
      expected.problem ??
      (filter === undefined
        ? `has ${path} changed from its checked-out commit`
        : `has ${path} which uses the external Git filter ${filter}; its checkout bytes cannot be verified without running the filter`),
  };
}

interface Walk {
  readonly conversions: CheckoutConversions;
  readonly chunk: Buffer;
  readonly byPath: ReadonlyMap<string, IndexEntry>;
  readonly seen: Set<string>;
  readonly identities: Map<string, Identity>;
  readonly links: Map<string, Uint8Array>;
  readonly stack: { readonly dir: string; readonly prefix: string }[];
  readonly dependencies: Dependencies;
  readonly ignore: GitIgnore;
}

interface Visited {
  readonly path: string;
  readonly full: string;
  readonly name: string;
  readonly entry: IndexEntry | undefined;
  readonly identity: Identity;
}

/** Checks a directory of the working tree: the index's own, or one nothing tracks. */
async function visitDirectory(
  walk: Walk,
  at: Visited,
): Promise<string | undefined> {
  const { path, full, name, entry } = at;
  walk.identities.set(path, at.identity);
  if (entry === undefined) {
    const placed = walk.dependencies.isNamed(name)
      ? await walk.dependencies.accept(path, full, at.identity)
      : { accepted: false };
    if (placed.problem !== undefined) return placed.problem;
    if (!placed.accepted) walk.stack.push({ dir: full, prefix: path });
    return undefined;
  }
  // A gitlink holds another repository's commit, which this harness does not
  // read or verify; refusing it keeps the exact-checkout promise.
  if (entry.mode === GITLINK)
    return `has a gitlink at ${path}, which this harness cannot verify`;
  return `has a directory at ${path}, where its checked-out commit holds a file`;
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
  let stat: BigIntStats;
  try {
    stat = lstatSync(full, { bigint: true });
  } catch (error) {
    return `cannot read ${path} (${errorName(error)})`;
  }
  const identity = identityOf(stat);
  const entry = walk.byPath.get(path);
  if (stat.isDirectory())
    return visitDirectory(walk, { path, full, name, entry, identity });
  if (entry === undefined)
    return walk.dependencies.untrackedProblem(
      path,
      name,
      stat.isSymbolicLink(),
    );
  if (entry.mode === GITLINK)
    return `has a file at ${path}, where its checked-out commit holds a directory`;
  const checked = await fileEntryProblem(
    full,
    path,
    entry,
    stat,
    walk,
    checkpoint,
  );
  if (checked.problem !== undefined) return checked.problem;
  walk.identities.set(path, checked.identity ?? identity);
  if (checked.target !== undefined) walk.links.set(path, checked.target);
  walk.seen.add(path);
  return undefined;
}

interface WalkResult {
  readonly problem?: string;
  readonly identities: ReadonlyMap<string, Identity>;
  readonly links: ReadonlyMap<string, Uint8Array>;
  /** A digest of what the scan accepted below the installed dependency directories. */
  readonly dependencies: string;
  /** The `info/exclude` state the scan consulted, or `undefined` when it never read it. */
  readonly exclude?: ExcludeKey | undefined;
}

/** What a scan of the working tree is given. */
interface WalkPlace {
  readonly conversions: CheckoutConversions;
  readonly workspace: string;
  readonly entries: readonly IndexEntry[];
  readonly objects: GitObjects;
  readonly commonDir: string;
  readonly dependencyDirs: readonly string[];
}

/** The state of a scan of the working tree, before it reads anything. */
function newWalk(place: WalkPlace, checkpoint?: Checkpoint): Walk {
  const identities = new Map<string, Identity>();
  const links = new Map<string, Uint8Array>();
  const byPath = new Map(place.entries.map((entry) => [entry.path, entry]));
  const ignore = gitIgnore({
    objects: place.objects,
    files: byPath,
    commonDir: place.commonDir,
    checkpoint,
  });
  const dependencies = new Dependencies({
    names: place.dependencyDirs,
    workspace: place.workspace,
    ignore,
    indexPaths: () => byPath.keys(),
    identities,
    links,
    checkpoint,
  });
  return {
    byPath,
    conversions: place.conversions,
    chunk: Buffer.allocUnsafe(64 * 1024),
    seen: new Set(),
    identities,
    links,
    stack: [{ dir: place.workspace, prefix: "" }],
    dependencies,
    ignore,
  };
}

/** Why the files below the workspace are not the index's, or `undefined`. */
async function directoriesProblem(
  walk: Walk,
  entries: readonly IndexEntry[],
  checkpoint?: Checkpoint,
): Promise<string | undefined> {
  let visited = 0;
  while (walk.stack.length > 0) {
    checkPoint(checkpoint);
    const at = walk.stack.pop() as {
      readonly dir: string;
      readonly prefix: string;
    };
    const listed = listDirectory(
      at.dir,
      at.prefix === "" ? "the workspace" : at.prefix,
    );
    if (!listed.ok) return listed.problem;
    for (const name of listed.names) {
      if (++visited % 32 === 0) await yieldInput();
      const found = await visitEntry(walk, at.dir, at.prefix, name, checkpoint);
      if (found !== undefined) return found;
    }
  }
  const missing = entries.find((entry) => !walk.seen.has(entry.path));
  if (missing !== undefined)
    return `is missing ${missing.path} from its working tree`;
  return walk.dependencies.finish();
}

/** Why the working tree files are not the index's, and what the walk saw. */
async function workingTreeProblem(
  place: WalkPlace,
  checkpoint?: Checkpoint,
): Promise<WalkResult> {
  const { workspace, entries } = place;
  const walk = newWalk(place, checkpoint);
  const { identities, links, dependencies } = walk;
  const result = (problem?: string): WalkResult => ({
    ...(problem === undefined ? {} : { problem }),
    identities,
    links,
    dependencies: dependencies.digest(),
    exclude: walk.ignore.excludeKey,
  });
  try {
    identities.set("", identityOf(lstatSync(workspace, { bigint: true })));
  } catch (error) {
    return result(`cannot be read (${errorName(error)})`);
  }
  return result(await directoriesProblem(walk, entries, checkpoint));
}

/** What the scan verified about the working tree and its index. */
interface WorktreeIdentity {
  readonly indexDigest: string;
  readonly identities: ReadonlyMap<string, Identity>;
  readonly links: ReadonlyMap<string, Uint8Array>;
  /** The `info/exclude` state the scan consulted, or `undefined` when it never read it. */
  readonly exclude?: ExcludeKey | undefined;
}

/** A verified worktree, whose identity can be rechecked synchronously. */
export interface WorktreeVerified {
  readonly conversionConfig: ConversionConfig;
  /** Why the worktree is no longer the one the scan verified, or `undefined`. */
  confirm(checkpoint?: Checkpoint): string | undefined;
  /** A digest of what the scan accepted below the installed dependency directories. */
  readonly dependencies: string;
}

interface ConfirmedDir {
  readonly dir: string;
  readonly prefix: string;
}

/** Why the index is no longer the scan's, or `undefined`. */
function confirmIndex(
  gitDir: string,
  identity: WorktreeIdentity,
  checkpoint?: Checkpoint,
): string | undefined {
  checkPoint(checkpoint);
  const index = readRegularSync(
    join(gitDir, "index"),
    "the index",
    MAX_INDEX_BYTES,
    false,
    checkpoint,
  );
  if (!index.ok) return index.problem;
  return digestOf(index.bytes) === identity.indexDigest
    ? undefined
    : "has changed its index since it was verified";
}

/** The identity of the entry at `path` as it is now, and whether it is a directory. */
function identityAt(path: string):
  | {
      readonly ok: true;
      readonly identity: Identity;
      readonly isDirectory: boolean;
    }
  | Problem {
  try {
    const stat = lstatSync(path, { bigint: true });
    return {
      ok: true,
      identity: identityOf(stat),
      isDirectory: stat.isDirectory(),
    };
  } catch (error) {
    return problem(`cannot read ${path} (${errorName(error)})`);
  }
}

function pathBelow(at: ConfirmedDir, name: string): string {
  return at.prefix === "" ? name : `${at.prefix}/${name}`;
}

/** One entry's identity against the scan's, and whether it is a directory to walk. */
function confirmEntry(
  identity: WorktreeIdentity,
  seen: Set<string>,
  at: ConfirmedDir,
  name: string,
  checkpoint?: Checkpoint,
): { readonly problem?: string; readonly descend?: ConfirmedDir } {
  checkPoint(checkpoint);
  const path = pathBelow(at, name);
  if (path === ".git") return {};
  const full = join(at.dir, name);
  const read = identityAt(full);
  if (!read.ok) return read;
  const recorded = identity.identities.get(path);
  if (recorded === undefined || !sameIdentity(recorded, read.identity))
    return { problem: `has ${path} changed since it was verified` };
  seen.add(path);
  if (read.isDirectory) return { descend: { dir: full, prefix: path } };
  const target = identity.links.get(path);
  if (target === undefined) return {};
  let link: Buffer;
  try {
    link = readlinkSync(full, { encoding: "buffer" });
  } catch (error) {
    return { problem: `cannot read ${path} (${errorName(error)})` };
  }
  return link.equals(target)
    ? {}
    : { problem: `has ${path} changed since it was verified` };
}

/** Why one visited directory no longer matches the scan, or `undefined`. */
function confirmDir(
  identity: WorktreeIdentity,
  seen: Set<string>,
  at: ConfirmedDir,
  stack: ConfirmedDir[],
  checkpoint?: Checkpoint,
): string | undefined {
  checkPoint(checkpoint);
  const listed = listDirectory(
    at.dir,
    at.prefix === "" ? "the workspace" : at.prefix,
  );
  if (!listed.ok) return listed.problem;
  for (const name of listed.names) {
    const checked = confirmEntry(identity, seen, at, name, checkpoint);
    if (checked.problem !== undefined) return checked.problem;
    if (checked.descend !== undefined) stack.push(checked.descend);
  }
  return undefined;
}

/** Why the working tree is no longer the scan's, or `undefined`. */
function confirmTree(
  workspace: string,
  identity: WorktreeIdentity,
  checkpoint?: Checkpoint,
): string | undefined {
  const root = identityAt(workspace);
  if (!root.ok) return root.problem;
  const recorded = identity.identities.get("");
  if (recorded === undefined || !sameIdentity(recorded, root.identity))
    return "has changed its workspace since it was verified";
  const seen = new Set<string>();
  const stack: ConfirmedDir[] = [{ dir: workspace, prefix: "" }];
  while (stack.length > 0) {
    const at = stack.pop();
    if (at === undefined) break;
    const changed = confirmDir(identity, seen, at, stack, checkpoint);
    if (changed !== undefined) return changed;
  }
  const missing = [...identity.identities.keys()].find(
    (path) => path !== "" && !seen.has(path),
  );
  return missing === undefined
    ? undefined
    : `is missing ${missing} since it was verified`;
}

/** The tree the commit `commit` names, or the problem. */
function treeOf(
  objects: GitObjects,
  commit: string,
  checkpoint?: Checkpoint,
): { readonly ok: true; readonly tree: string } | Problem {
  const read = objects.read(commit, checkpoint);
  if (!read.ok)
    return problem(
      `cannot read the checked-out commit ${commit} (${read.problem})`,
    );
  if (read.object?.type !== "commit")
    return problem(
      `has a ${read.object?.type ?? "missing object"} at the checked-out commit ${commit}, not a commit`,
    );
  const tree = treeShaOf(read.object.body);
  return tree === undefined
    ? problem("has a checked-out commit with no tree")
    : { ok: true, tree };
}

/** Where a worktree is and what its installation accepts beyond the commit. */
export interface WorktreePlace {
  readonly objects: GitObjects;
  readonly workspace: string;
  readonly gitDir: string;
  /** The git directory the worktree shares with its repository. */
  readonly commonDir: string;
  readonly commit: string;
  /** Directory names the installation accepts as installed dependencies. */
  readonly dependencyDirs: readonly string[];
}

/** Why the worktree is not exactly the checked-out commit, or the verified worktree. */
export async function verifyWorktree(
  place: WorktreePlace,
  checkpoint?: Checkpoint,
): Promise<{ readonly ok: true; readonly value: WorktreeVerified } | Problem> {
  const { objects, workspace, gitDir, commonDir, commit } = place;
  const named = treeOf(objects, commit, checkpoint);
  if (!named.ok) return named;
  const files = await treeEntries(objects, named.tree, "", 0, checkpoint);
  if (!files.ok)
    return problem(`cannot read its checked-out commit (${files.problem})`);
  checkPoint(checkpoint);
  const index = await readIndex(join(gitDir, "index"), checkpoint);
  if (!index.ok) return index;
  const staged = stagedProblem(index.entries, files.files, checkpoint);
  if (staged !== undefined) return problem(staged);
  const regular = [...files.files].flatMap(([path, entry]) =>
    FILE_MODES.has(entry.mode) ? [{ path, ...entry }] : [],
  );
  const converted = await checkoutConversions(place, regular, checkpoint);
  if ("problem" in converted) return problem(converted.problem);
  using conversions = converted;
  const walked = await workingTreeProblem(
    { ...place, entries: index.entries, conversions },
    checkpoint,
  );
  if (walked.problem !== undefined) return problem(walked.problem);
  const identity: WorktreeIdentity = {
    indexDigest: index.digest,
    identities: walked.identities,
    links: walked.links,
    exclude: walked.exclude,
  };
  return {
    ok: true,
    value: {
      dependencies: walked.dependencies,
      conversionConfig: conversions.config,
      confirm: (at) =>
        confirmIndex(gitDir, identity, at) ??
        excludeProblem(commonDir, identity.exclude, at) ??
        confirmTree(workspace, identity, at),
    },
  };
}
