import { describe, expect, it } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  SCRIPTS,
  binDir,
  scratchClean,
  announcePolicyEnv,
  gitCleanEnv,
  makeScratchRepo,
  writeFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  announce,
  CONVERGED,
  OPENER,
  useAnnounceFixture,
} from "./announce-merge-ready-fixture.ts";

useDrivePrSuite();
useAnnounceFixture();

describe("announce-merge-ready.ts", () => {
  it("refuses when the existing-announcement check cannot be read", async () => {
    // `gh api --paginate | grep -q` answers "not announced yet" in two ways it
    // does not actually know: grep exits on its first match and SIGPIPEs the
    // still-paginating gh, which `pipefail` turns into a false condition; and a
    // transient read failure is swallowed into the same false. Both post a
    // SECOND announcement on a PR that already had one — and an announcement is
    // the artefact a human acts on without re-deriving it, so it must fail
    // closed rather than duplicate.
    const r = await announce(CONVERGED, true);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toBe(false);
    // The SPECIFIC refusal, not just any exit 1: every other rejection path in
    // this script (HEAD_LAG, not-CONVERGED, CI not green) also says "refusing
    // to announce", so a loose assertion passes without the guard existing.
    expect(r.stderr).toContain("cannot read PR #999's comments");
  });

  it("bounds the drive-status.ts INVOCATION, not just the calls inside it", async () => {
    // GH_CALL_TIMEOUT bounds one request; it says nothing about the helper
    // process making them. A `drive-status.ts --once` that stalls anywhere its
    // own per-call wrapper does not reach parks THIS script — the one whose job
    // is to post an artefact a human acts on without re-deriving it — for as
    // long as the child's own deadlines allow, which is every remaining call
    // times GH_CALL_TIMEOUT rather than any bound this script advertises.
    //
    // The narrowing is what makes this pin the right guard: the stall is
    // scoped to `check-runs`, an endpoint only drive-status.ts's evidence path
    // asks for, so this script's own liveness read and comment sweep answer
    // normally and the probe cannot pass by refusing earlier for an unrelated
    // reason.
    //
    // The elapsed time IS the assertion. GH_CALL_TIMEOUT is pinned well above
    // the helper bound so that removing `timeoutSec` below does not hang the
    // suite — it fails on the clock, visibly, in ~30s instead.
    const started = Date.now();
    const r = await announce(CONVERGED, false, {
      env: {
        DRIVE_PR_HELPER_TIMEOUT: "1",
        GH_CALL_TIMEOUT: "30",
        DRIVE_PR_STUB_HANG: "30",
        DRIVE_PR_STUB_HANG_ON: "check-runs",
      },
    });
    const elapsed = Date.now() - started;
    expect(r.exitCode).toBe(1);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("could not read drive status");
    expect({ boundedBeforeTheChildFinished: elapsed < 15_000 }).toEqual({
      boundedBeforeTheChildFinished: true,
    });
  });

  it("announces once on a converged, green head", async () => {
    // The other half of the guard: failing closed must not mean never posting.
    const r = await announce(CONVERGED, false);
    expect(r).toMatchObject({ exitCode: 0, posted: true, deleted: [] });
  });

  it("refuses a green aggregate without PR-global final verification", async () => {
    const { dir, stateDir } = writeFixture(CONVERGED, scratchClean.dir);
    const proc = Bun.spawn(
      scriptArgv(join(SCRIPTS, "announce-merge-ready.ts"), "999"),
      {
        cwd: scratchClean.dir,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_MERGE_MARKER_FIXTURE: `<!-- drive-pr-merge-ready: ${CONVERGED.head} -->`,
          DRIVE_PR_ANNOUNCE_OPENER_FIXTURE: OPENER,
          ...announcePolicyEnv(scratchClean.dir),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(1);
    expect(existsSync(join(dir, "posted.jsonl"))).toBe(false);
    expect(stderr).toContain("not the globally green-verified SHA");
  });

  it("refuses to announce while 'ci:hold' is present", async () => {
    const r = await announce({ ...CONVERGED, ciHeld: true }, false);
    expect(r.exitCode).toBe(4);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("'ci:hold' is still present");
  });

  // The re-confirming proof reports any stale evidence as exit 1, as it always has.
  for (const [proof, reads, exit] of [
    ["first", 1, 4],
    ["re-confirming", 5, 1],
  ] as const)
    it(`withdraws a same-head announcement when the ${proof} final proof's check-runs listing is cut short`, async () => {
      const r = await announce(
        { ...CONVERGED, checkRunsHangAfter: reads },
        false,
        {
          staleAnnouncementFor: CONVERGED.head,
          env: { GH_CALL_TIMEOUT: "1" },
        },
      );
      expect(r.stderr).toContain("check-runs listing");
      expectSpawnExit({ ...r, stdout: "" }, exit);
      expect(r.posted).toBe(false);
      expect(r.deleted).toContain("7");
    }, 60_000);

  it("withdraws a same-head announcement while 'ci:hold' is present", async () => {
    const r = await announce({ ...CONVERGED, ciHeld: true }, false, {
      staleAnnouncementFor: CONVERGED.head,
    });
    expect(r.exitCode).toBe(4);
    expect(r.posted).toBe(false);
    expect(r.deleted).toContain("7");
    expect(r.stderr).toContain("'ci:hold' is still present");
  });

  it("withdraws a readable same-head announcement before refusing over a malformed one while 'ci:hold' is present", async () => {
    const r = await announce({ ...CONVERGED, ciHeld: true }, false, {
      staleAnnouncementFor: CONVERGED.head,
      malformed: true,
    });
    expect(r).toMatchObject({ exitCode: 1, posted: false });
    expect(r.deleted).toContain("7");
    expect(r.deleted).not.toContain("8");
    expect(r.stderr).toContain("naming no head");
  });

  it("withdraws its own post and refuses when a malformed announcement appears during the POST", async () => {
    const r = await announce(CONVERGED, false, {
      raceAfterPost: true,
      malformed: true,
      postedIdBase: "100",
    });
    expect(r).toMatchObject({ exitCode: 1, posted: true, deleted: ["101"] });
    expect(r.stderr).toContain("naming no head");
  });

  it("withdraws its own post and refuses when a malformed announcement is listed only by the read-back", async () => {
    const r = await announce(CONVERGED, false, {
      raceAfterPost: true,
      postedIdBase: "100",
      env: { DRIVE_PR_MALFORMED_LATE: "1" },
    });
    expect(r).toMatchObject({ exitCode: 1, posted: true });
    expect(r.deleted).toContain("101");
    expect(r.stderr).toContain("read-back");
  });

  it("refuses to announce a converged PR that is still a draft", async () => {
    // CONVERGED is a claim about the posting reviewer,
    // which reviews drafts — it says nothing about CodeRabbit, which refuses
    // one outright. Announcing "safe to merge" about a PR CodeRabbit has
    // never seen, and by repo policy never will until a human or a drive
    // marks it Ready, is exactly the false terminal drive.ts itself now
    // refuses to report as exit 0.
    //
    // This is now `checkLiveState()`'s own draft message, not a bespoke
    // up-front one: the up-front check
    // used to trust `status.draft`, captured before real elapsed time (the
    // comment sweep, worktree checks) that a human could mark the PR Ready
    // during — folded into `checkLiveState()`'s fresh read instead, which
    // already ran next either way.
    const r = await announce({ ...CONVERGED, isDraft: true }, false);
    expect(r.exitCode).toBe(4);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("is a draft again as of this re-read");
  });

  it("withdraws an existing announcement when the PR is ALREADY draft at the up-front gate, not just when it turns draft mid-run", async () => {
    // The up-front `status.draft === true` check used to fire through `fail()`
    // before `existingIds` was even computed, so a PR that is ALREADY a draft
    // when this run starts — with a "Safe to merge" comment already standing
    // for its current head — refused correctly but skipped every withdrawal
    // guard below it entirely, leaving the stale comment visible. The first fix
    // still trusted the STALE `status.draft` rather than a fresh read, so it
    // was folded into `checkLiveState()` entirely — its own draft-confirmed
    // branch already withdraws `existingIds` via `withdrawIfConfirmedStale`.
    const r = await announce({ ...CONVERGED, isDraft: true }, false, {
      staleAnnouncementFor: CONVERGED.head,
    });
    expect(r.exitCode).toBe(4);
    expect(r.posted).toBe(false);
    expect(r.deleted).toEqual(["7"]);
    expect(r.stderr).toContain("withdrawing now-stale announcement");
    expect(r.stderr).toContain("is a draft again as of this re-read");
  });

  it("does not withdraw a stale announcement written by a read-only author", async () => {
    const r = await announce({ ...CONVERGED, isDraft: true }, false, {
      staleAnnouncementFor: CONVERGED.head,
      readOnlyAnnouncer: true,
    });
    expect(r.deleted).toEqual([]);
    expect(r.stderr).not.toContain("withdrawing now-stale announcement");
  });

  it("refuses to announce (or leave a standing announcement) when the PR turns draft during the sweep", async () => {
    // The up-front gate only catches a draft PR AT THAT MOMENT. checkLiveState()
    // is what the comment sweep and both idempotence-path checks call
    // afterward, and none of them previously re-read isDraft — so an owner
    // converting the PR back to draft in the window while the sweep runs
    // could still get a "Safe to merge" posted (or left standing) overriding
    // the very signal that made it stop being true. draftAfterLiveStateReads:
    // 1 lets checkLiveState()'s FIRST call (liveRc, right after the opening
    // CONVERGED gate) still see the fixture's own non-draft answer, and flips
    // to draft for every call after that.
    const r = await announce(CONVERGED, false, {
      draftAfterLiveStateReads: 1,
    });
    expect(r.exitCode).toBe(4);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("is a draft again as of this re-read");
  });

  it("refuses to announce when checkLiveState()'s isDraft read is malformed, not merely `!== true`", async () => {
    // isDraft is decision evidence from an external response — the same
    // discipline evaluate() and mark-ready.ts already apply to it. An
    // absent, null, or otherwise non-boolean value must not read as "not a
    // draft"; that is the fail-open direction that would announce over a PR
    // whose current draftness this read could not actually confirm.
    const r = await announce(CONVERGED, false, {
      malformedIsDraftOnLiveStateReads: true,
    });
    expect(r.exitCode).toBe(1);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("not a boolean");
  });

  it("withdraws an EXISTING announcement when the PR is confirmed draft again, not just the CONFLICTING case", async () => {
    // `liveConfirmedDraft` mirrors `liveConfirmedConflicting`: a draft
    // confirmed by the very first `checkLiveState()` call — the one this
    // function's top-level `liveRc` check reads before ever reaching the
    // comment sweep or the idempotence branch. Without it, this exact case —
    // an announcement already exists for this head, and the PR has since
    // gone back to draft — refused correctly but left the stale "Safe to
    // merge" comment standing, because the withdrawal condition checked only
    // `liveConfirmedConflicting`. `draftAfterLiveStateReads: 0` makes every
    // `checkLiveState()` call see draft, including the first.
    const r = await announce(CONVERGED, false, {
      staleAnnouncementFor: CONVERGED.head,
      draftAfterLiveStateReads: 0,
    });
    expect(r.posted).toBe(false);
    expect(r.exitCode).toBe(4);
    expect(r.deleted).toEqual(["7"]);
    expect(r.stderr).toContain("withdrawing now-stale announcement");
    expect(r.stderr).toContain("the PR is a draft again");
  });

  it('re-checks draftness (not just readLiveness\'s state+head) before reporting "already announced"', async () => {
    // The idempotence path used to re-confirm with `readLiveness`, which
    // answers state and head only — so a PR that went back to draft during
    // the comment sweep still passed this check and reported "already
    // announced ... nothing to do", leaving the stale announcement standing
    // and reporting success. The fix reuses `checkLiveState()` here, the same
    // function that already carries the withdrawal logic used at the top of
    // this function. `draftAfterLiveStateReads: 1` lets the top-level `liveRc`
    // call (the first) see the fixture's own non-draft answer — reaching the
    // idempotence branch at all — and flips to draft for the branch's own
    // confirmation call.
    const r = await announce(CONVERGED, false, {
      staleAnnouncementFor: CONVERGED.head,
      draftAfterLiveStateReads: 1,
    });
    expect(r.posted).toBe(false);
    expect(r.exitCode).toBe(4);
    expect(r.deleted).toEqual(["7"]);
    expect(r.stderr).toContain("withdrawing now-stale announcement");
    expect(r.stderr).toContain("the PR is a draft again");
    expect(r.stderr).not.toContain("already announced for");
  });

  it("re-checks draftness one last time after the post-write reconciliation sweep, before the final success return", async () => {
    // `afterRc` (right after the POST) already re-reads isDraft, but the
    // duplicate-reconciliation sweep that follows it is itself a real
    // round-trip an owner's Ready→draft conversion can land in — and until
    // this fix, nothing after `afterRc` asked the question again before the
    // LAST possible success return. `draftAfterLiveStateReads: 3` lets the
    // first three `checkLiveState()` calls (top-level liveRc, pre-POST, and
    // post-write afterRc) all see the fixture's own non-draft answer — so the
    // POST genuinely happens and afterRc genuinely passes — and flips to
    // draft only for the fourth call, the new final recheck.
    const r = await announce(CONVERGED, false, {
      draftAfterLiveStateReads: 3,
    });
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.exitCode).toBe(4);
    expect(r.stderr).toContain("is a draft again as of this re-read");
    expect(r.stderr).toContain("withdrawing this announcement");
  });

  it("re-checks draftness before the dry-run success return too, not just the tree", async () => {
    // The dry-run branch only re-checked cleanliness before its success
    // return; `--dry-run` reporting "would announce" over a PR that went back
    // to draft since the up-front check is the same stale-eligibility mistake
    // as posting for real would be. `draftAfterLiveStateReads: 1` lets the
    // top-level `liveRc` call (the first) see the fixture's own non-draft
    // answer — reaching the dry-run branch at all — and flips to draft for
    // the dry-run branch's own recheck, its second call.
    const r = await announce(CONVERGED, false, {
      draftAfterLiveStateReads: 1,
      dryRun: true,
    });
    expect(r.posted).toBe(false);
    expect(r.exitCode).toBe(4);
    expect(r.stderr).toContain("is a draft again as of this re-read");
  });

  it("withdraws the RIVAL announcement too, not just refuses, when the race path confirms draft", async () => {
    // The race-duplicate branch (our own comment withdrawn, a rival's stands)
    // already re-checked cleanliness one last time before its success return.
    // An earlier version added the same recheck for draftness, but only to
    // REFUSE: a confirmed draft must not retain a STANDING announcement,
    // whoever posted it, so this now withdraws the rival's surviving comment
    // too — `withdrawIfConfirmedStale` runs against `[lowest]`, not the
    // pre-POST `existingIds` (which named nothing here; the rival's comment did
    // not exist yet when that sweep ran).
    // `draftAfterLiveStateReads: 3` lets the first three `checkLiveState()`
    // calls (top-level, pre-POST, post-write afterRc) see the fixture's own
    // non-draft answer — so the POST and the duplicate reconciliation genuinely
    // happen — and flips to draft for the fourth call, the race-path recheck.
    const dirty = makeScratchRepo("scratch-announce-draft-race-reconcile");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      {
        cwd: dirty.dir,
        raceAfterPost: true,
        postedIdBase: "9000",
        draftAfterLiveStateReads: 3,
      },
    );
    expect(r.posted).toBe(true);
    // Our own duplicate (9001), then the rival's (1) once draft is confirmed.
    expect(r.deleted).toEqual(["9001", "1"]);
    expect(r.exitCode).toBe(4);
    expect(r.stderr).toContain("withdrawing this duplicate");
    expect(r.stderr).toContain("is a draft again as of this re-read");
    expect(r.stderr).toContain("withdrawing now-stale announcement");
  });

  it("refuses to announce over a dirty worktree, converged and green as it is", async () => {
    // CONVERGED and the CI verdict are claims about the remote; neither sees
    // an edit no round shipped. This comment is the artefact a human merges
    // on without re-deriving it, and a merge is exactly when an unshipped
    // local edit dies silently — so the announcement is gated on the same
    // clean-tree check the per-thread resolvers already enforce.
    const dirty = makeScratchRepo("scratch-announce-dirty");
    writeFileSync(
      join(dirty.dir, "leftover.txt"),
      "an edit no round shipped\n",
    );
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir },
    );
    expect(r.exitCode).toBe(1);
    expect(r.posted).toBe(false);
    // The SPECIFIC refusal: every other rejection path here also says
    // "refusing" — a loose assertion passes without the guard existing.
    expect(r.stderr).toContain("uncommitted state");
    expect(r.stderr).toContain("leftover.txt");
  });

  it('re-checks cleanliness at the LAST point before "already announced", not only up front', async () => {
    // The up-front pass above sees a clean tree — but this script still does
    // real work after it (the comment sweep, the idempotence-path liveness
    // re-read) before reaching the "already announced" success return, and any
    // of that is a window a scratch edit can land in. `dirtyAfterReads: 3`
    // lets the up-front pass and drive-status.ts's own two reads answer over a
    // clean tree, then dirties it starting at this script's OWN first re-read
    // (its idempotence-path check_live_state) — strictly after the up-front
    // pass already ran, strictly before the idempotent return this probe
    // targets.
    const dirty = makeScratchRepo("scratch-announce-dirty-midrun-idempotent");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir, staleAnnouncementFor: dirty.head, dirtyAfterReads: 3 },
    );
    expect(r.posted).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).not.toContain("already announced for");
    expect(r.stderr).toContain("uncommitted state");
    expect(r.stderr).toContain("leftover-midrun.txt");
  });

  it("re-checks cleanliness at the LAST point before POSTing, not only up front", async () => {
    // Same window on the path that actually writes a comment: body
    // construction and the dry-run branch sit between the up-front pass and
    // the POST, and this is the narrowest point left to close it before a real
    // comment gets written. No existing announcement here, so this exercises
    // the pre-POST guard rather than the idempotent-return one above.
    const dirty = makeScratchRepo("scratch-announce-dirty-midrun-prepost");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir, dirtyAfterReads: 3 },
    );
    expect(r.posted).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("uncommitted state");
    expect(r.stderr).toContain("leftover-midrun.txt");
  });

  it("re-checks cleanliness at the LAST point before --dry-run's own success return", async () => {
    // `--dry-run` never posts, but it is still a success return, and body
    // construction sits between the up-front pass and it — the same window
    // the pre-POST and idempotent-return guards close on the paths that DO
    // write something.
    const dirty = makeScratchRepo("scratch-announce-dirty-dryrun");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir, dirtyAfterReads: 3, dryRun: true },
    );
    expect(r.posted).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("uncommitted state");
    expect(r.stderr).toContain("leftover-midrun.txt");
  });
});
