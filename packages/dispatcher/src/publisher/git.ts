// Scope: the publisher's own copy of a repository and its two dealings with
// the remote: fetching a branch, and creating one or moving it on. It reads
// no git configuration and runs no hook of this account or of an agent.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { isSourceHookExemption } from "@jig/protocol/protected-paths";
import { person, PublicationProblem, Unanswered } from "./problem.ts";
import type { PublisherSettings } from "./settings.ts";

const run = promisify(execFile);
const LOCAL_MS = 60_000;
const REMOTE_MS = 300_000;
const OUTPUT_BYTES = 64 << 20;
const BASE = "refs/jig/base";
const CONFIG = ".config/jig.yaml";
/** Where a branch is read to find a push in it. Never a source of policy. */
const PUSHED = "refs/jig/pushed";
/** Why a round publishes nothing once somebody else pushed. */
export const MOVED =
  "The pull request's branch moved while the round worked on it";
/** And once there is another commit to merge. */
export const BASE_MOVED =
  "The base branch moved while the round resolved its conflict";
export const BASE_REWRITTEN =
  "The base branch no longer contains the round's recorded base commit";
export const NO_CONFLICT =
  "The base branch now merges into the pull request without conflicts";
/** The lines by which Git marks a conflict in a file, at each of these widths. */
const markerOf = (widths: Iterable<number>) =>
  `^(${[...widths].map((n) => `<{${n}}|[|]{${n}}|={${n}}|>{${n}}`).join("|")})([[:space:]]|$)`;
const WIDTH = "conflict-marker-size";
const MARKER_WIDTH = 7;
/** The widest one that a pattern of `git grep` can count. */
const WIDEST = 255;
const SHA = /^[0-9a-f]{40}$/;
const WORKFLOW_PATH = /^\.github\/workflows(\/|$)/i;

/** Whether `path` lives under `.github/workflows` (which GitHub refuses without the `workflows` right). */
const isWorkflowPath = (path: string): boolean => WORKFLOW_PATH.test(path);

/** Sorted unique paths under `.github/workflows` in a set of changed files. */
export const workflowPaths = (
  files: readonly Pick<ChangedFile, "path">[],
): string[] =>
  [
    ...new Set(
      files.map(({ path }) => path).filter((path) => isWorkflowPath(path)),
    ),
  ].sort((a, b) => a.localeCompare(b));

interface Ended {
  readonly code: number;
  readonly stdout: string;
}

export interface CommitInput {
  readonly baseSha: string;
  readonly patch: Uint8Array;
  readonly title: string;
  /** Fixed for a publication, so a repeated build is the same commit. */
  readonly seconds: number;
  /** The commit that the new one merges, as its second parent. */
  readonly merges?: string;
}

export interface ChangedFile {
  readonly change: string;
  readonly path: string;
  /** A symbolic link, a submodule, or an executable below a source `hooks/`
   * folder, on either side of the change: always protected. */
  readonly link?: true;
  /** Of a merge: whether Git left a conflict in the file, or merged it by
   * itself and the agent changed the outcome. */
  readonly merge?: "conflict" | "outside";
  /** Of a file in conflict that is exactly one side's: whose. What the other
   * side changed in it is gone. */
  readonly side?: "branch" | "base";
}

/** What Git makes of a merge: its tree, and each path in a conflict. The last
 * part names every path of a conflict, such as both names of a renamed file. */
function readMerge(output: string) {
  const fields = output.split("\0");
  const [tree = ""] = fields;
  const listed = fields.indexOf("", 1);
  const end = listed < 0 ? fields.length : listed;
  const conflicts = new Set(fields.slice(1, end).filter(Boolean));
  for (let at = end + 1; at < fields.length; ) {
    const count = Number(fields[at]);
    if (!fields[at] || !Number.isSafeInteger(count)) break;
    const type = fields[at + count + 1] ?? "";
    if (type.startsWith("CONFLICT"))
      for (const path of fields.slice(at + 1, at + 1 + count))
        conflicts.add(path);
    at += count + 3;
  }
  return { tree, conflicts };
}

