// Scope: the publisher's own copy of a repository and its two dealings with
// the remote: fetching a branch, and creating one or moving it on. It reads
// no git configuration and runs no hook of this account or of an agent.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { PublicationProblem, Unanswered } from "./problem.ts";
import type { PublisherSettings } from "./settings.ts";

const run = promisify(execFile);
const LOCAL_MS = 60_000;
const REMOTE_MS = 300_000;
const OUTPUT_BYTES = 64 << 20;
const BASE = "refs/jig/base";
/** Why a round publishes nothing once somebody else pushed. */
export const MOVED =
  "The pull request's branch moved while the round worked on it";
/** And once there is another commit to merge. */
export const BASE_MOVED =
  "The base branch moved while the round resolved its conflict";
/** The lines by which Git marks a conflict in a file. */
const MARKER = "^(<{7}|[|]{7}|={7}|>{7})([[:space:]]|$)";
const SHA = /^[0-9a-f]{40}$/;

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
  /** Of a merge: whether Git left a conflict in the file, or merged it by
   * itself and the agent changed the outcome. */
  readonly merge?: "conflict" | "outside";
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
      const { stdout } = await run(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", ...args],
        { env, timeout, maxBuffer: OUTPUT_BYTES, killSignal: "SIGKILL" },
      );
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
      throw new PublicationProblem(
        "person",
        `This host's git could not ${args[0]} (exit code ${code})`,
      );
    return stdout.trim();
  }

  /** The token reaches git in its environment, never in its arguments, and
   * goes to no address the remote redirects to. */
  function remote(args: readonly string[]) {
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
    );
  }

  /** How two trees differ, by file. */
  async function changes(from: string, to: string): Promise<ChangedFile[]> {
    const listed = await done([
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      "--name-status",
      from,
      to,
    ]);
    const fields = listed.split("\0").filter(Boolean);
    const files: ChangedFile[] = [];
    for (let at = 0; at + 1 < fields.length; at += 2)
      files.push({ change: fields[at] ?? "", path: fields[at + 1] ?? "" });
    return files;
  }

  /** The conflict markers in the files of a tree, each with its path. */
  async function markers(tree: string): Promise<readonly string[]> {
    const { code, stdout } = await git([
      ...["grep", "-I", "-z", "--full-name", "-E", "-e", MARKER, tree],
    ]);
    if (code > 1)
      throw new PublicationProblem(
        "person",
        "This host's git could not look for conflict markers",
      );
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(tree.length + 1));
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
      ...["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"],
      ...[head, base],
    ]);
    const [own, ...paths] = merged.stdout.split("\0").filter(Boolean);
    if (merged.code > 1 || !own || !SHA.test(own))
      throw new PublicationProblem(
        "person",
        "This host's git could not merge the base branch itself",
      );
    const before = new Set([
      ...(await markers(head)),
      ...(await markers(base)),
    ]);
    const left = (await markers(tree)).find((line) => !before.has(line));
    if (left !== undefined)
      throw new PublicationProblem(
        "failed",
        `A conflict marker is left in ${left.split("\0")[0]}`,
      );
    const conflicts = new Set(paths);
    const changed = await changes(own, tree);
    const sinceHead = new Set(
      (await changes(head, tree)).map(({ path }) => path),
    );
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
      ...paths
        .filter((path) => !isChanged.has(path))
        .map((path) => ({ change: "=", path, merge: "conflict" as const })),
      ...changed.map((file) => ({
        ...file,
        merge: conflicts.has(file.path)
          ? ("conflict" as const)
          : ("outside" as const),
      })),
    ];
  }

  return {
    /** Fetch the branch the attempt started from, and refuse a commit that it
     * does not contain. A round names why it ends when the branch is not at
     * exactly this commit any more. */
    async prepare(
      baseBranch: string,
      baseSha: string,
      moved?: string,
    ): Promise<void> {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      await done(["init", "--quiet", "--bare", directory]);
      const ref = `refs/heads/${baseBranch}`;
      if ((await git(["check-ref-format", ref])).code !== 0)
        throw new PublicationProblem(
          "person",
          "The base branch has no valid name",
        );
      const fetched = await remote([
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        url,
        `+${ref}:${BASE}`,
      ]);
      if (fetched.code !== 0)
        throw new Unanswered("The base branch could not be fetched");
      if (moved !== undefined) {
        if ((await done(["rev-parse", BASE])) !== baseSha)
          throw new PublicationProblem("failed", moved);
        return;
      }
      const within = await git(["merge-base", "--is-ancestor", baseSha, BASE]);
      if (within.code !== 0)
        throw new PublicationProblem(
          "person",
          "The base branch does not contain the commit the attempt started from",
        );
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
          ["apply", "--cached", "--whitespace=nowarn", file],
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
        const date = `@${seconds} +0000`;
        const sha = await done(
          [
            ...["commit-tree", tree, "-p", baseSha],
            ...(merges ? ["-p", merges] : []),
            ...["-m", title],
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

    /** The parents of a commit of this copy, in their order. */
    async parents(sha: string): Promise<readonly string[]> {
      const line = await done(["rev-list", "--parents", "-n", "1", sha]);
      return line.split(" ").slice(1);
    },

    /** The commit a remote branch is at, or undefined when there is none. */
    async head(branch: string): Promise<string | undefined> {
      const ref = `refs/heads/${branch}`;
      const { code, stdout } = await remote(["ls-remote", "--refs", url, ref]);
      if (code !== 0) throw new Unanswered("The remote branch cannot be read");
      const line = stdout.split("\n").find((one) => one.endsWith(`\t${ref}`));
      const sha = line?.split("\t")[0];
      return sha !== undefined && SHA.test(sha) ? sha : undefined;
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
