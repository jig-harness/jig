/**
 * Which of a worktree's ignored content a rule accounts for. Ignored content
 * is the one part of a worktree git cannot give back, so only content
 * marked or declared as rebuildable or disposable is set aside, each
 * path with the rule that set it aside; everything else stays `other`, which
 * vetoes collection unless it is preserved first.
 */
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { detectPackageManager } from "../../shared/detect/package-manager.ts";
import {
  CACHEDIR_TAG,
  CACHEDIR_TAG_SIGNATURE,
  HANDOFF_MACHINE_BLOCK,
  SCRATCH_DIR,
} from "../../../../../plugin/shared/disposable-mark.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { DEFAULT_REGENERABLE_PATHS } from "../../shared/gc-regenerable-paths.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";

/**
 * The rule that set an ignored path aside:
 * - `regenerable-path`: a literal path the repository declares regenerable;
 * - `cache-tag`: under a directory holding a `CACHEDIR.TAG` with its
 *   signature, the mark Jig's working directories and other tools' caches
 *   carry;
 * - `jig-scratch`: under `.context/scratch/`, where Jig's procedures write
 *   the files they never need again;
 * - `drive-handoff`: a drive handoff (`.context/pr-drive-<PR>.md`) whose
 *   machine block the drive wrote;
 * - `tracked-link`: a symbolic link whose target, resolved without leaving
 *   the worktree, is a path Git tracks at the worktree's HEAD; the link
 *   holds no data and its target comes back with a checkout;
 * - `process-context`: under `.context/` in a checkout the dispatched
 *   process runtime owns, where its agents write their working files, and
 *   neither a retained record nor unreadable;
 * - `empty`: a directory with nothing in it.
 */
export type SetAsideRule =
  | "verified-file"
  | "regenerable-path"
  | "cache-tag"
  | "jig-scratch"
  | "drive-handoff"
  | "tracked-link"
  | "process-context"
  | "empty";
export interface SetAside {
  path: string;
  rule: SetAsideRule;
}
/**
 * Ignored paths by what accounts for them: `rebuildable`, a detected package
 * manager's dependency directory, rebuilt from a tracked lockfile;
 * `setAside`, content marked or declared disposable; `other`,
 * everything else, which no rule accounts for.
 */
export interface IgnoredContent {
  rebuildable: string[];
  setAside: SetAside[];
  other: string[];
  /** Paths that could not be inspected, with the filesystem error that kept them. */
  unreadable?: string[];
}
/** The ignored-content scan's failure once its deadline has passed. */
type Late = { ok: false; failure: { code: "timed-out"; reason: string } };
function late(deadline: number): Late | null {
  return currentMs() > deadline
    ? failed("timed-out", "Ignored-content scan exceeded its deadline")
    : null;
}
function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}
/** Whether `path` is a regular file, never following a link. */
function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}
/** Whether `path` is a directory, never following a link. */
function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}
/** The first `length` bytes of a regular file, as text. */
function head(path: string, length: number): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
/** Whether a directory carries a cache directory tag with its signature. */
function cacheTagged(directory: string): boolean {
  const tag = join(directory, CACHEDIR_TAG);
  return (
    isFile(tag) &&
    head(tag, CACHEDIR_TAG_SIGNATURE.length) === CACHEDIR_TAG_SIGNATURE
  );
}
/** The rule that marks one directory (a path relative to `root`, no trailing slash) as disposable. */
function directoryMark(root: string, directory: string): SetAsideRule | null {
  const absolute = join(root, directory);
  if (!isDirectory(absolute)) return null;
  if (directory === SCRATCH_DIR) return "jig-scratch";
  if (cacheTagged(absolute)) return "cache-tag";
  return null;
}
/** The mark of the nearest marked directory above an entry, if any. */
function ancestorMark(
  root: string,
  entry: string,
  marks: Map<string, SetAsideRule | null>,
): SetAsideRule | null {
  const parts = entry.replace(/\/$/, "").split("/");
  for (let depth = 1; depth < parts.length; depth++) {
    const directory = parts.slice(0, depth).join("/");
    if (!marks.has(directory))
      marks.set(directory, directoryMark(root, directory));
    const mark = marks.get(directory);
    if (mark) return mark;
  }
  return null;
}
/** Whether a file is a drive handoff the drive wrote. */
function driveHandoff(root: string, entry: string): boolean {
  if (!/^\.context\/pr-drive-\d+\.md$/.test(entry)) return false;
  const path = join(root, entry);
  return (
    isFile(path) &&
    head(path, 4096).split(/\r?\n/).includes(HANDOFF_MACHINE_BLOCK)
  );
}
/**
 * Whether `directory` (a path under `root`) holds nothing but dependency
 * directories: the shape of a wholly ignored workspace folder that git
 * reports as one collapsed entry, hiding the `node_modules` inside it. A
 * symbolic link or any other file is local state and fails it. The walk
 * is bounded by `deadline` (checked on entering a directory and per entry,
 * like `worktreeActivity`) and fails `timed-out` when it passes, so a huge
 * ignored cache cannot hold the collector.
 */