/** How often each line is there. */
function counted(lines: readonly string[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

export type Pushed =
  | { readonly kind: "pushed" }
  | { readonly kind: "refused"; readonly reason: string };

export function gitRepository(
  directory: string,
  repo: string,
  settings: Pick<PublisherSettings, "committer" | "forge">,
  token: () => string,
) {
  const url = `${settings.forge.git}/${repo}.git`;
  const protocol = new URL(url).protocol.slice(0, -1);
  const { name, email } = settings.committer;

  async function git(
    args: readonly string[],
    extra: Readonly<Record<string, string>> = {},
    timeout = LOCAL_MS,
    input = "",
    signal?: AbortSignal,
  ): Promise<Ended> {
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: directory,
      LC_ALL: "C",
      GIT_DIR: directory,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: protocol,
      ...extra,
    };
    try {
      const running = run(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", ...args],
        {
          env,
          timeout,
          maxBuffer: OUTPUT_BYTES,
          killSignal: "SIGKILL",
          signal,
        },
      );
      // A command that reads nothing may be gone before this is written.
      running.child.stdin?.on("error", () => undefined).end(input);
      const { stdout } = await running;
      return { code: 0, stdout };
    } catch (error) {
      const { code, stdout } = error as { code?: unknown; stdout?: string };
      // A command that git itself ended has a number. Anything else, such as
      // a timeout, says nothing about what happened.
      if (typeof code !== "number")
        throw new Unanswered(`git ${args[0]} did not finish`);
      return { code, stdout: stdout ?? "" };
    }
  }

  async function done(
    args: readonly string[],
    extra?: Readonly<Record<string, string>>,
  ) {
    const { code, stdout } = await git(args, extra);
    if (code !== 0)
      throw person(
        "git-command-failed",
        `This host's git could not ${args[0]} (exit code ${code})`,
      );
    return stdout.trim();
  }

  /** The token reaches git in its environment, never in its arguments, and
   * goes to no address the remote redirects to. */
  function remote(args: readonly string[], signal?: AbortSignal) {
    const basic = Buffer.from(`x-access-token:${token()}`).toString("base64");
    return git(
      args,
      {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
        GIT_CONFIG_KEY_1: "http.followRedirects",
        GIT_CONFIG_VALUE_1: "false",
      },
      REMOTE_MS,
      "",
      signal,
    );
  }

  /** Parse `git --raw -z --no-renames` output into changed files with link
   * marks from both old and new modes. */
  function parseRawChanges(listed: string): ChangedFile[] {
    const fields = listed.split("\0").filter(Boolean);
    const files: ChangedFile[] = [];
    for (let at = 0; at + 1 < fields.length; at += 2) {
      // `:<old mode> <new mode> <old id> <new id> <status>`
      const [before, after, , , change] = (fields[at] ?? "").split(" ");
      const path = fields[at + 1] ?? "";
      const guarded = isSourceHookExemption(path)
        ? /^:?(120000|160000|100755)$/
        : /^:?(120000|160000)$/;
      const link = [before, after].some((mode) => guarded.test(mode ?? ""));
      files.push({
        change: change ?? "",
        path,
        ...(link ? { link: true as const } : {}),
      });
    }
    return files;
  }

  /** How two trees differ, by file. */
  async function changes(from: string, to: string): Promise<ChangedFile[]> {
    const listed = await done([
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      "--raw",
      from,
      to,
    ]);
    return parseRawChanges(listed);
  }

  /** The widths of the conflict markers that Git writes into these files. */
  async function markerWidths(head: string, paths: ReadonlySet<string>) {
    const { code, stdout } = await git(
      [`--attr-source=${head}`, "check-attr", "--stdin", "-z", WIDTH],
      {},
      LOCAL_MS,
      [...paths].map((path) => `${path}\0`).join(""),
    );
    if (code !== 0) throw person("git-attributes-failed");
    const widths = stdout
      .split("\0")
      .filter((_, at) => at % 3 === 2)
      .map(Number)
      .filter((width) => width > 0 && width <= WIDEST);
    return new Set([MARKER_WIDTH, ...widths]);
  }

  /** The conflict markers in the files of a tree, each with its path. */
  async function markers(
    tree: string,
    pattern: string,
  ): Promise<readonly string[]> {
    const { code, stdout } = await git([
      ...["grep", "-I", "-z", "--full-name", "-E", "-e", pattern, tree],
    ]);
    if (code > 1) throw person("git-conflict-markers-failed");
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(tree.length + 1));
  }

  /** Refuse a tree with more markers than the side that has the most of them.
   * The middle line of a marker is also the line under a heading, and each side
   * may have added some of those. */
  async function requireResolved(
    [head, base, tree]: readonly [string, string, string],
    conflicts: ReadonlySet<string>,
  ) {
    const pattern = markerOf(await markerWidths(head, conflicts));
    const ours = counted(await markers(head, pattern));
    const theirs = counted(await markers(base, pattern));
    for (const [line, count] of counted(await markers(tree, pattern))) {
      const [path, text = ""] = line.split("\0");
      const sides = [ours.get(line) ?? 0, theirs.get(line) ?? 0] as const;
      const most = text.startsWith("=")
        ? sides[0] + sides[1]
        : Math.max(...sides);
      if (count > most)
        throw new PublicationProblem(
          "failed",
          `A conflict marker is left in ${path}`,
        );
    }
  }

  /**
   * What a resolution changes beside Git's own merge of the two commits, which
   * this host makes again. Refuses one that still has conflict markers, or
   * that puts a file without a conflict back to what the branch had: that
   * would undo work that is on the base already.
   */
  async function resolution(
    head: string,
    base: string,
    tree: string,
  ): Promise<ChangedFile[]> {
    const merged = await git([
      `--attr-source=${head}`,
      ...["merge-tree", "--write-tree", "--name-only", "--messages", "-z"],
      ...[head, base],
    ]);
    const { tree: own, conflicts } = readMerge(merged.stdout);
    if (merged.code > 1 || !SHA.test(own)) throw person("git-merge-failed");
    await requireResolved([head, base, tree], conflicts);
    const changed = await changes(own, tree);
    const [headChanges, baseChanges] = [
      await changes(head, tree),
      await changes(base, tree),
    ];
    const sinceHead = new Set(headChanges.map(({ path }) => path));
    const sinceBase = new Set(baseChanges.map(({ path }) => path));
    const links = new Set(
      [...headChanges, ...baseChanges]
        .filter(({ link }) => link)
        .map(({ path }) => path),
    );
    const sideOf = (path: string) => {
      if (sinceHead.has(path) === sinceBase.has(path)) return {};
      const side = sinceBase.has(path) ? "branch" : "base";
      return { side } as const;
    };
    const undone = changed.find(
      ({ path }) => !conflicts.has(path) && !sinceHead.has(path),
    );
    if (undone)
      throw new PublicationProblem(
        "failed",
        `The resolution undoes what the base branch changed in ${undone.path}`,
      );
    const isChanged = new Set(changed.map(({ path }) => path));
    return [
      // Git's own version of a file in conflict was kept, such as one that
      // only one side deleted.
      ...[...conflicts]
        .filter((path) => !isChanged.has(path))
        .map((path) => ({
          change: "=",
          path,
          ...(links.has(path) ? { link: true as const } : {}),
          merge: "conflict" as const,
          ...sideOf(path),
        })),
      ...changed.map((file) => {
        const link =
          file.link || links.has(file.path) ? { link: true as const } : {};
        return conflicts.has(file.path)
          ? {
              ...file,
              ...link,
              merge: "conflict" as const,
              ...sideOf(file.path),
            }
          : { ...file, ...link, merge: "outside" as const };
      }),
    ];
  }

  const fetchRef = (spec: string, signal?: AbortSignal) =>
    remote(
      ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", url, spec],
      signal,
    );

  /** Fetch one branch into `BASE` without checking any ancestor. */
  async function fetchBase(baseBranch: string): Promise<void> {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    await done(["init", "--quiet", "--bare", directory]);
    const ref = `refs/heads/${baseBranch}`;
    if ((await git(["check-ref-format", ref])).code !== 0)
      throw person("base-branch-invalid");
    if ((await fetchRef(`+${ref}:${BASE}`)).code !== 0)
      throw new Unanswered("The base branch could not be fetched");
  }

  /** The parents of a commit of this copy, in their order. */
  async function parents(sha: string): Promise<readonly string[]> {
    const line = await done(["rev-list", "--parents", "-n", "1", sha]);
    return line.split(" ").slice(1);
  }

  /** Read policy from the fetched base or a round's verified comparison.
   * Distinguishes an absent `.config/jig.yaml` from a non-regular file, a
   * non-directory `.config`, or a failed Git read so callers fail closed. */
  async function readPublicationPolicy(
    at = BASE,
  ): Promise<
    | { readonly status: "absent" }
    | { readonly status: "ok"; readonly text: string }
    | { readonly status: "unreadable" }
  > {
    const dir = await git(["ls-tree", "-z", at, "--", ".config"]);
    if (dir.code !== 0) return { status: "unreadable" };
    if (!dir.stdout) return { status: "absent" };
    if (!/^040000 tree /.test(dir.stdout)) return { status: "unreadable" };
    const file = await git([
      "ls-tree",
      "-z",
      `${at}:.config`,
      "--",
      "jig.yaml",
    ]);
    if (file.code !== 0) return { status: "unreadable" };
    if (!file.stdout) return { status: "absent" };
    if (!/^100(644|755) blob /.test(file.stdout))
      return { status: "unreadable" };
    const config = await git(["show", `${at}:${CONFIG}`]);
    return config.code === 0
      ? { status: "ok", text: config.stdout }
      : { status: "unreadable" };
  }

  return {
    fetchBase,

    /** Fetch the branch the attempt started from, and refuse a commit that it
     * does not contain. A round names why it ends when the branch is not at
     * exactly this commit any more. */
    async prepare(
      baseBranch: string,
      baseSha: string,
      moved?: string,
    ): Promise<void> {
      await fetchBase(baseBranch);
      if (moved !== undefined) {
        if ((await done(["rev-parse", BASE])) !== baseSha)
          throw new PublicationProblem("failed", moved);
        return;
      }
      const within = await git(["merge-base", "--is-ancestor", baseSha, BASE]);
      if (within.code !== 0) throw person("base-missing-commit");
    },

    /** Fetch a private snapshot so another round cannot change its policy ref. */
    async roundBaseTip(branch: string, ancestor: string) {
      const ref = `refs/jig/round/${randomUUID()}`;
      try {
        if ((await fetchRef(`+refs/heads/${branch}:${ref}`)).code !== 0)
          throw new Unanswered("The base branch could not be fetched");
        const tip = await done(["rev-parse", ref]);
        const contained = await git([
          "merge-base",
          "--is-ancestor",
          ancestor,
          tip,
        ]);
        if (
          contained.code === 1 ||
          (contained.code > 1 &&
            (
              await git(
                ["cat-file", "--batch-check"],
                {},
                LOCAL_MS,
                `${ancestor}\n`,
              )
            ).stdout.trim() === `${ancestor} missing`)
        )
          throw new PublicationProblem("failed", BASE_REWRITTEN);
        if (contained.code !== 0)
          throw new Unanswered("Git could not check the base branch history");
        return tip;
      } finally {
        await done(["update-ref", "-d", ref]);
      }
    },

    /** Report whether merging `base` into `head` on `branch` still conflicts,
     * with the branch's merge attributes or without them: the forge may not
     * read them, and the round's own checkout does. */
    async hasConflict(
      branch: string,
      head: string,
      base: string,
      sig?: AbortSignal,
    ) {
      const src = `refs/heads/${branch}`;
      if ((await git(["check-ref-format", src])).code !== 0)
        throw new PublicationProblem("failed", MOVED);
      const ref = `refs/jig/head/${randomUUID()}`;
      try {
        if ((await fetchRef(`+${src}:${ref}`, sig)).code !== 0)
          throw new Unanswered("The pull request branch could not be fetched");
        if ((await done(["rev-parse", ref])) !== head)
          throw new PublicationProblem("failed", MOVED);
        const merge = ["merge-tree", "--write-tree", "--no-messages"];
        for (const attributes of [[], [`--attr-source=${head}`]]) {
          const args = [...attributes, ...merge, head, base];
          const { code, stdout } = await git(args, {}, LOCAL_MS, "", sig);
          if (code > 1 || !SHA.test(stdout.split("\n", 1)[0] ?? ""))
            throw person("git-merge-failed");
          if (code === 1) return true;
        }
        return false;
      } finally {
        // A cleanup that is cut off must not hide what the look found.
        await git(["update-ref", "-d", ref]).catch(() => undefined);
      }
    },

    /** Whether the fetched base branch has undone a commit: by a later one that
     * says so, or by the revert of its pull request. */
    async isReverted(sha: string, prNumber: number): Promise<boolean> {
      const listed = await done([
        "log",
        "-z",
        "--format=%H%n%B",
        `${sha}..${BASE}`,
      ]);
      const later = listed.split("\0").map((one) => ({
        sha: one.slice(0, 40),
        text: one.slice(41).toLowerCase(),
      }));
      // A revert can itself be reverted, and so on.
      const isUndone = (commit: string, alsoSays?: string): boolean =>
        later.some(
          (one) =>
            (one.text.includes(`this reverts commit ${commit}`) ||
              one.text.split("\n").some((line) => line.trim() === alsoSays)) &&
            !isUndone(one.sha),
        );
      return isUndone(sha, `reverts ${repo}#${prNumber}`);
    },

    /** Make the patch one commit on the base. Its index is its own, so no
     * working tree is ever written. */
    async commit({ baseSha, patch, title, seconds, merges }: CommitInput) {
      const scratch = mkdtempSync(join(directory, "commit-"));
      try {
        const file = join(scratch, "patch");
        writeFileSync(file, patch, { mode: 0o600 });
        const index = { GIT_INDEX_FILE: join(scratch, "index") };
        await done(["read-tree", baseSha], index);
        const applied = await git(
          [
            ...["apply", "--cached", "--whitespace=nowarn"],
            // A merge may leave the branch's own files as they were.
            ...(merges ? ["--allow-empty"] : []),
            file,
          ],
          index,
        );
        if (applied.code !== 0)
          throw new PublicationProblem(
            "failed",
            "The patch does not apply to the commit the attempt started from",
          );
        const tree = await done(["write-tree"], index);
        const files = merges
          ? await resolution(baseSha, merges, tree)
          : await changes(baseSha, tree);
        if (files.length === 0 && !merges)
          throw new PublicationProblem("failed", "The patch changes nothing");
        // Only numbers, because an agent chooses the names of files. They tell
        // the reader of the pull request when nobody had to approve the push.
        const count = (is: (file: ChangedFile) => unknown) =>
          files.filter(is).length;
        const note = merges
          ? `\n\nFiles changed that had no conflict: ${count((file) => file.merge === "outside")}\nFiles in conflict that are one side's version whole: ${count((file) => file.side)}`
          : "";
        const date = `@${seconds} +0000`;
        const sha = await done(
          [
            ...["commit-tree", tree, "-p", baseSha],
            ...(merges ? ["-p", merges] : []),
            ...["-m", `${title}${note}`],
          ],
          {
            GIT_AUTHOR_NAME: name,
            GIT_AUTHOR_EMAIL: email,
            GIT_AUTHOR_DATE: date,
            GIT_COMMITTER_NAME: name,
            GIT_COMMITTER_EMAIL: email,
            GIT_COMMITTER_DATE: date,
          },
        );
        return { sha, files };
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },

    parents,

    readPublicationPolicy,

    /** Read policy from the fetched base or a round's verified comparison.
     * Only a regular file blob counts: a symlink or submodule at the policy
     * path returns undefined so protection fails closed. */
    async publicationPolicy(at = BASE) {
      const policy = await readPublicationPolicy(at);
      return policy.status === "ok" ? policy.text : undefined;
    },

    /** The fetched base commit and the repository's configuration in it:
     * undefined where it has none, null for one that is no regular file. */
    async baseConfiguration() {
      const listed = await done(["ls-tree", "-z", BASE, "--", CONFIG]);
      return {
        sha: await done(["rev-parse", BASE]),
        text: !listed
          ? undefined
          : /^100(644|755) blob /.test(listed)
            ? await done(["show", `${BASE}:${CONFIG}`])
            : null,
      };
    },

    /** The paths changed from the head the person is reviewing. */
    publicationFiles: changes,

    /** The files of a merge that are neither side's version whole, such as one
     * that Git joined, or moved to where the other side renamed it. */
    async joinedFiles(
      head: string,
      base: string,
      merged: string,
    ): Promise<ChangedFile[]> {
      const sinceBase = new Map(
        (await changes(base, merged)).map((file) => [file.path, file]),
      );
      return (await changes(head, merged)).flatMap((file) => {
        const other = sinceBase.get(file.path);
        return other ? [other.link ? { ...file, link: true } : file] : [];
      });
    },

    /** Show the committed change without running a repository diff driver. */
    async publicationDiff(baseSha: string, commit: string) {
      const diff = await git([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        baseSha,
        commit,
        "--",
      ]);
      return diff.code === 0 ? diff.stdout : undefined;
    },

    /** The commit a remote branch is at, or undefined when there is none. */
    async head(
      branch: string,
      signal?: AbortSignal,
    ): Promise<string | undefined> {
      const ref = `refs/heads/${branch}`;
      const { code, stdout } = await remote(
        ["ls-remote", "--refs", url, ref],
        signal,
      );
      if (code !== 0) throw new Unanswered("The remote branch cannot be read");
      const line = stdout.split("\n").find((one) => one.endsWith(`\t${ref}`));
      const sha = line?.split("\t")[0];
      return sha !== undefined && SHA.test(sha) ? sha : undefined;
    },

    /** Whether the branch's commit `tip` has this commit in its history. */
    async contains(branch: string, tip: string, sha: string) {
      if ((await fetchRef(`+refs/heads/${branch}:${PUSHED}`)).code !== 0)
        throw new Unanswered("The remote branch cannot be read");
      return (await git(["merge-base", "--is-ancestor", sha, tip])).code === 0;
    },

    /** Put the branch at the commit. Git and the remote refuse it unless the
     * branch is still at `from`, or does not exist when that is null, so
     * nobody's work is overwritten. Throws when the outcome is unknown. */
    async push(
      branch: string,
      from: string | null,
      sha: string,
    ): Promise<Pushed> {
      const ref = `refs/heads/${branch}`;
      const { code, stdout } = await remote([
        "push",
        "--porcelain",
        "--no-follow-tags",
        "--no-verify",
        `--force-with-lease=${ref}:${from ?? ""}`,
        url,
        `${sha}:${ref}`,
      ]);
      if (code === 0) return { kind: "pushed" };
      const reason = /^!\t[^\t]*\t\[(?:remote )?rejected\] ?(.*)$/m.exec(
        stdout,
      );
      if (!reason) throw new Unanswered("The push did not say how it ended");
      return { kind: "refused", reason: (reason[1] ?? "").slice(0, 200) };
    },
  };
}
