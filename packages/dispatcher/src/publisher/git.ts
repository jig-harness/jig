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
}

export interface ChangedFile {
  readonly change: string;
  readonly path: string;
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

  return {
    /** Fetch the branch the attempt started from, and refuse a commit that it
     * does not contain or, for a round, that it has moved on from. */
    async prepare(
      baseBranch: string,
      baseSha: string,
      isRound: boolean,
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
      if (isRound) {
        if ((await done(["rev-parse", BASE])) !== baseSha)
          throw new PublicationProblem("failed", MOVED);
        return;
      }
      const within = await git(["merge-base", "--is-ancestor", baseSha, BASE]);
      if (within.code !== 0)
        throw new PublicationProblem(
          "person",
          "The base branch does not contain the commit the attempt started from",
        );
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
    async commit({ baseSha, patch, title, seconds }: CommitInput) {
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
        const listed = await done([
          "diff-tree",
          "-r",
          "-z",
          "--no-renames",
          "--name-status",
          baseSha,
          tree,
        ]);
        const fields = listed.split("\0").filter(Boolean);
        const files: ChangedFile[] = [];
        for (let at = 0; at + 1 < fields.length; at += 2)
          files.push({ change: fields[at] ?? "", path: fields[at + 1] ?? "" });
        if (files.length === 0)
          throw new PublicationProblem("failed", "The patch changes nothing");
        const date = `@${seconds} +0000`;
        const sha = await done(
          ["commit-tree", tree, "-p", baseSha, "-m", title],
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

    /** Read policy from the fetched base or a round's verified comparison. */
    async publicationPolicy(at = BASE) {
      const config = await git(["show", `${at}:.config/jig.yaml`]);
      return config.code === 0 ? config.stdout : undefined;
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
