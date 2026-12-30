/**
 * A clone with a remote, a pull request's head branch on it, and a fake `gh`
 * answering for that pull request: what `attach-pr.ts` needs to run for real.
 *
 * Real git for mutations (a bare repository stands in for the remote), so the
 * attach's checkouts, fetches and worktree listing are git's own behaviour,
 * not a stub's. A git wrapper reports the fixture remote as a forge URL.
 * `gh` is faked: it answers `pr view` from `FAKE_GH_PR`,
 * its head commit read from the remote (`FAKE_GH_REMOTE`) as a forge's is
 * (except once while the file `FAKE_GH_LAG` names exists),
 * and `repo view` from `FAKE_GH_REPOS` (a map of directory to `owner/name`,
 * the longest prefix of its working directory winning), else `FAKE_GH_REPO`.
 * `api graphql` answers the earlier-base queries from `FAKE_GH_GRAPHQL`, and
 * when `FAKE_GH_ROUND=1`, `api` also answers the empty REST and review-thread
 * reads that `drive-status.ts` and `finish-round.ts` make on a round.
 */
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { byPlatform } from "../../../lib/test-helpers/windows-skip.ts";
import { worktreePathKey } from "../../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { lockNameOfTreeKey } from "../../../packages/harness/src/skills/drive-pr/lib/state/store.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";
import { copyAttachClone } from "../../../plugin/shared/__tests__/scratch-repo-templates.ts";
import { putLock, readState } from "./state-rows.ts";

const SCRIPTS = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr",
);
const ATTACH = join(SCRIPTS, "attach-pr.ts");
/** Every spawn here is bounded: a hung child fails the test, not the run. */
const SPAWN_TIMEOUT_MS = 120_000;

