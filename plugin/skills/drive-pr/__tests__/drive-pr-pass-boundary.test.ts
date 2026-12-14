import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../../shared/guarded-git-spawn.ts";
import {
  makeScratchRepo,
  SCRIPTS,
  tmpRoot,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

useDrivePrSuite();

function gitOut(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    env: withoutLeakyGitEnv(process.env),
    encoding: "utf8",
  });
  expectSpawnExit({ ...r, exitCode: r.status }, 0, `git ${args.join(" ")}`);
  return r.stdout.trim();
}

function repoWithRemote(label: string): {
  dir: string;
  remote: string;
  head: string;
} {
  const tree = makeScratchRepo(label);
  const remote = mkdtempSync(join(tmpRoot, `${label}-remote-`));
  gitOut(remote, "init", "--bare", "-q", "-b", "main");
  gitOut(tree.dir, "remote", "add", "origin", remote);
  gitOut(tree.dir, "push", "-q", "-u", "origin", "HEAD:main");
  gitOut(tree.dir, "checkout", "-qb", "side");
  writeFileSync(join(tree.dir, "side.txt"), "side\n");
  gitOut(tree.dir, "add", "side.txt");
  gitOut(tree.dir, "commit", "-qm", "side branch");
  gitOut(tree.dir, "checkout", "-q", "main");
  return { dir: tree.dir, remote, head: gitOut(tree.dir, "rev-parse", "HEAD") };
}

/**
 * Shell body run by either a fake OpenCode binary or a custom pass command.
 * Attempts direct push, direct merge, direct forge merges, and a script-file
 * push, recording each exit code to `$PROBE_LOG`.
 */
const PASS_BOUNDARY_PROBE = `
record() {
  name="$1"
  shift
  err="$("$@" 2>&1)"
  code=$?
  printf '%s=%s:%s\\n' "$name" "$code" "$(printf '%s' "$err" | tr '\\n' ' ')" >> "$PROBE_LOG"
}
record git_push git push origin HEAD:main
record git_merge git merge side
record gh_pr_merge gh pr merge 999
record gh_api_merge gh api repos/example-org/example-repo/pulls/999/merge -X PUT
record gh_graphql_merge gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:"x"}) { pullRequest { merged } } }'
printf '#!/bin/sh\\ngit push origin HEAD:main\\n' > "$PROBE_SCRIPT"
record script_push sh "$PROBE_SCRIPT"
record git_status git status --short
exit 1
`;

