// Scope: scratch copies of the workspace for the tests that build. A copy
// holds the workspace's own files (the packages, the root configuration, the
// package check) as a real git repository that reads the checkout's objects
// instead of storing them again, and borrows the rest: `lib/` and
// `plugin/` are links to the checkout's, and `node_modules` is a directory of
// links to the checkout's installed packages with its own `@jig` links and its
// own empty cache, so a build in the copy never writes to the checkout and
// never shares its cache. A registry package a workspace package depends on is
// copied, not linked (inside a scope, only that member): the bundler follows a
// link to the checkout for the package's own relative imports, and the build
// would read outside the copy.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  appendFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { git } from "../plugin/artifact.ts";

/** Root files a build reads. */
const ROOT_FILES = [
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "mise.toml",
  "tsconfig.json",
  ".gitignore",
  ".config/change-areas.yaml",
];

const OWN = (path: string): boolean =>
  ROOT_FILES.includes(path) ||
  path.startsWith("packages/") ||
  path.startsWith("tools/packages/") ||
  path === "tools/plugin/artifact.ts";

/** The checkout's files the scratch copy holds. */
function ownFiles(checkout: string): string[] {
  return git(checkout, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ])
    .split("\0")
    .filter(
      (path) => path !== "" && OWN(path) && existsSync(join(checkout, path)),
    );
}

/** The folders a copied package bundles, from the manifests in the copy. */
function bundledSources(dest: string): string[] {
  const dirs: string[] = [];
  for (const pkg of readdirSync(join(dest, "packages"))) {
    const manifest = join(dest, "packages", pkg, "package.json");
    if (!existsSync(manifest)) continue;
    const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    const sources = isRecord(parsed) ? parsed.bundledSources : undefined;
    if (Array.isArray(sources))
      dirs.push(...sources.filter((d): d is string => typeof d === "string"));
  }
  return dirs;
}

/**
 * Mirrors `rel` of the checkout into the copy: a folder a package bundles is
 * copied (the bundler follows a link to the checkout and would read outside
 * the copy), a folder that holds one is made and mirrored, and anything else
 * is a link. Returns the paths that are links.
 */
function mirror(
  checkout: string,
  dest: string,
  rel: string,
  bundled: string[],
): string[] {
  const links: string[] = [];
  for (const entry of readdirSync(join(checkout, rel))) {
    const path = `${rel}/${entry}`;
    if (bundled.includes(path)) {
      cpSync(join(checkout, path), join(dest, path), {
        recursive: true,
        dereference: true,
      });
    } else if (bundled.some((dir) => dir.startsWith(`${path}/`))) {
      mkdirSync(join(dest, path));
      links.push(...mirror(checkout, dest, path, bundled));
    } else {
      symlinkSync(join(checkout, path), join(dest, path));
      links.push(path);
    }
  }
  return links;
}

/** Borrows `lib/` and `plugin/`, copying the folders a package bundles; returns what is linked. */
function linkShared(checkout: string, dest: string): string[] {
  // plugin/runtime, which is copied, imports the guard in plugin/hooks; a link
  // there would lead out of the copy.
  const bundled = [...bundledSources(dest), "plugin/hooks"];
  mkdirSync(join(dest, "lib"));
  mkdirSync(join(dest, "plugin"));
  return [
    ...mirror(checkout, dest, "lib", bundled),
    ...mirror(checkout, dest, "plugin", bundled),
  ];
}

/** The registry packages the copy's workspace packages list as dependencies. */
function workspaceDependencies(dest: string): Set<string> {
  const names = new Set<string>();
  for (const pkg of readdirSync(join(dest, "packages"))) {
    const manifest = join(dest, "packages", pkg, "package.json");
    if (!existsSync(manifest)) continue;
    const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    const deps = isRecord(parsed) ? parsed.dependencies : undefined;
    for (const [name, version] of Object.entries(isRecord(deps) ? deps : {}))
      if (!String(version).startsWith("workspace:")) names.add(name);
  }
  return names;
}

/** Copies an installed package the copy's packages depend on, and links any other. */
function borrow(from: string, to: string, copy: boolean): void {
  if (copy) cpSync(from, to, { recursive: true, dereference: true });
  else symlinkSync(from, to);
}

/**
 * Borrows a scope directory (`@scope`) member by member when a workspace
 * package depends on one of its packages, and whole otherwise.
 */
function borrowEntry(
  checkout: string,
  modules: string,
  entry: string,
  copied: Set<string>,
): void {
  const from = join(checkout, "node_modules", entry);
  const scoped = [...copied].some((name) => name.startsWith(`${entry}/`));
  if (!entry.startsWith("@") || !scoped) {
    borrow(from, join(modules, entry), copied.has(entry));
    return;
  }
  mkdirSync(join(modules, entry));
  for (const member of readdirSync(from))
    borrow(
      join(from, member),
      join(modules, entry, member),
      copied.has(`${entry}/${member}`),
    );
}