function onlyDependencyDirectories(
  directory: string,
  deadline: number,
): Outcome<boolean, "timed-out"> {
  const entering = late(deadline);
  if (entering) return entering;
  const children = readdirSync(directory);
  if (children.length === 0) return ok(false);
  for (const child of children) {
    const passed = late(deadline);
    if (passed) return passed;
    const path = join(directory, child);
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return ok(false);
    if (child === "node_modules") continue;
    const nested = onlyDependencyDirectories(path, deadline);
    if (!nested.ok || !nested.value) return nested;
  }
  return ok(true);
}
/** Whether the root holds a manifest and a recognised lockfile to rebuild from. */
function rebuildInputs(root: string): boolean {
  if (detectPackageManager(root).found === null) return false;
  return isFile(join(root, "package.json"));
}
/**
 * Whether one ignored entry is a dependency directory: a directory named
 * `node_modules`, or a collapsed one holding nothing but dependency
 * directories.
 */
function dependencyEntry(
  root: string,
  path: string,
  deadline: number,
): Outcome<boolean, "timed-out"> {
  if (!path.endsWith("/")) return ok(false);
  const directory = path.slice(0, -1);
  if (directory.split("/").pop() === "node_modules") return ok(true);
  return onlyDependencyDirectories(join(root, directory), deadline);
}
/** The most links one chain may follow before it is not a tracked link. */
const MAX_LINK_HOPS = 40;
interface Scan {
  root: string;
  inputs: boolean;
  deadline: number;
  marks: Map<string, SetAsideRule | null>;
  regenerable: readonly string[];
  tracked: ReadonlySet<string>;
  verified: ReadonlyMap<string, boolean>;
  processOwned: boolean;
  /** The worktree's real path, read on the first link. */
  realRoot?: string;
}
interface LinkWalk {
  root: string;
  current: string;
  hops: number;
  enteredRoot: boolean;
  allowAbsolutePrefix: boolean;
  pending: string[];
}
/** The path of `target` inside `root`, `/`-separated, or null when it lies outside. */
function inside(root: string, target: string): string | null {
  const path = relative(root, target);
  if (path === "" || path === ".." || path.startsWith(`..${sep}`)) return null;
  if (isAbsolute(path)) return null;
  return path.split(sep).join("/");
}
/** Queue a link target without normalizing its components ahead of the walk. */
function followLink(walk: LinkWalk, at: string): boolean {
  if (walk.hops++ >= MAX_LINK_HOPS) return false;
  const target = readlinkSync(at);
  if (walk.hops === 1) {
    walk.allowAbsolutePrefix = isAbsolute(target);
    if (walk.allowAbsolutePrefix) walk.enteredRoot = false;
  }
  if (isAbsolute(target)) {
    walk.allowAbsolutePrefix = true;
    const root = parse(target).root;
    walk.current = root;
    walk.enteredRoot = false;
    walk.pending.unshift(...target.slice(root.length).split(sep));
  } else {
    walk.current = dirname(at);
    if (contains(walk.root, walk.current)) walk.enteredRoot = true;
    walk.pending.unshift(...target.split(sep));
  }
  return true;
}
/** Whether `ancestor` contains `path`, including when both are the same path. */
function contains(ancestor: string, path: string): boolean {
  return ancestor === path || inside(ancestor, path) !== null;
}
/** Whether the component the filesystem next visits keeps this link in its worktree. */
function visitLinkComponent(walk: LinkWalk, part: string): boolean {
  if (part === "" || part === ".") return lstatSync(walk.current).isDirectory();
  if (part === "..") {
    if (!lstatSync(walk.current).isDirectory()) return false;
    walk.current = dirname(walk.current);
    return contains(walk.root, walk.current);
  }
  const next = join(walk.current, part);
  const stat = lstatSync(next);
  if (stat.isSymbolicLink()) {
    if (!walk.enteredRoot) {
      const resolved = realpathSync(next);
      if (!contains(resolved, walk.root)) return false;
      walk.current = resolved;
      walk.enteredRoot = contains(walk.root, resolved);
      return true;
    }
    return followLink(walk, next);
  }
  const resolved = realpathSync(next);
  if (contains(walk.root, resolved)) {
    walk.current = resolved;
    walk.enteredRoot = true;
    return true;
  }
  if (
    !walk.allowAbsolutePrefix ||
    walk.enteredRoot ||
    !contains(resolved, walk.root)
  )
    return false;
  walk.current = resolved;
  return true;
}
/** Follow a link target in filesystem order, including intermediate links. */
function targetStaysInside(walk: LinkWalk, link: string): boolean {
  if (!followLink(walk, link)) return false;
  while (walk.pending.length > 0) {
    if (!visitLinkComponent(walk, walk.pending.shift() as string)) return false;
  }
  return true;
}
/**
 * Whether an entry is a symbolic link to a path Git tracks in the same
 * worktree: its own target must lie inside the worktree, and so must the
 * path it finally resolves to, which must be tracked at HEAD. A link to an
 * ignored or untracked path, outside the worktree, or to nothing is not.
 */
