// Scope: a repository of its own with this one's files as they are now, so a
// release test can commit changes and build from each commit.
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git, runChecked } from "../../plugin/artifact.ts";

const ROOT = resolve(import.meta.dir, "../../..");

/** What the packages bundle: a bundle may only hold files below its repository. */
const BUNDLED = ["@logtape", "@optique", "@tanstack", "drizzle-orm", "typebox"];

/** The installed dependencies, with this repository's packages replaced by the copy's own. */
function linkDependencies(root: string): void {
  const from = join(ROOT, "node_modules");
  const to = join(root, "node_modules");
  mkdirSync(join(to, "@jig"), { recursive: true });
  for (const name of readdirSync(from))
    if (BUNDLED.includes(name))
      cpSync(join(from, name), join(to, name), {
        recursive: true,
        dereference: true,
      });
    else if (name !== "@jig") symlinkSync(join(from, name), join(to, name));
  for (const name of readdirSync(join(from, "@jig")))
    symlinkSync(readlinkSync(join(from, "@jig", name)), join(to, "@jig", name));
}

/** A copy of the working tree as the one new commit of a clone. */
export function copiedRepository() {
  const scratch = realpathSync(
    mkdtempSync(join(tmpdir(), "jig-release-repo-")),
  );
  const root = join(scratch, "repo");
  runChecked("git", ["clone", "-q", "--shared", "--no-checkout", ROOT, root]);
  for (const [name, value] of [
    ["user.name", "Release test"],
    ["user.email", "release@example.com"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", "/dev/null"],
  ] as const)
    git(root, ["config", name, value]);
  // The files as they are on disk, committed or not.
  runChecked("git", [
    `--git-dir=${join(root, ".git")}`,
    `--work-tree=${ROOT}`,
    "add",
    "-A",
  ]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "the working tree"]);
  git(root, ["checkout", "-q", "-f", "HEAD", "--", "."]);
  linkDependencies(root);
  return {
    root,
    scratch,
    /** Commits these files over the ones there are. */
    commit(files: Readonly<Record<string, string>>): string {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(root, path, ".."), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      git(root, ["add", "--", ...Object.keys(files)]);
      git(root, ["commit", "-q", "-m", "a change"]);
      return git(root, ["rev-parse", "HEAD"]).trim();
    },
    remove: () => rmSync(scratch, { recursive: true, force: true }),
  };
}