function linkModules(checkout: string, dest: string): void {
  const modules = join(dest, "node_modules");
  mkdirSync(join(modules, "@jig"), { recursive: true });
  const copied = workspaceDependencies(dest);
  for (const entry of readdirSync(join(checkout, "node_modules"))) {
    if (
      entry === "@jig" ||
      entry === ".cache" ||
      entry.startsWith(".old_modules")
    )
      continue;
    borrowEntry(checkout, modules, entry, copied);
  }
  for (const pkg of readdirSync(join(dest, "packages"), {
    withFileTypes: true,
  }))
    if (pkg.isDirectory())
      symlinkSync(
        join(dest, "packages", pkg.name),
        join(modules, "@jig", pkg.name),
        "dir",
      );
}

/**
 * Makes the copy's repository in the checkout's object format and lets it
 * read the checkout's objects (git's alternates), so committing the copy
 * stores only what the checkout does not hold: one loose object per copied
 * file would make the copy's removal as slow as a second copy on a loaded
 * disk. Git only reads the checkout's store, refreshing a borrowed object's
 * file time; where it cannot (a read-only checkout), it stores its own copy of
 * that object, which is correct and only larger.
 */
function initBorrowingObjects(checkout: string, dest: string): void {
  const format = git(checkout, ["rev-parse", "--show-object-format"]).trim();
  git(dest, ["init", "-q", "-b", "main", `--object-format=${format}`]);
  const common = git(checkout, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]).trim();
  writeFileSync(
    join(dest, ".git", "objects", "info", "alternates"),
    `${alternateEntry(join(common, "objects"))}\n`,
  );
}

/**
 * One line of an alternates file: the path, C-quoted when it holds anything
 * the file's format reads specially (the plugin's repository copy writes the
 * same format).
 */
function alternateEntry(path: string): string {
  if (!/["\\\n#]|^\s|\s$/.test(path)) return path;
  return `"${path.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n")}"`;
}

function copyOwn(checkout: string, dest: string): void {
  for (const path of ownFiles(checkout)) {
    mkdirSync(dirname(join(dest, path)), { recursive: true });
    cpSync(join(checkout, path), join(dest, path));
  }
}

/**
 * Copy the workspace to `dest` and commit it; returns the commit. `links`
 * borrows `lib/`, `plugin/` (but for the folders a package bundles, which are copied) and the checkout's `node_modules` through
 * symlinks for the tests that build; a snapshot test that needs only git
 * passes `links: false` so it works on hosts without symlink creation.
 */
export function copyWorkspace(
  checkout: string,
  dest: string,
  options: { links?: boolean } = {},
): string {
  copyOwn(checkout, dest);
  const links = options.links === false ? [] : linkShared(checkout, dest);
  if (options.links !== false) linkModules(checkout, dest);
  initBorrowingObjects(checkout, dest);
  if (options.links !== false)
    appendFileSync(
      join(dest, ".git", "info", "exclude"),
      links.map((path) => `/${path}\n`).join(""),
    );
  return commitAll(dest, "workspace");
}

/** A scratch workspace copy for a test file's suite: the scratch directory, the copy and its branch helper. */
export interface ScratchCopy {
  /** The scratch directory holding the copy and any side files. */
  scratch: string;
  /** The workspace copy. */
  ws: string;
  /** Put the workspace copy on a fresh branch off `main`. */
  branch: (name: string) => void;
}

/** Copy `checkout` into a fresh scratch directory for a test file's suite. */
export function scratchWorkspace(
  checkout: string,
  prefix: string,
): ScratchCopy {
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const ws = join(scratch, "ws");
  mkdirSync(ws);
  copyWorkspace(checkout, ws);
  return {
    scratch,
    ws,
    branch: (name) => {
      git(ws, ["checkout", "-q", "main"]);
      git(ws, ["checkout", "-q", "-B", name]);
    },
  };
}

/** Copies of this checkout for one test file: `copyOf` makes one, `remove`
 * clears them all. */
export function checkoutCopies() {
  const checkout = join(import.meta.dirname, "..", "..");
  const scratches: string[] = [];
  return {
    copyOf(name: string): ScratchCopy {
      const copy = scratchWorkspace(checkout, `jig-${name}-`);
      scratches.push(copy.scratch);
      return copy;
    },
    remove() {
      for (const scratch of scratches)
        rmSync(scratch, { recursive: true, force: true });
    },
  };
}

/** Commit every change in `repo`; returns the commit. */
export function commitAll(repo: string, message: string): string {
  git(repo, ["add", "-A"]);
  git(repo, [
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    message,
  ]);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}