function trackedLink(scan: Scan, entry: string): boolean {
  if (scan.tracked.size === 0) return false;
  const link = join(scan.root, entry);
  if (!lstatSync(link).isSymbolicLink()) return false;
  scan.realRoot ??= realpathSync(scan.root);
  const walk: LinkWalk = {
    root: scan.realRoot,
    current: realpathSync(dirname(link)),
    hops: 0,
    enteredRoot: false,
    allowAbsolutePrefix: false,
    pending: [],
  };
  if (!targetStaysInside(walk, link)) return false;
  // A dangling or looping link throws here, and the entry is named. `current`
  // has no remaining link components, so this is the tracked file's path.
  const path = inside(scan.realRoot, realpathSync(walk.current));
  return path !== null && scan.tracked.has(path);
}
function empty(): IgnoredContent {
  return { rebuildable: [], setAside: [], other: [] };
}
function merge(into: IgnoredContent, from: IgnoredContent): void {
  into.rebuildable.push(...from.rebuildable);
  into.setAside.push(...from.setAside);
  into.other.push(...from.other);
  if (from.unreadable?.length) {
    if (into.unreadable === undefined) into.unreadable = [];
    into.unreadable.push(...from.unreadable);
  }
}
/**
 * A collapsed directory no mark covers, read entry by entry so that marked
 * content inside it is set aside and the rest is named. A subtree nothing in
 * accounts for stays one entry, so a reason names it once.
 */
function unmarkedDirectory(
  scan: Scan,
  entry: string,
): Outcome<IgnoredContent, "timed-out"> {
  const entering = late(scan.deadline);
  if (entering) return entering;
  const directory = entry.slice(0, -1);
  const children = readdirSync(join(scan.root, directory));
  if (children.length === 0)
    return ok({ ...empty(), setAside: [{ path: entry, rule: "empty" }] });
  const found = empty();
  for (const child of children.sort()) {
    const passed = late(scan.deadline);
    if (passed) return passed;
    const path = `${directory}/${child}`;
    const nested = readableEntry(
      scan,
      isDirectory(join(scan.root, path)) ? `${path}/` : path,
      false,
    );
    if (!nested.ok) return nested;
    merge(found, nested.value);
  }
  if (
    !(scan.processOwned && directory === ".context") &&
    found.rebuildable.length === 0 &&
    found.setAside.length === 0 &&
    found.unreadable === undefined
  )
    return ok({ ...empty(), other: [entry] });
  return ok(found);
}
/**
 * One entry, where a path the platform cannot read (no permission, gone
 * since git listed it) is content no rule accounts for: it is named and
 * vetoes, rather than failing the whole proof.
 */