const FAKE_GH = `#!/usr/bin/env bun
import { existsSync, realpathSync, rmSync } from "node:fs";
const args = process.argv.slice(2);
const field = (name) => args[args.indexOf(name) + 1];
const project = (value) => {
  const q = args.includes("-q") ? field("-q") : args.includes("--jq") ? field("--jq") : null;
  if (q === null) return JSON.stringify(value);
  const picked = value[q.replace(/^\\./, "")];
  return typeof picked === "string" ? picked : JSON.stringify(picked);
};
if (args[0] === "pr" && args[1] === "view") {
  const pr = JSON.parse(process.env.FAKE_GH_PR ?? "null");
  const asked = args[2] && !args[2].startsWith("-") ? args[2] : null;
  if (pr === null || asked === null || String(pr.number) !== asked) {
    console.error("no pull requests found");
    process.exit(1);
  }
  // The head is the remote's, as the forge reports it after every push; the
  // first read while FAKE_GH_LAG names a file that exists reports the stale
  // head instead, and removes the file.
  const lag = process.env.FAKE_GH_LAG;
  const lagging = lag !== undefined && existsSync(lag);
  if (lagging) rmSync(lag);
  if (process.env.FAKE_GH_REMOTE && !lagging) {
    const tip = Bun.spawnSync(
      ["git", "--git-dir", process.env.FAKE_GH_REMOTE, "rev-parse", "refs/heads/" + pr.headRefName],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (tip.exitCode === 0) pr.headRefOid = tip.stdout.toString().trim();
  }
  const wanted = field("--json").split(",");
  console.log(project(Object.fromEntries(wanted.map((k) => [k, pr[k]]))));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  const query = args.find((a) => a.startsWith("query=")) ?? "";
  if (process.env.FAKE_GH_ROUND === "1" && query.includes("reviewThreads")) {
    console.log(JSON.stringify([{
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      },
    }]));
    process.exit(0);
  }
  // The earlier-base queries: a pull request's retargets and the merged pull
  // requests that landed a branch on the base, from FAKE_GH_GRAPHQL.
  const graph = JSON.parse(process.env.FAKE_GH_GRAPHQL ?? "null");
  if (graph === null) {
    console.error("fake gh: no graphql fixture");
    process.exit(1);
  }
  const rateLimit = {
    cost: 1,
    remaining: 4999,
    resetAt: new Date().toISOString(),
    limit: 5000,
  };
  const repository = query.includes("EarlierBaseRetarget")
    ? {
        pullRequest: {
          baseRefName: graph.base,
          timelineItems: { nodes: graph.retargets ?? [] },
        },
      }
    : { pullRequests: { nodes: graph.landings ?? [] } };
  console.log(JSON.stringify({ data: { rateLimit, repository } }));
  process.exit(0);
}
if (args[0] === "api" && process.env.FAKE_GH_ROUND === "1") {
  const pr = JSON.parse(process.env.FAKE_GH_PR ?? "null");
  const path = [...args].reverse().find((a) => a.startsWith("repos/")) ?? "";
  const tipOf = (ref) => {
    if (!process.env.FAKE_GH_REMOTE || !ref) return "";
    const tip = Bun.spawnSync(
      ["git", "--git-dir", process.env.FAKE_GH_REMOTE, "rev-parse", "refs/heads/" + ref],
      { stdout: "pipe", stderr: "pipe" },
    );
    return tip.exitCode === 0 ? tip.stdout.toString().trim() : "";
  };
  const pullMatch = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/.exec(path);
  if (pullMatch && pr !== null && String(pr.number) === pullMatch[1]) {
    const headSha = tipOf(pr.headRefName) || pr.headRefOid;
    const baseRef = pr.baseRefName ?? "main";
    const baseSha = tipOf(baseRef);
    const body = JSON.stringify({
      state: pr.state === "OPEN" ? "open" : "closed",
      merged: pr.state === "MERGED",
      draft: pr.isDraft === true,
      head: { sha: headSha, ref: pr.headRefName },
      base: { sha: baseSha, ref: baseRef },
      mergeable: true,
      mergeable_state: "clean",
    });
    process.stdout.write(
      args.includes("-i")
        ? "HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n" + body
        : body + "\\n",
    );
    process.exit(0);
  }
  const bare = path.split("?")[0];
  if (bare.endsWith("/check-runs")) {
    console.log(JSON.stringify([{ total_count: 0, check_runs: [] }]));
    process.exit(0);
  }
  if (bare.endsWith("/status")) {
    console.log(JSON.stringify([{ state: "success", statuses: [] }]));
    process.exit(0);
  }
  if (bare.endsWith("/actions/runs")) {
    console.log(JSON.stringify([{ total_count: 0, workflow_runs: [] }]));
    process.exit(0);
  }
  if (bare.endsWith("/statuses") || bare.endsWith("/comments") || bare.endsWith("/reviews")) {
    console.log(JSON.stringify([[]]));
    process.exit(0);
  }
}
if (args[0] === "repo" && args[1] === "view") {
  const cwd = realpathSync(process.cwd());
  const repos = Object.entries(JSON.parse(process.env.FAKE_GH_REPOS ?? "{}"))
    .filter(([dir]) => cwd === dir || cwd.startsWith(dir + "/"))
    .sort((a, b) => b[0].length - a[0].length);
  const slug = repos[0]?.[1] ?? process.env.FAKE_GH_REPO;
  if (slug) {
    const [login, name] = slug.split("/");
    const url = "https://github.com/" + slug;
    const q = args.includes("-q") ? field("-q") : args.includes("--jq") ? field("--jq") : null;
    if (q === '.owner.login + " " + .name + " " + .url') {
      console.log(login + " " + name + " " + url);
      process.exit(0);
    }
    if (q === ".defaultBranchRef.name") {
      console.log("main");
      process.exit(0);
    }
    console.log(project({ nameWithOwner: slug, owner: { login }, name, url, defaultBranchRef: { name: "main" } }));
    process.exit(0);
  }
}
console.error("fake gh: unexpected call " + args.join(" "));
process.exit(1);
`;