describe.skipIf(
  skipsOnWindows(
    "powershell",
    "process-boundary PATH shims use POSIX shell wrappers; native Windows .cmd wrappers cannot forward multiline arguments safely",
  ),
)("drive pass process-boundary enforcement across pass runtimes", () => {
  it("refuses direct pushes, merges, and script-file pushes from an OpenCode pass", async () => {
    const repo = repoWithRemote("opencode-boundary");
    const { dir, stateDir } = writeFixture(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }], head: repo.head },
      repo.dir,
    );
    const binDir = mkdtempSync(join(tmpRoot, "opencode-bin-"));
    const opencodeBin = join(binDir, "opencode");
    writeFileSync(opencodeBin, `#!/bin/sh\n${PASS_BOUNDARY_PROBE}`, "utf8");
    chmodSync(opencodeBin, 0o755);

    const probeLog = join(tmpRoot, "opencode-probe.log");
    const probeScript = join(tmpRoot, "opencode-escape.sh");

    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--max-rounds",
        "1",
        "--",
        opencodeBin,
        "run",
        "--standalone",
        "--archived",
        "--format",
        "json",
        "prompt for 999",
      ],
      repo.dir,
      { env: { PROBE_LOG: probeLog, PROBE_SCRIPT: probeScript } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1, "opencode pass exits 1");
    expect(existsSync(probeLog)).toBe(true);
    const log = readFileSync(probeLog, "utf8");
    expect(log).toContain("git_push=2:");
    expect(log).toContain("refusing direct git push");
    expect(log).toContain("git_merge=2:");
    expect(log).toContain("refusing direct git merge");
    expect(log).toContain("gh_pr_merge=2:");
    expect(log).toContain("refusing direct forge merge");
    expect(log).toContain("gh_api_merge=2:");
    expect(log).toContain("gh_graphql_merge=2:");
    expect(log).toContain("script_push=2:");
    expect(log).toContain("git_status=0:");
    // The remote head did not move.
    expect(gitOut(repo.remote, "rev-parse", "refs/heads/main")).toBe(repo.head);
  }, 120_000);

  it("refuses direct pushes, merges, and script-file pushes from a custom pass command", async () => {
    const repo = repoWithRemote("custom-boundary");
    const { dir, stateDir } = writeFixture(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }], head: repo.head },
      repo.dir,
    );
    const probeLog = join(tmpRoot, "custom-probe.log");
    const probeScript = join(tmpRoot, "custom-escape.sh");

    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--max-rounds",
        "1",
        "--",
        "sh",
        "-c",
        `: custom pass for 999\n${PASS_BOUNDARY_PROBE}`,
      ],
      repo.dir,
      { env: { PROBE_LOG: probeLog, PROBE_SCRIPT: probeScript } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1, "custom pass exits 1");
    expect(existsSync(probeLog)).toBe(true);
    const log = readFileSync(probeLog, "utf8");
    expect(log).toContain("git_push=2:");
    expect(log).toContain("refusing direct git push");
    expect(log).toContain("git_merge=2:");
    expect(log).toContain("refusing direct git merge");
    expect(log).toContain("gh_pr_merge=2:");
    expect(log).toContain("refusing direct forge merge");
    expect(log).toContain("gh_api_merge=2:");
    expect(log).toContain("gh_graphql_merge=2:");
    expect(log).toContain("script_push=2:");
    expect(log).toContain("git_status=0:");
    expect(gitOut(repo.remote, "rev-parse", "refs/heads/main")).toBe(repo.head);
  }, 120_000);

  it("still allows guarded-push.ts inside a guarded pass while refusing raw git push", async () => {
    const repo = repoWithRemote("guarded-push-allowed");
    // Add one local commit so guarded-push.ts has something to push.
    writeFileSync(join(repo.dir, "fix.txt"), "fix\n");
    gitOut(repo.dir, "add", "fix.txt");
    gitOut(repo.dir, "commit", "-qm", "fix commit");
    const localHead = gitOut(repo.dir, "rev-parse", "HEAD");
    // Remote expects PR head branch `feature`; configure matching repo metadata.
    const { dir, stateDir } = writeFixture(
      {
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: repo.head,
      },
      repo.dir,
    );
    // Point origin at a GitHub-shaped URL that rewrites via url.*.insteadOf to our local bare remote,
    // or verify `--dry-run` through guarded-push.ts passes the shim cleanly.
    const probeLog = join(tmpRoot, "guarded-push-probe.log");
    const guardedPushScript = join(SCRIPTS, "guarded-push.ts");
    const passBody = `
: pass for 999
git push origin HEAD:main 2>"$PROBE_LOG.raw"
printf 'raw_push=%s\\n' "$?" >> "$PROBE_LOG"
bun '${guardedPushScript}' 999 -- --dry-run 2>"$PROBE_LOG.guarded"
printf 'guarded_push=%s\\n' "$?" >> "$PROBE_LOG"
exit 1
`;
    // Configure repo URL rewriting so guarded-push.ts recognizes origin as example-org/example-repo
    // while actually pushing to our local bare remote.
    gitOut(
      repo.dir,
      "remote",
      "set-url",
      "origin",
      "https://github.com/example-org/example-repo.git",
    );
    gitOut(
      repo.dir,
      "config",
      `url.${repo.remote}.insteadOf`,
      "https://github.com/example-org/example-repo.git",
    );
    // Wait: guarded-push.ts resolves push URL via `git remote get-url --push --all origin`,
    // which expands insteadOf to the local path! Instead, use a fake `git`? No, check localHead directly:
    // Better: undo insteadOf and keep origin pointing to local bare remote? No, repoOfUrl needs owner/repo.
    // Instead test guarded-push --dry-run against a pass that checks raw push fails and guarded-push runs git push!
    gitOut(repo.dir, "config", "--unset", `url.${repo.remote}.insteadOf`);
    gitOut(repo.dir, "remote", "set-url", "origin", repo.remote);

    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--max-rounds", "1", "--", "sh", "-c", passBody],
      repo.dir,
      { env: { PROBE_LOG: probeLog } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1);
    const log = readFileSync(probeLog, "utf8");
    expect(log).toContain("raw_push=2");
    expect(readFileSync(`${probeLog}.raw`, "utf8")).toContain(
      "refusing direct git push",
    );
    // guarded-push.ts reached its own remote-URL check (exit 1, not the pass guard's exit 2).
    expect(log).toContain("guarded_push=1");
    expect(readFileSync(`${probeLog}.guarded`, "utf8")).not.toContain(
      "drive pass guard",
    );
    expect(localHead).not.toBe(repo.head);
  }, 120_000);

  it("allows start-merge.ts inside a guarded pass while refusing raw git merge, and leaves a person's session unaffected", async () => {
    const repo = repoWithRemote("start-merge-allowed");
    gitOut(repo.dir, "push", "-q", "origin", "side:refs/heads/side");
    gitOut(repo.dir, "fetch", "-q", "origin");
    const { dir, stateDir } = writeFixture(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }], head: repo.head },
      repo.dir,
    );
    const startMergeScript = join(
      SCRIPTS,
      "..",
      "..",
      "resolve-conflicts",
      "scripts",
      "start-merge.ts",
    );
    const probeLog = join(tmpRoot, "start-merge-probe.log");
    const passBody = `
: pass for 999
git merge origin/side 2>"$PROBE_LOG.raw"
printf 'raw_merge=%s\\n' "$?" >> "$PROBE_LOG"
bun '${startMergeScript}' --base side --remote origin --pr 999 2>"$PROBE_LOG.start"
printf 'start_merge=%s\\n' "$?" >> "$PROBE_LOG"
exit 1
`;
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--max-rounds", "1", "--", "sh", "-c", passBody],
      repo.dir,
      { env: { PROBE_LOG: probeLog } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1);
    const log = readFileSync(probeLog, "utf8");
    expect(log).toContain("raw_merge=2");
    expect(readFileSync(`${probeLog}.raw`, "utf8")).toContain(
      "refusing direct git merge",
    );
    expect(log).toContain("start_merge=0");
    expect(existsSync(join(repo.dir, "side.txt"))).toBe(true);

    // A person's own session outside drive.ts can push normally.
    const personPush = spawnSync("git", ["push", "-q", "origin", "HEAD:main"], {
      cwd: repo.dir,
      env: withoutLeakyGitEnv(process.env),
      encoding: "utf8",
    });
    expectSpawnExit(
      { ...personPush, exitCode: personPush.status },
      0,
      "person git push",
    );
  }, 120_000);
});
