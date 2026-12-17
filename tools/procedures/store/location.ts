/**
 * Where the private store lives, and the checks that keep it private.
 *
 * The store is `<jig home>/procedures/<slug>-<16 hex of sha256(repository)>/`.
 * It must never sit inside a working tree, where a commit could publish it.
 * Before creating anything, and again on every open, the destination is
 * resolved through links (a dangling link is refused) and refused when it or
 * any ancestor holds a `.git` entry, a directory or a linked worktree's file.
 * A refused destination is never relocated. Directories are `0700` and files
 * `0600`; a link or non-regular file where the database or its siblings
 * belong is refused, and a report is written to an exclusive temporary file
 * and renamed, so an existing link is replaced and never followed.
 */
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { swallow } from "../../../plugin/shared/errors.ts";
import { basename, dirname, join, parse } from "node:path";
import { randomBytes } from "node:crypto";
import { jigHome } from "../../../plugin/shared/config-layers.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { normalizeRepository, sha256Hex } from "./identity.ts";

export type LocationCode =
  | "inside-working-tree"
  | "dangling-link"
  | "symlinked-store"
  | "unsafe-file"
  | "unusable-location";

type Env = Record<string, string | undefined>;

export const DATABASE_FILE = "state.sqlite";
const DATABASE_FILES = [
  DATABASE_FILE,
  `${DATABASE_FILE}-wal`,
  `${DATABASE_FILE}-shm`,
  `${DATABASE_FILE}-journal`,
];
const TEMP_FILE = /^\.(report\.json|report\.md)\.[0-9a-f]+\.tmp$/;

/** The directory's name: the repository's last segment and a digest of all of it. */
export function storeSlug(repository: string): string {
  const normalized = normalizeRepository(repository);
  const last = normalized.split("/").at(-1) ?? "";
  const name = last
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 40);
  return `${name === "" ? "repository" : name}-${sha256Hex(normalized).slice(0, 16)}`;
}

/** What is at `path`, or undefined for nothing; throws when it cannot be looked at. */
const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Run a check that looks at the file system; a place it cannot look into is refused. */
function looking<T>(
  work: () => Outcome<T, LocationCode>,
): Outcome<T, LocationCode> {
  const looked = attempt<Outcome<T, LocationCode>, LocationCode>(
    "unusable-location",
    "the store's location cannot be examined",
    work,
  );
  return looked.ok ? looked.value : looked;
}

/** The longest existing ancestor of `path`, resolved through links, and the rest. */
function resolveThroughLinks(path: string): Outcome<string, LocationCode> {
  const rest: string[] = [];
  let at = path;
  for (;;) {
    const stat = entry(at);
    if (stat !== undefined) {
      const resolved = attempt<string, "dangling-link">(
        "dangling-link",
        `${at} is a link to nothing`,
        () => realpathSync(at),
      );
      if (!resolved.ok) return resolved;
      return ok(join(resolved.value, ...rest.reverse()));
    }
    const parent = dirname(at);
    if (parent === at) return ok(join(at, ...rest.reverse()));
    rest.push(basename(at));
    at = parent;
  }
}

/** The first directory from `path` up that holds a `.git` entry, or null. */
function workingTreeAbove(path: string): string | null {
  let at = path;
  for (;;) {
    if (entry(join(at, ".git")) !== undefined) return at;
    const parent = dirname(at);
    if (parent === at || at === parse(at).root) return null;
    at = parent;
  }
}

function destination(env: Env, repository: string): string {
  return join(jigHome(env), "procedures", storeSlug(repository));
}

/** The resolved destination, checked for links and working trees; nothing is created. */
export function resolveStoreDirectory(
  env: Env,
  repository: string,
): Outcome<string, LocationCode> {
  return looking(() => resolveDestination(env, repository));
}

/** Whether the repository already has a store; refuses what a store may not be. */
export function storeExists(
  env: Env,
  repository: string,
): Outcome<boolean, LocationCode> {
  return looking(() => {
    const dir = resolveDestination(env, repository);
    return dir.ok
      ? ok(entry(join(dir.value, DATABASE_FILE)) !== undefined)
      : dir;
  });
}

function resolveDestination(
  env: Env,
  repository: string,
): Outcome<string, LocationCode> {
  const target = destination(env, repository);
  if (entry(target)?.isSymbolicLink())
    return failed(
      "symlinked-store",
      `${target} is a link; the store must be a real directory`,
    );
  const resolved = resolveThroughLinks(target);
  if (!resolved.ok) return resolved;
  const tree = workingTreeAbove(resolved.value);
  if (tree !== null)
    return failed(
      "inside-working-tree",
      `${resolved.value} is inside the working tree at ${tree}; the store would be committable`,
    );
  return resolved;
}

