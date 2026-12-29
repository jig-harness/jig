// Scope: what the publisher does when git cannot work on its own copy of a
// repository. Git's words do not say reliably that a disk is full, so the disk
// is asked. Where it is well the copy is at fault: it is repaired and the
// publication made again, a fixed number of times. Only then a person decides.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { open, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";
import { diskRefusal } from "../disk-refusal.ts";
import { person, type PublicationProblem, Unanswered } from "./problem.ts";

const MB = 1 << 20;
/** Less room than this is a short disk. Git removes what it wrote in vain
 * before anything can look, so the room that is left says too much. */
const SHORT_BYTES = 64 * MB;
const MOST_NEEDED_BYTES = 1_024 * MB;
const SHORT_ENTRIES = 1_000;
const TRIAL_BYTES = 16 * MB;
/** The pauses before each repair. Room can come and go meanwhile. */
const REPAIR_PAUSES_MS: readonly number[] = [5_000, 10_000];
/** The objects that the second repair moved aside. The commits of results that
 * wait for approval are in no other place. */
const KEPT = "kept";
const SCRATCH = "commit-";

/** Whoever keeps the state on another disk may do so with a link. */
const isFolder = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

const packs = (directory: string) => join(directory, "objects", "pack");

/** The room that git may need at once. Its largest file beside a pack is an
 * index, which is far smaller than a quarter of the packs it lists. */
function neededBytes(directory: string): number {
  if (!isFolder(packs(directory))) return SHORT_BYTES;
  const bytes = readdirSync(packs(directory))
    .filter((name) => name.endsWith(".pack"))
    .map(
      (name) =>
        statSync(join(packs(directory), name), { throwIfNoEntry: false })
          ?.size ?? 0,
    )
    .reduce((sum, size) => sum + size, 0);
  return Math.min(MOST_NEEDED_BYTES, Math.max(SHORT_BYTES, bytes / 4));
}

/** Ask the disk of a folder whether it takes writes now: by its free room, and
 * by a real write. Returns the code of its refusal, or undefined. */
export async function askDisk(directory: string): Promise<string | undefined> {
  try {
    let folder = directory;
    while (!isFolder(folder) && dirname(folder) !== folder)
      folder = dirname(folder);
    const { bavail, bsize, files, ffree } = await statfs(folder);
    // Some file systems count no entries.
    if (
      bavail * bsize < neededBytes(directory) ||
      (files > 0 && ffree < SHORT_ENTRIES)
    )
      return "ENOSPC";
    const trial = join(folder, `disk-trial-${randomUUID()}`);
    try {
      await using file = await open(trial, "wx", 0o600);
      const part = randomBytes(MB);
      for (let at = 0; at < TRIAL_BYTES; at += part.length)
        await file.writeFile(part);
      await file.sync();
    } finally {
      await rm(trial, { force: true });
    }
    return undefined;
  } catch (error) {
    // Another failure is not the disk's. It ends as a copy that is at fault.
    return diskRefusal(error);
  }
}

/** Git could not work on the copy, and the disk is well. */
export class CopyFailed extends Error {
  override name = "CopyFailed";
  /** What a person is told when no repair helps. */
  readonly ends: PublicationProblem;
  /** How often the copy had been repaired when the command began. */
  readonly repairs: number;
  constructor(ends: PublicationProblem, repairs: number) {
    super(ends.message);
    this.ends = ends;
    this.repairs = repairs;
  }
}

/** What is in the copy is damaged, and git showed it again after a repair that
 * keeps the objects. Another caller's repair of that kind changes nothing. */
export class CopyDamaged extends CopyFailed {
  override name = "CopyDamaged";
  constructor(repo: string, directory: string, repairs: number) {
    super(
      person(
        "git-command-failed",
        `This host's copy of ${repo} is damaged, and repairs did not help. The patch is kept. Once no result of this repository waits for approval or is being published, delete ${directory}. The next publication makes the copy anew.`,
      ),
      repairs,
    );
    this.message = `This host's copy of ${repo} is damaged`;
  }
}

