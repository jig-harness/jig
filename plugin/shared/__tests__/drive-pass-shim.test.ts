import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { PASS_GUARD_ENV } from "../drive-pass-guard.ts";
import {
  installPassGuardShims,
  PASS_GUARD_SHIM_DIR_ENV,
  withoutPassGuardShim,
} from "../drive-pass-shim.ts";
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

describe("withoutPassGuardShim", () => {
  it("strips the shim directory from PATH and clears the shim env var", () => {
    const dir = scratch("pass-shim-strip-");
    const env = {
      PATH: [dir, "/usr/local/bin", "/usr/bin"].join(delimiter),
      [PASS_GUARD_SHIM_DIR_ENV]: dir,
      KEEP: "yes",
    };
    const stripped = withoutPassGuardShim(env);
    expect(stripped.PATH).toBe(["/usr/local/bin", "/usr/bin"].join(delimiter));
    expect(stripped[PASS_GUARD_SHIM_DIR_ENV]).toBeUndefined();
    expect(stripped.KEEP).toBe("yes");
  });

  it("leaves an unguarded person session environment unchanged", () => {
    const env = cleanEnv({ [PASS_GUARD_ENV]: undefined });
    const installed = installPassGuardShims(env, process.cwd());
    cleanups.push(installed.cleanup);
    expect(installed.shimDir).toBeNull();
    expect(installed.env[PASS_GUARD_SHIM_DIR_ENV]).toBeUndefined();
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
      "gh api graphql --input /tmp/query.json",
    ]) {
      const blocked = runSh(cmd);
      expectSpawnExit(blocked, 2, cmd);
      expect(blocked.stderr).toContain("refusing direct forge merge");
    }

    // hub forwards unknown subcommands to git, so its push, merge and pull are
    // refused as the git operations they are; git pull and an inline alias
    // definition are refused the same way.
    for (const cmd of [
      "hub push origin main",
      "hub merge side",
      "hub pull origin main",
      "git pull origin main",
      "git -c alias.p=push p origin main",
    ]) {
      const blocked = runSh(cmd);
      expectSpawnExit(blocked, 2, cmd);
      expect(blocked.stderr).toContain("drive pass guard");
    }

    // Safe git and forge reads still run and reach the real tools.
    expectSpawnExit(runSh("git status --short"), 0, "git status");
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

    // Authorized callers using withoutPassGuardShim can run real git push / git merge.
    const strippedEnv = withoutPassGuardShim(passEnv) as Record<string, string>;
    expectSpawnExit(
      runSh("git merge --no-edit side", tree, strippedEnv),
      0,
      "authorized merge",
    );
    expectSpawnExit(
      runSh("git push -q origin main", tree, strippedEnv),
      0,
      "authorized push",
    );

    // Cleanup removes the temporary shim directory.
    const shimDir = installed.shimDir ?? "";
    installed.cleanup();
    expect(existsSync(shimDir)).toBe(false);
  });

  it("does not fabricate shims for binaries absent from PATH", () => {
    const root = scratch("pass-shim-missing-");
    const { tree } = initRepo(root, "driven");
    const minimalBin = join(root, "bin");
    mkdirSync(minimalBin, { recursive: true });
    const realGit = Bun.which("git");
    expect(realGit).not.toBeNull();
    writeExecutable(
      join(minimalBin, "git"),
      `#!/bin/sh\nexec '${realGit}' "$@"\n`,
    );

    const installed = installPassGuardShims(
      cleanEnv({ PATH: minimalBin, [PASS_GUARD_ENV]: "1" }),
      tree,
    );
    cleanups.push(installed.cleanup);
    expect(installed.shimDir).not.toBeNull();
    expect(existsSync(join(installed.shimDir ?? "", "git"))).toBe(true);
    expect(existsSync(join(installed.shimDir ?? "", "glab"))).toBe(false);
    expect(existsSync(join(installed.shimDir ?? "", "hub"))).toBe(false);
  });

  it("allows local scratch-repo merges and local pushes during tests, while refusing remote or driven-repo pushes", () => {
    const root = scratch("pass-shim-scratch-");
    const driven = initRepo(root, "driven");
    const scratchRepo = initRepo(root, "scratch");

    const installed = installPassGuardShims(
      cleanEnv({ [PASS_GUARD_ENV]: "1" }),
      driven.tree,
    );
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

    // Pushing from the scratch repo to a network URL is still refused.
    const networkPush = runSh(
      "git push https://github.com/example/repo.git HEAD:main",
      scratchRepo.tree,
    );
    expectSpawnExit(networkPush, 2, "scratch network push");
    expect(networkPush.stderr).toContain("refusing direct git push");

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

    // The driven repo's own pull is refused: it would merge the base
    // directly, outside base-sync.ts's prepared merge.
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
      }),
      tree,
    );
    cleanups.push(installed.cleanup);
    const passEnv = installed.env as Record<string, string>;
    const r = spawnSync("sh", ["-c", "git commit -m merge"], {
      cwd: root,
      env: passEnv,
      encoding: "utf8",
    });
    expectSpawnExit({ ...r, exitCode: r.status }, 143, "128+SIGTERM");
  });

  it("warns and degrades to an unshimmed environment when installation fails", () => {
    const root = scratch("pass-shim-degrade-");
    const { tree } = initRepo(root, "driven");
    const shimModule = pathToFileURL(
      join(import.meta.dir, "../drive-pass-shim.ts"),
    ).href;
    const probe = `
const m = await import(${JSON.stringify(shimModule)});
process.env.JIG_DRIVE_PASS_GUARD = "1";
const r = m.installPassGuardShims(process.env, ${JSON.stringify(tree)});
console.log("shimDir=" + r.shimDir);
`;
    const r = spawnSync(process.execPath, ["-e", probe], {
      cwd: root,
      env: {
        ...withoutLeakyGitEnv(process.env),
        TMPDIR: join(root, "missing"),
      },
      encoding: "utf8",
    });
    expectSpawnExit({ ...r, exitCode: r.status }, 0, "degrade probe");
    expect(r.stdout).toContain("shimDir=null");
    expect(r.stderr).toContain("drive pass guard:");
    expect(r.stderr).toContain("installing the PATH shims failed");
  });
});
