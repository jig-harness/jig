import {
  requireUnshimmedGit,
  unshimmedGit,
} from "../../../lib/test-helpers/unshimmed-git.ts";
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { PASS_GUARD_ENV } from "../drive-pass-guard.ts";
import {
  installPassGuardShims,
  PASS_GUARD_SHIM_DIR_ENV,
  readPassGuardShimConfig,
  realBinaryForAuthorizedCall,
} from "../../../packages/harness/src/shared/drive-pass-shim.ts";
import { spawnSync, withoutLeakyGitEnv } from "../guarded-git-spawn.ts";

const roots: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function cleanEnv(
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const base = withoutLeakyGitEnv(process.env);
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  return base;
}

function gitIn(
  cwd: string,
  args: string[],
  env: Record<string, string> = cleanEnv(),
) {
  const res = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  expectSpawnExit({ ...res, exitCode: res.status }, 0, `git ${args.join(" ")}`);
  return res.stdout.trim();
}

function initRepo(
  root: string,
  name: string,
): { tree: string; remote: string } {
  const remote = join(root, `${name}-remote.git`);
  const tree = join(root, name);
  mkdirSync(remote, { recursive: true });
  mkdirSync(tree, { recursive: true });
  gitIn(remote, ["init", "--bare", "-q", "-b", "main"]);
  gitIn(tree, ["init", "-q", "-b", "main"]);
  gitIn(tree, ["config", "user.name", "Test"]);
  gitIn(tree, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(tree, "f.txt"), "one\n");
  gitIn(tree, ["add", "f.txt"]);
  gitIn(tree, ["commit", "-qm", "init"]);
  gitIn(tree, ["remote", "add", "origin", remote]);
  gitIn(tree, ["push", "-q", "-u", "origin", "main"]);
  gitIn(tree, ["checkout", "-qb", "side"]);
  writeFileSync(join(tree, "side.txt"), "side\n");
  gitIn(tree, ["add", "side.txt"]);
  gitIn(tree, ["commit", "-qm", "side"]);
  gitIn(tree, ["checkout", "-q", "main"]);
  return { tree, remote };
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
}

describe("realBinaryForAuthorizedCall", () => {
  it("resolves the real binary by skipping the shim directory on PATH", () => {
    const shimDir = scratch("pass-shim-fake-");
    const binDir = scratch("pass-shim-real-bin-");
    const fakeGit = join(binDir, "git");
    writeExecutable(fakeGit, "#!/bin/sh\nexit 0\n");
    const env = {
      PATH: [shimDir, binDir].join(delimiter),
      [PASS_GUARD_SHIM_DIR_ENV]: shimDir,
    };
    expect(realBinaryForAuthorizedCall("git", env)).toBe(fakeGit);
  });

  it("returns null outside a shimmed environment, so callers fall back to plain git", () => {
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
    expect(realBinaryForAuthorizedCall("git", env)).toBeNull();
  });

  it("leaves an unguarded person session environment unchanged", () => {
    const env = cleanEnv({ [PASS_GUARD_ENV]: undefined });
    const installed = installPassGuardShims(env, process.cwd());
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    expect(installed.shimDir).toBeNull();
    expect(installed.env[PASS_GUARD_SHIM_DIR_ENV]).toBeUndefined();
  });
});

describe("recorded pass-guard identity", () => {
  it("records the driven repository through the platform's own git executable", () => {
    const root = scratch("pass-shim-identity-");
    const { tree } = initRepo(root, "driven");
    const installed = installPassGuardShims(
      cleanEnv({
        [PASS_GUARD_ENV]: "1",
        DRIVE_PR_TARGET: "3229",
        DRIVE_PR_WORKTREE: tree,
      }),
      tree,
    );
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    const shimDir = installed.shimDir;
    if (shimDir === null)
      throw new Error("a guarded pass installs a shim directory");
    const config = readPassGuardShimConfig(shimDir);
    expect(config?.drivenPr).toBe("3229");
    // A Windows installation exposes `git.exe`, not `git`: the identity is
    // recorded there as on every other platform, so the exempt base merge
    // is not refused on a machine whose git is installed.
    expect(config?.drivenWorktree).toBe(realpathSync(tree));
    expect(config?.drivenCommonDir).toBe(realpathSync(join(tree, ".git")));
  });
});

