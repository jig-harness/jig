import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { createConditionalCache } from "../../../packages/harness/src/shared/gh-conditional.ts";
import { originRepo, originRepoFresh } from "../outbound/github-scope.ts";
import { git as realGit, type RunResult } from "../proc.ts";

const CLEAN_GIT_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
) as Record<string, string>;

function runGit(cwd: string, args: string[]): string {
  const out = Bun.spawnSync(["git", ...args], {
    cwd,
    env: CLEAN_GIT_ENV,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(out, 0, `git ${args.join(" ")}`);
  return out.stdout.toString();
}

function okResponse(etag: string, body = '{"ok":true}'): RunResult {
  return {
    code: 0,
    stdout: `HTTP/2.0 200 OK\r\nETag: ${etag}\r\n\r\n${body}`,
    stderr: "",
    timedOut: false,
    bufferExceeded: false,
    spawnFailed: false,
    stderrTail: "",
  };
}

describe("repoScope memoisation and explicit repository scoping", () => {
  let root = "";
  let cacheDir = "";
  let repo = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "repo-scope-memo-"));
    cacheDir = join(root, "cache");
    repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runGit(repo, ["init", "-q", "-b", "main"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test User"]);
    runGit(repo, [
      "remote",
      "add",
      "origin",
      "git@github.com:acme/widgets.git",
    ]);
    writeFileSync(join(repo, "README.md"), "seed\n");
    runGit(repo, ["add", "README.md"]);
    runGit(repo, ["commit", "-q", "--no-verify", "-m", "seed"]);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("memoises git probes per cwd and invalidates immediately on same-length remote edits", async () => {
    let gitCalls = 0;
    const cache = createConditionalCache({
      cacheDir: () => cacheDir,
      ghCall: async (args) => {
        const hasMatch = args.includes('If-None-Match: "v1"');
        return hasMatch
          ? {
              code: 1,
              stdout: 'HTTP/2.0 304 Not Modified\r\nETag: "v1"\r\n\r\n',
              stderr: "gh: HTTP 304\n",
              timedOut: false,
              bufferExceeded: false,
              spawnFailed: false,
              stderrTail: "gh: HTTP 304",
            }
          : okResponse('"v1"');
      },
      git: async (args, opts) => {
        gitCalls += 1;
        return realGit(args, opts);
      },
    });

    const env = { ...CLEAN_GIT_ENV };
    const first = await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/1", {
      cwd: repo,
      env,
    });
    expect(first).toEqual({ ok: true, changed: true, body: '{"ok":true}' });
    expect(gitCalls).toBe(2);

    const second = await cache.ghConditionalGet(
      "repos/{owner}/{repo}/pulls/1",
      {
        cwd: repo,
        env,
      },
    );
    expect(second).toEqual({ ok: true, changed: false, body: '{"ok":true}' });
    expect(gitCalls).toBe(2);

    // Same 31-byte remote URL rewrite invalidates immediately despite identical byte length.
    runGit(repo, [
      "remote",
      "set-url",
      "origin",
      "git@github.com:acme/renamed.git",
    ]);
    const third = await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/1", {
      cwd: repo,
      env,
    });
    expect(third).toEqual({ ok: true, changed: true, body: '{"ok":true}' });
    expect(gitCalls).toBe(4);
  });

  it("tracks linked worktrees through commondir and config.worktree", async () => {
    const wt = join(root, "worktree");
    runGit(repo, ["worktree", "add", "-q", "-b", "wt-branch", wt]);
    const sub = join(wt, "nested");
    mkdirSync(sub, { recursive: true });

    let gitCalls = 0;
    const cache = createConditionalCache({
      cacheDir: () => cacheDir,
      ghCall: async () => okResponse('"wt-v1"'),
      git: async (args, opts) => {
        gitCalls += 1;
        return realGit(args, opts);
      },
    });
    const env = { ...CLEAN_GIT_ENV };

    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/2", {
      cwd: sub,
      env,
    });
    expect(gitCalls).toBe(2);

    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/2", {
      cwd: sub,
      env,
    });
    expect(gitCalls).toBe(2);

    // Mutating the shared remote config from the linked worktree invalidates.
    runGit(wt, [
      "remote",
      "set-url",
      "origin",
      "git@github.com:acme/renamed.git",
    ]);
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/2", {
      cwd: sub,
      env,
    });
    expect(gitCalls).toBe(4);

    // Mutating per-worktree config (extensions.worktreeConfig) also invalidates.
    runGit(wt, ["config", "extensions.worktreeConfig", "true"]);
    runGit(wt, ["config", "--worktree", "remote.origin.gh-resolved", "base"]);
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/2", {
      cwd: sub,
      env,
    });
    expect(gitCalls).toBe(6);
  });

  it("coalesces concurrent probes and skips git entirely for named paths and explicit repositories", async () => {
    let gitCalls = 0;
    const cache = createConditionalCache({
      cacheDir: () => cacheDir,
      ghCall: async () => okResponse('"c1"'),
      git: async (args, opts) => {
        gitCalls += 1;
        return realGit(args, opts);
      },
    });
    const env = { ...CLEAN_GIT_ENV };

    // Explicit repos/owner/name paths and checkSignalsUnchanged with repository run zero git probes.
    const sha = "a".repeat(40);
    await cache.ghConditionalGet("repos/acme/widgets/pulls/9", {
      cwd: repo,
      env,
    });
    await cache.checkSignalsUnchanged(sha, {
      cwd: repo,
      env,
      repository: "acme/widgets",
    });
    expect(gitCalls).toBe(0);

    // Concurrent placeholder reads share one git probe pair on cold cache.
    await Promise.all([
      cache.ghConditionalProbe("repos/{owner}/{repo}/issues/9/comments", {
        cwd: repo,
        env,
      }),
      cache.ghConditionalProbe("repos/{owner}/{repo}/pulls/9/comments", {
        cwd: repo,
        env,
      }),
      cache.ghConditionalProbe("repos/{owner}/{repo}/issues/9/timeline", {
        cwd: repo,
        env,
      }),
    ]);
    expect(gitCalls).toBe(2);

    // GIT_DIR override bypasses fs memoisation so explicit overrides stay exact.
    await cache.ghConditionalProbe("repos/{owner}/{repo}/issues/9/comments", {
      cwd: repo,
      env: { ...env, GIT_DIR: join(repo, ".git") },
    });
    expect(gitCalls).toBe(4);
  });

  it("fingerprints the files the Git configuration includes", async () => {
    const home = join(root, "home");
    mkdirSync(join(home, ".config"), { recursive: true });
    const included = join(root, "included.gitconfig");
    writeFileSync(included, '[remote "origin"]\n\tgh-resolved = base\n');
    writeFileSync(
      join(home, ".gitconfig"),
      `[include]\n\tpath = ${included}\n`,
    );

    let gitCalls = 0;
    const cache = createConditionalCache({
      cacheDir: () => cacheDir,
      ghCall: async () => okResponse('"include-v1"'),
      git: async (args, opts) => {
        gitCalls += 1;
        return realGit(args, opts);
      },
    });
    const env = {
      ...CLEAN_GIT_ENV,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
    };

    // The include's bytes are part of the fingerprint, so an unchanged
    // included file still lets the probe be reused.
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/3", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(2);
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/3", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(2);

    // Editing the included file changes nothing in the including file, yet
    // the next call must probe again.
    writeFileSync(included, '[remote "origin"]\n\tgh-resolved = other\n');
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/3", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(4);
  });

  it("recognizes an include section header followed by a comment", async () => {
    const home = join(root, "home");
    mkdirSync(join(home, ".config"), { recursive: true });
    const included = join(root, "commented.gitconfig");
    writeFileSync(included, '[remote "origin"]\n\tgh-resolved = base\n');
    writeFileSync(
      join(home, ".gitconfig"),
      `[include] # shared settings\n\tpath = ${included}\n`,
    );

    let gitCalls = 0;
    const cache = createConditionalCache({
      cacheDir: () => cacheDir,
      ghCall: async () => okResponse('"commented-v1"'),
      git: async (args, opts) => {
        gitCalls += 1;
        return realGit(args, opts);
      },
    });
    const env = {
      ...CLEAN_GIT_ENV,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
    };

    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/4", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(2);
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/4", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(2);

    // Editing the included file changes nothing in the including file, yet
    // the next call must probe again.
    writeFileSync(included, '[remote "origin"]\n\tgh-resolved = other\n');
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/4", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(4);
  });

  it("fingerprints the current branch so an includeIf onbranch condition invalidates", async () => {
    const home = join(root, "branch-home");
    mkdirSync(join(home, ".config"), { recursive: true });
    const included = join(root, "onbranch.gitconfig");
    writeFileSync(included, '[remote "origin"]\n\tgh-resolved = base\n');
    writeFileSync(
      join(home, ".gitconfig"),
      `[includeIf "onbranch:feature"]\n\tpath = ${included}\n`,
    );
    runGit(repo, ["branch", "feature"]);

    let gitCalls = 0;
    const cache = createConditionalCache({
      cacheDir: () => cacheDir,
      ghCall: async () => okResponse('"branch-v1"'),
      git: async (args, opts) => {
        gitCalls += 1;
        return realGit(args, opts);
      },
    });
    const env = {
      ...CLEAN_GIT_ENV,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
    };

    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/5", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(2);
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/5", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(2);

    // Switching branches toggles the condition, changing the effective
    // configuration without touching any config file.
    runGit(repo, ["checkout", "-q", "feature"]);
    await cache.ghConditionalGet("repos/{owner}/{repo}/pulls/5", {
      cwd: repo,
      env,
    });
    expect(gitCalls).toBe(4);
  });

  it("reads placeholder expansion from this invocation's Git context, never a reused origin", async () => {
    // The memoized read keeps its answer for a short TTL; the direct
    // transport's expansion reads fresh, so a changed remote is seen at once.
    expect(originRepo(repo)).toBe("acme/widgets");
    runGit(repo, [
      "remote",
      "set-url",
      "origin",
      "git@github.com:acme/renamed.git",
    ]);
    expect(originRepo(repo)).toBe("acme/widgets");
    expect(await originRepoFresh(repo, CLEAN_GIT_ENV)).toBe("acme/renamed");

    // A Git environment override can address another repository; the fresh
    // read declines rather than answer for the wrong one.
    expect(
      await originRepoFresh(repo, {
        ...CLEAN_GIT_ENV,
        GIT_DIR: join(repo, ".git"),
      }),
    ).toBeNull();
  });

  it("reads a fresh origin through the invocation environment, not the parent process's", async () => {
    // The invocation's own HOME selects a different included gh-resolved
    // configuration than this process's. The Git probes must read the
    // invocation's environment, or placeholder expansion addresses the
    // parent's repository.
    const home = join(root, "invocation-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, ".gitconfig"),
      '[remote "origin"]\n\tgh-resolved = other-owner/other-repo\n',
    );
    const env = {
      ...CLEAN_GIT_ENV,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
    };
    expect(await originRepoFresh(repo, env)).toBe("other-owner/other-repo");
  });

  it("bounds a fresh origin read by its deadline without blocking the event loop", async () => {
    const binDir = join(root, "slow-git");
    mkdirSync(binDir, { recursive: true });
    const realGitPath = unshimmedGit() ?? "/usr/bin/git";
    writeFakeProgram(
      join(binDir, "git"),
      `#!/usr/bin/env bash\nsleep 5\nexec ${JSON.stringify(realGitPath)} "$@"\n`,
    );
    const env = {
      ...CLEAN_GIT_ENV,
      PATH: `${binDir}${delimiter}${CLEAN_GIT_ENV.PATH ?? ""}`,
    };
    const started = performance.now();
    const pending = originRepoFresh(repo, env, {
      deadlineAt: Date.now() + 150,
    });
    // The read runs on a child process, so the caller keeps its event loop
    // while git is slow: a synchronous probe could not yield this way.
    await Bun.sleep(20);
    expect(performance.now() - started).toBeGreaterThanOrEqual(20);
    expect(await pending).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it.skipIf(process.platform === "win32")(
    "kills a fresh origin read's descendant processes when cancelled",
    async () => {
      const binDir = join(root, "slow-tree-git");
      mkdirSync(binDir, { recursive: true });
      const started = join(root, "descendant-started");
      const survived = join(root, "descendant-survived");
      writeFakeProgram(
        join(binDir, "git"),
        `#!/usr/bin/env bash\n( : > ${JSON.stringify(started)}; sleep 0.5; : > ${JSON.stringify(survived)} ) &\nwait\n`,
      );
      const env = {
        ...CLEAN_GIT_ENV,
        PATH: `${binDir}${delimiter}${CLEAN_GIT_ENV.PATH ?? ""}`,
      };
      const controller = new AbortController();
      const pending = originRepoFresh(repo, env, {
        signal: controller.signal,
      });
      const startDeadline = performance.now() + 2_000;
      while (!existsSync(started) && performance.now() < startDeadline) {
        await Bun.sleep(10);
      }
      expect(existsSync(started)).toBe(true);
      controller.abort();
      expect(await pending).toBeNull();

      const quietUntil = performance.now() + 1_500;
      while (!existsSync(survived) && performance.now() < quietUntil) {
        await Bun.sleep(20);
      }
      expect(existsSync(survived)).toBe(false);
    },
  );

  it("answers null for an already-aborted fresh origin read", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      await originRepoFresh(repo, CLEAN_GIT_ENV, { signal: controller.signal }),
    ).toBeNull();
  });

  it("WaitingEvaluationCache and FinalCiWait emit zero git spawns after initial scope resolution", () => {
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const gitLog = join(root, "git.log");
    const realGitPath = unshimmedGit() ?? "/usr/bin/git";
    const head = "b".repeat(40);

    writeFakeProgram(
      join(binDir, "git"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(gitLog)}
exec ${JSON.stringify(realGitPath)} "$@"
`,
    );
    writeFakeProgram(
      join(binDir, "gh"),
      `#!${process.execPath}
const args = process.argv.slice(2);
const path = args.at(-1) ?? "";
const isPull = /\\/pulls\\/123$/.test(path);
const tag = '"steady"';
const hit = args.includes("If-None-Match: " + tag);
const status = hit ? 304 : 200;
process.stdout.write("HTTP/2.0 " + status + " fixture\\r\\nETag: " + tag + "\\r\\n\\r\\n");
if (status === 200) {
  process.stdout.write(JSON.stringify(isPull ? {
    state: "open",
    merged: false,
    head: { sha: ${JSON.stringify(head)} },
    base: { repo: { full_name: "acme/widgets" } },
  } : []));
}
process.exit(status === 200 ? 0 : 1);
`,
    );

    const script = `
import { readFileSync } from "node:fs";
import { WaitingEvaluationCache } from ${JSON.stringify(resolve(import.meta.dir, "../../../packages/harness/src/skills/drive-pr/lib/status/waiting-cache.ts"))};
import { FinalCiWait } from ${JSON.stringify(resolve(import.meta.dir, "../../../packages/harness/src/skills/drive-pr/lib/final-ci-wait.ts"))};

const countGit = () => {
  try {
    const raw = readFileSync(${JSON.stringify(gitLog)}, "utf8").trim();
    return raw === "" ? 0 : raw.split("\\n").length;
  } catch {
    return 0;
  }
};

const waitCache = new WaitingEvaluationCache(300_000);
const ctx = { pr: "123", owner: "acme", repo: "widgets", localHead: ${JSON.stringify(head)}, helperTimeoutSec: 30 };
const report = { state: "AWAITING_REVIEWER", reviewerStatus: "pending", apiHead: ${JSON.stringify(head)} };
await waitCache.evaluate(ctx, report, async () => 4);
const afterFirstWait = countGit();
await waitCache.evaluate(ctx, report, async () => 4);
const afterSecondWait = countGit();

const finalCi = new FinalCiWait("123", 300_000);
const primed = await finalCi.prime();
finalCi.remember(${JSON.stringify(head)}, primed, true);
const afterFirstFinal = countGit();
await finalCi.skip(0, 180);
await finalCi.skip(0, 180);
const afterSubsequentFinal = countGit();

console.log(JSON.stringify({
  afterFirstWait,
  afterSecondWait,
  afterFirstFinal,
  afterSubsequentFinal,
}));
`;

    const res = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: repo,
      env: {
        ...CLEAN_GIT_ENV,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        JIG_GH_CACHE_DIR: cacheDir,
        JIG_GH_CACHE: "on",
        NODE_ENV: "test",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(res, 0, "waiting-cache and final-ci-wait git spawn probe");
    const counts = JSON.parse(res.stdout.toString()) as {
      afterFirstWait: number;
      afterSecondWait: number;
      afterFirstFinal: number;
      afterSubsequentFinal: number;
    };
    // WaitingEvaluationCache passes explicit repository: zero git spawns total.
    expect(counts.afterFirstWait).toBe(0);
    expect(counts.afterSecondWait).toBe(0);
    // FinalCiWait resolves scope at most once on prime() (2 git cmds) and zero thereafter.
    expect(counts.afterFirstFinal).toBeLessThanOrEqual(2);
    expect(counts.afterSubsequentFinal).toBe(counts.afterFirstFinal);
  });
});
