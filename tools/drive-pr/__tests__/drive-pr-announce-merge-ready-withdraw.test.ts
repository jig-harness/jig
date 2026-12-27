import { realGitForShell } from "./round-plan-fixtures.ts";
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  SCRIPTS,
  writeVerifiedSha,
  HEAD,
  PREV,
  DORMANT_ARM,
  binDir,
  scratchClean,
  announcePolicyEnv,
  gitCleanEnv,
  makeScratchRepo,
  makeUnresolvedMergeRepo,
  makeRebasePausedRepo,
  writeFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  announce,
  CONVERGED,
  OPENER,
  useAnnounceFixture,
} from "./announce-merge-ready-fixture.ts";

const shellPath = (p: string): string => p.replaceAll("\\", "/");

useDrivePrSuite();
useAnnounceFixture();

describe("announce-merge-ready.ts", () => {
  it("still detects an untracked leftover under status.showUntrackedFiles=no", async () => {
    // `git status --porcelain` alone inherits `status.showUntrackedFiles` from
    // repo or user config; under `=no` it reports an untracked scratch file as
    // a clean tree, silently certifying a leftover as shipped. An explicit
    // `--untracked-files=normal` overrides that config regardless of where it
    // was set.
    const dirty = makeScratchRepo("scratch-announce-showuntracked-no");
    Bun.spawnSync(["git", "config", "status.showUntrackedFiles", "no"], {
      cwd: dirty.dir,
      env: gitCleanEnv(),
    });
    writeFileSync(
      join(dirty.dir, "leftover-untracked.txt"),
      "an edit no round shipped, never git add-ed\n",
    );
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("uncommitted state");
    expect(r.stderr).toContain("leftover-untracked.txt");
  });

  it("still detects a dirty submodule ignored via submodule.<name>.ignore=all", async () => {
    // `git status` — even with an explicit untracked-files mode — still
    // honours `submodule.<name>.ignore`/`.gitmodules`: `ignore = all` on a
    // tracked submodule hides an uncommitted content change inside it. An
    // explicit `--ignore-submodules=none` overrides that regardless of where
    // it was set, same as `--untracked-files=normal` does for untracked
    // files.
    const src = makeScratchRepo("scratch-announce-submodule-src");
    const dirty = makeScratchRepo("scratch-announce-submodule-outer");
    Bun.spawnSync(
      [
        "git",
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        src.dir,
        "sub",
      ],
      { cwd: dirty.dir, env: gitCleanEnv() },
    );
    Bun.spawnSync(["git", "add", "-A"], { cwd: dirty.dir, env: gitCleanEnv() });
    Bun.spawnSync(["git", "commit", "-qm", "add submodule", "--no-verify"], {
      cwd: dirty.dir,
      env: gitCleanEnv(),
    });
    Bun.spawnSync(["git", "config", "submodule.sub.ignore", "all"], {
      cwd: dirty.dir,
      env: gitCleanEnv(),
    });
    writeFileSync(
      join(dirty.dir, "sub", "seed.txt"),
      "an edit no round shipped, inside the submodule\n",
    );
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      cwd: dirty.dir,
      env: gitCleanEnv(),
    })
      .stdout.toString()
      .trim();
    const r = await announce({ threads: [], reviewedSha: head, head }, false, {
      cwd: dirty.dir,
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("uncommitted state");
  });

  it("refuses over an unconcluded merge even though porcelain status is empty", async () => {
    // `git checkout --ours f && git add f` resolves a conflict back to a
    // tree that matches what was already committed — `git status
    // --porcelain --untracked-files=normal --ignore-submodules=none` reports
    // NOTHING, yet `MERGE_HEAD` is still sitting in the git-dir because
    // nothing has committed the merge. The status predicate alone cannot see
    // this; the dedicated MERGE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD check runs
    // first and catches it.
    const dirty = makeUnresolvedMergeRepo("scratch-announce-unconcluded-merge");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("unconcluded git operation");
    expect(r.stderr).toContain("MERGE_HEAD");
  });

  it("refuses over a paused interactive rebase even though the tree is clean", async () => {
    // Same gap as the merge case above, one state further: an `edit`-paused
    // rebase leaves the checked-out commit's tree fully clean while
    // `rebase-merge` sits in the git-dir because the rebase itself was
    // never continued or aborted.
    const dirty = makeRebasePausedRepo("scratch-announce-rebase-paused");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("unconcluded git operation");
    expect(r.stderr).toContain("rebase-merge");
  });

  it("refuses over a local commit that landed after drive-status.ts already verified HEAD", async () => {
    // The up-front check passes: local HEAD still matches the reviewed head
    // at that point. `commitAfterReads: 3` lands a REAL commit — not an
    // uncommitted edit — starting at the FIRST head-read this script's own
    // `checkLiveState()` makes (read #4: up-front liveness=1, drive-status.ts's
    // two=2,3), which is AFTER the up-front check already ran and BEFORE the
    // pre-POST re-check. The commit is fully committed, so `git status`
    // reports nothing and no unconcluded-op marker is present — only
    // comparing local HEAD against the reviewed head catches it.
    const dirty = makeScratchRepo("scratch-announce-local-head-drift");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir, commitAfterReads: 3 },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("local HEAD is");
    expect(r.stderr).toContain("but the reviewed head is");
    expect(r.stderr).toContain(dirty.head);
  });

  it("refuses over a commit that lands INSIDE checkWorktreeClean, between its own HEAD read and its later probes", async () => {
    // Narrower than the mid-run probe above: this one never leaves
    // checkWorktreeClean() at all. The FIRST thing that function does is
    // `git rev-parse HEAD`; a `git` stub answers that ONE call with the
    // reviewed head (so the up-front comparison passes) and, as a side
    // effect of answering it, commits a real change — advancing local HEAD
    // for real, before the function's own operation-marker and status
    // probes run. Every real git call after that (including the function's
    // OWN final HEAD re-check) sees the new head/state for real; nothing
    // else is stubbed.
    const dirty = makeScratchRepo("scratch-announce-intracheck-head-drift");
    const reviewedHead = dirty.head;
    const realGit = realGitForShell();
    const gitBinDir = mkdtempSync(
      join(tmpdir(), "drive-pr-intracheck-git-stub-"),
    );
    const gitStubPath = join(gitBinDir, "git");
    const markerFile = shellPath(join(gitBinDir, "answered-once"));
    writeFakeProgram(
      gitStubPath,
      [
        "#!/usr/bin/env bash",
        `if [ "\${1:-}" = "rev-parse" ] && [ "\${2:-}" = "HEAD" ] && [ ! -f "${markerFile}" ]; then`,
        `  touch "${markerFile}"`,
        `  echo "${reviewedHead}"`,
        '  echo "unreviewed, landed inside checkWorktreeClean" > unreviewed-intracheck.txt',
        `  "${realGit}" add -A >/dev/null 2>&1`,
        `  "${realGit}" commit -qm "unreviewed, landed inside checkWorktreeClean" --no-verify >/dev/null 2>&1`,
        "  exit 0",
        "fi",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    const r = await announce(
      { threads: [], reviewedSha: reviewedHead, head: reviewedHead },
      false,
      { cwd: dirty.dir, extraBinDir: gitBinDir },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("local HEAD is");
    expect(r.stderr).toContain("but the reviewed head is");
    expect(r.stderr).toContain(reviewedHead);
  });

  it("WITHDRAWS its own announcement when the post-write confirmation read is UNREADABLE", async () => {
    // An unreadable confirmation is not weaker evidence than a confirmed
    // change — it is the same absence of proof that the PR is still open on
    // the reviewed head, so it must be treated identically: withdraw and
    // refuse. The first version of this guard fell open here — a warning to
    // "verify by eye", then straight through the duplicate sweep to exit 0
    // with the comment left standing, which is the exact gap this whole
    // function exists to close, reached through the one read it could not
    // make succeed rather than one it could see change.
    //
    // `prViewUnreadableAfter: 9` (was 7): shares the head-moved probe's shift
    // above — `ci-hold.ts final-ready` now makes two reads per
    // `confirmFinalCi()` call instead of one, and two such calls
    // (`prePostFinalCiRc`, then this window) sit ahead of the POST-WRITE read
    // this test targets. Net +2, verified empirically against this suite.
    const r = await announce({ ...CONVERGED, prViewUnreadableAfter: 9 }, false);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.stderr).toContain("cannot re-read");
    expect(r.stderr).toContain("withdrawing this announcement");
  });

  it("WITHDRAWS its own announcement when the PR stops being MERGEABLE after the post", async () => {
    // The post-write re-read used to ask for `state,headRefOid` only, and this
    // comment's claim is broader than either: a BASE branch advancing between
    // the pre-POST check and the POST flips the PR to CONFLICTING with the head
    // sitting exactly where it was. A head-only witness confirms happily, and
    // "Safe to merge" stands on a PR that no longer merges.
    // The fix is to re-run the
    // same `check_live_state` the pre-POST gate uses, so both sides of the
    // write ask one question rather than two that can drift.
    //
    // `headMovesAfter: 8` (was 6): same `final-ready` shift as the sibling
    // probes above — one extra read per `confirmFinalCi()` call, two such
    // calls ahead of this window — net +2, verified empirically against
    // this suite. Only the
    // POST-WRITE read sees CONFLICTING, and it sees it at an UNCHANGED head
    // — which is precisely what a state+head check cannot distinguish from
    // success.
    const r = await announce(
      { ...CONVERGED, mergeableMovesTo: "CONFLICTING", headMovesAfter: 8 },
      false,
    );
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.stderr).toContain("mergeable=CONFLICTING");
    expect(r.stderr).toContain("withdrawing this announcement");
    // 4, not 5: the PR is still OPEN and still judgeable — merging the base in
    // and re-running is the fix, so this is the retry class, not PR_NOT_OPEN.
    expect(r.exitCode).toBe(4);
  });

  it("RETRACTS an announcement an interrupted earlier run left for a stale head", async () => {
    // The post-write re-read covers this process; it cannot cover a process
    // that was killed between its POST and that re-read, or one whose DELETE
    // failed. Either leaves "Safe to merge" standing for a head the PR has
    // since moved past — and while the sweep was scoped to the LIVE head it
    // could never see that comment, because it carries a different marker. So
    // every later invocation looked straight past it, forever.
    // A REAL ancestor of the live head — the retraction predicate is now
    // "the PR has demonstrably moved past this commit", which a fabricated SHA
    // cannot satisfy and should not. Resolved in the scratch repo the spawn
    // runs in, where the live head is that repo's HEAD. gitCleanEnv: under a
    // git hook, an inherited GIT_DIR would resolve this against the real
    // repository regardless of cwd.
    const parent = (
      await Bun.$`git rev-parse HEAD~1`
        .cwd(scratchClean.dir)
        .env(gitCleanEnv())
        .text()
    ).trim();
    const r = await announce(CONVERGED, false, {
      staleAnnouncementFor: parent,
    });
    // The stale one is deleted…
    expect(r.deleted).toContain("7");
    expect(r.stderr).toContain("retracting a stale announcement");
    expect(r.stderr).toContain(parent);
    // …and this run still announces the head it actually verified. Retraction
    // of old residue must not suppress the current, legitimate announcement.
    expect(r.posted).toBe(true);
    expect(r.exitCode).toBe(0);
  });

  it("picks the lowest announcement id NUMERICALLY, across a digit-width boundary", async () => {
    // The reconciliation is "lowest id wins, everyone else withdraws its own",
    // and ids are numbers. Sorting the RENDERED `<id> <sha>` strings puts "10"
    // before "9", so at a digit-width boundary the newer comment is treated as
    // the lowest and both announcements survive — the duplicate the whole
    // reconciliation exists to settle, reached through its own tie-break.
    //
    // Ours lands at 9, the rival at 10: numerically we are lowest and must
    // KEEP ours; lexicographically the rival is "lowest" and we would withdraw.
    const r = await announce(CONVERGED, false, {
      raceAfterPost: true,
      postedIdBase: "8",
      rivalId: "10",
    });
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual([]);
    expect(r.stderr).not.toContain("withdrawing this duplicate");
  });

  it("retracts stale residue even when THIS run is nowhere near announcing", async () => {
    // The convergence and CI gates decide whether this run may announce. A
    // stale "Safe to merge" left by an interrupted earlier run is wrong
    // regardless, and gating its cleanup behind those gates left it standing
    // for the whole of the next head's review — every invocation in that
    // window exited at "not CONVERGED" or "CI is pending" before reaching the
    // retraction. That is exactly the window in which a human is most likely
    // to read the comment and act on it.
    //
    // Here the reviewer has not reviewed this head at all, so the run cannot
    // announce; it must still clear the residue on its way out. gitCleanEnv:
    // under a git hook, an inherited GIT_DIR would resolve this against the
    // real repository regardless of cwd.
    const parent = (
      await Bun.$`git rev-parse HEAD~1`
        .cwd(scratchClean.dir)
        .env(gitCleanEnv())
        .text()
    ).trim();
    const r = await announce(
      { ...CONVERGED, checkRuns: [DORMANT_ARM] },
      false,
      { staleAnnouncementFor: parent },
    );
    expect(r.posted).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.deleted).toContain("7");
    expect(r.stderr).toContain("retracting a stale announcement");
  });

  // REMOVED, deliberately: a probe for "the sweep must run after the cleanup,
  // so it cannot name a comment the cleanup just deleted" used to live here.
  // After the reconciliation moved ahead of the convergence gates, its fixture
  // (`headMovesAfter: 2`) made drive-status.ts return HEAD_MOVED on its own
  // third head read, so `announce-merge-ready.ts` exited before reaching any
  // comment handling at all — and both of its assertions ("not exit 0", "did
  // not say already announced") passed on that early exit, whatever the
  // post-cleanup code did. A probe that passes for the wrong reason is worse
  // than an absent one: it reports coverage nobody has.
  //
  // The property itself is now covered by "does not report 'already announced'
  // once the PR has advanced past that head", which targets the confirmation
  // read directly, and reaching it is exactly what that probe asserts.

  it("never retracts an announcement for a head that is NOT an ancestor of the live one", async () => {
    // The interleaving the previous probe could not reach: the PR advances
    // H1→H2 AFTER this run's up-front read and another driver validly
    // announces H2, all before the retraction loop. `$live_head` still says
    // H1, so an "is this the head I read" test sees H2 as unfamiliar and
    // deletes the correct, current artefact. Nothing can read the head
    // atomically with the DELETE, so no ordering fixes that — only a predicate
    // can, and "has the PR demonstrably moved PAST this commit" is one: a
    // descendant is never an ancestor, however the timing falls.
    //
    // Modelled without any head movement at all, which is the point: the
    // announcement names a commit the live head does not descend from, and
    // that alone must protect it.
    // A real, resolvable commit object that HEAD does not descend from: a
    // parentless commit over HEAD's own tree. `announce-merge-ready.ts` runs
    // drive-status.ts without --no-head-sync, so the fixture head has to stay
    // the local HEAD of the tree it runs in — the unrelated commit has to be
    // the ANNOUNCED one, and it has to be minted in that same scratch repo or
    // the ancestry check cannot resolve it at all. Committer identity is
    // passed explicitly; a bare `commit-tree` fails on a machine with no
    // configured user, which is every CI runner.
    const unrelated = (
      await Bun.$`git commit-tree HEAD^{tree} -m drive-pr-probe`
        .cwd(scratchClean.dir)
        .env({
          ...gitCleanEnv(),
          GIT_AUTHOR_NAME: "drive-pr probe",
          GIT_AUTHOR_EMAIL: "probe@example.invalid",
          GIT_COMMITTER_NAME: "drive-pr probe",
          GIT_COMMITTER_EMAIL: "probe@example.invalid",
        })
        .text()
    ).trim();
    const r = await announce(CONVERGED, false, {
      staleAnnouncementFor: unrelated,
    });
    expect(r.deleted).toEqual([]);
    expect(r.stderr).toContain("is not an ancestor");
    expect(r.stderr).not.toContain("retracting a stale announcement");
  });

  it('does not report "already announced" once the PR has advanced past that head', async () => {
    // The up-front liveness read happens before the retraction and before the
    // sweep, so the PR can advance H1→H2 in between — and this branch then
    // reported the job done on the strength of an H1 announcement, leaving it
    // standing for a head nobody reviewed while nothing existed for H2. Every
    // other exit-0 here is gated on a read taken immediately before it; this
    // one has to be too, or "already announced" is the one success available
    // by being slow.
    //
    // `headMovesAfter: 5` lets this script's up-front read, drive-status.ts's
    // two, the final-CI certificate, and this script's own idempotence-path
    // `check_live_state` recheck
    // all answer truthfully — a `3` would let that recheck see the move
    // instead and refuse there, never reaching the confirmation read this
    // probe targets; the confirmation read inside the branch is the first to
    // see the move.
    //
    // The idempotence-path confirmation is `checkLiveState()` itself now, not a
    // bespoke re-derivation of the same question (the same shape as the
    // CONFLICTING/draft withdrawal path sharing one predicate), so the wording
    // is that function's own "advanced from ... to ..." message rather than a
    // branch-local "does not speak for the live head" — the guarantee under
    // test (refuses, does not post, does not fall through to "already
    // announced") is unchanged.
    const r = await announce(
      { ...CONVERGED, headMovesTo: PREV, headMovesAfter: 5 },
      false,
      { staleAnnouncementFor: CONVERGED.head },
    );
    expect(r.posted).toBe(false);
    expect(r.exitCode).toBe(4);
    expect(r.stderr).toContain("advanced from");
    expect(r.stderr).not.toContain("already announced for");
  });

  it("withdraws a same-head announcement when a draft skipper is pending, ahead of the CI refusal", async () => {
    const r = await announce(
      {
        ...CONVERGED,
        statuses: [{ context: "ci", state: "pending", description: "." }],
      },
      false,
      {
        staleAnnouncementFor: CONVERGED.head,
        timeline: [
          { event: "ready_for_review", created_at: "2026-11-11T09:24:30Z" },
        ],
        env: { JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: "[coderabbitai]" },
      },
    );
    expect(r.posted).toBe(false);
    expect(r.deleted).toEqual(["7"]);
    expect(r.stderr).toContain("CI is");
  });

  it("reports the waiting exit, and withdraws, when a pending draft skipper is the reviewer still awaited", async () => {
    const r = await announce({ ...CONVERGED, checkRuns: [] }, false, {
      staleAnnouncementFor: CONVERGED.head,
      env: { JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: "[example-review]" },
    });
    expect(r.posted).toBe(false);
    expect(r.deleted).toEqual(["7"]);
    expectSpawnExit(r, 4);
  });

  it("leaves a same-head announcement alone when the skipper facts are unreadable", async () => {
    const r = await announce(
      {
        ...CONVERGED,
        statuses: [{ context: "ci", state: "pending", description: "." }],
      },
      false,
      {
        staleAnnouncementFor: CONVERGED.head,
        timeline: [{}],
        env: { JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: "[coderabbitai]" },
      },
    );
    expect(r.deleted).toEqual([]);
  });

  it("--dry-run deletes NOTHING, even a stale announcement it would otherwise retract", async () => {
    // The cleanup issues real DELETEs, and it runs before the dry-run exit.
    // `--dry-run` promises to show what would be announced and mutate nothing;
    // quietly retracting on the way is the flag's contract broken by the one
    // path a caller uses precisely because they are not ready to mutate.
    const { dir, stateDir } = writeFixture(CONVERGED, scratchClean.dir);
    writeVerifiedSha(stateDir, CONVERGED.head ?? HEAD);
    writeFileSync(join(dir, "stale-announcement"), PREV);
    const proc = Bun.spawn(
      scriptArgv(join(SCRIPTS, "announce-merge-ready.ts"), "999", "--dry-run"),
      {
        cwd: scratchClean.dir,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_ANNOUNCE_OPENER_FIXTURE: OPENER,
          ...announcePolicyEnv(scratchClean.dir),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(0);
    // It still shows what it would post…
    expect(stdout).toContain(OPENER);
    // …and it deleted nothing and posted nothing.
    expect(existsSync(join(dir, "deleted.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "posted.jsonl"))).toBe(false);
  });

  it("a merge AFTER the POST exits 5, not the retry class", async () => {
    // A merge usually leaves the head untouched, so folding it into the
    // moved-head branch exited 4 — the retry/head-moved class — for a PR that
    // will never be judgeable again, inviting a caller to wait for a new head
    // that is not coming. The pre-POST guard answers this case with 5; the
    // post-write guard has to agree, or the same condition means two different
    // things depending only on which side of the write it was noticed.
    //
    // `stateChangesAfter: 9` (was 7): same `final-ready` shift as the sibling
    // probes above — `ci-hold.ts final-ready` now makes two reads per
    // `confirmFinalCi()` call instead of one, and two such calls sit ahead of
    // the POST-WRITE read this test targets. Net +2, verified empirically
    // against this suite.
    const r = await announce(
      { ...CONVERGED, stateChangesTo: "MERGED", stateChangesAfter: 9 },
      false,
    );
    expect(r.exitCode).toBe(5);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
  });

  it("refuses to announce on a PR that is no longer OPEN", async () => {
    // A merge moves no ref, so the head comparison passes and a head-only
    // pre-post read cannot see it. "Safe to merge" is a statement about a
    // decision that has already been taken.
    //
    // `stateChangesAfter: 5` also lets the final-CI certificate's own two reads
    // (the entry snapshot and its last-moment re-check) answer OPEN, pinning
    // THIS script's own `check_live_state` guard rather than one of those. Both
    // of this script's `check_live_state` calls report the identical wording,
    // so it does not matter which of the two catches it here.
    const r = await announce(
      { ...CONVERGED, stateChangesTo: "MERGED", stateChangesAfter: 5 },
      false,
    );
    expect(r.exitCode).toBe(5);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("is MERGED — refusing to act on a finished PR");
  });

  // The pre-post sweep is check-then-act and GitHub has no create-if-absent for
  // a comment, so two drivers on one PR can both pass it and both announce.
  // Ids are monotonic, so "lowest id wins, everyone else withdraws its OWN
  // comment" converges whichever way the two interleave.
  it("WITHDRAWS its own announcement when a rival posted first", async () => {
    const r = await announce(CONVERGED, false, {
      raceAfterPost: true,
      postedIdBase: "9000", // ours lands at 9001, above the rival's id 1
    });
    expect(r.exitCode).toBe(0);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.stderr).toContain("withdrawing this duplicate");
  });

  it("KEEPS its own announcement when it is the lowest id", async () => {
    // The other half: reconciliation must not delete the survivor. Ours lands
    // at id 1 here — the same id the rival carries — so the comparison sees no
    // strictly-lower announcement and leaves it alone.
    const r = await announce(CONVERGED, false, {
      raceAfterPost: true,
      postedIdBase: "0", // ours lands at 1, the rival's own id
    });
    expect(r.exitCode).toBe(0);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual([]);
    expect(r.stderr).not.toContain("withdrawing");
  });

  it("ignores a comment that merely QUOTES the head marker", async () => {
    // The marker is predictable and a PR comment is world-writable, so
    // "contains the marker" is not evidence of an announcement. A collaborator
    // quoting it while discussing this script would otherwise be read as the
    // existing announcement — suppressing a real one — and, carrying a lower
    // id, would win the race reconciliation and make this script delete its own
    // genuine announcement. Only announcement SHAPE counts: opens with the
    // announcement's first line, ends with this head's marker.
    //
    // The quoter here has id 0, BELOW both the rival (1) and ours (1): if it
    // counted, `lowest` would be 0 and the withdrawal would fire.
    const r = await announce(CONVERGED, false, {
      raceAfterPost: true,
      quoter: true,
      postedIdBase: "0", // ours lands at 1
    });
    expect(r.exitCode).toBe(0);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual([]);
    expect(r.stderr).not.toContain("withdrawing");
  });

  it("a CONFLICTING PR is refused BEFORE the idempotence sweep", async () => {
    // Review argued the "already announced for $head" short-circuit returns
    // ahead of the last-moment mergeability read, so a base that advanced
    // after an announcement was posted would leave a stale "safe to merge"
    // standing on an unchanged, now-conflicting head.
    //
    // It cannot: the idempotence sweep is downstream of the CONVERGED gate,
    // and drive-status.ts reports PR_CONFLICTING (exit 9) rather than
    // CONVERGED on any conflicting head — the conflict branch is checked
    // before the convergence one. So the script never reaches the sweep at
    // all. This pins that ordering; without it the refusal would come from
    // somewhere further down, or not at all.
    const r = await announce({ ...CONVERGED, mergeable: "CONFLICTING" }, false);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("PR_CONFLICTING");
    expect(r.stderr).toContain("not CONVERGED");
    // The sweep never ran, which is the ordering claim itself.
    expect(r.stderr).not.toContain("already announced");
  });

  it("ignores a perfectly-shaped announcement from an UNTRUSTED author", async () => {
    // Shape is a body predicate, and both of its strings are public and fixed,
    // so any commenter can reproduce an exact announcement — deliberately, not
    // by accident. `author_association` is computed server-side from repository
    // permissions and cannot be set by comment content, which is the half shape
    // cannot supply.
    //
    // The forger has id 0, BELOW both the rival (1) and ours (1): counted, it
    // would become `lowest` and make this script delete its own genuine
    // announcement. On the pre-post sweep it would instead report "already
    // announced" and suppress a real one.
    const r = await announce(CONVERGED, false, {
      raceAfterPost: true,
      forger: true,
      postedIdBase: "0", // ours lands at 1
    });
    expect(r.exitCode).toBe(0);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual([]);
    expect(r.stderr).not.toContain("withdrawing");
  });
});
