import { scriptArgv } from "../../packages/harness/skill-argv.ts";
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { PASS_GUARD_ENV } from "../../../plugin/shared/drive-pass-guard.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../../plugin/shared/guarded-git-spawn.ts";
import {
  prepareRoundPass,
  runRoundPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-round.ts";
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

  it("runs guarded-push.ts's own checks inside a guarded pass while refusing a raw git push", async () => {
    const repo = repoWithRemote("guarded-push-allowed");
    // One local commit beyond the PR head: something a push could carry, so
    // the raw `git push` attempt is meaningful and still refused.
    writeFileSync(join(repo.dir, "fix.txt"), "fix\n");
    gitOut(repo.dir, "add", "fix.txt");
    gitOut(repo.dir, "commit", "-qm", "fix commit");
    const { dir, stateDir } = writeFixture(
      {
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: repo.head,
      },
      repo.dir,
    );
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

    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--max-rounds", "1", "--", "sh", "-c", passBody],
      repo.dir,
      { env: { PROBE_LOG: probeLog } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1, "the pass body exits 1");
    const log = readFileSync(probeLog, "utf8");
    // The raw push never ran: the process-boundary shim refused it.
    expect(log).toContain("raw_push=2");
    expect(readFileSync(`${probeLog}.raw`, "utf8")).toContain(
      "refusing direct git push",
    );
    // guarded-push.ts ran its own checks inside the same guarded pass: its
    // refusal is its own (the local remote has no forge host to resolve),
    // not the pass guard's exit 2. The stripping of the shim directory for
    // its git calls is proven by the authorized-caller case in
    // shared/__tests__/drive-pass-shim.test.ts.
    expect(log).toContain("guarded_push=1");
    const guarded = readFileSync(`${probeLog}.guarded`, "utf8");
    expect(guarded).not.toContain("drive pass guard");
    expect(guarded).toContain("guarded-push:");
    // Neither path pushed: the remote head is still the PR head fixture.
    expect(gitOut(repo.remote, "rev-parse", "refs/heads/main")).toBe(repo.head);
  }, 120_000);

  it("allows start-merge.ts inside a guarded pass only for the pull request's verified base, while refusing raw git merge, and leaves a person's session unaffected", async () => {
    const repo = repoWithRemote("start-merge-allowed");
    // The fixture's pull request 999 is based on `develop`, so the exempt
    // entry point is exercised through that verified base; `side` stays a
    // caller-chosen branch it must refuse. The fixture's base commit is the
    // tip `origin/develop` really points at: the guarded verification binds
    // the merge to the pull request's actual base head, so the forge answer
    // and the fetched ref must agree.
    gitOut(repo.dir, "push", "-q", "origin", "side:refs/heads/develop");
    gitOut(repo.dir, "fetch", "-q", "origin");
    const developTip = gitOut(repo.dir, "rev-parse", "origin/develop");
    const { dir, stateDir } = writeFixture(
      {
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: repo.head,
        base: developTip,
      },
      repo.dir,
    );
    const startMerge = scriptArgv("resolve-conflicts", "start-merge").join(
      "' '",
    );
    const probeLog = join(tmpRoot, "start-merge-probe.log");
    const passBody = `
: pass for 999
git merge origin/develop 2>"$PROBE_LOG.raw"
printf 'raw_merge=%s\\n' "$?" >> "$PROBE_LOG"
bun '${startMerge}' --base develop --remote origin --pr 999 2>"$PROBE_LOG.start"
printf 'start_merge=%s\\n' "$?" >> "$PROBE_LOG"
bun '${startMerge}' --base side --remote origin --pr 999 2>"$PROBE_LOG.noverify"
printf 'unverified_merge=%s\\n' "$?" >> "$PROBE_LOG"
env -u JIG_DRIVE_PASS_GUARD bun '${startMerge}' --base side --remote origin --pr 999 2>"$PROBE_LOG.noguard"
printf 'noguard_merge=%s\\n' "$?" >> "$PROBE_LOG"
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
    // The exempt entry point merges the verifier's own base branch only.
    expect(log).toContain("start_merge=0");
    expect(existsSync(join(repo.dir, "side.txt"))).toBe(true);
    expect(log).toContain("unverified_merge=3");
    expect(readFileSync(`${probeLog}.noverify`, "utf8")).not.toBe("");
    expect(readFileSync(`${probeLog}.noverify`, "utf8")).toContain(
      "--base side is not #999's base branch (develop)",
    );
    // Unsetting only the guard marker leaves the shim directory active, so
    // the exempt entry point still verifies: the caller-chosen branch is
    // refused without the marker too.
    expect(log).toContain("noguard_merge=3");
    expect(readFileSync(`${probeLog}.noguard`, "utf8")).toContain(
      "--base side is not #999's base branch (develop)",
    );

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

  it("merges the base branch's live head inside a guarded pass when the recorded base commit lags it", async () => {
    const repo = repoWithRemote("start-merge-live-head");
    // Another pull request merged into `develop` after this pull request's
    // base commit was recorded: the forge reports `side` as the live head,
    // while the pull request still records the commit it was opened against.
    const recorded = gitOut(repo.dir, "rev-parse", "HEAD");
    // The pull request's own commit, so its head is not an ancestor of the
    // advanced base and the merge cannot fast-forward past a merge commit.
    writeFileSync(join(repo.dir, "feature-only.txt"), "feature\n");
    gitOut(repo.dir, "add", "feature-only.txt");
    gitOut(repo.dir, "commit", "-qm", "the pull request's change");
    gitOut(repo.dir, "push", "-q", "origin", "side:refs/heads/develop");
    gitOut(repo.dir, "fetch", "-q", "origin");
    const developTip = gitOut(repo.dir, "rev-parse", "origin/develop");
    expect(developTip).not.toBe(recorded);
    const { dir, stateDir } = writeFixture(
      {
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        head: gitOut(repo.dir, "rev-parse", "HEAD"),
        base: developTip,
        baseRecorded: recorded,
      },
      repo.dir,
    );
    const startMerge = scriptArgv("resolve-conflicts", "start-merge").join(
      "' '",
    );
    const probeLog = join(tmpRoot, "start-merge-live-head-probe.log");
    const passBody = `
: pass for 999
bun '${startMerge}' --base develop --remote origin --pr 999 2>"$PROBE_LOG.start"
printf 'start_merge=%s\\n' "$?" >> "$PROBE_LOG"
git rev-parse --verify -q HEAD^2 > "$PROBE_LOG.parent2"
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
    // The recorded base commit would have refused the merge; the live head
    // is what the guarded verification checks, so the merge goes through and
    // carries that commit.
    expect(readFileSync(probeLog, "utf8")).toContain("start_merge=0");
    expect(readFileSync(`${probeLog}.parent2`, "utf8").trim()).toBe(developTip);
  }, 120_000);

  it("refuses to spawn a guarded pass whose process-boundary shims cannot be installed", async () => {
    const marker = join(tmpRoot, "spawn-refused-marker.txt");
    // The install resolves its temp root (and its shim directory) from the
    // process's TMPDIR, so the test points that at a missing directory the
    // same way an unwritable or absent temp directory would look on a host.
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = join(tmpRoot, "missing-tmpdir");
    try {
      const prepared = await prepareRoundPass(
        [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`,
          "a pass prompt for 999",
        ],
        { env: { ...process.env, [PASS_GUARD_ENV]: "1" }, timeoutSec: 60 },
      );
      const result = await runRoundPass(
        prepared,
        { round: 1 },
        { env: { ...process.env, [PASS_GUARD_ENV]: "1" }, timeoutSec: 60 },
      );
      expect(result.code).toBe(2);
      expect(result.spawnFailed).toBe(true);
      expect(result.stderr).toContain("refusing to spawn the pass");
      expect(result.stderr).toContain(
        "a pass cannot run with the process-boundary guard disarmed",
      );
      // Nothing ran: the refusal preceded any spawn.
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  }, 60_000);

  it("does not charge a durable attempt and reports the refusal on stderr when review-pass shim installation fails", async () => {
    const repo = repoWithRemote("review-shim-refusal");
    const { dir, stateDir } = writeFixture(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }], head: repo.head },
      repo.dir,
    );
    const marker = join(tmpRoot, "review-shim-refusal-marker.txt");
    const r = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--max-rounds",
        "1",
        "--",
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");`,
        "prompt for 999",
      ],
      repo.dir,
      { env: { TMPDIR: join(tmpRoot, "missing-review-tmpdir") } },
    );
    expectSpawnExit({ ...r, stdout: null }, 1, "drive stops on shim refusal");
    expect(r.stderr).toContain("refusing to spawn the pass");
    expect(r.stderr).toContain(
      "a pass cannot run with the process-boundary guard disarmed",
    );
    expect(existsSync(marker)).toBe(false);
    // Durable attempt was NOT charged because nothing was spawned.
    const stateRead = spawnSync(
      process.execPath,
      [join(SCRIPTS, "drive-state.ts"), "get", "999"],
      {
        cwd: repo.dir,
        env: {
          ...withoutLeakyGitEnv(process.env),
          DRIVE_PR_STATE_DIR: stateDir,
        },
        encoding: "utf8",
      },
    );
    expectSpawnExit(
      { ...stateRead, exitCode: stateRead.status },
      0,
      "drive-state get",
    );
    const state = JSON.parse(stateRead.stdout) as { attempts?: number };
    expect(state.attempts ?? 0).toBe(0);
  }, 120_000);
});