export interface Ran {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface Clone {
  root: string;
  remote: string;
  /** The clone's primary checkout, on `main`. */
  primary: string;
  /** The head commit of the pull request's branch on the remote. */
  head: string;
  env: Record<string, string>;
  git(cwd: string, ...args: string[]): string;
  /** A linked working tree, detached at `main`. */
  tree(name: string): string;
  attach(cwd: string, ...args: string[]): Ran;
  /** Any Bun script, run in `cwd` with the fixture's environment. */
  script(cwd: string, script: string, ...args: string[]): Ran;
  pr(fields: Record<string, unknown>): void;
  /** Commit `file` in `cwd` and return the new commit. */
  commit(cwd: string, file: string): string;
}

/**
 * The fixture's environment: the invoking process's, without what a drive
 * pass or a person's shell leaks into it. `JIG_DRIVE_PASS_` is the family a
 * pass sets for its own process tree (`JIG_DRIVE_PASS_GUARD`,
 * `JIG_DRIVE_PASS_SHIM_DIR`, `JIG_DRIVE_PASS_SHIM_DEPTH`,
 * `JIG_DRIVE_PASS_TOKEN`): a leaked shim directory makes `base-sync.ts` and
 * `start-merge.ts` treat the fixture's merge as running inside a guarded pass.
 */
export function cleanEnv(
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source))
    if (
      v !== undefined &&
      !k.startsWith("GIT_") &&
      !k.startsWith("DRIVE_PR_") &&
      !k.startsWith("JIG_DRIVE_PASS_") &&
      k !== "GH_REPO" &&
      k !== "JIG_OVERLAY" &&
      k !== "CLAUDE_PID"
    )
      env[k] = v;
  return env;
}

function spawn(cwd: string, argv: string[], env: Record<string, string>): Ran {
  const r = Bun.spawnSync(argv, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: SPAWN_TIMEOUT_MS,
  });
  return {
    exitCode: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
}

