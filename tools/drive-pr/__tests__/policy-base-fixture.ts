/** A clone with a pull request base for the tests of the driver's policy base. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { gitCleanEnv, tmpRoot } from "./drive-pr-harness.ts";
import { realGitForShell } from "./round-plan-fixtures.ts";

/**
 * A clone whose pull request #999 targets `develop`: the base commit holds
 * `base` as its `.config/jig.yaml`, and the working tree holds `head`. With
 * `withBase` false, `origin/develop` is missing from the clone.
 */
export function clone(
  base: string,
  head: string,
  withBase = true,
  reachable = true,
  integration?: string,
): string {
  const dir = mkdtempSync(join(tmpRoot, "policy-base-"));
  const env = gitCleanEnv();
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(
      {
        exitCode: r.exitCode,
        stdout: r.stdout.toString(),
        stderr: r.stderr.toString(),
      },
      0,
      `git ${args.join(" ")}`,
    );
    return r.stdout.toString().trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "drive-pr probe");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", "/dev/null");
  mkdirSync(join(dir, ".config"));
  writeFileSync(join(dir, ".config", "jig.yaml"), base);
  git("add", "-A");
  git("commit", "-qm", "base", "--no-verify");
  const baseCommit = git("rev-parse", "HEAD");
  if (withBase) git("update-ref", "refs/remotes/origin/develop", baseCommit);
  if (integration !== undefined) {
    writeFileSync(join(dir, ".config", "jig.yaml"), integration);
    git("commit", "-qam", "integration", "--no-verify");
  }
  const integrationCommit = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", integrationCommit);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(dir, ".config", "jig.yaml"), head);
  git("commit", "-qam", "head", "--no-verify");
  // The remote is a local repository whose path ends in the pull request's
  // `acme/widgets`; the export's fetch reads the base from it, or finds
  // nothing there.
  const remote = join(
    dir,
    "..",
    `${dir.split("/").pop()}-remote`,
    "acme",
    "widgets.git",
  );
  if (reachable) {
    mkdirSync(remote, { recursive: true });
    git("init", "-q", "--bare", remote);
    git("push", "-q", remote, `${baseCommit}:refs/heads/develop`);
    git("push", "-q", remote, `${integrationCommit}:refs/heads/main`);
  }
  git("remote", "add", "origin", remote);
  return dir;
}

/**
 * A directory for the front of `PATH` whose `git` names `origin` as the forge
 * repository. With `failing` (a file that holds a count), that many calls to
 * `ls-remote` fail before the remote answers again.
 */
export function forgeRemoteGit(dir: string, failing = ""): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFakeProgram(
    join(bin, "git"),
    `#!/usr/bin/env sh
if [ "\${*#*remote get-url }" = "origin" ]; then
  echo https://github.com/acme/widgets.git
  exit 0
fi
case " $* " in
  *" ls-remote "*)
    left=$(cat "${failing || "/dev/null"}")
    if [ "\${left:-0}" -gt 0 ]; then
      echo $((left - 1)) > "${failing}"
      echo "fatal: unable to access the remote: connection reset" >&2
      exit 128
    fi ;;
esac
exec "${realGitForShell()}" "$@"
`,
  );
  return bin;
}