function checkFiles(dir: string): Outcome<void, LocationCode> {
  for (const name of DATABASE_FILES) {
    const stat = entry(join(dir, name));
    if (stat !== undefined && (stat.isSymbolicLink() || !stat.isFile()))
      return failed("unsafe-file", `${join(dir, name)} is not a regular file`);
  }
  return ok(undefined);
}

/**
 * Remove the temporary report files an interrupted write left behind. Only
 * for a caller holding the store's write lock, under which every report is
 * written, so it never takes another writer's file.
 */
export function sweepTemporaries(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (!TEMP_FILE.test(name)) continue;
    const stat = entry(join(dir, name));
    if (stat !== undefined && !stat.isDirectory()) unlinkSync(join(dir, name));
  }
}

/**
 * Resolve, check, create and re-check the store directory; return the
 * resolved path, the only one to use afterwards.
 */
export function prepareStoreDirectory(
  env: Env,
  repository: string,
): Outcome<string, LocationCode> {
  const resolved = resolveStoreDirectory(env, repository);
  if (!resolved.ok) return resolved;
  const dir = resolved.value;
  const made = attempt<void, "unusable-location">(
    "unusable-location",
    `cannot create ${dir}`,
    () => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    },
  );
  if (!made.ok) return made;
  return looking(() => {
    const stat = entry(dir);
    if (stat === undefined || !stat.isDirectory() || stat.isSymbolicLink())
      return failed("unusable-location", `${dir} is not a directory`);
    const files = checkFiles(dir);
    return files.ok ? ok(dir) : files;
  });
}

/** Make the database and its siblings owner-only once they exist. Throws, so only under `locked`. */
export function restrictFiles(dir: string): void {
  for (const name of DATABASE_FILES)
    if (entry(join(dir, name))?.isFile()) chmodSync(join(dir, name), 0o600);
}

/** Remove a file if present, never following a link. Throws, so only under `locked`. */
export function removeFile(path: string): void {
  if (entry(path) !== undefined) unlinkSync(path);
}

/** Where a study keeps its own files, beside the database. */
export const studyDirectory = (dir: string, study: string): string =>
  join(dir, "studies", study);

/** The one file of a study that quotes the text of its findings, for the person who grades them. */
export const PACKET_FILE = "packet.json";
const PACKET_FILES = /^(?:packet\.json|\.packet\.json\.[0-9a-f]+\.tmp)$/;

/** The text of a grader's evidence and reasons, which expires while the verdicts stay. */
export const GRADES_TEXT_FILE = "grades-text.json";
const GRADE_TEXT_FILES =
  /^(?:grades-text\.json|\.grades-text\.json\.[0-9a-f]+\.tmp)$/;

/** Remove every grader's text of its evidence and reasons, keeping the durable verdicts. Throws, so only under `locked`. */
export function removeGradeTexts(dir: string): void {
  removeStudyFiles(dir, GRADE_TEXT_FILES);
}

/** Remove every file of every study of `dir` whose name matches `pattern`. Throws, so only under `locked`. */
function removeStudyFiles(dir: string, pattern: RegExp): void {
  const studies = join(dir, "studies");
  if (entry(studies)?.isDirectory() !== true) return;
  for (const study of readdirSync(studies)) {
    const own = join(studies, study);
    if (entry(own)?.isDirectory() !== true) continue;
    for (const name of readdirSync(own))
      if (pattern.test(name)) removeFile(join(own, name));
  }
}

/**
 * Remove every study's grading packet, and what an interrupted write of one
 * left, since a packet quotes the text an expiry clears. Throws, so only
 * under `locked`.
 */
export function removePackets(dir: string): void {
  removeStudyFiles(dir, PACKET_FILES);
}

/** Whether `path` is a regular file that already holds `content`; false when it cannot be read, or is a link. */
export function holdsContent(path: string, content: string): boolean {
  const stat = entry(path);
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile())
    return false;
  const read = attempt("unreadable", `${path} cannot be read`, () =>
    readFileSync(path, "utf8"),
  );
  return read.ok && read.value === content;
}

/** Write `content` to `name` in `dir` through an exclusive temporary file and a rename. */
export function writeAtomically(
  dir: string,
  name: string,
  content: string,
): Outcome<void, "write-failed"> {
  const temporary = join(dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  return attempt("write-failed", `cannot write ${join(dir, name)}`, () => {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temporary, join(dir, name));
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch (cleanup) {
        swallow(cleanup, "the next report sweeps the temporary file");
      }
      throw error;
    }
  });
}
