// Scope: the installed dependency directories a prepared worktree may hold
// without the commit naming them. An installation names directories (such as
// `node_modules`) by name; one counts only when it is a real directory that
// git ignores and the index names nothing below. Everything below it is
// recorded in the scan's identity maps, so the handoff rechecks it, and must
// stay inside the workspace: links lead to places inside it, and no file is
// shared by a hard link with a place outside the accepted directories.
// Contents are not checked against a lockfile; the dispatcher vouches for them.
import {
  type BigIntStats,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { digestOf } from "./digest.ts";
import type { GitIgnore } from "./git-ignore.ts";
import { type Identity, identityOf, identityText } from "./identity.ts";
import { errorName } from "./refusal.ts";
import { type Checkpoint, checkPoint, yieldInput } from "./time.ts";

export interface DependencyOptions {
  /** The directory names the installation accepts. */
  readonly names: readonly string[];
  readonly workspace: string;
  readonly ignore: GitIgnore;
  /** The paths the index names; read only when a candidate directory turns up. */
  readonly indexPaths: () => Iterable<string>;
  /** The scan's maps, which every entry below an accepted directory is added to. */
  readonly identities: Map<string, Identity>;
  readonly links: Map<string, string>;
  readonly checkpoint?: Checkpoint | undefined;
}

/** What became of an untracked directory with a configured name. */
export interface Placement {
  /** It is a dependency directory, fully recorded. */
  readonly accepted: boolean;
  /** It cannot be accepted and the order is refused for this reason. */
  readonly problem?: string;
}

const WALK_ON: Placement = { accepted: false };
const ACCEPTED: Placement = { accepted: true };
const refused = (problem: string): Placement => ({ accepted: false, problem });

/** The most links a path may pass through, as in the kernel's own limit. */
const MAX_HOPS = 40;

type Leads = "inside" | "outside" | "loop" | "git" | "unreadable";

function isMissing(error: unknown): boolean {
  const name = errorName(error);
  return name === "ENOENT" || name === "ENOTDIR";
}

/** Where to start and what is left of a link's `target`, or `undefined` when it names a place outside. */
function startOf(
  target: string,
  from: readonly string[],
  roots: readonly string[],
): { readonly at: string[]; readonly rest: string } | undefined {
  if (!isAbsolute(target)) return { at: [...from], rest: target };
  for (const root of roots) {
    if (target === root || target.startsWith(`${root}/`))
      return { at: [], rest: target.slice(root.length) };
  }
  return undefined;
}

/** Where a link walk stands: the real place so far, what is left to take, and how many links it has followed. */
interface LinkWalk {
  at: string[];
  readonly pending: string[];
  hops: number;
  missing: boolean;
}

/** Follows the link `name` below `walk.at`; a verdict when the walk ends there. */
function followLink(
  workspace: string,
  roots: readonly string[],
  walk: LinkWalk,
  name: string,
): Leads | undefined {
  if (++walk.hops > MAX_HOPS) return "loop";
  let next: string;
  try {
    next = readlinkSync(join(workspace, ...walk.at, name));
  } catch {
    return "unreadable";
  }
  const again = startOf(next, walk.at, roots);
  if (again === undefined) return "outside";
  walk.at = again.at;
  walk.pending.push(...again.rest.split("/").reverse());
  return undefined;
}

/** Takes one component of a link's text; a verdict when the walk ends there. */
function takeComponent(
  workspace: string,
  roots: readonly string[],
  walk: LinkWalk,
  name: string,
): Leads | undefined {
  if (name === "" || name === ".") return undefined;
  if (name === "..") {
    if (walk.at.length === 0) return "outside";
    walk.at.pop();
    return undefined;
  }
  if (walk.missing) {
    walk.at.push(name);
    return undefined;
  }
  let stat: BigIntStats;
  try {
    stat = lstatSync(join(workspace, ...walk.at, name), { bigint: true });
  } catch (error) {
    if (!isMissing(error)) return "unreadable";
    walk.missing = true;
    walk.at.push(name);
    return undefined;
  }
  if (!stat.isSymbolicLink()) {
    walk.at.push(name);
    return undefined;
  }
  return followLink(workspace, roots, walk, name);
}

/**
 * Where a link whose directory is `from` and whose text is `target` leads,
 * resolved a component at a time, with `..` taken after any link before it
 * has been followed. A place that does not exist yet counts as it would be
 * written; every link on the way counts as a hop.
 */
function whereLinkLeads(
  workspace: string,
  roots: readonly string[],
  from: readonly string[],
  target: string,
): Leads {
  const start = startOf(target, from, roots);
  if (start === undefined) return "outside";
  const walk: LinkWalk = {
    at: start.at,
    pending: start.rest.split("/").reverse(),
    hops: 0,
    missing: false,
  };
  for (
    let name = walk.pending.pop();
    name !== undefined;
    name = walk.pending.pop()
  ) {
    const ended = takeComponent(workspace, roots, walk, name);
    if (ended !== undefined) return ended;
  }
  return walk.at[0] === ".git" ? "git" : "inside";
}

interface SharedFile {
  readonly path: string;
  readonly links: bigint;
  seen: number;
}

export class Dependencies {
  readonly #options: DependencyOptions;
  readonly #names: ReadonlySet<string>;
  readonly #shared = new Map<string, SharedFile>();
  readonly #lines: string[] = [];
  #roots: readonly string[] | undefined;
  #indexDirs: Set<string> | undefined;

  constructor(options: DependencyOptions) {
    this.#options = options;
    this.#names = new Set(options.names);
  }

  /** Whether `name` is a directory name the installation accepts. */
  isNamed(name: string): boolean {
    return this.#names.has(name);
  }

  /** Why an untracked entry at `path` refuses the order. */
  untrackedProblem(path: string, name: string, isLink: boolean): string {
    if (isLink && this.isNamed(name))
      return `has ${path}, a link; a dependency directory must be a real directory of the workspace, not a link`;
    const ignored = this.#options.ignore.check(path, false);
    if (!ignored.ok) return ignored.problem;
    return ignored.ignored
      ? `has a file ignored by git at ${path}, which only an installed dependency directory may hold`
      : `has an untracked file ${path}`;
  }

  /** Whether the index names anything below the directory `path`. */
  #indexHolds(path: string): boolean {
    if (this.#indexDirs === undefined) {
      const dirs = new Set<string>();
      for (const entry of this.#options.indexPaths()) {
        for (
          let slash = entry.lastIndexOf("/");
          slash > 0;
          slash = entry.lastIndexOf("/", slash - 1)
        ) {
          const dir = entry.slice(0, slash);
          if (dirs.has(dir)) break;
          dirs.add(dir);
        }
      }
      this.#indexDirs = dirs;
    }
    return this.#indexDirs.has(path);
  }

  /** Records and checks the untracked directory `path` at `full`, when it is a dependency directory. */
  async accept(path: string, full: string): Promise<Placement> {
    if (this.#indexHolds(path)) return WALK_ON;
    const ignored = this.#options.ignore.check(path, true);
    if (!ignored.ok) return refused(ignored.problem);
    if (!ignored.ignored) return WALK_ON;
    const stack = [{ dir: full, prefix: path }];
    let visited = 0;
    while (stack.length > 0) {
      checkPoint(this.#options.checkpoint);
      const at = stack.pop() as { dir: string; prefix: string };
      let names: string[];
      try {
        names = readdirSync(at.dir);
      } catch (error) {
        return refused(`cannot be read (${errorName(error)})`);
      }
      for (const name of names) {
        if (++visited % 32 === 0) await yieldInput();
        const found = this.#record(at, name, stack);
        if (found !== undefined) return refused(found);
      }
    }
    return ACCEPTED;
  }

  /** Records the entry `name` of `at`; why it cannot be accepted, or `undefined`. */
  #record(
    at: { readonly dir: string; readonly prefix: string },
    name: string,
    stack: { dir: string; prefix: string }[],
  ): string | undefined {
    checkPoint(this.#options.checkpoint);
    const path = `${at.prefix}/${name}`;
    const full = join(at.dir, name);
    let stat: BigIntStats;
    try {
      stat = lstatSync(full, { bigint: true });
    } catch (error) {
      return `cannot read ${path} (${errorName(error)})`;
    }
    const identity = identityOf(stat);
    this.#options.identities.set(path, identity);
    if (stat.isDirectory()) {
      stack.push({ dir: full, prefix: path });
      this.#lines.push(`${path}\0${identityText(identity)}`);
      return undefined;
    }
    if (stat.isSymbolicLink())
      return this.#recordLink(at, name, path, identity);
    if (!stat.isFile())
      return `has ${path}, which is neither a file, a directory nor a link`;
    this.#lines.push(`${path}\0${identityText(identity)}`);
    this.#countHardLinks(path, stat);
    return undefined;
  }

  /** Records a link below an accepted directory; why it may not be there, or `undefined`. */
  #recordLink(
    at: { readonly dir: string; readonly prefix: string },
    name: string,
    path: string,
    identity: Identity,
  ): string | undefined {
    let target: string;
    try {
      target = readlinkSync(join(at.dir, name));
    } catch (error) {
      return `cannot read ${path} (${errorName(error)})`;
    }
    this.#options.links.set(path, target);
    this.#lines.push(`${path}\0${identityText(identity)}\0${target}`);
    const leads = whereLinkLeads(
      this.#options.workspace,
      this.#rootNames(),
      at.prefix.split("/"),
      target,
    );
    switch (leads) {
      case "inside":
        return undefined;
      case "loop":
        return `has the link ${path}, which loops`;
      case "git":
        return `has the link ${path} to ${target}, which leads into .git`;
      case "unreadable":
        return `cannot follow the link ${path} to ${target}`;
      default:
        return `has the link ${path} to ${target}, which leads outside the workspace`;
    }
  }

  /** The workspace's name as given and as the file system spells it. */
  #rootNames(): readonly string[] {
    if (this.#roots === undefined) {
      const { workspace } = this.#options;
      let real = workspace;
      try {
        real = realpathSync(workspace);
      } catch {
        // The workspace was just read; the name as given stands.
      }
      this.#roots = real === workspace ? [real] : [real, workspace];
    }
    return this.#roots;
  }

  #countHardLinks(path: string, stat: BigIntStats): void {
    if (stat.nlink <= 1n) return;
    const key = `${stat.dev}:${stat.ino}`;
    const known = this.#shared.get(key);
    if (known === undefined)
      this.#shared.set(key, { path, links: stat.nlink, seen: 1 });
    else known.seen += 1;
  }

  /** Why an accepted file is shared with a place outside the accepted directories, or `undefined`. */
  finish(): string | undefined {
    for (const file of this.#shared.values()) {
      if (BigInt(file.seen) < file.links)
        return `has ${file.path}, a file shared by a hard link with a place outside the dependency directories; prepare the worktree with copies of the files, not hard links`;
    }
    return undefined;
  }

  /** A digest of every entry accepted below a dependency directory, as the scan saw it. */
  digest(): string {
    return digestOf([...this.#lines].sort().join("\n"));
  }
}
