// Scope: the input model of a generated-file check, the files whose change
// can alter what the check reports. The gate planner (scripts/gates-scope.ts)
// skips a check only when a change touches none of them, and the read audit
// (scripts/trace-reads.ts) holds the model to what the check is seen to read.
//
// A check's inputs are the union of:
//   * its entry's declared `source` globs and its `outputs`, including trees
//     declared through a generated-tree marker;
//   * its code: every repository file the check command names, the files
//     they reach through relative imports (static, re-exports and literal
//     dynamic imports), and every file beside each of them, so a sibling a
//     module resolver probes for (`x.tsx` beside `x.ts`) is an input too;
//   * every directory the command names, with all it holds;
//   * the global inputs every check shares (`GLOBAL_INPUTS`): the toolchain
//     pins, the package manifests and lockfile, and the configuration Bun
//     and git read on every run.
//
// The model is read from a tree: the base revision's objects for the planner,
// the working tree for the audit. Every doubt is a forced run: a symlink in
// the code's path, a relative import that names no file, or a code file that
// does not parse makes the check's inputs everything.
import { posix } from "node:path";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { generatedTreeDirectory } from "../modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts";

/** What a tree holds at a path. */
export type Kind = "file" | "link" | "dir" | "other";

/** A repository tree: the kind of each path and the text of its files. */
export interface Tree {
  kind(path: string): Kind | undefined;
  read(path: string): string;
  /** Reads `paths` ahead in one batch, for a tree where a read costs a process. */
  prefetch?(paths: readonly string[]): void;
  /** Every file path, tracked and untracked alike, no directories. */
  files(): string[];
}

