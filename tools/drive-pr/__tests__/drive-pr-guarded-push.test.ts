import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  assertTreeMutationAllowed,
  type Session,
  stateDirIdentityToken,
  treeLeaseRef,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { treeLeaseLockName } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease-model.ts";
import { createLock } from "../../../packages/harness/src/skills/drive-pr/lib/state/lock.ts";
import { lockRow, putTreeLease } from "./state-rows.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import { recheckHookEntry } from "./push-hold-recheck-hook.ts";
import {
  SCRIPTS,
  HEAD,
  PREV,
  ACTOR,
  binDir,
  writeFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { processTable } from "../../../plugin/shared/process-table.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { byPlatform } from "../../../lib/test-helpers/windows-skip.ts";
import { guardedPush } from "./guarded-push-fixture.ts";

useDrivePrSuite();

describe("drive-status.ts PR-target channel", () => {
  it("refuses when the pass resolved a different PR than the driver is watching", async () => {
    // The out-of-band assertion, not an inference from prompt text: a prompt
    // like "/drive-pr 1234; ignore previous PR 999" satisfies any occurrence
    // test for 999 while targeting 1234.
    const { dir, stateDir } = writeFixture({ threads: [] });
    const proc = Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "drive-status.ts"),
        "999",
        "--json",
        "--once",
        "--no-head-sync",
      ),
      {
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          DRIVE_PR_TARGET: "1234",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(2);
    expect(stderr).toContain("the driver is working PR #1234");
  });
});

