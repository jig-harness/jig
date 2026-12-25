/**
 * The attach inside a drive: `drive.ts` attaches once it holds the tree's
 * lock and the pull request's, so a tree another driver holds is never moved
 * and a second driver of the PR never attaches; `DRIVE_PR_ATTACH` turns it
 * off; and a round's commit made on a detached tree reaches the pull
 * request's head branch.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import {
  branchOf,
  type Clone,
  driveState,
  makeClone,
  leaveStagedMerge,
  mergeOpenIn,
  plantLiveLock,
  worktreeLock,
} from "./attach-pr-fixtures.ts";

// Every case builds a clone and runs real git through attach-pr.ts, drive.ts
// or base-sync.ts. Measured on an idle machine, the slowest case takes about
// 1 s; a shared runner starved of CPU has taken several cases past 10 s and
// near the suite's 30s per-test default. This is the end-to-end budget the
// suite's other driver cases declare.
setDefaultTimeout(120_000);

const clones: Clone[] = [];
afterAll(() => {
  for (const c of clones) rmSync(c.root, { recursive: true, force: true });
});
function fresh(): Clone {
  const c = makeClone();
  clones.push(c);
  return c;
}

/** `drive.ts 42` in `tree`, its pass a no-op the arguments name PR 42 to. */
function drive(c: Clone, tree: string, env: Record<string, string> = {}) {
  Object.assign(c.env, env);
  return c.script(tree, "drive.ts", "42", "--", "true", "42");
}