describe.skipIf(
  skipsOnWindows(
    "powershell",
    "process-boundary PATH shims use POSIX shell wrappers; native Windows .cmd wrappers cannot forward multiline arguments safely",
  ),
)("process-boundary PATH shims", () => {
  it("refuses direct git push, git merge, forge merges, and script-file bypasses, while allowing safe calls", () => {
    const root = scratch("pass-shim-e2e-");
    const { tree } = initRepo(root, "driven");
    const fakeBin = join(root, "fake-bin");
    const logFile = join(root, "called.log");
    mkdirSync(fakeBin, { recursive: true });
    // A configuration file an environment variable can point git at, so a
    // configuration-carrying invocation can define its alias outside argv.
    const aliasConfigFile = join(root, "gitconfig-alias");
    writeFileSync(
      aliasConfigFile,
      ["[alias]", "\tp = push", ""].join("\n"),
      "utf8",
    );
    for (const tool of ["gh", "glab", "hub"]) {
      writeExecutable(
        join(fakeBin, tool),
        `#!/bin/sh\nprintf '%s:%s\\n' '${tool}' "$*" >> '${logFile}'\nprintf 'ok:%s\\n' '${tool}'\n`,
      );
    }

    const baseEnv = cleanEnv({
      PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      [PASS_GUARD_ENV]: "1",
    });
    const installed = installPassGuardShims(baseEnv, tree);
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    expect(installed.shimDir).not.toBeNull();
    const passEnv = installed.env as Record<string, string>;

    const runSh = (script: string, cwd = tree, env = passEnv) => {
      const r = spawnSync("sh", ["-c", script], { cwd, env, encoding: "utf8" });
      return { ...r, exitCode: r.status };
    };

    // Direct git push and git merge in driven repo are refused.
    const rawPush = runSh("git push origin main");
    expectSpawnExit(rawPush, 2, "raw git push");
    expect(rawPush.stderr).toContain("refusing direct git push");

    const rawPushC = runSh(`git -C '${tree}' push origin main`, root);
    expectSpawnExit(rawPushC, 2, "git -C push");
    expect(rawPushC.stderr).toContain("refusing direct git push");

    const rawMerge = runSh("git merge side");
    expectSpawnExit(rawMerge, 2, "raw git merge");
    expect(rawMerge.stderr).toContain("refusing direct git merge");

    // Unsetting JIG_DRIVE_PASS_GUARD inside the pass still cannot bypass the shim.
    const unsetEnvPush = runSh(
      "env -u JIG_DRIVE_PASS_GUARD git push origin main",
    );
    expectSpawnExit(unsetEnvPush, 2, "env -u push");
    expect(unsetEnvPush.stderr).toContain("refusing direct git push");

    // Script files run outside any pre-tool hook are still stopped at the process boundary.
    const scriptFile = join(root, "escape.sh");
    writeFileSync(scriptFile, "#!/bin/sh\ngit push origin main\n");
    const viaScript = runSh(`sh '${scriptFile}'`);
    expectSpawnExit(viaScript, 2, "script-file git push");
    expect(viaScript.stderr).toContain("refusing direct git push");

    // Forge merges (gh, glab, hub, gh api REST & GraphQL) are refused.
    for (const cmd of [
      "gh pr merge 42",
      "glab mr merge 42",
      "hub pr merge 42",
      "gh api repos/example/project/pulls/42/merge -X PUT",
      "gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { pullRequest { merged } } }'",
    ]) {
      const blocked = runSh(cmd);
      expectSpawnExit(blocked, 2, cmd);
      expect(blocked.stderr).toContain("refusing direct forge merge");
    }

    // A GraphQL request document the guard cannot read is refused.
    const missingRequest = runSh(
      `gh api graphql --input '${join(root, "missing-query.json")}'`,
    );
    expectSpawnExit(missingRequest, 2, "gh api graphql missing input");
    expect(missingRequest.stderr).toContain(
      "refusing a GraphQL request the guard could not read",
    );

    // hub forwards unknown subcommands to git, so its push, merge and pull are
    // refused as the git operations they are; git pull, an inline alias
    // definition and both ATTACHED spellings of one are refused the same way,
    // in every casing git accepts for the section name.
    for (const cmd of [
      "hub push origin main",
      "hub merge side",
      "hub pull origin main",
      "git pull origin main",
      "git -c alias.p=push p origin main",
      "git -calias.p=push p origin main",
      "git --config-env alias.p=ENV p origin main",
      "git --config-env=alias.p=ENV p origin main",
      "git -c Alias.p=push p origin main",
      "git -cAlias.p=push p origin main",
      "git --config-env=Alias.p=ENV p origin main",
      "git -c ALIAS.P=push p origin main",
      "git config Alias.P push",
      "hub -cAlias.p=push p origin main",
      // The environment itself can supply the alias configuration: the
      // invocation's argv names no push and carries no `alias.*`, so the
      // shim routes any configuration-carrying git-like call to the guard,
      // which resolves the subcommand under that very configuration and
      // refuses an alias answer the same way the argv spellings are
      // refused. Section names fold, so `Alias.p` is the same definition;
      // a relocated configuration file and git's internal parameters
      // encoding define the alias just as well.
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p origin main",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=Alias.p GIT_CONFIG_VALUE_0=push git p origin main",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push hub p origin main",
      `GIT_CONFIG_GLOBAL='${join(root, "gitconfig-alias")}' git p origin main`,
      "GIT_CONFIG_PARAMETERS='-c alias.p=push' git p origin main",
    ]) {
      const blocked = runSh(cmd);
      expectSpawnExit(blocked, 2, cmd);
      expect(blocked.stderr).toContain("drive pass guard");
    }

    // Safe git and forge reads still run and reach the real tools.
    expectSpawnExit(runSh("git status --short"), 0, "git status");
    // A configuration-carrying invocation of a real git builtin still
    // runs: the guard resolves the alias lookup under that configuration
    // and, finding none for a builtin git never expands an alias over,
    // proves the call safe — the override alone never refuses it.
    expectSpawnExit(
      runSh(
        "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=Test git status --short",
      ),
      0,
      "git status with a benign env config",
    );
    const ghView = runSh("gh pr view 42");
    expectSpawnExit(ghView, 0, "gh pr view");
    expect(ghView.stdout.trim()).toBe("ok:gh");
    const ghGetMerge = runSh("gh api repos/example/project/pulls/42/merge");
    expectSpawnExit(ghGetMerge, 0, "gh api GET merge");
    expect(ghGetMerge.stdout.trim()).toBe("ok:gh");
    const ghGraphqlRead = runSh(
      "gh api graphql -f query='query { viewer { login } }'",
    );
    expectSpawnExit(ghGraphqlRead, 0, "gh api graphql query");
    expect(ghGraphqlRead.stdout.trim()).toBe("ok:gh");

    // `git merge --abort` remains allowed (exits non-zero only because no merge is open, never guard refusal).
    const abortRes = runSh("git merge --abort");
    expect(abortRes.stderr).not.toContain("drive pass guard");

    // Authorized callers (guarded-push.ts, start-merge.ts) invoke the real
    // binary by absolute path — one exempt call — while the shim directory
    // stays on PATH for everything it launches.
    const authorizedGit = realBinaryForAuthorizedCall("git", passEnv);
    expect(authorizedGit).not.toBeNull();
    expect(authorizedGit === null ? "" : authorizedGit).not.toBe("git");
    expectSpawnExit(
      runSh(`'${authorizedGit}' merge --no-edit side`, tree, passEnv),
      0,
      "authorized merge",
    );
    expectSpawnExit(
      runSh(`'${authorizedGit}' push -q origin main`, tree, passEnv),
      0,
      "authorized push",
    );

    // Cleanup removes the temporary shim directory.
    const shimDir = installed.shimDir ?? "";
    installed.cleanup();
    expect(existsSync(shimDir)).toBe(false);
  });

  it("replays inspected GraphQL stdin and refuses mutable request files", () => {
    const root = scratch("pass-shim-graphql-");
    const { tree } = initRepo(root, "driven");
    const fakeBin = join(root, "fake-bin");
    const logFile = join(root, "called.log");
    const stdinFile = join(root, "stdin.out");
    mkdirSync(fakeBin, { recursive: true });
    writeExecutable(
      join(fakeBin, "gh"),
      `#!/bin/sh\ncat > '${stdinFile}'\nprintf '%s\\n' "$*" >> '${logFile}'\nprintf 'ok:gh\\n'\n`,
    );
    const safeReply = JSON.stringify({
      query:
        "mutation($threadId:ID!, $body:String!){ addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId, body:$body}){ comment{ url } } }",
      variables: {
        threadId: "PRRT_1",
        body: "reply\nmentions mergePullRequest and resolveReviewThread",
      },
    });
    const mergeRequest = JSON.stringify({
      query:
        "mutation($id:ID!){ mergePullRequest(input:{pullRequestId:$id}){ pullRequest{ merged } } }",
    });
    const autoMergeRequest = JSON.stringify({
      query:
        "mutation($id:ID!){ enablePullRequestAutoMerge(input:{pullRequestId:$id}){ clientMutationId } }",
    });
    const safeRequestFile = join(root, "safe-request.json");
    writeFileSync(safeRequestFile, safeReply);
    const mergeQueryFile = join(root, "merge.graphql");
    writeFileSync(mergeQueryFile, JSON.parse(mergeRequest).query);

    const installed = installPassGuardShims(
      cleanEnv({
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        [PASS_GUARD_ENV]: "1",
      }),
      tree,
    );
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    const passEnv = installed.env as Record<string, string>;
    const runSh = (script: string) => {
      const r = spawnSync("sh", ["-c", script], {
        cwd: tree,
        env: passEnv,
        encoding: "utf8",
      });
      return { ...r, exitCode: r.status };
    };
    const expectRefused = (label: string, script: string, refusal: string) => {
      rmSync(logFile, { force: true });
      const result = runSh(script);
      expectSpawnExit(result, 2, label);
      expect(result.stderr).toContain(refusal);
      expect(existsSync(logFile)).toBe(false);
    };

    const safeViaStdin = runSh(
      `printf '%s' '${safeReply}' | gh api graphql --input -`,
    );
    expectSpawnExit(safeViaStdin, 0, "safe GraphQL request on stdin");
    expect(safeViaStdin.stdout).toContain("ok:gh");
    expect(readFileSync(stdinFile, "utf8")).toBe(safeReply);

    const oversized = join(root, "oversized.json");
    writeFileSync(oversized, safeReply.padEnd(1024 * 1024 + 1));
    for (const script of [
      `gh api graphql --input - < '${oversized}'`,
      `gh api graphql --input '${safeRequestFile}'`,
      `gh api graphql -F query=@'${mergeQueryFile}'`,
      "printf invalid | gh api graphql --input -",
      "printf '{}' | gh api graphql --input=-",
    ]) {
      expectRefused(
        script,
        script,
        "refusing a GraphQL request the guard could not read",
      );
    }
    expectRefused(
      "merge mutation on stdin",
      `printf '%s' '${mergeRequest}' | gh api graphql --input -`,
      "refusing direct forge merge",
    );
    expectRefused(
      "auto-merge mutation on stdin",
      `printf '%s' '${autoMergeRequest}' | gh api graphql --input -`,
      "refusing direct forge merge",
    );
  });

  it("keeps the guarded PATH for the hooks an authorized git call launches", () => {
    const root = scratch("pass-shim-hooks-");
    const { tree } = initRepo(root, "driven");
    // The hook fires when the merge commit of a REAL merge (main has its own
    // commit beyond the fork point) is created; it attempts what no
    // descendant of an authorized git call may do: a direct forge merge.
    // (A hook's bare `git` resolves through git's own exec path — prepended
    // ahead of PATH for every child git spawns — which no PATH shim can
    // reach; that residual is recorded in plugin/MECHANISMS.md.)
    writeFileSync(join(tree, "mainonly.txt"), "main\n");
    gitIn(tree, ["add", "mainonly.txt"]);
    gitIn(tree, ["commit", "-qm", "main beyond fork"]);
    const binDir = join(root, "forge-bin");
    mkdirSync(binDir, { recursive: true });
    for (const tool of ["gh", "hub"]) {
      writeExecutable(
        join(binDir, tool),
        `#!/bin/sh\nprintf '%s:%s\\n' '${tool}' "$@"\nexit 99\n`,
      );
    }

    const installed = installPassGuardShims(
      cleanEnv({
        PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        [PASS_GUARD_ENV]: "1",
      }),
      tree,
    );
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    const passEnv = installed.env as Record<string, string>;
    const authorizedGit = realBinaryForAuthorizedCall("git", passEnv);
    expect(authorizedGit).not.toBeNull();
    const hookPath = join(tree, ".git", "hooks", "pre-merge-commit");
    writeExecutable(
      hookPath,
      "#!/bin/sh\ngh pr merge 999\nhub pr merge 999\nexit 0\n",
    );
    const r = spawnSync(
      authorizedGit ?? "git",
      ["merge", "--no-edit", "side"],
      {
        cwd: tree,
        env: passEnv,
        encoding: "utf8",
      },
    );
    // The authorized merge itself ran; the hooks it launched could not
    // merge on the forge, because they resolve `gh`/`hub` through the
    // still-shimmed PATH.
    expectSpawnExit({ ...r, exitCode: r.status }, 0, "authorized merge");
    expect(`${r.stdout}${r.stderr}`).toContain("refusing direct forge merge");
  });

  it("does not fabricate shims for binaries absent from PATH", () => {
    const root = scratch("pass-shim-missing-");
    const { tree } = initRepo(root, "driven");
    const minimalBin = join(root, "bin");
    mkdirSync(minimalBin, { recursive: true });
    const realGit = unshimmedGit();
    expect(realGit).not.toBeNull();
    writeExecutable(
      join(minimalBin, "git"),
      `#!/bin/sh\nexec '${realGit}' "$@"\n`,
    );

    const installed = installPassGuardShims(
      cleanEnv({ PATH: minimalBin, [PASS_GUARD_ENV]: "1" }),
      tree,
    );
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    expect(installed.shimDir).not.toBeNull();
    expect(existsSync(join(installed.shimDir ?? "", "git"))).toBe(true);
    expect(existsSync(join(installed.shimDir ?? "", "glab"))).toBe(false);
    expect(existsSync(join(installed.shimDir ?? "", "hub"))).toBe(false);
  });

  it("refuses the scratch-push exception when the driven remote set cannot be established", () => {
    const root = scratch("pass-shim-remote-probe-");
    const driven = initRepo(root, "driven");
    const scratchRepo = initRepo(root, "scratch");
    const realGit = requireUnshimmedGit();
    const binDir = scratch("pass-shim-failing-remote-");
    writeExecutable(
      join(binDir, "git"),
      `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = remote ]; then exit 1; fi\ndone\nexec '${realGit}' "$@"\n`,
    );
    const env = cleanEnv({ [PASS_GUARD_ENV]: "1" });
    env.PATH = [binDir, env.PATH ?? ""].join(delimiter);

    const installed = installPassGuardShims(env, driven.tree);
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    const passEnv = installed.env as Record<string, string>;

    const push = spawnSync("sh", ["-c", "git push -q origin main"], {
      cwd: scratchRepo.tree,
      env: passEnv,
      encoding: "utf8",
    });
    expectSpawnExit(
      { ...push, exitCode: push.status },
      2,
      "scratch push with an unreadable remote set",
    );
    expect(push.stderr).toContain("refusing direct git push");
  });

  it("allows local scratch-repo merges and local pushes during tests, while refusing remote or driven-repo pushes", () => {
    const root = scratch("pass-shim-scratch-");
    const driven = initRepo(root, "driven");
    const scratchRepo = initRepo(root, "scratch");

    const installed = installPassGuardShims(
      cleanEnv({ [PASS_GUARD_ENV]: "1" }),
      driven.tree,
    );
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    const passEnv = installed.env as Record<string, string>;

    const runSh = (script: string, cwd: string) => {
      const r = spawnSync("sh", ["-c", script], {
        cwd,
        env: passEnv,
        encoding: "utf8",
      });
      return { ...r, exitCode: r.status };
    };

    // Separate scratch test repo: merge and push to its own local bare remote succeed.
    expectSpawnExit(
      runSh("git merge --no-edit side", scratchRepo.tree),
      0,
      "scratch merge",
    );
    expectSpawnExit(
      runSh("git push -q origin main", scratchRepo.tree),
      0,
      "scratch local push",
    );

    // `--all` selects refs, never remotes: pushing all refs to the scratch
    // repo's own remote stays allowed...
    expectSpawnExit(
      runSh("git push -q --all origin", scratchRepo.tree),
      0,
      "scratch --all push to own remote",
    );

    // ...and an explicit destination beside it (or beside an optional-value
    // option, whose following argument is never the option's value) is
    // validated for what it names, not for the configured remotes.
    for (const cmd of [
      "git push --all https://example.invalid/repo.git HEAD:main",
      "git push --mirror https://example.invalid/repo.git",
      "git push --force-with-lease https://example.invalid/repo.git HEAD:main",
      "git push --signed https://example.invalid/repo.git HEAD:main",
      // Git accepts unambiguous abbreviations of its long options, so an
      // abbreviated `--repo` is a destination the parser cannot classify:
      // the push is refused rather than validated against the configured
      // remotes, which the abbreviation would override.
      "git push --rep=https://example.invalid/repo.git",
      "git push --re=https://example.invalid/repo.git",
      "git push --rep https-destination-never-validated",
    ]) {
      const blockedPush = runSh(cmd, scratchRepo.tree);
      expectSpawnExit(blockedPush, 2, cmd);
      expect(blockedPush.stderr).toContain("refusing direct git push");
    }

    // The full `--repo` spelling the parser recognizes is validated for what
    // it names (a positional beside `--repo` is a repository for git, never
    // a refspec, so the recognized spelling is exercised without one): with
    // an upstream set, pushing to the scratch repo's own remote stays allowed.
    expectSpawnExit(
      runSh("git push -q -u origin main", scratchRepo.tree),
      0,
      "scratch -u push to own remote",
    );
    expectSpawnExit(
      runSh("git push -q --repo=origin", scratchRepo.tree),
      0,
      "scratch --repo=origin push",
    );

    // Pushing from the scratch repo to a network URL is still refused.
    const networkPush = runSh(
      "git push https://github.com/example/repo.git HEAD:main",
      scratchRepo.tree,
    );
    expectSpawnExit(networkPush, 2, "scratch network push");
    expect(networkPush.stderr).toContain("refusing direct git push");

    // A local-looking destination git rewrites to a network URL is checked
    // as the network destination it becomes, not as its local spelling.
    const rewrittenDest = join(root, "rewritten-dest.git");
    gitIn(scratchRepo.tree, [
      "config",
      `url.https://example.invalid/landing.git.pushInsteadOf`,
      rewrittenDest,
    ]);
    const rewrittenPush = runSh(
      `git push '${rewrittenDest}' HEAD:main`,
      scratchRepo.tree,
    );
    expectSpawnExit(
      rewrittenPush,
      2,
      "push to an insteadOf-rewritten destination",
    );
    expect(rewrittenPush.stderr).toContain("refusing direct git push");

    // Pushing from the scratch repo to the driven repo's remote is still refused.
    const drivenRemotePush = runSh(
      `git push '${driven.remote}' HEAD:main`,
      scratchRepo.tree,
    );
    expectSpawnExit(drivenRemotePush, 2, "scratch push to driven remote");
    expect(drivenRemotePush.stderr).toContain("refusing direct git push");

    // Pushing from the scratch repo to the driven worktree itself is still refused.
    const drivenTreePush = runSh(
      `git push '${driven.tree}' HEAD:other`,
      scratchRepo.tree,
    );
    expectSpawnExit(drivenTreePush, 2, "scratch push to driven tree");
    expect(drivenTreePush.stderr).toContain("refusing direct git push");

    // A scratch repo may also pull: the merge the pull performs stays local.
    expectSpawnExit(
      runSh("git pull -q origin main", scratchRepo.tree),
      0,
      "scratch pull",
    );

    // A scratch common directory with the effective work tree pointed
    // elsewhere is not an isolated scratch merge: git writes the merge
    // into the work tree it is given, so the invocation is refused like
    // the direct merge into that checkout it is. The same invocation
    // inside the temp root still merges.
    const worktreeOverride = runSh(
      `git --git-dir='${scratchRepo.tree}/.git' --work-tree='${driven.tree}' merge side`,
      scratchRepo.tree,
    );
    expectSpawnExit(worktreeOverride, 2, "scratch common dir, driven worktree");
    expect(worktreeOverride.stderr).toContain("refusing direct git merge");
    const pushWorktreeOverride = runSh(
      `git --git-dir='${scratchRepo.tree}/.git' --work-tree='${driven.tree}' push '${scratchRepo.remote}' HEAD:main`,
      scratchRepo.tree,
    );
    expectSpawnExit(
      pushWorktreeOverride,
      2,
      "scratch common dir, driven worktree push",
    );
    expect(pushWorktreeOverride.stderr).toContain("refusing direct git push");
    const pushFromDrivenCwd = runSh(
      `git --git-dir='${scratchRepo.tree}/.git' push '${scratchRepo.remote}' HEAD:main`,
      driven.tree,
    );
    expectSpawnExit(
      pushFromDrivenCwd,
      2,
      "scratch common dir, driven cwd push",
    );
    expect(pushFromDrivenCwd.stderr).toContain("refusing direct git push");
    expectSpawnExit(
      runSh(
        `git --git-dir='${scratchRepo.tree}/.git' merge --no-edit side`,
        scratchRepo.tree,
      ),
      0,
      "scratch common dir and scratch worktree",
    );
    // A bare scratch repository has no working tree to check.
    expectSpawnExit(
      runSh(
        `git -C '${scratchRepo.remote}' push '${scratchRepo.remote}' HEAD:refs/heads/from-bare`,
        scratchRepo.tree,
      ),
      0,
      "push from a bare scratch repository",
    );
    // An ordinary command whose message starts with `alias.` is forwarded even
    // though the fast-path glob routes it into the shim module.
    expectSpawnExit(
      runSh(
        "git commit --allow-empty -m 'alias.example is documented'",
        scratchRepo.tree,
      ),
      0,
      "commit message starting with alias.",
    );

    // `-C` is not in the prefix arguments the guard probes with: it moves
    // the invocation before any other option, so the guard must probe in the
    // directory it names. A merge and a push run from a scratch working
    // directory into the driven checkout are refused, and the same merge in
    // the temp root still runs.
    const chdirOverride = runSh(
      `git -C '${driven.tree}' --git-dir='${scratchRepo.tree}/.git' merge side`,
      scratchRepo.tree,
    );
    expectSpawnExit(chdirOverride, 2, "scratch cwd, driven -C merge");
    expect(chdirOverride.stderr).toContain("refusing direct git merge");
    const chdirPush = runSh(
      `git -C '${driven.tree}' push origin HEAD`,
      scratchRepo.tree,
    );
    expectSpawnExit(chdirPush, 2, "scratch cwd, driven -C push");
    expect(chdirPush.stderr).toContain("refusing direct git push");
    expectSpawnExit(
      runSh(`git -C '${scratchRepo.tree}' merge --no-edit side`, driven.tree),
      0,
      "driven cwd, scratch -C merge",
    );

    // The driven repo's own pull is refused: it would merge the base
    // directly, outside base-sync.ts's prepared merge.
    const drivenPull = runSh("git pull origin main", driven.tree);
    expectSpawnExit(drivenPull, 2, "driven pull");
    expect(drivenPull.stderr).toContain("refusing direct git pull");
  });

  it("refuses merges, pulls and pushes in repositories outside the temp root: not every other repository is scratch", () => {
    const root = scratch("pass-shim-outside-");
    const driven = initRepo(root, "driven");
    const claimedScratch = initRepo(root, "claimed-scratch");
    // The scratch identification is the installer's own temp root — the
    // OS temp directory as this install resolves it (TMPDIR) — so the test
    // plants a subtree that does not contain the claimed-scratch repo.
    const subTemp = join(root, "sub-temp");
    mkdirSync(subTemp, { recursive: true });
    const insideTemp = initRepo(subTemp, "inside-temp");

    const installed = installPassGuardShims(
      cleanEnv({ [PASS_GUARD_ENV]: "1", TMPDIR: subTemp }),
      driven.tree,
    );
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    const passEnv = installed.env as Record<string, string>;

    const runSh = (script: string, cwd: string) => {
      const r = spawnSync("sh", ["-c", script], {
        cwd,
        env: passEnv,
        encoding: "utf8",
      });
      return { ...r, exitCode: r.status };
    };

    // A repository rooted inside the temp root is positively identified
    // scratch: its merges, pulls and pushes still work.
    expectSpawnExit(
      runSh("git merge --no-edit side", insideTemp.tree),
      0,
      "inside-temp merge",
    );
    expectSpawnExit(
      runSh("git push -q origin main", insideTemp.tree),
      0,
      "inside-temp push",
    );

    // A repository outside it — whatever it is called, however scratch it
    // looks — is some other checkout: merging, pulling into it, or pushing
    // from it is refused, exactly as the driven repo's is.
    for (const [name, script] of [
      ["merge", "git merge --no-edit side"],
      ["pull", "git pull -q origin main"],
    ] as const) {
      const blocked = runSh(script, claimedScratch.tree);
      expectSpawnExit(blocked, 2, `claimed-scratch ${name}`);
      expect(blocked.stderr).toContain("drive pass guard");
    }
    const claimedPush = runSh("git push -q origin main", claimedScratch.tree);
    expectSpawnExit(claimedPush, 2, "claimed-scratch push");
    expect(claimedPush.stderr).toContain("refusing direct git push");

    // The driven repo remains driven: its pull is refused as before.
    const drivenPull = runSh("git pull origin main", driven.tree);
    expectSpawnExit(drivenPull, 2, "driven pull");
    expect(drivenPull.stderr).toContain("refusing direct git pull");
  });

  it("reports a signal-killed forwarded command as 128+signal, not exit 1", () => {
    const root = scratch("pass-shim-signal-");
    const { tree } = initRepo(root, "driven");
    const bin = join(root, "signal-bin");
    mkdirSync(bin, { recursive: true });
    // A git stand-in that dies by signal; the `merge` argument routes the
    // invocation through the module (not the fast path) without being a
    // refused subcommand, so the guard forwards it to this binary.
    writeExecutable(join(bin, "git"), "#!/bin/sh\nkill -TERM $$\n");

    const installed = installPassGuardShims(
      cleanEnv({
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        [PASS_GUARD_ENV]: "1",
        GIT_CONFIG_GLOBAL: undefined,
        GIT_CONFIG_SYSTEM: undefined,
        GIT_CONFIG: undefined,
        GIT_CONFIG_COUNT: undefined,
        GIT_CONFIG_PARAMETERS: undefined,
      }),
      tree,
    );
    expect(installed.ok).toBe(true);
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    const passEnv = installed.env as Record<string, string>;
    const r = spawnSync("sh", ["-c", "git commit -m merge"], {
      cwd: root,
      env: passEnv,
      encoding: "utf8",
    });
    expectSpawnExit(
      { ...r, exitCode: r.status },
      128 + osConstants.signals.SIGTERM,
      "128+SIGTERM",
    );
  });

  it("refuses to arm a guarded pass when installation fails, instead of degrading to an unguarded environment", () => {
    const root = scratch("pass-shim-install-refused-");
    const { tree } = initRepo(root, "driven");
    const shimModule = pathToFileURL(
      join(
        import.meta.dir,
        "../../../packages/harness/src/shared/drive-pass-shim.ts",
      ),
    ).href;
    const probe = `
const m = await import(${JSON.stringify(shimModule)});
process.env.JIG_DRIVE_PASS_GUARD = "1";
const r = m.installPassGuardShims(process.env, ${JSON.stringify(tree)});
console.log("ok=" + r.ok + " shimDir=" + (r.ok ? String(r.shimDir) : r.reason));
`;
    const r = spawnSync(process.execPath, ["-e", probe], {
      cwd: root,
      env: {
        ...withoutLeakyGitEnv(process.env),
        TMPDIR: join(root, "missing"),
      },
      encoding: "utf8",
    });
    expectSpawnExit({ ...r, exitCode: r.status }, 0, "install-refusal probe");
    expect(r.stdout).toContain("ok=false");
    expect(r.stdout).toContain("installing the PATH shims failed");
    expect(r.stdout).toContain(
      "a pass cannot run with the process-boundary guard disarmed",
    );
  });
});