function readableEntry(
  scan: Scan,
  entry: string,
  checkAncestors: boolean,
): Outcome<IgnoredContent, "timed-out"> {
  try {
    return classifyEntry(scan, entry, checkAncestors);
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
    return ok({
      ...empty(),
      other: [entry],
      unreadable: [`${entry}: ${(error as NodeJS.ErrnoException).code}`],
    });
  }
}
/** A declared root and every ancestor must be real directories, never links. */
function declaredEntry(scan: Scan, entry: string): boolean {
  const path = entry.replace(/\/$/, "");
  if (
    !scan.regenerable.some(
      (root) => path === root || path.startsWith(`${root}/`),
    )
  )
    return false;
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const stat = lstatSync(join(scan.root, ...parts.slice(0, depth)));
    if (stat.isSymbolicLink() || (depth < parts.length && !stat.isDirectory()))
      return false;
  }
  return true;
}
/** The rule that sets aside one entry that is not a directory, if any. */
function fileRule(scan: Scan, entry: string): SetAsideRule | null {
  if (driveHandoff(scan.root, entry)) return "drive-handoff";
  if (trackedLink(scan, entry)) return "tracked-link";
  return null;
}
/**
 * The records under `.context/` a dispatched checkout keeps in place: a
 * filing whose tracker write failed, the record that restores moved
 * tracker fields, findings awaiting their tracker comment, and the
 * sources of decision and explainer sheets, the only copy when the tracker
 * could not hold the sheet, the intent chain a pickup pinned, and a
 * red-team run's plan and findings.
 */
const RETAINED_CONTEXT = [
  "unfiled",
  "facet-move",
  "scout-findings.md",
  "decide",
  "explain",
  "intent-chain",
  "red-team",
] as const;
const RETAINED_CONTEXT_SET: ReadonlySet<string> = new Set(RETAINED_CONTEXT);
/** Whether an entry is, or lies under, a record a dispatched checkout keeps. */
export function retainedContextPath(entry: string): boolean {
  const [directory, name] = entry.split("/");
  return directory === ".context" && RETAINED_CONTEXT_SET.has(name ?? "");
}