describe("drive.ts attaches under both its locks", () => {
  test("and stops on the attach's refusal", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    writeFileSync(join(tree, "scratch.txt"), "left over\n");
    const r = drive(c, tree);
    expectSpawnExit(r, 2, "drive.ts");
    expect(r.stderr).toContain("uncommitted changes");
  });

  test("and reaches its rounds over a merge left staged at the PR's head", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "feature");
    leaveStagedMerge(c, tree);
    const r = drive(c, tree);
    // Past the attach: the fake forge answers nothing a gate asks.
    expect(r.stderr).toContain("attach: PR #42 on 'feature'");
    expect(r.stderr).not.toContain("uncommitted changes");
    expect(mergeOpenIn(c, tree)).toBe(true);
  });

  test("and stops on a merge left staged behind a head that has moved on", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "feature");
    leaveStagedMerge(c, tree);
    const pusher = c.tree("pusher");
    c.git(pusher, "fetch", "-q", "origin", "feature");
    c.git(pusher, "checkout", "-q", "--detach", "FETCH_HEAD");
    c.commit(pusher, "pushed.txt");
    c.git(pusher, "push", "-q", "origin", "HEAD:feature");
    const r = drive(c, tree);
    expectSpawnExit(r, 2, "drive.ts");
    expect(r.stderr).toContain("uncommitted changes");
    expect(mergeOpenIn(c, tree)).toBe(true);
  });

  test("never moving a tree another PR's live driver holds", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "-c", "other");
    plantLiveLock(c, worktreeLock(c, tree));
    const r = drive(c, tree);
    expectSpawnExit(r, 11, "drive.ts");
    expect(branchOf(c, tree)).toBe("other");
  });

  test("leaving the tree as it is when a live driver holds the PR", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    const before = c.git(tree, "rev-parse", "HEAD");
    plantLiveLock(c, "pr-drive-42");
    const r = drive(c, tree);
    expectSpawnExit(r, 11, "drive.ts");
    // The PR's lock refuses before the attach runs.
    expect(r.stderr).toContain("already holds the PR #42 lock");
    expect(r.stderr).not.toContain("attach:");
    expect(c.git(tree, "rev-parse", "HEAD")).toBe(before);
  });

  test("ending the drive's restart count when the PR is closed at the attach", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    const bumped = c.script(
      tree,
      "drive-state.ts",
      "deadline-retries",
      "42",
      "--set",
      "bump",
    );
    expectSpawnExit(bumped, 0, "drive-state.ts deadline-retries");
    expect(driveState(c, tree).deadlineRetries).toBe(1);
    c.pr({ state: "CLOSED" });
    const r = drive(c, tree);
    expectSpawnExit(r, 5, "drive.ts");
    expect(r.stderr).toContain("not OPEN");
    // A drive of the reopened PR is a new drive, with the whole budget.
    expect(driveState(c, tree).deadlineRetries ?? 0).toBe(0);
    // The clear ran as the driver's session, so no lease it took outlives
    // the driver and blocks the next drive of this tree.
    const leases = c.script(tree, "drive-state.ts", "lease", "42", "--all");
    expectSpawnExit(leases, 0, "drive-state.ts lease");
    expect(JSON.parse(leases.stdout)).toEqual([]);
  });

  test("reporting a restart count it could not clear, with the command that clears it", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    // A state root that is a plain file: the clear cannot write the state.
    const notADir = join(c.root, "state-is-a-file");
    writeFileSync(notADir, "");
    const restart = join(
      import.meta.dir,
      "../../../packages/harness/src/skills/drive-pr/lib/driver/restart.ts",
    );
    const r = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { clearDeadlineRetries } = await import(${JSON.stringify(restart)});
         process.exit((await clearDeadlineRetries("42")) ? 0 : 7);`,
      ],
      {
        cwd: tree,
        env: { ...c.env, DRIVE_PR_STATE_DIR: notADir },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(r, 7, "clearDeadlineRetries");
    expect(r.stderr.toString()).toContain("clear it before re-arming PR #42: ");
    expect(r.stderr.toString()).toContain("deadline-retries 42 --set clear");
  });

  test("refusing a PR number #42's own lock would not key", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    const before = c.git(tree, "rev-parse", "HEAD");
    plantLiveLock(c, "pr-drive-42");
    // GitHub reads `042` as #42; a lock keyed `042` would not exclude #42's
    // live driver.
    const r = c.script(tree, "drive.ts", "042", "--", "true", "042");
    expectSpawnExit(r, 2, "drive.ts");
    expect(r.stderr).toContain("write PR #42 as 42");
    expect(r.stderr).not.toContain("attach:");
    expect(c.git(tree, "rev-parse", "HEAD")).toBe(before);
  });
});

test("CI repair merges an advanced base before checking the branch", () => {
  const c = fresh();
  c.pr({ baseRefName: "main" });
  c.env.FAKE_GH_REPO = "example/app";
  const baseTip = c.commit(c.primary, "gate.sh");
  c.git(c.primary, "push", "-q", "origin", "main");
  const tree = c.tree("wt1");
  c.git(tree, "switch", "-q", "feature");

  const ordinary = c.script(tree, "base-sync.ts", "42", "--json");
  expectSpawnExit(ordinary, 0, "ordinary base-sync");
  expect(JSON.parse(ordinary.stdout)).toMatchObject({ reason: "no-overlap" });

  c.env.DRIVE_PR_ROUND_TASK = "ci-repair";
  const repair = c.script(tree, "base-sync.ts", "42", "--json");
  expectSpawnExit(repair, 0, "CI-repair base-sync");
  expect(JSON.parse(repair.stdout)).toMatchObject({ action: "merged" });
  expect(c.git(tree, "rev-parse", "HEAD^2")).toBe(baseTip);
});

describe("base sync on a clean conflict-resolve round", () => {
  function advancedBase(content?: string) {
    const c = fresh();
    c.pr({ baseRefName: "main" });
    c.env.FAKE_GH_REPO = "example/app";
    if (content !== undefined)
      writeFileSync(join(c.primary, "feature.txt"), content);
    const baseTip = c.commit(c.primary, "base-only.txt");
    c.git(c.primary, "push", "-q", "origin", "main");
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "feature");
    const sync = () => c.script(tree, "base-sync.ts", "42", "--json");
    return { c, tree, baseTip, sync };
  }

  test("only the repair attempts the conflicting merge and restores the tree", () => {
    const { c, tree, sync } = advancedBase("from the base\n");
    const ordinary = sync();
    expectSpawnExit(ordinary, 0, "ordinary base-sync");
    expect(JSON.parse(ordinary.stdout).reason).toBe("nothing-to-piggyback");
    c.env.DRIVE_PR_ROUND_TASK = "conflict-resolve";
    const repair = sync();
    expectSpawnExit(repair, 9, "conflict-resolve base-sync");
    expect(repair.stderr).toContain("/jig:resolve-conflicts Step 1");
    expect(repair.stderr).toContain("with base main on remote origin");
    expect(repair.stderr).not.toContain("git merge ");
    expect(mergeOpenIn(c, tree)).toBe(false);
    expect(c.git(tree, "rev-parse", "HEAD")).toBe(c.head);
    expect(c.git(tree, "status", "--porcelain")).toBe("");
  });

  test("commits a clean merge when both sides added the same file", () => {
    const { c, tree, baseTip, sync } = advancedBase("feature.txt\n");
    c.env.DRIVE_PR_ROUND_TASK = "conflict-resolve";
    const repair = sync();
    expectSpawnExit(repair, 0, "conflict-resolve base-sync");
    expect(JSON.parse(repair.stdout).action).toBe("merged");
    expect(c.git(tree, "rev-parse", "HEAD^2")).toBe(baseTip);
  });

  test("reports the merge even without measured file overlap", () => {
    const { c, tree } = advancedBase();
    c.env.DRIVE_PR_ROUND_TASK = "conflict-resolve";
    const repair = c.script(tree, "base-sync.ts", "42");
    expectSpawnExit(repair, 0, "conflict-resolve base-sync");
    expect(repair.stdout).toContain("base-sync: merged");
    expect(repair.stdout).not.toContain("nothing to merge in");
  });

  test("preserves a tracked edit when the read-only merge preflight fails", () => {
    const { c, tree, sync } = advancedBase();
    const git = unshimmedGit(c.env.PATH);
    expect(git).not.toBeNull();
    const bin = join(c.root, "preflight-bin");
    mkdirSync(bin);
    writeFakeProgram(
      join(bin, "git"),
      `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("refs/remotes/origin/main^{commit}")) {
  writeFileSync(${JSON.stringify(join(tree, "feature.txt"))}, "local edit\\n");
  process.exit(1);
}
const result = Bun.spawnSync([${JSON.stringify(git)}, ...args], {
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(result.exitCode ?? 1);
`,
    );
    c.env.PATH = `${bin}${delimiter}${c.env.PATH}`;
    c.env.DRIVE_PR_ROUND_TASK = "conflict-resolve";

    const reply = sync();
    expectSpawnExit(reply, 3, "base-sync read-only preflight");
    expect(reply.stderr).toContain("origin/main does not name a commit");
    expect(readFileSync(join(tree, "feature.txt"), "utf8")).toBe(
      "local edit\n",
    );
    expect(c.git(tree, "rev-parse", "HEAD")).toBe(c.head);
    expect(mergeOpenIn(c, tree)).toBe(false);
  });

  test("refuses to merge a stale base after a failed fetch", () => {
    const { c, tree, sync } = advancedBase("feature.txt\n");
    c.git(c.remote, "update-ref", "-d", "refs/heads/main");
    c.env.DRIVE_PR_ROUND_TASK = "conflict-resolve";
    const repair = sync();
    expectSpawnExit(repair, 0, "conflict-resolve base-sync");
    expect(JSON.parse(repair.stdout).reason).toBe("fetch-failed");
    expect(c.git(tree, "rev-parse", "HEAD")).toBe(c.head);
  });

  test("discloses the stale measurement a failed fetch left, even under --check", () => {
    const { c, tree } = advancedBase();
    // The remote loses `main` once the base was pushed, so the fetch fails
    // and every number is read off the stale local ref. `--check` stops
    // before any merge, so the line that says the measurement is stale is
    // the only thing that says it.
    c.git(c.remote, "update-ref", "-d", "refs/heads/main");
    c.env.DRIVE_PR_ROUND_TASK = "conflict-resolve";
    const check = c.script(tree, "base-sync.ts", "42", "--check");
    expectSpawnExit(check, 0, "base-sync --check");
    expect(check.stdout).toContain("fetch FAILED");
  });

  test("converts the branch's changelog edits before a clean merge", () => {
    const c = fresh();
    c.pr({ baseRefName: "main" });
    c.env.FAKE_GH_REPO = "example/app";
    // The base carries the changelog skill's configuration.
    mkdirSync(join(c.primary, ".config"), { recursive: true });
    writeFileSync(
      join(c.primary, ".config", "jig.yaml"),
      "changelog:\n  file: CHANGELOG.md\n",
    );
    writeFileSync(
      join(c.primary, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n",
    );
    writeFileSync(
      join(c.primary, "package.json"),
      '{"name": "fixture", "version": "1.0.0"}\n',
    );
    c.git(c.primary, "add", "-A");
    c.git(c.primary, "commit", "-qm", "configure the changelog");
    c.git(c.primary, "push", "-q", "origin", "HEAD:main");
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "feature");
    // The branch brings the base in and then edits Unreleased itself: a
    // branch that predates the change-note model, which Step 1's conversion
    // moves into a note before the merge.
    c.git(tree, "fetch", "-q", "origin", "main");
    c.git(tree, "merge", "-q", "--no-edit", "origin/main");
    writeFileSync(
      join(tree, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- the feature\n",
    );
    c.git(tree, "add", "-A");
    c.git(tree, "commit", "-qm", "the feature's changelog entry");
    c.git(tree, "push", "-q", "origin", "feature");
    // The base advances over a file the branch does not touch, so the merge
    // itself applies cleanly.
    const baseTip = c.commit(c.primary, "base-only.txt");
    c.git(c.primary, "push", "-q", "origin", "main");
    c.env.DRIVE_PR_ROUND_TASK = "conflict-resolve";
    const repair = c.script(tree, "base-sync.ts", "42", "--json");
    expectSpawnExit(repair, 0, "conflict-resolve base-sync");
    expect(JSON.parse(repair.stdout).action).toBe("merged");
    // The note was committed before the merge, and the branch's changelog
    // edits are the base's again.
    expect(c.git(tree, "rev-parse", "HEAD^2")).toBe(baseTip);
    expect(
      readdirSync(join(tree, "changes")).some((f) => f.startsWith("feature-")),
    ).toBe(true);
    expect(readFileSync(join(tree, "CHANGELOG.md"), "utf8")).not.toContain(
      "the feature",
    );
  });

  test("merges a stacked pull request from where it left its earlier base", () => {
    const c = fresh();
    c.pr({ baseRefName: "main" });
    c.env.FAKE_GH_REPO = "example/app";
    c.env.JIG_FORGE_BUDGET = "off";
    const git = (cwd: string, ...args: string[]) => c.git(cwd, ...args);
    // The stack's branch, and the pull request's on top of it.
    git(c.primary, "switch", "-q", "-c", "stack");
    writeFileSync(join(c.primary, "stack.txt"), "stack.txt\n");
    git(c.primary, "add", "-A");
    git(c.primary, "commit", "-qm", "the stack's change");
    const stackTip = git(c.primary, "rev-parse", "HEAD");
    git(c.primary, "push", "-q", "origin", "stack");
    git(c.primary, "switch", "-q", "-c", "feature");
    writeFileSync(join(c.primary, "feature.txt"), "feature.txt\n");
    git(c.primary, "add", "-A");
    git(c.primary, "commit", "-qm", "the pull request's change");
    // The pull request's branch is rebuilt on `stack`, so the fixture's own
    // `feature` tip is not an ancestor of it.
    git(c.primary, "push", "-q", "-f", "origin", "feature");
    git(c.primary, "switch", "-q", "main");
    // The stack landed on main as one squashed commit.
    writeFileSync(join(c.primary, "stack.txt"), "stack.txt\n");
    git(c.primary, "add", "-A");
    git(c.primary, "commit", "-qm", "stack (#6)");
    const landed = git(c.primary, "rev-parse", "HEAD");
    git(c.primary, "push", "-q", "origin", "main");
    // The forge records the retarget from `stack` onto `main`, and #6 landing
    // it there as `landed`.
    c.env.FAKE_GH_GRAPHQL = JSON.stringify({
      base: "main",
      retargets: [
        {
          previousRefName: "stack",
          currentRefName: "main",
          createdAt: "2026-12-01T00:00:00Z",
        },
      ],
      landings: [
        {
          number: 6,
          headRefOid: stackTip,
          mergedAt: "2026-12-01T00:00:00Z",
          mergeCommit: { oid: landed },
        },
      ],
    });
    const tree = c.tree("wt1");
    git(tree, "switch", "-q", "feature");
    c.env.DRIVE_PR_ROUND_TASK = "conflict-resolve";
    const repair = c.script(tree, "base-sync.ts", "42", "--json");
    expectSpawnExit(repair, 0, "conflict-resolve base-sync");
    expect(JSON.parse(repair.stdout).action).toBe("merged");
    // The merge compared from where this branch left `stack`, and its message
    // records that base.
    expect(git(tree, "rev-parse", "HEAD^2")).toBe(landed);
    expect(git(tree, "log", "-1", "--format=%B")).toContain(
      "earlier base stack",
    );
  });
});

describe("base-sync.ts over a merge left open", () => {
  /** A tree on the PR's head branch holding a staged merge, and `base-sync.ts` run in it. */
  function baseSync(env: Record<string, string>) {
    const c = fresh();
    c.pr({ baseRefName: "main" });
    Object.assign(c.env, { FAKE_GH_REPO: "example/app", ...env });
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "feature");
    leaveStagedMerge(c, tree);
    const r = c.script(tree, "base-sync.ts", "42");
    expect(mergeOpenIn(c, tree)).toBe(true);
    return r;
  }

  test("sends a conflict-resolve round to finish or restart it", () => {
    const r = baseSync({ DRIVE_PR_ROUND_TASK: "conflict-resolve" });
    expectSpawnExit(r, 3, "base-sync.ts");
    expect(r.stderr).toContain("unconcluded git operation (MERGE_HEAD)");
    expect(r.stderr).toContain("finish that merge, or abort it and start over");
  });

  test("tells any other caller to validate and conclude the merge it inherits, or abort it", () => {
    const r = baseSync({});
    expectSpawnExit(r, 3, "base-sync.ts");
    expect(r.stderr).toContain("The round inherits it");
    expect(r.stderr).toContain("round-plan.ts (it plans an open merge)");
    expect(r.stderr).toContain("git merge --abort");
  });
});

describe("DRIVE_PR_ATTACH", () => {
  test("off drives the tree as it stands", () => {
    const c = fresh();
    const tree = c.tree("wt1");
    writeFileSync(join(tree, "scratch.txt"), "left over\n");
    plantLiveLock(c, "pr-drive-42");
    const r = drive(c, tree, { DRIVE_PR_ATTACH: "off" });
    // No attach refusal over the dirty tree: the PR lock is what stops it.
    expectSpawnExit(r, 11, "drive.ts");
    expect(r.stderr).not.toContain("attach:");
    expect(branchOf(c, tree)).toBe("");
  });

  test("refuses a value other than on or off", () => {
    const c = fresh();
    const r = drive(c, c.tree("wt1"), { DRIVE_PR_ATTACH: "maybe" });
    expectSpawnExit(r, 2, "drive.ts");
    expect(r.stderr).toContain("DRIVE_PR_ATTACH must be on or off");
  });
});

describe("a round on a detached tree", () => {
  /** A clone whose PR #42 round reads are faked, and a tree attached to it. */
  function attachedRound(): { c: Clone; tree: string } {
    const c = fresh();
    c.pr({
      baseRefName: "main",
      url: "https://github.com/example/app/pull/42",
    });
    Object.assign(c.env, {
      FAKE_GH_REPO: "example/app",
      FAKE_GH_ROUND: "1",
      JIG_FORGE_BUDGET: "off",
      DRIVE_PR_HANDOFF_DIR: join(c.root, "handoff"),
      DRIVE_PR_MAILBOX_DIR: join(c.root, "mailbox"),
    });
    const holder = c.tree("holder");
    c.git(holder, "switch", "-q", "feature");
    const tree = c.tree("wt1");
    expectSpawnExit(c.attach(tree, "42"), 0, "attach");
    expect(branchOf(c, tree)).toBe("");
    return { c, tree };
  }

  test("runs attach, drive-status, commit, finish-round and push using the tree record", () => {
    const { c, tree } = attachedRound();

    // drive-status.ts is passed the recorded PR (it does not call resolvePr),
    // and reads the attached branch through the tree record for base drift.
    const status = c.script(
      tree,
      "drive-status.ts",
      "42",
      "--json",
      "--once",
      "--no-reconcile",
    );
    expectSpawnExit(status, 3, "drive-status.ts");
    const before = JSON.parse(status.stdout);
    expect(before).toMatchObject({
      state: "CONVERGED",
      pr: 42,
      head: { api: c.head, local: c.head },
      base: {
        refName: "main",
        drift: { baseRef: "origin/main", fetched: true },
      },
    });

    const fix = c.commit(tree, "fix.txt");
    expect(branchOf(c, tree)).toBe("");

    // finish-round.ts resolves PR #42 from the tree record with no PR argument,
    // pushes via guarded-push.ts, stamps the head, and waits for head sync.
    const finished = c.script(tree, "finish-round.ts", "--json");
    expectSpawnExit(finished, 0, "finish-round.ts");
    expect(JSON.parse(finished.stdout)).toMatchObject({
      pr: 42,
      head: fix,
      state: "FINISHED",
      pushed: true,
      stamped: true,
      headSynced: true,
      items: [],
    });

    const remoteHead = c.git(c.remote, "rev-parse", "refs/heads/feature");
    expect(remoteHead).toBe(fix);

    // The tree record still resolves PR #42 after the push.
    const rounds = c.script(tree, "drive-state.ts", "rounds");
    expectSpawnExit(rounds, 0, "drive-state.ts rounds");
    const state = c.script(tree, "drive-state.ts", "get");
    expectSpawnExit(state, 0, "drive-state.ts get");
    expect(JSON.parse(state.stdout)).toMatchObject({ pr: 42 });
  });

  test("stamps the pushed head onto a held item recorded through the tree record", () => {
    const { c, tree } = attachedRound();
    const url = "https://github.com/example/app/pull/42#discussion_r1";
    const hold = c.script(
      tree,
      "drive-state.ts",
      "hold",
      "--key",
      "PRRT_held",
      "--kind",
      "thread",
      "--outcome",
      "moot",
      "--comment-url",
      url,
    );
    expectSpawnExit(hold, 0, "drive-state.ts hold");
    const fix = c.commit(tree, "fix.txt");

    const finished = c.script(tree, "finish-round.ts", "--json");
    const report = JSON.parse(finished.stdout);
    expect(report).toMatchObject({
      pr: 42,
      head: fix,
      pushed: true,
      stamped: true,
      headSynced: true,
    });
    expect(c.git(c.remote, "rev-parse", "refs/heads/feature")).toBe(fix);

    // The claim passes the hold's stamp check; only the fake forge's missing
    // live re-read of the thread refuses it, so the hold is restored to the
    // batch, and its persisted stamp must be the SHA this round pushed.
    expectSpawnExit(finished, 6, "finish-round.ts");
    expect(report.items).toMatchObject([
      { key: "PRRT_held", kind: "thread", action: "refused" },
    ]);
    expect(report.items[0].diagnostic).toContain("cannot re-read thread");
    const held = c.script(tree, "drive-state.ts", "held");
    expectSpawnExit(held, 0, "drive-state.ts held");
    expect(JSON.parse(held.stdout)).toMatchObject([
      { key: "PRRT_held", kind: "thread", commentUrl: url, verifiedSha: fix },
    ]);
  });
});