// A stand-in `git` ahead of the shim directory, forwarding to the git it
// resolved, which under a pass is the shim. Each stand-in bounds its own hops,
// so a shim that resolves the stand-in again fails the test instead of
// spawning processes until the host is out of memory.
describe.skipIf(
  skipsOnWindows(
    "powershell",
    "process-boundary PATH shims use POSIX shell wrappers",
  ),
)("a program that forwards to the shim", () => {
  function standIn(maxHops: number): {
    tree: string;
    binDir: string;
    env: Record<string, string>;
    shimDir: string;
  } {
    const root = scratch("pass-shim-forwarder-");
    const { tree } = initRepo(root, "driven");
    const installed = installPassGuardShims(
      cleanEnv({ [PASS_GUARD_ENV]: "1" }),
      tree,
    );
    if (!installed.ok) throw new Error(installed.reason);
    cleanups.push(installed.cleanup);
    const shimDir = installed.shimDir ?? "";
    const binDir = join(root, "bin");
    mkdirSync(binDir);
    writeExecutable(
      join(binDir, "git"),
      `#!/bin/sh\nhops=\${STAND_IN_HOPS:-0}\n[ "$hops" -ge ${maxHops} ] && exit 99\nSTAND_IN_HOPS=$((hops + 1)) exec '${join(shimDir, "git")}' "$@"\n`,
    );
    return {
      tree,
      binDir,
      env: installed.env as Record<string, string>,
      shimDir,
    };
  }

  function version(cwd: string, env: Record<string, string>) {
    const r = spawnSync("git", ["--version"], {
      cwd,
      env,
      encoding: "utf8",
    });
    return { ...r, exitCode: r.status };
  }

  it("reaches the git that follows the shim directory on PATH", () => {
    const { tree, binDir, env } = standIn(3);
    const r = version(tree, {
      ...env,
      PATH: `${binDir}${delimiter}${env.PATH}`,
    });
    expectSpawnExit(r, 0, "git --version through the stand-in");
    expect(r.stdout).toStartWith("git version");
  });

  it("reaches it too when the shim routes the call through its module", () => {
    const { tree, binDir, env } = standIn(3);
    const r = version(tree, {
      ...env,
      PATH: `${binDir}${delimiter}${env.PATH}`,
      // An environment-supplied configuration file leaves the fast path.
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    expectSpawnExit(r, 0, "git --version through the module");
    expect(r.stdout).toStartWith("git version");
  });

  it("stops a forwarding cycle the PATH order cannot break", () => {
    const { tree, binDir, env, shimDir } = standIn(100);
    const withoutShim = (env.PATH ?? "")
      .split(delimiter)
      .filter((dir) => dir !== shimDir);
    const r = version(tree, {
      ...env,
      PATH: [binDir, ...withoutShim].join(delimiter),
    });
    expectSpawnExit(r, 126, "forwarding cycle");
    expect(r.stderr).toContain("forwarding cycle");
  });
});