/** Whether a dispatched context directory contains a record the collector must keep. */
function hasRetainedContextPath(scan: Scan): boolean {
  for (const name of RETAINED_CONTEXT) {
    try {
      lstatSync(join(scan.root, ".context", name));
      return true;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return false;
}

/** Classify process-owned context without letting a disposable mark hide retained records. */
function processContext(
  scan: Scan,
  entry: string,
): Outcome<IgnoredContent, "timed-out"> | null {
  if (!scan.processOwned || !entry.startsWith(".context/")) return null;
  if (retainedContextPath(entry)) return ok({ ...empty(), other: [entry] });
  if (entry !== ".context/") return null;
  if (!hasRetainedContextPath(scan)) {
    const mark = directoryMark(scan.root, ".context");
    if (mark)
      return ok({ ...empty(), setAside: [{ path: entry, rule: mark }] });
  }
  const listed = unmarkedDirectory(scan, entry);
  return listed.ok ? ok(collapseContext(scan, entry, listed.value)) : listed;
}

/** Whether an entry is a dispatched checkout's working content under `.context/`. */
function disposableContextEntry(scan: Scan, entry: string): boolean {
  return (
    scan.processOwned &&
    entry.startsWith(".context/") &&
    entry !== ".context/" &&
    !retainedContextPath(entry)
  );
}
/**
 * In a dispatched checkout, set aside the working content under `.context/`
 * no other rule accounted for: the agents' loose files and directories. A
 * directory is set aside whole once it was read without an error; an
 * unreadable path keeps its veto.
 */
function disposableContext(
  scan: Scan,
  entry: string,
  content: IgnoredContent,
): IgnoredContent {
  if (!disposableContextEntry(scan, entry) || content.unreadable !== undefined)
    return content;
  if (content.other.length > 0 && content.other.some((p) => p !== entry))
    return content;
  if (content.other.length === 0 && !allProcessContext(content)) return content;
  return {
    ...empty(),
    setAside: [{ path: entry, rule: "process-context" }],
  };
}

/** Whether every part set aside in a listing is working content of a process. */
function allProcessContext(content: IgnoredContent): boolean {
  return (
    content.setAside.length > 0 &&
    content.rebuildable.length === 0 &&
    content.setAside.every((part) => part.rule === "process-context")
  );
}

/**
 * Name the whole `.context/` directory once everything listed under it is
 * working content, so one receipt line stands for the many loose files.
 */
function collapseContext(
  scan: Scan,
  entry: string,
  content: IgnoredContent,
): IgnoredContent {
  if (content.unreadable !== undefined || content.other.length > 0)
    return content;
  if (!allProcessContext(content) || !scan.processOwned) return content;
  return { ...empty(), setAside: [{ path: entry, rule: "process-context" }] };
}

/** Classify a dependency directory when rebuild inputs prove it can be restored. */
function dependencyContent(
  scan: Scan,
  entry: string,
): Outcome<IgnoredContent, "timed-out"> | null {
  const dependency = scan.inputs
    ? dependencyEntry(scan.root, entry, scan.deadline)
    : ok(false);
  if (!dependency.ok) return dependency;
  return dependency.value ? ok({ ...empty(), rebuildable: [entry] }) : null;
}

/** A directory entry no ancestor mark covers: its own mark, else its contents. */
function directoryContent(
  scan: Scan,
  entry: string,
): Outcome<IgnoredContent, "timed-out"> {
  const own = directoryMark(scan.root, entry.slice(0, -1));
  if (own) return ok({ ...empty(), setAside: [{ path: entry, rule: own }] });
  const listed = unmarkedDirectory(scan, entry);
  return listed.ok ? ok(disposableContext(scan, entry, listed.value)) : listed;
}

/** One ignored entry, `/`-terminated when it is a directory. */
function classifyEntry(
  scan: Scan,
  entry: string,
  checkAncestors: boolean,
): Outcome<IgnoredContent, "timed-out"> {
  // Tracker records in a dispatched checkout stay retained even when a
  // disposable rule would otherwise account for their containing directory.
  const context = processContext(scan, entry);
  if (context) return context;
  const verified = scan.verified.get(entry.replace(/\/$/, ""));
  if (verified !== undefined)
    return ok(
      verified
        ? { ...empty(), setAside: [{ path: entry, rule: "verified-file" }] }
        : { ...empty(), other: [entry] },
    );
  if (declaredEntry(scan, entry))
    return ok({
      ...empty(),
      setAside: [{ path: entry, rule: "regenerable-path" }],
    });
  const dependency = dependencyContent(scan, entry);
  if (dependency) return dependency;
  const above = checkAncestors
    ? ancestorMark(scan.root, entry, scan.marks)
    : null;
  if (above)
    return ok({ ...empty(), setAside: [{ path: entry, rule: above }] });
  if (entry.endsWith("/")) return directoryContent(scan, entry);
  const rule = fileRule(scan, entry);
  if (rule) return ok({ ...empty(), setAside: [{ path: entry, rule }] });
  return ok(disposableContext(scan, entry, { ...empty(), other: [entry] }));
}
/**
 * Classify the ignored entries git lists for a worktree (`--directory`, so a
 * wholly ignored directory is one `/`-terminated entry). Dependency
 * directories count wherever they sit (a monorepo's nested `node_modules`
 * too), rebuildable from the root's `package.json` and the lockfile
 * `detectPackageManager` found; only a real directory counts, so an ignored
 * file or link named `node_modules` stays local state. A declaration covers
 * only its literal path and descendants, without following links. A mark counts only as
 * the writer leaves it: a tool's cache by the tag it writes inside its
 * directory, never by its own `.gitignore`, and Jig's own working files
 * by `.context/scratch/`, a tag, or a handoff's machine block. In a
 * checkout the dispatched process runtime owns (`processOwned`), the rest
 * of `.context/` is its agents' working content and is set aside too,
 * except the retained records `retainedContextPath` names. A link is
 * never followed for a mark; it is resolved only to tell whether it points
 * at a path in `tracked`, the paths (files and directories, relative to
 * `root`) Git tracks at the worktree's HEAD. The walk fails `timed-out`
 * once `deadline` passes.
 */
export function classifyIgnored(
  root: string,
  paths: string[],
  deadline = currentMs() + 30_000,
  regenerable: readonly string[] = DEFAULT_REGENERABLE_PATHS,
  tracked: ReadonlySet<string> = new Set(),
  processOwned = false,
  verified: ReadonlyMap<string, boolean> = new Map(),
): Outcome<IgnoredContent, "timed-out"> {
  const scan: Scan = {
    root,
    inputs: rebuildInputs(root),
    deadline,
    marks: new Map(),
    regenerable,
    tracked,
    verified,
    processOwned,
  };
  const content = empty();
  for (const path of paths) {
    const passed = late(deadline);
    if (passed) return passed;
    const entry = readableEntry(scan, path, true);
    if (!entry.ok) return entry;
    merge(content, entry.value);
  }
  return ok(content);
}
