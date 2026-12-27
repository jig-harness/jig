import { realGitForShell } from "./round-plan-fixtures.ts";
import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREV, makeScratchRepo, useDrivePrSuite } from "./drive-pr-harness.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  announce,
  CONVERGED,
  useAnnounceFixture,
} from "./announce-merge-ready-fixture.ts";

useDrivePrSuite();
useAnnounceFixture();

describe("announce-merge-ready.ts", () => {
  it("refuses to announce when the head moved after the status call", async () => {
    // drive-status.ts re-checking internally cannot cover this window: it opens
    // after that call returns and stays open across the comment sweep and body
    // composition. An announcement is the artefact a human is most likely to act
    // on without re-deriving it, so a stale one is the expensive mistake.
    //
    // `headMovesAfter: 4` also lets the final-CI certificate's own PR snapshot
    // answer truthfully, so this pins THIS script's pre-POST guard rather than
    // the certificate, the status helper, or the cleanup.
    const r = await announce(
      { ...CONVERGED, headMovesTo: PREV, headMovesAfter: 4 },
      false,
    );
    expect(r.exitCode).toBe(4);
    expect(r.posted).toBe(false);
  });

  it("refuses when the PR stopped being mergeable before the post", async () => {
    // CONVERGED is a claim about the REVIEW and deliberately survives a base
    // that moved — gating it on the live base tip would mean never converging,
    // because GitHub's baseRefOid lags an active base as a standing condition.
    // But THIS artefact says "safe to merge", and that claim does depend on
    // mergeability, so it is re-read at the last possible moment alongside the
    // head. `mergeableMovesTo` rides the same read counter as `headMovesTo`,
    // and `2` lets drive-status.ts's own reads answer truthfully first — so
    // this pins THIS script's guard, not the one a layer down.
    const r = await announce(
      { ...CONVERGED, mergeableMovesTo: "CONFLICTING", headMovesAfter: 2 },
      false,
    );
    expect(r.exitCode).toBe(4);
    expect(r.posted).toBe(false);
    expect(r.stderr).toContain("SAFE TO MERGE");
  });

  it("refuses as INDETERMINATE (exit 1), not PR_NOT_OPEN (5), on a missing last-moment state", async () => {
    // Exit 5 is the shared PR_NOT_OPEN contract elsewhere in this skill and
    // asserts the PR is POSITIVELY known finished (MERGED/CLOSED). A missing
    // or unrecognized `state` on an otherwise-successful read only proves the
    // read partial, not that the PR is finished — conflating the two would
    // claim a certainty this evidence does not support, and a later poll could
    // easily see `state` populated again. `stateMovesTo` rides the same read
    // counter as `mergeableMovesTo`/`headMovesTo`; `5` also lets the final-CI
    // certificate's PR snapshot answer truthfully — including its own
    // last-moment re-check, one more read than the certificate used to make
    // — so this pins THIS
    // script's own last-moment guard.
    const r = await announce(
      { ...CONVERGED, stateMovesTo: null, headMovesAfter: 5 },
      false,
    );
    expect(r.exitCode).toBe(1);
    expect(r.posted).toBe(false);
    expect(r.deleted).toEqual([]);
    expect(r.stderr).toContain("not a recognized value");
  });

  it("still refuses (exit 5) on a recognized terminal last-moment state", async () => {
    // The other half: splitting the guard must not have swallowed the
    // positively-known case it was ALSO asked to keep distinct from. Same
    // read count as the sibling probe above, for the same reason.
    const r = await announce(
      { ...CONVERGED, stateMovesTo: "MERGED", headMovesAfter: 5 },
      false,
    );
    expect(r.exitCode).toBe(5);
    expect(r.posted).toBe(false);
    expect(r.deleted).toEqual([]);
  });

  it("WITHDRAWS its own announcement when the head moved across the POST", async () => {
    // The pre-post head read narrows the window; it cannot close it. The GET and
    // the POST stay separate operations, so a push landing between them still
    // publishes "Safe to merge" for a head nobody reviewed — and the race
    // reconciliation below does not help, because it only dedupes marker ids:
    // one announcement for an unreviewed head is not a duplicate of anything.
    //
    // `headMovesAfter: 9` (was 7): `ci-hold.ts final-ready` now re-snapshots
    // the PR a second time before returning success — its own last-moment
    // re-check, closing an equivalent race one layer down
    // — so each of this script's
    // two `confirmFinalCi()` calls ahead of this window (`prePostFinalCiRc`,
    // before the POST, and the read this test targets sits behind both of
    // them) now consumes one more read apiece. Net +2, verified empirically
    // against this suite rather than re-derived by hand.
    const r = await announce(
      { ...CONVERGED, headMovesTo: PREV, headMovesAfter: 9 },
      false,
    );
    expect(r.exitCode).toBe(4);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.stderr).toContain("withdrawing this announcement");
  });

  it("WITHDRAWS its own announcement when the worktree became dirty DURING the POST", async () => {
    // The pre-POST tree check narrows this window; it cannot close it. The
    // check and the POST stay separate operations, so an edit landing in the
    // working directory while the POST is in flight still leaves "Safe to
    // merge" standing over a tree that shipped nothing — the exact loss mode
    // the pre-POST guard was added to close, now reached on the far side of
    // the write instead of before it. `dirtyOnPost` writes the scratch edit
    // as a side effect of the stub answering the POST itself, so the tree is
    // verifiably clean through every read before it and dirty from that
    // point on.
    const dirty = makeScratchRepo("scratch-announce-dirty-during-post");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir, dirtyOnPost: true },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.stderr).toContain("uncommitted state");
    expect(r.stderr).toContain("withdrawing this announcement");
  });

  it("re-checks cleanliness at the LAST point before the final success return", async () => {
    // The reconciliation sweep after the post-write confirmation is itself a
    // real round-trip, and the normal (no-race) path returns 0 right after it
    // with no further check — reopening the exact check-then-act window the
    // earlier guards were added to close, one step later. Three sweep calls
    // happen before this one: retract_stale's, the idempotence-decision one,
    // and this reconciliation one — `dirtyAfterSweeps: 2` lets the first two
    // answer over a clean tree and dirties it starting at the third.
    const dirty = makeScratchRepo("scratch-announce-dirty-reconcile-sweep");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      { cwd: dirty.dir, dirtyAfterSweeps: 2 },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.stderr).toContain("uncommitted state");
    expect(r.stderr).toContain("withdrawing this announcement");
  });

  it("WITHDRAWS its own announcement when the claim read-back cannot list comments", async () => {
    const r = await announce(CONVERGED, false, { failSweepsAfter: 2 });
    expect(r).toMatchObject({ exitCode: 1, posted: true, deleted: ["9001"] });
    expect(r.stderr).toContain("could not re-read comments");
  });

  it("re-checks cleanliness after withdrawing a duplicate in the race path too", async () => {
    // Even in the branch where OUR announcement is withdrawn (a rival's
    // stands), exit 0 is still this session's own claim to leave nothing on
    // the floor — and the DELETE that withdraws our duplicate is itself a
    // real round-trip an edit can land in. Unlike the other late guards,
    // there is nothing further of OURS to withdraw here (our comment is
    // already gone), so a dirty tree just turns the exit non-zero.
    const dirty = makeScratchRepo("scratch-announce-dirty-race-delete");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      {
        cwd: dirty.dir,
        raceAfterPost: true,
        postedIdBase: "9000", // ours lands at 9001, above the rival's id 1
        dirtyOnDelete: true,
      },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.stderr).toContain("withdrawing this duplicate");
    expect(r.stderr).toContain("uncommitted state");
  });

  it("re-checks cleanliness after reconciling the rival's standing wording", async () => {
    const dirty = makeScratchRepo("scratch-announce-dirty-rival-wording");
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      {
        cwd: dirty.dir,
        raceAfterPost: true,
        postedIdBase: "9000",
        dirtyAfterSweeps: 4,
      },
    );
    expectSpawnExit(r, 1);
    expect(r.posted).toBe(true);
    expect(r.deleted).toEqual(["9001"]);
    expect(r.stderr).toContain("withdrawing this duplicate");
    expect(r.stderr).toContain("uncommitted state");
  });

  it("the worktree cleanliness check refuses on a TIMEOUT rather than hanging", async () => {
    // `checkWorktreeClean()`'s `git status --porcelain` call carried no
    // deadline: a stalled filesystem or a lock held by another process could
    // hang the announcement indefinitely instead of returning the documented
    // unreadable-tree refusal. This wraps `git` with a stub that hangs ONLY on
    // `status --porcelain` — every other git call (drive-status.ts's own
    // `rev-parse HEAD`, etc.) still reaches the REAL binary, or the probe
    // would time out for the wrong reason before ever reaching the call this
    // targets.
    const dirty = makeScratchRepo("scratch-announce-git-status-hang");
    const realGit = realGitForShell();
    const gitBinDir = mkdtempSync(join(tmpdir(), "drive-pr-git-stub-"));
    const gitStubPath = join(gitBinDir, "git");
    writeFakeProgram(
      gitStubPath,
      [
        "#!/usr/bin/env bash",
        'if [ "${1:-}" = "status" ] && [ "${2:-}" = "--porcelain" ]; then',
        "  sleep 30",
        "  exit 0",
        "fi",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    const started = Date.now();
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      {
        cwd: dirty.dir,
        extraBinDir: gitBinDir,
        env: { GIT_CALL_TIMEOUT: "1" },
      },
    );
    const elapsed = Date.now() - started;
    expect(r.posted).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("cannot read the working tree");
    expect({
      boundedWellBeforeTheStubsSleepFinished: elapsed < 15_000,
    }).toEqual({ boundedWellBeforeTheStubsSleepFinished: true });
  });

  it("the unconcluded-git-op probe itself refuses on a TIMEOUT rather than hanging", async () => {
    // The FIRST call `checkWorktreeClean()` makes (`unconcludedGitOpMarker`)
    // needs its own deadline, distinct from the later `git status --porcelain`
    // call the sibling probe above targets — a synchronous `existsSync()`
    // inside that helper had no deadline at all, and folding the whole check
    // into one bounded subprocess is what closed it. This stub hangs ONLY on
    // `rev-parse --git-dir` — the one call that helper's own script makes — so
    // the probe pins THIS call, not the status one.
    const dirty = makeScratchRepo("scratch-announce-git-rev-parse-hang");
    const realGit = realGitForShell();
    const gitBinDir = mkdtempSync(
      join(tmpdir(), "drive-pr-git-revparse-stub-"),
    );
    const gitStubPath = join(gitBinDir, "git");
    writeFakeProgram(
      gitStubPath,
      [
        "#!/usr/bin/env bash",
        'if [ "${1:-}" = "rev-parse" ] && [ "${2:-}" = "--git-dir" ]; then',
        "  sleep 30",
        "  exit 0",
        "fi",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    const started = Date.now();
    const r = await announce(
      { threads: [], reviewedSha: dirty.head, head: dirty.head },
      false,
      {
        cwd: dirty.dir,
        extraBinDir: gitBinDir,
        env: { GIT_CALL_TIMEOUT: "1" },
      },
    );
    const elapsed = Date.now() - started;
    expect(r.posted).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain("cannot read the working tree");
    expect({
      boundedWellBeforeTheStubsSleepFinished: elapsed < 15_000,
    }).toEqual({ boundedWellBeforeTheStubsSleepFinished: true });
  });
});
