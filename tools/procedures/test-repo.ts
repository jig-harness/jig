/** A scratch Git repository for tests, with fixed identities and times so its commit ids are the same on every run. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { spawnSync } from "../../plugin/shared/guarded-git-spawn.ts";
import type { ChangedPath } from "./history.ts";

const WHO = { NAME: "Example", EMAIL: "dev@example.com" };
const WHEN = "2026-01-02T03:04:05Z";

/** A whole environment for git: the search path, fixed identities, and no configuration but the repository's own. */
export const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: WHO.NAME,
  GIT_AUTHOR_EMAIL: WHO.EMAIL,
  GIT_AUTHOR_DATE: WHEN,
  GIT_COMMITTER_NAME: WHO.NAME,
  GIT_COMMITTER_EMAIL: WHO.EMAIL,
  GIT_COMMITTER_DATE: WHEN,
};

/** A new directory that the test run's own scratch scope removes. */
export function scratch(name: string): string {
  return mkdtempSync(join(tmpdir(), `${name}-`));
}

/** Run git in `cwd`, failing the test with its output unless it exits with zero. */
export function gitIn(
  cwd: string,
  args: string[],
  input?: string | Uint8Array,
): string {
  const result = spawnSync("git", args, {
    cwd,
    env: GIT_ENV,
    ...(input === undefined ? {} : { input }),
  });
  expectSpawnExit({ ...result, exitCode: result.status }, 0, args.join(" "));
  return result.stdout.trim();
}

export interface ScratchRepo {
  /** The checkout. */
  dir: string;
  /** Its `.git` directory. */
  gitDir: string;
  git(...args: string[]): string;
  write(path: string, text: string | Uint8Array): void;
  remove(path: string): void;
  /** Commit everything in the checkout and answer the commit's id. */
  commit(message: string): string;
}

export function scratchRepo(
  options: { name?: string; format?: "sha1" | "sha256" } = {},
): ScratchRepo {
  const dir = join(scratch("procedures-repo"), options.name ?? "app");
  mkdirSync(dir);
  const git = (...args: string[]) => gitIn(dir, args);
  git(
    "init",
    "-q",
    "-b",
    "main",
    `--object-format=${options.format ?? "sha1"}`,
  );
  return {
    dir,
    gitDir: join(dir, ".git"),
    git,
    write(path, text) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    },
    remove: (path) => rmSync(join(dir, path)),
    commit(message) {
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
  };
}

const lines = (from: number, to: number, end = "\n"): string =>
  Array.from(
    { length: to - from + 1 },
    (_, i) => `line ${from + i}${end}`,
  ).join("");

export interface Comparison {
  repo: ScratchRepo;
  base: string;
  head: string;
}

/** The changed paths `comparison` records, as the history lists them. */
export const CHANGES: ChangedPath[] = [
  { status: "added", path: "a-new-file.txt" },
  { status: "renamed", path: "docs/unix.md", from: "docs/windows.md" },
  { status: "deleted", path: "gone.txt" },
  { status: "type-changed", path: "link.txt" },
  { status: "modified", path: "plugin/settings.ts" },
  { status: "renamed", path: "src/new-name.ts", from: "src/old-name.ts" },
];

/**
 * Two commits with one change of each kind: an added, a deleted, a modified
 * and a type-changed file, one renamed with an edit, and one renamed with its
 * line endings changed, which reads as a rename only while both sides are
 * text.
 */
export function comparison(
  options: Parameters<typeof scratchRepo>[0] = {},
): Comparison {
  const repo = scratchRepo(options);
  repo.write("src/old-name.ts", lines(1, 40));
  repo.write("docs/windows.md", lines(100, 160, "\r\n"));
  repo.write("gone.txt", lines(200, 210));
  repo.write("kept.txt", "unchanged\n");
  repo.write("link.txt", "a plain file first\n");
  repo.write("plugin/settings.ts", "export const on = true;\n");
  const base = repo.commit("base");
  repo.git("mv", "src/old-name.ts", "src/new-name.ts");
  repo.write("src/new-name.ts", `${lines(1, 40)}line 41\n`);
  repo.git("mv", "docs/windows.md", "docs/unix.md");
  repo.write("docs/unix.md", lines(100, 160));
  repo.remove("gone.txt");
  repo.remove("link.txt");
  repo.git(
    "update-index",
    "--add",
    "--cacheinfo",
    `120000,${gitIn(repo.dir, ["hash-object", "-w", "--stdin"], "kept.txt")},link.txt`,
  );
  repo.git("checkout-index", "-f", "link.txt");
  repo.write("plugin/settings.ts", "export const on = false;\n");
  repo.write("a-new-file.txt", "new\n");
  return { repo, base, head: repo.commit("head") };
}