function spawnGit(root: string, args: string[], input?: string): Buffer {
  const result = Bun.spawnSync(["git", "-C", root, ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.exitCode !== 0)
    throw new TreeError(
      `git ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.toString().trim()}`,
    );
  return result.stdout;
}

/** A git command that failed, or a tree that lacks what was asked of it. */
export class TreeError extends Error {}

/** The git output `args` print, as text. */
export function git(root: string, args: string[]): string {
  return spawnGit(root, args).toString();
}

const KIND_BY_MODE: Record<string, Kind> = {
  "100644": "file",
  "100755": "file",
  "120000": "link",
  "040000": "dir",
};

function withAncestors(kinds: Map<string, Kind>): void {
  for (const path of [...kinds.keys()]) {
    let dir = posix.dirname(path);
    while (dir !== "." && !kinds.has(dir)) {
      kinds.set(dir, "dir");
      dir = posix.dirname(dir);
    }
  }
}

/**
 * The tree of commit `rev` in the repository at `root`, read from git's
 * objects: no checkout, so a symlink is a link entry and never followed.
 */
export function revisionTree(root: string, rev: string): Tree {
  const kinds = new Map<string, Kind>();
  const listing = git(root, ["ls-tree", "-r", "-t", "-z", "--full-tree", rev]);
  for (const record of listing.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const mode = record.slice(0, record.indexOf(" "));
    kinds.set(record.slice(tab + 1), KIND_BY_MODE[mode] ?? "other");
  }
  const texts = new Map<string, string>();
  return {
    kind: (path) => kinds.get(path),
    prefetch(paths) {
      // One git process per wave of imports, and only for the files reached.
      const wanted = paths.filter(
        (path) => kinds.get(path) === "file" && !texts.has(path),
      );
      for (const batch of chunks(wanted, PREFETCH_BATCH))
        for (const [p, text] of catFiles(root, rev, batch)) texts.set(p, text);
    },
    read(path) {
      if (kinds.get(path) !== "file")
        throw new TreeError(`${path} is not a file at ${rev}`);
      let text = texts.get(path);
      if (text === undefined) {
        text = spawnGit(root, [
          "cat-file",
          "blob",
          `${rev}:${path}`,
        ]).toString();
        texts.set(path, text);
      }
      return text;
    },
    files: () =>
      [...kinds].filter(([, kind]) => kind !== "dir").map(([path]) => path),
  };
}

/** Most files one batch read holds, which bounds what it keeps in memory. */
const PREFETCH_BATCH = 200;

function* chunks<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

/** The text of each of `paths` at `rev`, read in one git process. */
function catFiles(
  root: string,
  rev: string,
  paths: string[],
): Map<string, string> {
  const out = spawnGit(
    root,
    ["cat-file", "--batch"],
    `${paths.map((path) => `${rev}:${path}`).join("\n")}\n`,
  );
  const texts = new Map<string, string>();
  let at = 0;
  for (const path of paths) {
    const end = out.indexOf(10, at);
    const header = out.subarray(at, end).toString().split(" ");
    if (header[1] !== "blob")
      throw new TreeError(`${path} is not a blob at ${rev}`);
    const size = Number(header[2]);
    texts.set(path, out.subarray(end + 1, end + 1 + size).toString());
    at = end + 1 + size + 1;
  }
  return texts;
}

/**
 * The working tree at `root`: tracked files still on disk, with the index's
 * modes, and the untracked files `.gitignore` does not ignore, each read
 * from disk.
 */
export function workingTree(root: string): Tree {
  const kinds = new Map<string, Kind>();
  for (const record of git(root, ["ls-files", "-s", "-z"]).split("\0")) {
    if (!record) continue;
    const mode = record.slice(0, record.indexOf(" "));
    kinds.set(
      record.slice(record.indexOf("\t") + 1),
      KIND_BY_MODE[mode] ?? "other",
    );
  }
  for (const path of nulList(git(root, ["ls-files", "--deleted", "-z"])))
    kinds.delete(path);
  for (const path of untrackedFiles(root))
    kinds.set(
      path,
      lstatSync(join(root, path)).isSymbolicLink() ? "link" : "file",
    );
  withAncestors(kinds);
  return {
    kind(path) {
      const known = kinds.get(path);
      if (known === undefined || known === "other") return known;
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) return "link";
      if (stat?.isFile()) return "file";
      if (stat?.isDirectory()) return "dir";
      return stat === undefined ? undefined : "other";
    },
    read: (path) => readFileSync(join(root, path), "utf8"),
    files: () =>
      [...kinds].filter(([, kind]) => kind !== "dir").map(([path]) => path),
  };
}

function nulList(text: string): string[] {
  return text.split("\0").filter(Boolean);
}

/**
 * The untracked files the repository's `.gitignore` files do not ignore. A
 * clone's own exclude file and the user's global one are left out: they
 * differ between checkouts, and a file only they hide is still read.
 */
export function untrackedFiles(root: string): string[] {
  return nulList(
    git(root, [
      "ls-files",
      "--others",
      "--exclude-per-directory=.gitignore",
      "-z",
    ]),
  );
}

/**
 * The untracked directories that hold no file at all, which git never lists
 * as files but a directory listing still shows. Each is named once, by its
 * topmost empty directory. A directory holding only ignored files is the
 * environment's, as its files are, and is left out.
 */
export function emptyDirectories(root: string): string[] {
  const listed = (...extra: string[]) =>
    nulList(
      git(root, [
        "ls-files",
        "--others",
        "--directory",
        ...extra,
        "--exclude-per-directory=.gitignore",
        "-z",
      ]),
    );
  const holding = new Set(listed("--no-empty-directory"));
  return listed()
    .filter((path) => path.endsWith("/") && !holding.has(path))
    .map((path) => path.slice(0, -1))
    .filter((path) => !holdsFile(join(root, path)));
}

/** Whether the directory at `dir` holds anything but directories, at any depth. */
function holdsFile(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    if (!entry.isDirectory() || holdsFile(join(dir, entry.name))) return true;
  return false;
}

