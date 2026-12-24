// The dispatcher only collects attempt directories for which it saved a local
// exit and the directory's identity. The Hub's reply is an additional check.
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { HostConfig } from "./config.ts";
import { ProgramFailed, runTool } from "./process.ts";
import type { Offer } from "./slot.ts";
import {
  cloneGit,
  offeredCheckout,
  OUTPUT,
  WORKSPACE,
  worktreeRecord,
} from "./workspace.ts";

interface DirectoryIdentity {
  readonly device: string;
  readonly inode: string;
}

export interface CleanupIdentity {
  readonly root: DirectoryIdentity;
  readonly workspace?: DirectoryIdentity;
}

function identityOf(path: string): DirectoryIdentity | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid?.() ?? -1))
    throw new ProgramFailed(
      "The attempt path is not a directory owned by the dispatcher",
    );
  return { device: String(stat.dev), inode: String(stat.ino) };
}

const same = (left: DirectoryIdentity, right: DirectoryIdentity) =>
  left.device === right.device && left.inode === right.inode;

function hasMount(root: string) {
  return readFileSync("/proc/self/mountinfo", "utf8")
    .trimEnd()
    .split("\n")
    .some((line) => {
      const field = line.split(" ", 6)[4];
      if (!field)
        throw new ProgramFailed("Could not read the local mount table");
      const mounted = field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      );
      return mounted === root || mounted.startsWith(`${root}/`);
    });
}

export function cleanupIdentity(root: string): CleanupIdentity | undefined {
  const identity = identityOf(root);
  if (!identity) return undefined;
  if (realpathSync(root) !== resolve(root) || hasMount(root))
    throw new ProgramFailed(
      "The attempt path crosses a symlink or contains a mount",
    );
  const workspace = identityOf(join(root, WORKSPACE));
  if (workspace && workspace.device !== identity.device)
    throw new ProgramFailed("The workspace is on another filesystem");
  return { root: identity, ...(workspace ? { workspace } : {}) };
}

export function sameCleanupIdentity(
  expected: CleanupIdentity,
  found: CleanupIdentity,
): boolean {
  return (
    same(expected.root, found.root) &&
    // A previous removal can finish the worktree and leave the outer
    // directory. A worktree at the path must be the one we saw.
    (!found.workspace ||
      (!!expected.workspace && same(expected.workspace, found.workspace)))
  );
}

const exists = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const ATTEMPT_FILES = new Set([
  WORKSPACE,
  OUTPUT,
  "snapshots",
  "setup-home",
  "usage.json",
]);

const GIT_MS = 5_000;

async function usesFilter(
  read: (args: readonly string[], input?: string) => Promise<string>,
  index: string,
) {
  const settings = await read(["config", "--name-only", "--null", "--list"]);
  if (!/(?:^|\0)filter\./.test(settings) || index === "") return false;
  // Git prints "unspecified" both for an absent attribute and for a
  // driver with that literal name. Keep the checkout in the latter case.
  if (/(?:^|\0)filter\.unspecified\./.test(settings)) return true;
  // Keep the checkout if filenames cannot round-trip through Git's text
  // output. -z preserves valid paths containing whitespace and newlines.
  if (index.includes("\uFFFD")) return true;
  const paths = index
    .split("\0")
    .slice(0, -1)
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
  const attributes = await read(
    ["check-attr", "--stdin", "-z", "filter"],
    `${paths.join("\0")}\0`,
  );
  const fields = attributes.split("\0");
  return (
    fields.length !== paths.length * 3 + 1 ||
    fields.some(
      (field, position) => position % 3 === 2 && field !== "unspecified",
    )
  );
}

/** Use the configured clone to verify the linked worktree before reading it
 * with Git. The offered detached commit is the known safe starting point. */
async function cleanWorkspace(
  { git, repositories }: Pick<HostConfig, "git" | "repositories">,
  offer: Offer,
  tree: string,
  signal: AbortSignal,
): Promise<boolean> {
  const clone = repositories[offer.repo];
  if (!clone) return false;
  const inClone = cloneGit(git, clone, signal, GIT_MS);
  const [common, listed] = await Promise.all([
    inClone(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    inClone(["worktree", "list", "--porcelain", "-z"]),
  ]);
  const entry = worktreeRecord(listed, tree);
  const head = offeredCheckout(offer);
  if (
    !entry?.includes("detached") ||
    !entry.includes(`HEAD ${head}`) ||
    entry.some((field) => /^(locked|prunable)( |$)/.test(field))
  )
    return false;

  const dotGit = join(tree, ".git");
  if (!lstatSync(dotGit).isFile()) return false;
  const pointer = /^gitdir: (.+)\n?$/.exec(readFileSync(dotGit, "utf8"))?.[1];
  if (!pointer) return false;
  const admin = resolve(tree, pointer);
  const registrations = join(realpathSync(common.trim()), "worktrees");
  if (
    dirname(admin) !== registrations ||
    realpathSync(admin) !== admin ||
    resolve(admin, readFileSync(join(admin, "commondir"), "utf8").trimEnd()) !==
      dirname(registrations) ||
    readFileSync(join(admin, "gitdir"), "utf8").trimEnd() !== dotGit
  )
    return false;
  if (
    readdirSync(admin).some(
      (name) =>
        name.endsWith(".lock") ||
        /^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-|sequencer)/.test(
          name,
        ),
    )
  )
    return false;

  // Read against the registration just checked. Suppress optional index
  // writes and fsmonitor hooks during the read.
  const read = (args: readonly string[], input?: string) =>
    runTool(
      git,
      [
        "-C",
        tree,
        `--git-dir=${admin}`,
        `--work-tree=${tree}`,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      {
        signal,
        timeoutMs: GIT_MS,
        env: { GIT_OPTIONAL_LOCKS: "0" },
        input,
      },
    );
  const index = await read(["ls-files", "-v", "--stage", "-z"]);
  // An index can hide changes. A submodule or filter may run code outside
  // the Git registration just verified.
  if (/(?:^|\0)(?:[a-zS] |. 160000 )/.test(index)) return false;
  if (await usesFilter(read, index)) return false;
  const reflog = (await read(["reflog", "show", "--format=%H", "HEAD"]))
    .trimEnd()
    .split("\n");
  if (reflog.some((commit) => commit !== head)) return false;
  return (
    (await read([
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=all",
    ])) === ""
  );
}

export function hasUnsentOutput(root: string, unpublished: string) {
  const output = join(root, OUTPUT);
  return (
    exists(unpublished) ||
    (exists(output) &&
      (!lstatSync(output).isDirectory() || readdirSync(output).length > 0))
  );
}

export function hasUnknownEntries(root: string): boolean {
  // An interrupted ops check can leave another linked worktree here. Its
  // identity and any changes need their own proof before removal.
  return readdirSync(root).some((entry) => !ATTEMPT_FILES.has(entry));
}

export async function safeCleanup(
  config: HostConfig,
  offer: Offer,
  root: string,
  unpublished: string,
  expected: CleanupIdentity | undefined,
  signal: AbortSignal,
): Promise<"gone" | "keep" | CleanupIdentity> {
  const found = cleanupIdentity(root);
  if (!found) return "gone";
  if (
    (expected ? !sameCleanupIdentity(expected, found) : !found.workspace) ||
    hasUnsentOutput(root, unpublished) ||
    hasUnknownEntries(root)
  )
    return "keep";
  if (
    found.workspace &&
    !(await cleanWorkspace(config, offer, join(root, WORKSPACE), signal))
  )
    return "keep";
  return found;
}