let sharedAttachBin: { bin: string; realGit: string } | null = null;
function attachBin(): { bin: string; realGit: string } {
  if (sharedAttachBin !== null) return sharedAttachBin;
  const realGit = unshimmedGit();
  if (!realGit) throw new Error("git is required for attach fixtures");
  const bin = mkdtempSync(join(tmpdir(), "attach-pr-bin-"));
  writeFakeProgram(join(bin, "gh"), FAKE_GH);
  const gitWrapper = byPlatform(
    "Windows runs the git fixture wrapper through Bun",
    {
      windows: `#!/usr/bin/env bun
const args = process.argv.slice(2);
const child = Bun.spawnSync([${JSON.stringify(realGit)}, ...args], {stdout: "pipe", stderr: "pipe"});
let output = child.stdout.toString();
if (args.includes("get-url") && child.exitCode === 0) {
  output = output.split("\\n").map(line => line === process.env.FAKE_GIT_REMOTE ? "https://github.com/example/app.git" : line).join("\\n");
}
process.stdout.write(output);
process.stderr.write(child.stderr);
process.exit(child.exitCode ?? 1);
`,
      posix: `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "get-url" ]; then
    out=$(${JSON.stringify(realGit)} "$@") || exit $?
    printf '%s\\n' "$out" | while IFS= read -r line || [ -n "$line" ]; do
      if [ "$line" = "$FAKE_GIT_REMOTE" ]; then
        printf '%s\\n' "https://github.com/example/app.git"
      else
        printf '%s\\n' "$line"
      fi
    done
    exit 0
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
    },
  );
  writeFakeProgram(join(bin, "git"), gitWrapper);
  sharedAttachBin = { bin, realGit };
  return sharedAttachBin;
}

/** A clone of a fresh remote whose `feature` branch carries PR #42. */
export function makeClone(): Clone {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "attach-pr-")));
  const { bin, realGit } = attachBin();
  const env: Record<string, string> = {
    ...cleanEnv(),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    JIG_HOME: join(root, "home", ".jig"),
    DRIVE_PR_STATE_DIR: join(root, "state"),
    GH_CALL_TIMEOUT: "60",
    FAKE_GH_REMOTE: join(root, "example", "app.git"),
    FAKE_GH_REPO: "example/app",
    FAKE_GIT_REMOTE: join(root, "example", "app.git"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "probe",
    GIT_AUTHOR_EMAIL: "probe@example.invalid",
    GIT_COMMITTER_NAME: "probe",
    GIT_COMMITTER_EMAIL: "probe@example.invalid",
  };
  mkdirSync(env.JIG_HOME as string, { recursive: true });
  const git = (cwd: string, ...args: string[]): string => {
    const r = spawn(cwd, ["git", "-c", "commit.gpgsign=false", ...args], env);
    expectSpawnExit(r, 0, `git ${args.join(" ")}`);
    return r.stdout.trim();
  };
  const remote = join(root, "example", "app.git");
  mkdirSync(join(root, "example"));
  const primary = join(root, "clone");
  const { head } = copyAttachClone(
    remote,
    primary,
    join(root, "no-hooks"),
    realGit,
    env,
  );
  const commit = (cwd: string, file: string): string => {
    writeFileSync(join(cwd, file), `${file}\n`);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", file);
    return git(cwd, "rev-parse", "HEAD");
  };
  // As `drive.ts` exports it: the clone's resolved state leaf and its identity.
  const stateDir = scopedStateDir(join(root, "state"), primary);
  env.DRIVE_PR_STATE_DIR = stateDir;
  env.DRIVE_PR_STATE_DIR_IDENTITY = stateDirIdentityToken(stateDir);
  const clone: Clone = {
    root,
    remote,
    primary,
    head,
    env,
    git,
    commit,
    tree(name) {
      const path = join(root, name);
      git(primary, "worktree", "add", "-q", "--detach", path, "main");
      return realpathSync(path);
    },
    attach(cwd, ...args) {
      return spawn(cwd, [process.execPath, ATTACH, ...args], env);
    },
    script(cwd, script, ...args) {
      return spawn(
        cwd,
        [process.execPath, join(SCRIPTS, script), ...args],
        env,
      );
    },
    // Without its address or its base, a drive cannot read the policy it
    // judges by, and waits for the forge to answer.
    pr(fields) {
      env.FAKE_GH_PR = JSON.stringify({
        number: 42,
        url: "https://github.com/example/app/pull/42",
        state: "OPEN",
        headRefName: "feature",
        headRefOid: head,
        baseRefName: "main",
        isCrossRepository: false,
        headRepository: { name: "app" },
        headRepositoryOwner: { login: "example" },
        ...fields,
      });
    },
  };
  clone.pr({});
  return clone;
}

/**
 * Leave `tree`, on the PR's head branch, as a conflict-resolve pass refused its
 * commit leaves it: the base's conflicting commit merged, resolved and staged,
 * never concluded. Its `MERGE_HEAD` stands, and its HEAD is still the PR's head.
 */
export function leaveStagedMerge(c: Clone, tree: string): void {
  writeFileSync(join(c.primary, "feature.txt"), "the base's\n");
  c.git(c.primary, "add", "-A");
  c.git(c.primary, "commit", "-qm", "the base conflicts");
  c.git(c.primary, "push", "-q", "origin", "HEAD:main");
  c.git(tree, "fetch", "-q", "origin", "main");
  const merge = spawn(tree, ["git", "merge", "origin/main"], c.env);
  expectSpawnExit(merge, 1, "git merge origin/main");
  writeFileSync(join(tree, "feature.txt"), "resolved\n");
  c.git(tree, "add", "feature.txt");
  c.git(tree, "rev-parse", "-q", "--verify", "MERGE_HEAD");
}

/** Whether a merge is open in `tree`. */
export function mergeOpenIn(c: Clone, tree: string): boolean {
  const argv = ["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"];
  return spawn(tree, argv, c.env).exitCode === 0;
}

/** The drive state of PR #42 as the clone at `cwd` reads it. */
export function driveState(
  clone: Clone,
  _cwd: string,
): Record<string, unknown> {
  const dir = clone.env.DRIVE_PR_STATE_DIR as string;
  return (
    readState(dir, "42") ??
    (freshState(42) as unknown as Record<string, unknown>)
  );
}

/** The branch `tree` has checked out, or '' on a detached head. */
export function branchOf(clone: Clone, tree: string): string {
  const r = spawn(
    tree,
    ["git", "symbolic-ref", "--quiet", "--short", "HEAD"],
    clone.env,
  );
  return r.exitCode === 0 ? r.stdout.trim() : "";
}

/** Plant the driver lock `name` in the clone's state, held by this live process. */
export function plantLiveLock(clone: Clone, name: string): void {
  putLock(clone.env.DRIVE_PR_STATE_DIR as string, name, { token: "live0001" });
}

/** The worktree lock's name for `tree`, as `drive.ts` there computes it. */
export function worktreeLock(_clone: Clone, tree: string): string {
  return lockNameOfTreeKey(worktreePathKey(tree));
}
