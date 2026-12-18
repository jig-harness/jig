// Scope: scratch copies of the workspace for the tests that build. A copy
// holds the workspace's own files (the packages, the root configuration, the
// package check) as a real git repository, and borrows the rest: `lib/` and
// `plugin/` are links to the checkout's, and `node_modules` is a directory of
// links to the checkout's installed packages with its own `@jig` links and its
// own empty cache, so a build in the copy never writes to the checkout and
// never shares its cache.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

function linkShared(checkout: string, dest: string): void {
  for (const shared of ["lib", "plugin"])
    symlinkSync(join(checkout, shared), join(dest, shared), "dir");
}

function linkModules(checkout: string, dest: string): void {
  const modules = join(dest, "node_modules");
  mkdirSync(join(modules, "@jig"), { recursive: true });
  for (const entry of readdirSync(join(checkout, "node_modules"))) {
    if (
      entry === "@jig" ||
      entry === ".cache" ||
      entry.startsWith(".old_modules")
    )
      continue;
    symlinkSync(join(checkout, "node_modules", entry), join(modules, entry));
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

function copyOwn(checkout: string, dest: string): void {
  for (const path of ownFiles(checkout)) {
    mkdirSync(dirname(join(dest, path)), { recursive: true });
    cpSync(join(checkout, path), join(dest, path));
  }
}

/**
 * Copy the workspace to `dest` and commit it; returns the commit. `links`
 * borrows `lib/`, `plugin/` and the checkout's `node_modules` through
 * symlinks for the tests that build; a snapshot test that needs only git
 * passes `links: false` so it works on hosts without symlink creation.
 */
export function copyWorkspace(
  checkout: string,
  dest: string,
  options: { links?: boolean } = {},
): string {
  copyOwn(checkout, dest);
  if (options.links !== false) {
    linkShared(checkout, dest);
    linkModules(checkout, dest);
  }
  git(dest, ["init", "-q", "-b", "main"]);
  if (options.links !== false)
    appendFileSync(join(dest, ".git", "info", "exclude"), "/lib\n/plugin\n");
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
