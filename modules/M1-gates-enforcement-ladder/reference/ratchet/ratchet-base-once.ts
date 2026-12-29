// When the merge base has to be counted only once.
//
// The base is counted under its own configuration and under the head's. The
// second count repeats the first when the base already holds the head's
// configuration, which is read from the files here, and when each command
// counts the same on every run, which only its wiring can state
// (`repeatable`, for the versions of its tools that the named files pin). A
// change cannot state it for itself: the base's own wiring must say it too, of
// the same files as they are. Anything else, and any doubt, has the base
// counted twice.
import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import type { GitQueryFn } from "./ratchet-fast.ts";
import type { Counter, Measured, RatchetConfig } from "./ratchet-types.ts";

/** A larger file is not compared, so it counts as different. */
const MAX_COMPARED_BYTES = 16 * 1024 * 1024;

/**
 * The entry at `path` below `tree`, "absent" when there is none, or undefined
 * when a link is on the way or at its end: what it leads to is not the tree's.
 */
function entryAt(tree: string, path: string): Stats | "absent" | undefined {
  let at = tree;
  let entry: Stats | undefined;
  for (const segment of path.split("/")) {
    if (entry !== undefined && !entry.isDirectory()) return "absent";
    at = join(at, segment);
    entry = lstatSync(at, { throwIfNoEntry: false });
    if (entry === undefined) return "absent";
    if (entry.isSymbolicLink()) return undefined;
  }
  return entry;
}

/**
 * What a byte that is not UTF-8 reads as. A name that holds it may not lead
 * back to its entry, and two such names can read as the same text.
 */
const UNREADABLE = "\uFFFD";

function sameFolder(a: string, b: string, path: string): boolean {
  const names = readdirSync(join(a, path)).sort();
  const others = readdirSync(join(b, path)).sort();
  return (
    names.length === others.length &&
    names.every(
      (name, i) =>
        name === others[i] &&
        !name.includes(UNREADABLE) &&
        samePath(a, b, `${path}/${name}`),
    )
  );
}

/** Whether `path` holds the same entries, permissions and bytes in both trees. */
function samePath(a: string, b: string, path: string): boolean {
  const left = entryAt(a, path);
  const right = entryAt(b, path);
  if (left === undefined || right === undefined) return false;
  if (left === "absent" || right === "absent") return left === right;
  // The mode holds the entry's type too.
  if (left.mode !== right.mode) return false;
  if (left.isDirectory()) return sameFolder(a, b, path);
  return (
    left.isFile() &&
    left.size === right.size &&
    left.size <= MAX_COMPARED_BYTES &&
    readFileSync(join(a, path)).equals(readFileSync(join(b, path)))
  );
}

/** Whether the counter runs a command, whatever other fields it carries. */
const runsCommand = (
  counter: Counter,
): counter is Extract<Counter, { command: string[] }> =>
  counter.format !== "grep" && counter.format !== "file-lines";

/** The files that pin the tools of a command that counts the same on each run. */
export const pinsOf = (counter: Counter): readonly string[] =>
  runsCommand(counter) ? (counter.repeatable ?? []) : [];

/** Each path once, without those inside another one listed, which covers them. */
const outermost = (paths: readonly string[]): string[] =>
  [...new Set(paths)].filter(
    (path, _, all) => !all.some((other) => path.startsWith(`${other}/`)),
  );

/**
 * Whether `tree` holds the head's configuration and support files already (the
 * paths `copyHeadConfiguration` would copy, files git ignores included) and
 * every file that pins a command's tools as the head has it. Files that cannot
 * be read are not known to be the same, and one that is absent pins nothing.
 */
export function holdsHeadConfiguration(
  root: string,
  tree: string,
  config: RatchetConfig,
): boolean {
  const paths = [
    ...config.configs.map((c) => c.path),
    ...(config.support ?? []),
  ];
  const pins = config.counters.flatMap(pinsOf);
  try {
    return (
      outermost([...paths, ...pins]).every((path) =>
        samePath(root, tree, path),
      ) && pins.every((path) => entryAt(tree, path) !== "absent")
    );
  } catch (error) {
    swallow(error, "the base is counted twice, and the copy reports the fault");
    return false;
  }
}

/** What the wiring states of a command: how it runs, and what pins its tools. */
const statedOf = (counter: Counter): string | undefined =>
  runsCommand(counter) && pinsOf(counter).length > 0
    ? JSON.stringify([counter.command, counter.repeatable])
    : undefined;

/** Whether the head's and the base's wiring state the same of every command: that it counts the same on each run. */
const allRepeatable = (
  config: RatchetConfig,
  baseWiring: RatchetConfig | undefined,
): boolean =>
  config.counters.every(
    (now) =>
      !runsCommand(now) ||
      (statedOf(now) !== undefined &&
        baseWiring?.counters.some(
          (before) =>
            before.name === now.name && statedOf(before) === statedOf(now),
        )),
  );

/** What `git status` shows in `tree` that is not as its commit has it. An empty folder is not shown. */
const strayFiles = (tree: string, git: GitQueryFn): string | undefined =>
  git(["status", "--porcelain", "-z", "-uall", "--ignored"], tree);

function allMeasured(
  results: Map<string, Measured | Error>,
): Map<string, Measured> | undefined {
  const measured = new Map<string, Measured>();
  for (const [name, result] of results) {
    if (result instanceof Error) return undefined;
    measured.set(name, result);
  }
  return measured;
}

/**
 * Call this before the base at `tree` is counted under its own configuration,
 * and the answer with those counts. It returns them when a count under the
 * head's configuration would repeat them, else undefined: also when a counter
 * failed, so that its second run reports the failure, when git shows that a
 * command changed the tree in spite of its wiring, and when the head's
 * configuration changed while the base was counted.
 */
export function countedOnce(options: {
  root: string;
  tree: string;
  config: RatchetConfig;
  /** The base's own wiring. */
  wiring: RatchetConfig | undefined;
  git: GitQueryFn;
}): (own: Map<string, Measured | Error>) => Map<string, Measured> | undefined {
  const { root, tree, config, wiring, git } = options;
  const before =
    allRepeatable(config, wiring) && holdsHeadConfiguration(root, tree, config)
      ? strayFiles(tree, git)
      : undefined;
  return (own) =>
    before !== undefined &&
    strayFiles(tree, git) === before &&
    holdsHeadConfiguration(root, tree, config)
      ? allMeasured(own)
      : undefined;
}