interface Shared {
  repairs: number;
  /** What `repairs` was after the last thorough one. */
  lastThorough: number;
  /** The fetches that failed since the last one that did not. */
  failedFetches: number;
  readonly running: Set<Promise<unknown>>;
  repairing?: Promise<void> | undefined;
}

const copies = new Map<string, Shared>();

/** What every user of one copy in this process shares. Commands run beside each
 * other, and a repair runs alone, so a lock file that it finds is a dead one. */
export function sharedCopy(directory: string) {
  let shared = copies.get(directory);
  if (!shared) {
    shared = {
      repairs: 0,
      lastThorough: 0,
      failedFetches: 0,
      running: new Set(),
    };
    copies.set(directory, shared);
  }
  const copy = shared;
  return {
    get repairs() {
      return copy.repairs;
    },
    /** Counts the fetches that fail in a row. */
    fetched(isDone: boolean): number {
      copy.failedFetches = isDone ? 0 : copy.failedFetches + 1;
      return copy.failedFetches;
    },
    async use<T>(command: () => Promise<T>): Promise<T> {
      while (copy.repairing !== undefined) await copy.repairing;
      const run = command();
      copy.running.add(run);
      try {
        return await run;
      } finally {
        copy.running.delete(run);
      }
    },
    /** Run `repair` alone, unless another one ran since `seen` was counted.
     * For a damaged copy only a thorough one stands in for a thorough one. */
    async repair(
      seen: number,
      repair: () => Promise<void>,
      { thorough = false, isDamaged = false } = {},
    ): Promise<boolean> {
      while (copy.repairing !== undefined) await copy.repairing;
      const last = thorough && isDamaged ? copy.lastThorough : copy.repairs;
      if (last > seen) return false;
      const { promise, resolve } = Promise.withResolvers<void>();
      copy.repairing = promise;
      try {
        await Promise.allSettled(copy.running);
        await repair();
        copy.repairs += 1;
        if (thorough) copy.lastThorough = copy.repairs;
        return true;
      } finally {
        copy.repairing = undefined;
        resolve();
      }
    },
  };
}

/** Every file below a folder that `isBroken` names goes. */
function sweep(folder: string, isBroken: (path: string) => boolean) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) sweep(path, isBroken);
    else if (isBroken(path)) rmSync(path, { force: true });
  }
}

const isBrokenRef = (path: string) =>
  !/^[0-9a-f]{40}\n?$/.test(readFileSync(path, "utf8"));

const isBrokenObject = (path: string) =>
  /\/tmp_[^/]*$|\.lock$/.test(path) ||
  (!/\.(?:keep|promisor)$/.test(path) && statSync(path).size === 0);

/** Take away what is stale or broken in the copy, for `git init` to make anew.
 * What is sound stays, and nothing is loaded again. A `thorough` one also has
 * the next fetch load everything. */
export function cleanCopy(directory: string, thorough: boolean) {
  if (!isFolder(directory)) rmSync(directory, { force: true });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const objects = join(directory, "objects");
  const refs = join(directory, "refs");
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const stays =
      name.startsWith(SCRATCH) ||
      (["objects", "refs", KEPT].includes(name) && isFolder(path));
    if (!stays) rmSync(path, { recursive: true, force: true });
  }
  if (thorough) rmSync(refs, { recursive: true, force: true });
  if (isFolder(refs)) sweep(refs, isBrokenRef);
  if (isFolder(objects)) sweep(objects, isBrokenObject);
  const kept = join(directory, KEPT);
  if (thorough && isFolder(objects) && !existsSync(kept))
    renameSync(objects, kept);
}

/** The name that belongs to what is in the file of an object. It is read in
 * parts, for its content can be larger than the memory. */