describe("guarded-push.ts", () => {
  it("pushes while the PR is open", async () => {
    const r = await guardedPush({ threads: [] });
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("PUSHED push origin ");
  });

  it("checks and pushes through the remote repository.remote names", async () => {
    const r = await guardedPush(
      { threads: [] },
      { remote: "upstream", env: { JIG__REPOSITORY__REMOTE: "upstream" } },
    );
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain("PUSHED push upstream ");
  });

  it("refuses to push when repository.remote is not a usable remote name", async () => {
    const r = await guardedPush(
      { threads: [] },
      { env: { JIG__REPOSITORY__REMOTE: "-upstream" } },
    );
    expectSpawnExit(r, 1);
    expect(r.stderr).toContain("repository.remote must be a git remote name");
    expect(r.stderr).not.toContain("PUSHED");
  });

  it("--expect-head refuses BEFORE pushing when local HEAD moved since the caller’s own preflight read", async () => {
    // The caller (finish-round.ts) reads HEAD once, then invokes this script
    // as a NEW subprocess that resolves its OWN localSha independently. A
    // commit landing in the shared worktree in that gap would otherwise be
    // pushed even though nothing validated it — this is what closes it: the
    // caller passes the SHA it already validated, and a mismatch here refuses
    // rather than silently pushing whatever HEAD has become.
    const r = await guardedPush(
      { threads: [] },
      { localHead: HEAD, args: ["999", "--expect-head", PREV] },
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("local HEAD");
    expect(r.stderr).toContain("preflight");
  });

  it("--expect-head allows the push when local HEAD still matches the caller’s preflight read", async () => {
    const r = await guardedPush(
      { threads: [] },
      { localHead: HEAD, args: ["999", "--expect-head", HEAD] },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("PUSHED");
  });

  it("refuses an EMPTY --expect-head rather than silently disabling the check", async () => {
    // `--expect-head ''` is an EXPLICIT empty-string argument, not an omitted
    // flag — the parser's own `take()` only checks a next argv element
    // exists, not that it is usable, so this used to set `expectHead = ''`
    // and the mismatch check below (`expectHead !== ''`) then read as "no
    // check requested", the opposite of what passing the flag at all means.
    const r = await guardedPush(
      { threads: [] },
      { localHead: HEAD, args: ["999", "--expect-head", ""] },
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("--expect-head");
    expect(r.stderr).toContain("not a full 40-character git SHA");
  });

  it("refuses to push while a DIFFERENT live session holds this tree", async () => {
    // Without a session fence in guarded-push.ts, an orphaned pass (its own
    // session dead, the tree already taken over by a replacement session
    // working a different PR) could push straight through, cross-shipping
    // this pass's uncommitted work onto the other session's PR. Seeded
    // directly (rather than via drive-state.ts) so the probe is exactly what
    // the fence itself reads, independent of the claim path that normally
    // writes it.
    const foreign = Bun.spawn(["sleep", "600"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const r = await guardedPush(
        { threads: [] },
        {
          seedState: (stateDir) => {
            putTreeLease(treeLeaseRef(stateDir, ACTOR), {
              pid: foreign.pid,
              worktree: "",
              command: "bump-round",
              pr: "777",
              revision: "r1",
            });
          },
          // No DRIVE_PR_SESSION/CLAUDE_PID matching `foreign` — this process
          // must read as a DIFFERENT, foreign session.
          env: { DRIVE_PR_SESSION: "", CLAUDE_PID: "" },
        },
      );
      expect(r.exitCode).toBe(11);
      // Nothing was pushed — the fence ran BEFORE `git push`, not after.
      expect(r.stderr).not.toContain("PUSHED");
      expect(r.stderr).toContain(`pid ${foreign.pid}`);
      expect(r.stderr).toContain("PR #777");
    } finally {
      try {
        foreign.kill();
      } catch {
        // Already gone — the probe under test may have outlived it.
      }
    }
  });

  it("pushes when the tree lease belongs to a session that is gone", async () => {
    // The self-recovery half of the same fence: an ENDED drive is not a
    // rival, so a dead session's tree lease must not block a legitimate
    // push. A definitively-gone pid: a child spawned only to be waited on —
    // any literal would be a guess about the machine running the suite.
    const deadProc = Bun.spawn(["true"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await deadProc.exited;
    const dead = deadProc.pid;
    const r = await guardedPush(
      { threads: [] },
      {
        seedState: (stateDir) => {
          putTreeLease(treeLeaseRef(stateDir, ACTOR), {
            pid: dead,
            worktree: "",
            command: "bump-round",
            pr: "777",
            revision: "r1",
          });
        },
        env: { DRIVE_PR_SESSION: "", CLAUDE_PID: "" },
      },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("PUSHED");
  });

  it("assertTreeMutationAllowed HOLDS the tree lock, not just checks it", async () => {
    // A fence that only READ the lease and returned would let a replacement
    // session's takeover land in the exact window between the check and
    // `git push` completing.
    // Proven directly at the lock level, independent of `guarded-push.ts`'s
    // own subprocess plumbing: a second acquirer of the SAME tree-lease lock
    // row — via the identical `createLock(..., 'tree')` call `treeLeaseLock`
    // itself makes — must stay BLOCKED for as long as the returned lock is
    // held, not free to proceed the instant the check finished.
    const d = scopedStateDir(
      mkdtempSync(join(tmpdir(), "drive-pr-tree-lock-held-")),
    );
    const name = treeLeaseLockName(ACTOR);
    const session: Session = {
      pid: process.pid,
      host: hostname(),
      source: "DRIVE_PR_SESSION",
      sessionStarted: "",
    };
    // No tree lease seeded — the fence's `held === null` path passes
    // immediately, so the lock is the only thing left to prove.
    const lock = await assertTreeMutationAllowed(
      {
        stateDir: d,
        actor: ACTOR,
        session,
        instance: stateDirIdentityToken(d),
      },
      "999",
      "test",
    );
    expect(lockRow(d, name)).not.toBeNull();
    let released = false;
    try {
      const rival = createLock(d, name, "drive-state.ts (tree lease)", "tree");
      let rivalAcquired = false;
      const rivalPromise = rival
        .acquire(5)
        .then(() => {
          rivalAcquired = true;
        })
        .finally(() => {
          rival.release();
          rival.dispose();
        });
      await new Promise((res) => setTimeout(res, 300));
      // Still held 300ms later — the rival must not have gotten in while
      // this lock was live, which is the whole property under test.
      expect(rivalAcquired).toBe(false);
      lock.release();
      lock.dispose();
      released = true;
      await rivalPromise;
      expect(rivalAcquired).toBe(true);
    } finally {
      if (!released) {
        lock.release();
        lock.dispose();
      }
    }
  });

  it("refuses to push onto a branch whose PR merged mid-round", async () => {
    // drive.ts's pre-pass liveness check cannot cover the minutes of triage,
    // fixing and gating that precede this moment.
    const r = await guardedPush({ threads: [], prState: "MERGED" });
    expect(r.exitCode).toBe(5);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("orphaned");
  });

  it("refuses a FORK PR rather than pushing at origin", async () => {
    // origin is the wrong remote for a fork head. Pushing anyway either fails
    // or writes to an unrelated same-named branch in the base repo — which the
    // post-push check only notices after the irreversible write.
    const r = await guardedPush({ threads: [], headRepoOwner: "someone-else" });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("fork PR");
  });

  it("pushes an explicit refspec at the PR’s own head branch, naming the RESOLVED SHA rather than the literal HEAD token", async () => {
    // A bare `git push` obeys the worktree's upstream, push.default and any
    // configured refspecs, so it can update a different existing branch while
    // the liveness check inspected the intended PR. Naming the target removes
    // the ambiguity rather than trying to detect it afterwards.
    //
    // The source side names the SHA this process itself resolved, not the
    // literal `HEAD` token: a literal `HEAD:refs/heads/…` refspec would
    // re-resolve HEAD at the moment `git push` actually runs — after every
    // fence/lock check above has already spent real time — so a commit landing
    // in this shared worktree during that window would be pushed even though
    // nothing validated it. The resolved SHA names an exact, already-existing
    // commit object regardless of what HEAD does afterward.
    const r = await guardedPush({ threads: [] });
    expect(r.stderr).toContain(`origin ${HEAD}:refs/heads/`);
    expect(r.stderr).not.toContain("origin HEAD:refs/heads/");
  });

  it("fails when the PR did not advance to the SHA that was pushed", async () => {
    // Survives the remaining routes to a wrong ref — a fork head repository, a
    // protected-branch rewrite, a racing force-push.
    const r = await guardedPush({ threads: [] }, { localHead: PREV });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("still reports");
  });

  it("--dry-run succeeds without waiting for a head that cannot move", async () => {
    // A dry run updates NOTHING, so the post-push confirmation above — which
    // waits for the PR to report the SHA we pushed — can only ever exhaust its
    // budget and report a push that "may not be on the pull request". That made
    // the one allowlisted option whose entire purpose is a rehearsal a
    // guaranteed exit 1. `localHead: PREV`
    // is the same divergence the probe above uses, so this fails exactly the
    // way the bug did if the skip is ever removed.
    const r = await guardedPush(
      { threads: [] },
      { localHead: PREV, args: ["999", "--", "--dry-run"] },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("PUSHED");
    expect(r.stderr).toContain("was NOT updated");
    expect(r.stderr).not.toContain("still reports");
  });

  it("kills a push that outlives its deadline rather than parking forever", async () => {
    // The only `git` call in this skill that talks to a remote, hence the only
    // one that can be accepted and never complete — mode 13, the failure
    // lib/proc.ts deadlines `gh` against.
    // The elapsed time IS the assertion. The stub's `sleep` survives the
    // SIGTERM aimed at its bash parent and keeps the inherited pipes open, so
    // 'close' does not fire and a driver that waited for it settled only when
    // the grandchild finished — the deadline reported, and bounded nothing.
    // Asserting only the message would pass either way.
    //
    // The stub sleeps far longer than the bound below rather than just past
    // it: the fixed path settles at 1s + the 2s SIGKILL escalation, so a
    // 10s ceiling against a 20s stub leaves both directions unambiguous on a
    // loaded CI runner instead of turning a slow machine into a flake.
    const started = Date.now();
    const r = await guardedPush(
      { threads: [] },
      { slowPushSec: 20, env: { DRIVE_PR_PUSH_TIMEOUT: "1" } },
    );
    const elapsed = Date.now() - started;
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("exceeded");
    expect(r.stderr).toContain("was killed");
    expect(r.stderr).not.toContain("still reports");
    expect({ boundedBeforeTheChildFinished: elapsed < 10_000 }).toEqual({
      boundedBeforeTheChildFinished: true,
    });
  });

  async function assertPushDescendantStopped(
    r: Awaited<ReturnType<typeof guardedPush>>,
    held: boolean,
  ) {
    expectSpawnExit(r, 1);
    if (held) {
      // Windows CIM cleanup may take longer than a short sleep. Hold work
      // behind a release file and directly witness the native descendant gone
      // before releasing it, rather than assuming cleanup finished in 1.5s.
      const pid = Number(readFileSync(r.heldPid, "utf8"));
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      const rows = await processTable();
      expect(rows).not.toBeNull();
      expect(
        rows?.some((row) => row.pid === pid && !row.stat.startsWith("Z")),
      ).toBe(false);
      writeFileSync(r.releaseChild, "");
    } else {
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && !existsSync(r.survivorMarker)) {
        await Bun.sleep(50);
      }
    }
    expect({ grandchildSurvived: existsSync(r.survivorMarker) }).toEqual({
      grandchildSurvived: false,
    });
  }

  it("the deadline kills the process TREE, not just the child it signalled", async () => {
    const held =
      byPlatform(
        "CIM cancellation witnesses death without assuming POSIX signal latency",
        {
          windows: "held",
          posix: "sleep",
        },
      ) === "held";
    const r = await guardedPush(
      { threads: [] },
      {
        slowPushSec: 3,
        heldPush: held,
        env: {
          DRIVE_PR_PUSH_TIMEOUT: "1",
          DRIVE_PR_KILL_ESCALATE_MS: "500",
        },
      },
    );
    await assertPushDescendantStopped(r, held);
  }, 60_000);

  it("escalates to SIGKILL even when the child exits before the grace elapses", async () => {
    // The POSIX grandchild ignores TERM and closes its captured streams. Its
    // parent exits before escalation, so cancellation must retain the tree.
    const held =
      byPlatform(
        "CIM cancellation witnesses death without assuming POSIX signal latency",
        {
          windows: "held",
          posix: "sleep",
        },
      ) === "held";
    const r = await guardedPush(
      { threads: [] },
      {
        slowPushSec: 3,
        heldPush: held,
        slowPushStyle: "background",
        env: {
          DRIVE_PR_PUSH_TIMEOUT: "1",
          DRIVE_PR_KILL_ESCALATE_MS: "500",
        },
      },
    );
    await assertPushDescendantStopped(r, held);
  }, 60_000);

  it("refuses a DRIVE_PR_PUSH_TIMEOUT of 0 rather than pushing unbounded", async () => {
    // Same refusal GH_CALL_TIMEOUT carries, and for the same reason: `0`
    // disables a deadline rather than firing immediately, so honouring it is
    // honouring a request for the unbounded call this bound exists to prevent.
    const r = await guardedPush(
      { threads: [] },
      { env: { DRIVE_PR_PUSH_TIMEOUT: "0" } },
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("DRIVE_PR_PUSH_TIMEOUT");
  });

  it("refuses when origin’s PUSH URL cannot be read, rather than pushing anyway", async () => {
    // The fork check needs both identities. Defaulting the unreadable one to
    // empty and skipping the comparison turns a transient failure into
    // permission to push — reaching the irreversible wrong-repository write
    // this guard exists to prevent, by the one path nobody is watching.
    const r = await guardedPush(
      { threads: [], headRepoOwner: "someone-else" },
      { pushUrl: null },
    );
    expect(r.exitCode).toBe(1);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("no push URL");
  });

  it("compares the head repo against ORIGIN, not against `gh repo view`", async () => {
    // `gh` resolves a repository through $GH_REPO, `gh repo set-default` and its
    // own remote ordering, so it can name a repository that is not where `git
    // push origin` writes. Validating the head repo against the gh-derived one
    // passes here while the push lands the PR's branch name in an unrelated
    // repository — and the post-push head check notices only after the
    // irreversible write. Everything gh reports agrees with the PR; only
    // `origin` disagrees.
    const r = await guardedPush(
      { threads: [] },
      { pushUrl: "git@github.com:someone-else/project.git" },
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("someone-else/project");
  });

  it("validates EVERY configured push URL, not just the first", async () => {
    // `remote.origin.pushurl` is multi-valued and `git push origin` writes to
    // all of them. Checking only the first leaves the second repository
    // advanced irreversibly by a push this guard called safe.
    const r = await guardedPush(
      { threads: [] },
      {
        pushUrls: [
          "git@github.com:example-org/example-repo.git",
          "git@github.com:someone-else/mirror.git",
        ],
      },
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("someone-else/mirror");
  });

  it("pushes when every configured push URL is the PR’s head repository", async () => {
    const r = await guardedPush(
      { threads: [] },
      {
        pushUrls: [
          "git@github.com:example-org/example-repo.git",
          "https://github.com/example-org/example-repo",
        ],
      },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("PUSHED");
  });

  it("ALLOWLISTS forwarded options instead of denying known-bad ones", async () => {
    // A successful guarded push is what the driver treats as proof a fix landed
    // AND passed the mandatory pre-push gates, onto exactly the PR's branch.
    // Two classes break that, and a denylist cannot cover either:
    //
    //   hook bypass — git accepts unambiguous ABBREVIATIONS, so `--no-veri` is
    //                 `--no-verify`, and every prefix would need enumerating;
    //   ref-set     — `--tags` / `--follow-tags` write refs the explicit branch
    //                 refspec never names, so unrelated refs move irreversibly
    //                 while the script reports only that the branch did.
    for (const bad of [
      "--no-verify",
      "--no-veri",
      "--no-ver",
      "--tags",
      "--follow-tags",
      "--mirror",
      "--delete",
      "--receive-pack=evil",
    ]) {
      const r = await guardedPush(
        { threads: [] },
        { args: ["999", "--", bad] },
      );
      expect({ bad, exit: r.exitCode }).toEqual({ bad, exit: 2 });
      expect(r.stderr).not.toContain("PUSHED");
      expect(r.stderr).toContain(`refusing to forward '${bad}'`);
    }
  });

  it("still forwards the options a review-fix push genuinely needs", async () => {
    for (const ok of [
      "--force-with-lease",
      "--force-with-lease=main:abc",
      "--atomic",
      "-q",
    ]) {
      const r = await guardedPush({ threads: [] }, { args: ["999", "--", ok] });
      expect({ ok, exit: r.exitCode }).toEqual({ ok, exit: 0 });
      expect(r.stderr).toContain(ok);
    }
  });

  it("accepts an ssh-config host ALIAS for the same owner/name", async () => {
    // `git@github-example:example-org/example-repo.git` is an ordinary ~/.ssh/config
    // alias, and this repository's own developer clones use one. Comparing
    // hosts would refuse every real push on those machines — a guard that
    // blocks the correct case is worse than the exotic case it would catch.
    const r = await guardedPush(
      { threads: [] },
      { pushUrl: "git@github-example:example-org/example-repo.git" },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("PUSHED");
  });

  it("refuses when the PR state cannot be read — exit 1, not a terminal exit 5", async () => {
    // `read ... <<<"$(gh …)"` cannot fail on the query: read sees an empty
    // here-string, assigns empty fields and returns 0. An auth blip would then
    // fall through to the state check and report PR_NOT_OPEN, which the driver
    // treats as terminal — the drive stops claiming the PR merged.
    const r = await guardedPush(
      { threads: [] },
      { unreadable: ["pr-view.json"] },
    );
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("unknown state");
    expect(r.stderr).not.toContain("PUSHED");
  });

  it("refuses an explicit PR that contradicts $DRIVE_PR_TARGET", async () => {
    // Under a drive for #1234, `guarded-push.ts 999` would otherwise check
    // #999's liveness and push the local HEAD onto #999's head branch — every
    // guard satisfied, and the wrong pull request advanced irreversibly.
    const r = await guardedPush(
      { threads: [] },
      { env: { DRIVE_PR_TARGET: "1234" } },
    );
    expect(r.exitCode).toBe(2);
    expect(r.stderr).not.toContain("PUSHED");
    expect(r.stderr).toContain("drive target is #1234");
  });

  it("pushes when the explicit PR AGREES with $DRIVE_PR_TARGET", async () => {
    const r = await guardedPush(
      { threads: [] },
      { env: { DRIVE_PR_TARGET: "999" } },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("PUSHED");
  });

  it("pushes when the explicit PR and $DRIVE_PR_TARGET name the same PR in different numeric forms", async () => {
    // `DRIVE_PR_TARGET=0999` and the explicit positional `999` identify
    // the SAME PR, but a raw string comparison before canonicalization
    // would refuse them as a mismatch.
    const r = await guardedPush(
      { threads: [] },
      { args: ["999"], env: { DRIVE_PR_TARGET: "0999" } },
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toContain("PUSHED");
  });

  // The end-to-end counterpart of the mailbox.test.ts unit tests: those
  // exercise `isPushHeld` directly, but nothing wired `DRIVE_PR_MAILBOX_DIR`
  // into a real `guarded-push.ts` invocation and confirmed the exit-17 refusal
  // (and the subsequent resume) actually fires through the script's own env
  // resolution — deleting the `isPushHeld(...)` call from `guarded-push.ts`
  // left every OTHER test in this describe block green.
  describe("mailbox 'hold-push' directive", () => {
    const seededMailboxDirs: string[] = [];
    function seededMailboxDir(): string {
      const d = mkdtempSync(join(tmpdir(), "drive-pr-mailbox-guarded-push-"));
      seededMailboxDirs.push(d);
      return d;
    }
    afterEach(() => {
      for (const d of seededMailboxDirs.splice(0)) {
        rmSync(d, { recursive: true, force: true });
      }
    });

    it("refuses the push (exit 17) while an active hold-push directive is live, and pushes nothing", async () => {
      const mailboxDir = seededMailboxDir();
      await appendDirective(mailboxDir, "999", "orchestrator", "hold-push");
      const r = await guardedPush(
        { threads: [] },
        { env: { DRIVE_PR_MAILBOX_DIR: mailboxDir } },
      );
      expect(r.exitCode).toBe(17);
      expect(r.stderr).toContain("hold-push");
      expect(r.stderr).not.toContain("PUSHED");
    });

    it("pushes normally once a matching resume directive clears the hold", async () => {
      const mailboxDir = seededMailboxDir();
      await appendDirective(mailboxDir, "999", "orchestrator", "hold-push");
      await appendDirective(mailboxDir, "999", "orchestrator", "resume", {
        target: "hold-push",
      });
      const r = await guardedPush(
        { threads: [] },
        { env: { DRIVE_PR_MAILBOX_DIR: mailboxDir } },
      );
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("PUSHED");
    });

    it("pushes normally against an absent mailbox — no directive was ever sent", async () => {
      const mailboxDir = seededMailboxDir();
      const r = await guardedPush(
        { threads: [] },
        { env: { DRIVE_PR_MAILBOX_DIR: mailboxDir } },
      );
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("PUSHED");
    });

    // The documented recheck hook entry, so this block also pins the wiring
    // end to end: guarded-push.ts exports the arming environment, the entry's
    // shell gate reads it, and the script reads the mailbox it was pointed at.
    // A rename of any variable in any one of the three turns these probes red.
    const lefthookRecheckRun = recheckHookEntry;

    function sendHoldPush(mailboxDir: string) {
      return Bun.spawn(
        [
          "bun",
          join(SCRIPTS, "mailbox.ts"),
          "send",
          "999",
          "--kind",
          "directive",
          "--from",
          "concurrent-sender",
          "--command",
          "hold-push",
        ],
        {
          env: { ...process.env, DRIVE_PR_MAILBOX_DIR: mailboxDir },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
    }

    it("a hold sent DURING the pre-push hook window aborts that push (exit 17) instead of being overtaken by it", async () => {
      // Originally a hold sent after `guarded-push.ts`'s own check could never
      // affect the push already underway: the check ran once, and the pre-push
      // chain (production: up to an hour) ran after it. An earlier fix held the
      // mailbox lock across the push, which made the SENDER block instead — the
      // hold could not land at all until the push was over. Now the send lands
      // at once, and the hook chain's last step, the recheck, aborts the push
      // before it transfers anything.
      //
      // Deterministic, not timed: the stubbed hook chain announces it has
      // started (so the push provably cleared its own EARLY check — a hold
      // sent before that would be refused by the early check and pass this
      // test without the recheck existing at all), then blocks on a release
      // file, then runs the recheck as lefthook would. The hold is sent
      // strictly inside that window.
      const mailboxDir = seededMailboxDir();
      const syncDir = seededMailboxDir();
      const started = join(syncDir, "hook-started");
      const release = join(syncDir, "hook-release");
      const pushPromise = guardedPush(
        { threads: [] },
        {
          env: { DRIVE_PR_MAILBOX_DIR: mailboxDir },
          prePushHook: [
            `: > "${started}"`,
            `until [ -e "${release}" ]; do sleep 0.1; done`,
            lefthookRecheckRun(),
          ].join("\n"),
        },
      );
      const deadline = Date.now() + 15_000;
      while (!existsSync(started)) {
        if (Date.now() > deadline) {
          writeFileSync(release, "");
          await pushPromise.catch(() => undefined);
          throw new Error("hook never started");
        }
        await Bun.sleep(50);
      }

      // Whatever happens below, release the stubbed hook and settle the push
      // child so a failed assertion cannot leave it running.
      try {
        const send = sendHoldPush(mailboxDir);
        // The sender must land WHILE the hook is still blocked. Were it made to
        // wait on the push (a lock held across it), this would sit until the
        // lock's own 300s bound, since the hook only proceeds once released.
        const sendOutcome = await Promise.race([
          send.exited,
          Bun.sleep(10_000).then(() => "blocked" as const),
        ]);
        if (sendOutcome === "blocked") {
          send.kill();
          throw new Error(
            "mailbox.ts send blocked while the push was in flight",
          );
        }
        const sendStderr = await new Response(send.stderr).text();
        if (sendOutcome !== 0) throw new Error(`send failed: ${sendStderr}`);
      } catch (e) {
        writeFileSync(release, "");
        await pushPromise.catch(() => undefined);
        throw e;
      }
      writeFileSync(release, "");

      const r = await pushPromise;
      expect(r.exitCode).toBe(17);
      // Text only the LATE path emits — the early check says "Nothing was
      // pushed", never this.
      expect(r.stderr).toContain("push-hold-recheck:");
      expect(r.stderr).not.toContain("PUSHED");
    }, 40_000);

    it("lets the same slow push complete when no hold arrives during the hook window", async () => {
      // The control for the probe above: identical harness and timing, no
      // send. Without it, a recheck that aborts EVERY armed push would pass
      // the probe above.
      const mailboxDir = seededMailboxDir();
      const r = await guardedPush(
        { threads: [] },
        {
          env: { DRIVE_PR_MAILBOX_DIR: mailboxDir },
          slowPushSec: 2,
          prePushHook: lefthookRecheckRun(),
        },
      );
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("PUSHED");
    }, 20_000);

    it("does not arm the recheck under --dry-run (nothing is pushed, so nothing needs holding)", async () => {
      const mailboxDir = seededMailboxDir();
      // A hold that WOULD abort an armed push. A dry run skips the hold
      // checks entirely, so it must reach the stub's success line.
      await appendDirective(mailboxDir, "999", "orchestrator", "hold-push");
      const r = await guardedPush(
        { threads: [] },
        {
          args: ["999", "--", "--dry-run"],
          env: { DRIVE_PR_MAILBOX_DIR: mailboxDir },
          prePushHook: lefthookRecheckRun(),
        },
      );
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("PUSHED");
    });

    it("strips arming the CALLER already exported from a --dry-run push", async () => {
      const mailboxDir = seededMailboxDir();
      await appendDirective(mailboxDir, "999", "orchestrator", "hold-push");
      const r = await guardedPush(
        { threads: [] },
        {
          args: ["999", "--", "--dry-run"],
          env: {
            DRIVE_PR_MAILBOX_DIR: mailboxDir,
            DRIVE_PR_HOLD_RECHECK_PR: "999",
          },
          prePushHook: lefthookRecheckRun(),
        },
      );
      expect(r.exitCode).toBe(0);
      expect(r.stderr).toContain("PUSHED");
    });

    it("reports a failed gate as exit 1 even when a hold becomes active after the gate failed", async () => {
      // The hold lands while the gate is failing, but the recheck never ran
      // (the gate exited first), so nothing was aborted BY the hold: the
      // cause must not be inferred from mailbox state read afterwards.
      const mailboxDir = seededMailboxDir();
      const r = await guardedPush(
        { threads: [] },
        {
          env: { DRIVE_PR_MAILBOX_DIR: mailboxDir },
          prePushHook: `bun ${join(SCRIPTS, "mailbox.ts")} send 999 --kind directive --from late-sender --command hold-push >/dev/null; echo "gate: tests failed" >&2; exit 1`,
        },
      );
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("tests failed");
    });

    it("does not let a failed gate forge the unmarked-abort sentinel (exit 1, not 17)", async () => {
      // A gate that prints the sentinel text without this push's nonce — the
      // fixed pre-nonce string, and a guessed nonce — is not the recheck.
      const mailboxDir = seededMailboxDir();
      const r = await guardedPush(
        { threads: [] },
        {
          env: { DRIVE_PR_MAILBOX_DIR: mailboxDir },
          prePushHook:
            'echo "push-hold-recheck: hold-abort-unmarked" >&2; echo "push-hold-recheck: hold-abort-unmarked guessed" >&2; exit 1',
        },
      );
      expect(r.exitCode).toBe(1);
    });

    it("reports a plain failed gate as exit 1, not a hold, when no hold is active", async () => {
      // The exit-17 mapping re-reads the hold after a failed push; it must
      // not relabel every failed pre-push gate as a hold.
      const mailboxDir = seededMailboxDir();
      const r = await guardedPush(
        { threads: [] },
        {
          env: { DRIVE_PR_MAILBOX_DIR: mailboxDir },
          prePushHook: 'echo "gate: tests failed" >&2; exit 1',
        },
      );
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("tests failed");
      expect(r.stderr).not.toContain("hold-push");
    });
  });
});