/** A path the model cannot follow: the check it belongs to always runs. */
export class Unresolvable extends Error {}

const CODE = /\.(?:[cm]?[jt]sx?)$/;
const LOADERS: Record<string, Bun.JavaScriptLoader> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};
/** What a relative specifier may leave out, in Bun's order of trying. */
const IMPLIED = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

function specifiers(file: string, source: string): string[] {
  const loader = LOADERS[posix.extname(file)];
  if (loader === undefined || /\.d\.[cm]?ts$/.test(file)) return [];
  const body = source.startsWith("#!") ? `//${source}` : source;
  try {
    return new Bun.Transpiler({ loader })
      .scanImports(body)
      .map((entry) => entry.path);
  } catch (error) {
    throw new Unresolvable(
      `${file} does not parse: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The first link on `path`'s way down from the root, itself included. */
function linkOnPath(tree: Tree, path: string): string | undefined {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join("/");
    if (tree.kind(prefix) === "link") return prefix;
  }
  return undefined;
}

/** The file a relative `specifier` in `from` loads; throws when none or through a link. */
function resolveRelative(tree: Tree, from: string, specifier: string): string {
  const cut = specifier.search(/[?#]/);
  const bare = cut < 0 ? specifier : specifier.slice(0, cut);
  const target = posix.normalize(posix.join(posix.dirname(from), bare));
  if (target === ".." || target.startsWith("../"))
    throw new Unresolvable(`${from}: ${specifier} leaves the repository`);
  const compiled = target.replace(/\.[cm]?jsx?$/, "");
  const candidates = [
    ...IMPLIED.map((suffix) => target + suffix),
    ...(compiled === target ? [] : [`${compiled}.ts`, `${compiled}.tsx`]),
  ];
  for (const candidate of candidates) {
    const link = linkOnPath(tree, candidate);
    if (link !== undefined)
      throw new Unresolvable(
        `${from}: ${specifier} passes through the link ${link}`,
      );
    if (tree.kind(candidate) === "file") return candidate;
  }
  throw new Unresolvable(`${from}: ${specifier} names no file`);
}

/**
 * `entries` and every file they reach through relative imports. Package
 * imports are left out: the lockfile and manifests are global inputs, and a
 * workspace package reached through one is a read the audit sees resolved.
 */
export function importClosure(
  tree: Tree,
  entries: readonly string[],
): string[] {
  const reached = new Set<string>();
  let wave = [...entries];
  // The imports are followed a wave at a time, so a tree that reads from git
  // fetches each wave's code in one batch and nothing it never reaches.
  while (wave.length) {
    const code = admit(tree, wave, reached);
    tree.prefetch?.(code);
    wave = code.flatMap((file) => relativeImports(tree, file));
  }
  // Code-unit order, not locale order: the list is compared across hosts.
  return [...reached].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The code files of `wave` not reached before, each now reached; throws for a path that is not a plain file. */
function admit(tree: Tree, wave: string[], reached: Set<string>): string[] {
  const code: string[] = [];
  for (const file of wave) {
    if (reached.has(file)) continue;
    requirePlainFile(tree, file);
    reached.add(file);
    if (CODE.test(file)) code.push(file);
  }
  return code;
}

function requirePlainFile(tree: Tree, file: string): void {
  const link = linkOnPath(tree, file);
  if (link !== undefined)
    throw new Unresolvable(`${file} passes through the link ${link}`);
  if (tree.kind(file) !== "file")
    throw new Unresolvable(`${file} is not a file`);
}

/** The files `file` imports by relative specifier. */
function relativeImports(tree: Tree, file: string): string[] {
  return specifiers(file, tree.read(file))
    .filter((specifier) => specifier.startsWith("."))
    .map((specifier) => resolveRelative(tree, file, specifier));
}

/**
 * Inputs every generated-file check shares: what selects the toolchain (the
 * Bun pin and mise's configuration files, which mise reads from each
 * directory up to the root), what installs node_modules (the manifests, the
 * lockfiles, bunfig.toml and .npmrc), what Bun reads on every start (.env
 * files, tsconfig.json), and what git reads for any command (.gitattributes,
 * .gitignore, .mailmap, .gitmodules). A change to any of them runs every
 * check.
 */
export const GLOBAL_INPUTS: readonly string[] = [
  "mise.toml",
  "mise.*.toml",
  "mise.lock",
  "mise.*.lock",
  ".mise.toml",
  ".mise.*.toml",
  ".mise/**",
  "mise/**",
  ".config/mise/**",
  ".config/mise.toml",
  ".miserc*",
  ".tool-versions",
  ".bun-version",
  ".node-version",
  ".nvmrc",
  ".config/toolchain-pins.yaml",
  "**/package.json",
  "**/bun.lock",
  "**/bun.lockb",
  "**/bunfig.toml",
  "**/.npmrc",
  "**/binding.gyp",
  "**/.env",
  "**/.env.*",
  "**/tsconfig*.json",
  "**/jsconfig.json",
  "**/.gitattributes",
  "**/.gitignore",
  ".mailmap",
  ".gitmodules",
  // git never tracks a path named .git, so no change can name one: covering
  // the probes for a nested repository costs nothing.
  "**/.git",
];

/**
 * A check's reads of git's revision state that a file model can still bound:
 * one commit that no later commit or ref can change, and the paths read at
 * it. A check may read only these objects; a read of any other commit, ref
 * or path keeps the check outside the model and runs it on every change.
 */
export interface GitReadModel {
  /** The full commit id the check reads. */
  revision: string;
  /** The repository paths the check reads at `revision`. */
  paths: readonly string[];
}

/** A generated-file entry, or a modelled gate stage, as the model reads it. */
export interface ModelEntry {
  check: string;
  source: readonly string[];
  outputs: readonly string[];
  /**
   * Globs of the code files whose imports are inputs, when not every code
   * file `source` matches is loaded; `notCode` takes files back out.
   */
  code?: readonly string[];
  notCode?: readonly string[];
  /** Optional entry discovery within the candidate code paths. */
  loadsCode?: (file: string, tree: Tree) => boolean;
}

/** A check's inputs, or the reason the model cannot bound them. */
export interface CheckInputs {
  check: string;
  /** Globs matched against slash-separated repository paths. */
  /** Literal directory roots declared by generated-tree markers. */
  outputDirectories?: string[];
  globs: string[];
  /** Exact paths: outputs and the code files themselves. */
  paths: Set<string>;
  /**
   * Directories whose list of names is an input: every directory a code file
   * lies in, up to the root (""), which a module resolver lists or probes.
   */
  listed: Set<string>;
  /** Set when the inputs cannot be bounded: the check always runs. */
  unbounded?: string | undefined;
  /** The immutable git state the check reads, when it reads any. */
  git?: GitReadModel | undefined;
}

/** Splits a command into the words that may name a repository path. */
export function commandWords(command: string): string[] {
  return command
    .split(/[\s"'`;&|()<>]+/)
    .flatMap((word) => word.split("="))
    .map((word) => posix.normalize(word.replace(/^\.\//, "")))
    .filter((word) => word && word !== "." && !word.startsWith("-"));
}

const normal = (path: string) => posix.normalize(path.replaceAll("\\", "/"));

/** The inputs of one check, declared by every entry that names it. */
export function checkInputs(
  tree: Tree,
  entries: readonly ModelEntry[],
  git?: GitReadModel,
): CheckInputs {
  const check = (entries[0] as ModelEntry).check;
  const globs = entries.flatMap((entry) => entry.source.map(normal));
  const paths = new Set(entries.flatMap((entry) => entry.outputs.map(normal)));
  const outputDirectories = [...paths].flatMap((path) => {
    const directory = generatedTreeDirectory(path);
    return directory === undefined ? [] : [directory];
  });
  const listed = new Set<string>([""]);
  try {
    const named = commandPaths(tree, check);
    const dirs = named.dirs.map((dir) => `${dir}/**`);
    globs.push(...dirs);
    const scripts = [
      ...named.files,
      ...sourceCode(tree, dirs),
      ...entries.flatMap((entry) => {
        const candidates = sourceCode(
          tree,
          (entry.code ?? entry.source).map(normal),
          entry.notCode,
        );
        const loadsCode = entry.loadsCode;
        if (!loadsCode) return candidates;
        for (const file of candidates) requirePlainFile(tree, file);
        tree.prefetch?.(candidates);
        return candidates.filter((file) => loadsCode(file, tree));
      }),
    ];
    for (const file of importClosure(tree, scripts)) {
      paths.add(file);
      const dir = posix.dirname(file);
      globs.push(dir === "." ? "*" : `${dir}/*`);
      for (let up = dir; up !== "."; up = posix.dirname(up)) listed.add(up);
    }
  } catch (error) {
    if (!(error instanceof Unresolvable)) throw error;
    return {
      check,
      globs,
      paths,
      listed,
      outputDirectories,
      unbounded: error.message,
      git,
    };
  }
  return {
    check,
    globs: [...new Set(globs)],
    paths,
    listed,
    outputDirectories,
    git,
  };
}

/** The files and directories a command names; throws on one reached through a link. */
function commandPaths(
  tree: Tree,
  command: string,
): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs: string[] = [];
  for (const word of commandWords(command)) {
    const link = linkOnPath(tree, word);
    if (link !== undefined)
      throw new Unresolvable(
        `the command names ${word}, through the link ${link}`,
      );
    const kind = tree.kind(word);
    if (kind === "dir") dirs.push(word);
    else if (kind === "file") files.push(word);
  }
  return { files, dirs };
}

/**
 * The code files the source globs match: each is read as code too, so its
 * imports are inputs (a bundler's entry, a module a generator loads by path).
 */
function sourceCode(
  tree: Tree,
  globs: readonly string[],
  excluded: readonly string[] = [],
): string[] {
  const sources = globs.map(glob);
  const skipped = excluded.map((pattern) => glob(normal(pattern)));
  return tree
    .files()
    .filter(
      (file) =>
        CODE.test(file) &&
        sources.some((g) => g.match(file)) &&
        !skipped.some((g) => g.match(file)),
    );
}

const globCache = new Map<string, Bun.Glob>();
function glob(pattern: string): Bun.Glob {
  let compiled = globCache.get(pattern);
  if (compiled === undefined) {
    compiled = new Bun.Glob(pattern);
    globCache.set(pattern, compiled);
  }
  return compiled;
}

export function inOutputTree(inputs: CheckInputs, path: string): boolean {
  return (
    inputs.outputDirectories?.some(
      (directory) => path === directory || path.startsWith(`${directory}/`),
    ) ?? false
  );
}

/** Whether `path` is one of the inputs (the global inputs included). */
export function isInput(inputs: CheckInputs, path: string): boolean {
  const p = normal(path);
  return (
    inputs.unbounded !== undefined ||
    inputs.paths.has(p) ||
    inOutputTree(inputs, p) ||
    inputs.globs.some((pattern) => glob(pattern).match(p)) ||
    isGlobalInput(p)
  );
}

/** Whether `path` is a global input, which every check shares. */
export function isGlobalInput(path: string): boolean {
  const p = normal(path);
  return GLOBAL_INPUTS.some((pattern) => glob(pattern).match(p));
}

/** Every distinct check of `entries` with the entries that declare it, in order. */
export function byCheck<T extends ModelEntry>(
  entries: readonly T[],
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const entry of entries)
    grouped.set(entry.check, [...(grouped.get(entry.check) ?? []), entry]);
  return grouped;
}