async function objectName(path: string, signal: AbortSignal) {
  const hash = createHash("sha1"); // NOSONAR: git names objects by SHA-1 by its repository format.
  await pipeline(
    createReadStream(path),
    createInflate(),
    async (parts: AsyncIterable<Uint8Array>) => {
      for await (const part of parts) hash.update(part);
    },
    { signal },
  );
  return hash.digest("hex");
}

/** The objects that are files of their own, as the two parts of their names. */
const looseObjects = (objects: string) =>
  readdirSync(objects)
    .filter((folder) => /^[0-9a-f]{2}$/.test(folder))
    .flatMap((folder) =>
      readdirSync(join(objects, folder))
        .filter((name) => /^[0-9a-f]{38}$/.test(name))
        .map((name) => [folder, name] as const),
    );

/** Whether each object in the copy's own folder has the content that its name
 * stands for. `kept` is left out, because a fetch does not read it. Unanswered
 * when `signal` ends it first. */
export async function hasSoundObjects(
  directory: string,
  arePacksSound: (indexes: readonly string[]) => Promise<boolean>,
  signal: AbortSignal,
): Promise<boolean> {
  const objects = join(directory, "objects");
  try {
    for (const [folder, name] of looseObjects(objects)) {
      const path = join(objects, folder, name);
      if ((await objectName(path, signal)) !== `${folder}${name}`) return false;
    }
    const indexes = readdirSync(packs(directory))
      .filter((name) => name.endsWith(".idx"))
      .map((name) => join(packs(directory), name));
    return indexes.length === 0 || (await arePacksSound(indexes));
  } catch (error) {
    // Neither a short disk nor a check that did not finish says anything.
    if (signal.aborted) throw new Unanswered("Not every object was read");
    if (diskRefusal(error) || error instanceof Unanswered) throw error;
    return false;
  }
}

/** Where git also finds objects, but for a fetch: it would leave out what it
 * finds there, sound or not. */
export function keptObjects(
  directory: string,
  command: string | undefined,
): Readonly<Record<string, string>> {
  const kept = join(directory, KEPT);
  return command === "fetch" || command === "init" || !isFolder(kept)
    ? {}
    : { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(kept) };
}

/** The command that shows a person a commit of the copy, also a commit whose
 * objects a repair moved aside. */
export const shownBy = (directory: string, commit: string) =>
  [
    ...Object.entries(keptObjects(directory, "show")).map(
      ([name, value]) => `${name}='${value}'`,
    ),
    `git --git-dir=${directory} show ${commit}`,
  ].join(" ");

/** Make a change to the files of the copy. Only the disk's own refusal and a
 * copy at fault come out of it. */
export function inCopy<T>(repairs: number, change: () => T): T {
  try {
    return change();
  } catch (error) {
    if (diskRefusal(error)) throw error;
    throw new CopyFailed(person("git-command-failed"), repairs);
  }
}

/** Run what works on the copy, and again after each repair of it. `repair` says
 * whether it was this caller's. Only those are counted, and each failure of a
 * damaged copy: two callers would else put each other off without end. */
export async function withRepairs<T>(
  run: () => Promise<T>,
  repair: (failed: CopyFailed, thorough: boolean) => Promise<boolean>,
  pause: (failed: CopyFailed, ms: number) => Promise<void>,
  pausesMs: readonly number[] = REPAIR_PAUSES_MS,
): Promise<T> {
  for (let repaired = 0; ; ) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof CopyFailed)) throw error;
      const waitMs = pausesMs[repaired];
      if (waitMs === undefined) throw error.ends;
      await pause(error, waitMs);
      const isMine = await repair(error, repaired > 0).catch(
        (failure: unknown) => {
          // A repair that git refuses too is one of the few there are.
          if (failure instanceof CopyFailed) return true;
          throw failure;
        },
      );
      if (isMine || error instanceof CopyDamaged) repaired += 1;
    }
  }
}
