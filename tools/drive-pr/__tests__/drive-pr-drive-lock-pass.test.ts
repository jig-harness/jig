/**
 * drive-pr suite: drive.ts single-instance lock around a running pass — the
 * clone-wide PR lock, takeover mid-pass and mid-quota-sleep, and signals.
 * Shared fixtures live in drive-pr-harness.ts and drive-loop-harness.ts.
 */

import { describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, delimiter } from "node:path";
import {
  MAILBOX_STOPPED_EXIT,
  QUOTA_PARKED_EXIT,
} from "../../../packages/harness/src/skills/drive-pr/drive.ts";
import { DRIVER_LOG_MAX_BYTES } from "../../../packages/harness/src/skills/drive-pr/lib/driver-log.ts";
import { claudeAdapter } from "../../../packages/harness/src/skills/drive-pr/lib/quota/claude.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";

import {
  SCRIPTS,
  binDir,
  gitCleanEnv,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import {
  type LockSlot,
  PASS_LOUD,
  lockDirs,
  lockHeld,
  plantClaim,
  pollUntil,
  awaitFixtureMarker,
  awaitFixturePid,
  simulateTakeover,
} from "./drive-loop-harness.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { byPlatform } from "../../../lib/test-helpers/windows-skip.ts";
import {
  captureProcessTree,
  identityTargetsGone,
  signalIdentityTargets,
} from "../../../plugin/shared/process-tree.ts";
import { parseDiagText } from "../../../packages/harness/src/skills/drive-pr/lib/claim.ts";
import { lockRow, readState } from "./state-rows.ts";
import { useTrackedTree } from "./drive-pr-pickup-fixtures.ts";
useDrivePrSuite(); // Measured: slowest case ~2.5 s idle; a starved shared runner passes 30 s; 120 s end-to-end budget.
setDefaultTimeout(120_000);
const tree = useTrackedTree("drive-lock-pass");

describe("drive.ts loop control", () => {
  describe("single-instance lock", () => {
    // Each failure mode is modelled by planting the exact lock row the
    // racing driver would have left behind.

    it("refuses when a LIVE driver holds the clone-wide PR lock from another worktree", async () => {
      // Separate worktrees never cross-ship edits, but they race pushes to one
      // head branch and share the clone-wide durable state.
      const { dir, stateDir, pr, worktree } = tree.fixture({ threads: [] });
      plantClaim(pr, {
        pid: process.pid,
        host: hostname(),
        nonce: "prlock001",
      });

      const { stderr, exitCode } = await tree.run(
        dir,
        stateDir,
        ["--no-head-sync", "--", ...PASS_LOUD],
        {
          env: {
            // Nobody holds the worktree lock, so it is taken and only the PR
            // lock can refuse this. (The handoff dir is deliberately a
            // different one, but that is no longer what frees the worktree
            // lock: it is keyed by the TREE and lives in the state dir.)
            DRIVE_PR_HANDOFF_DIR: join(dir, "other-worktree-handoff"),
          },
        },
      );
      expect(exitCode).toBe(11);
      expect(stderr).toContain("PR #999");
      expect(stderr).not.toContain("RAN_THE_PASS");
      // And the first lock it DID take is released on the way out, rather
      // than left behind to be recovered as stale by the next start. Asserted
      // through `lockDirs`, which names the lock as drive.ts does: a
      // hand-written name could name a lock no driver takes, and the check
      // would pass whatever happened.
      expect(lockHeld(worktree)).toBe(false);
    });

    /** Wait for the pass to announce that its child has been spawned. */
    async function awaitPassStart(dir: string): Promise<void> {
      expect(await awaitFixtureMarker(join(dir, "pass-started"))).toBe(true);
    }

    async function capturePassTree(dir: string) {
      const pid = await awaitFixturePid(join(dir, "pass-started"));
      expect(pid).not.toBeNull();
      const captured = await captureProcessTree(pid ?? 0);
      // A leader alone cannot witness whether takeover stops its whole tree.
      expect(captured?.length ?? 0).toBeGreaterThan(1);
      return captured ?? [];
    }

    it("stops the RUNNING pass when the lock is recovered mid-pass", async () => {
      // The loop reads `compromised` only at a round boundary, and a pass
      // already running does not pause at one — so a takeover detected mid-pass
      // let it go on editing, committing and pushing under a claim another
      // driver held.
      const { dir, stateDir, worktree } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const proc = tree.spawn(
        dir,
        stateDir,
        ["--no-head-sync", "--max-rounds", "1", "--", ...portablePassTree(dir)],
        {
          DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "100",
        },
      );
      const captured = await capturePassTree(dir);
      // A successor recovering this lock is indistinguishable, from here, from
      // the generation simply no longer being ours — which is exactly what the
      // heartbeat checks.
      simulateTakeover(worktree, "successor01");
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expectSpawnExit({ stdout: null, stderr, exitCode }, 11);
      expect(stderr).toContain("stopping the active pass");
      expect(stderr).toContain("recovered by another driver");
      expect(await identityTargetsGone(captured)).toBe(true);
    }, 60000);

    it("stops rotating the driver log once another driver recovers the lock", async () => {
      // Rotation is the current owner's alone: a driver whose lock was
      // recovered keeps writing its shutdown lines, and renaming the file
      // then would race the successor's own rotation and lose history.
      const { dir, stateDir, worktree } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const logPath = join(stateDir, "drive-pr-999.log");
      const proc = tree.spawn(
        dir,
        stateDir,
        ["--no-head-sync", "--max-rounds", "1", "--", ...portablePassTree(dir)],
        {
          DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "100",
        },
      );
      const captured = await capturePassTree(dir);
      // Full, so the next line the old driver writes would rotate the file.
      // Filled BEFORE the takeover is published: once it is, the driver's
      // heartbeat may notice and write its shutdown lines at any moment, and
      // a truncation after them would erase what this test asserts on. The
      // driver writes nothing while its pass runs, so it cannot rotate first.
      truncateSync(logPath, DRIVER_LOG_MAX_BYTES);
      simulateTakeover(worktree, "successor01");
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expectSpawnExit({ stdout: null, stderr, exitCode }, 11);
      expect(stderr).toContain("recovered by another driver");
      expect(existsSync(`${logPath}.1`)).toBe(false);
      expect(statSync(logPath).size).toBeGreaterThan(DRIVER_LOG_MAX_BYTES);
      expect(await identityTargetsGone(captured)).toBe(true);
    }, 60000);

    it("does not attribute a PRE-EXISTING session's wall to the pass it spawned", async () => {
      // The WIRING, not the adapter: that `drive.ts` actually takes a
      // snapshot and threads it into `detectQuotaBlock`, which no adapter
      // unit test can observe. A transcript that already exists when the
      // drive starts — a human's chat in this same worktree, the normal
      // condition while a drive runs — must not park or sleep a pass that
      // failed for its own reasons.
      //
      // What this test does NOT bind is the ORDERING (snapshot before
      // spawn): the fixture exists both before and after, so a snapshot
      // taken after `run()` returned would contain it too and this test
      // would still pass. The ordering is bound by the test below,
      // whose pass CREATES its transcript mid-pass and asserts the drive
      // sleeps on it — which only holds if the snapshot was taken before
      // that file existed.
      const { dir, stateDir } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      // Same reasoning as the test below: the spawned child's own
      // `process.cwd()` is what `belongsToWorktree` compares against, and it
      // does no symlink resolution of its own.
      // Match the spawned process’s cwd, including platforms where /tmp is a symlink.
      const cwdDir = realpathSync(tree.dir);
      const claudeProjectsDir = join(dir, "claude-projects");
      const projDir = join(claudeProjectsDir, "proj");
      mkdirSync(projDir, { recursive: true });

      // The fixture must satisfy EVERY other clause, so the snapshot is the
      // sole decider — a record tripping the `since` floor or the cwd check
      // would pass this test whether or not the snapshot exists at all.
      // `since` is the instant of the spawn, which is necessarily LATER than
      // this write, so the record is dated slightly into the future: still
      // well inside the adapter's `MAX_CLOCK_SKEW_MS` (5 min) upper bound,
      // but above the floor the drive will apply.
      const wallAt = new Date(Date.now() + 30_000);
      const preexisting = join(projDir, "human-chat.jsonl");
      writeFileSync(
        preexisting,
        `${JSON.stringify({
          type: "assistant",
          cwd: cwdDir,
          timestamp: wallAt.toISOString(),
          error: "rate_limit",
          isApiErrorMessage: true,
          apiErrorStatus: 429,
          sessionId: "a-human-chat-session",
          message: {
            content: [
              {
                type: "text",
                text: "You've hit your session limit \u00b7 resets 11:59pm (UTC)",
              },
            ],
          },
        })}\n`,
      );

      // CONTROL, in-process: prove the fixture is genuinely detectable, so
      // the e2e assertion below cannot pass vacuously because the record was
      // malformed, mis-timed or in the wrong worktree.
      const savedProjects = process.env.DRIVE_PR_CLAUDE_PROJECTS_DIR;
      // The harness scrubs the real account's identity from every spawned
      // child; this in-process control reads `process.env` directly, so it
      // must scrub it here too. The fixture is a subscription session-limit
      // notice, and a provider identity would read its 429 as the provider's
      // own refusal class instead.
      const savedProvider = process.env.JIG_PROVIDER_IDENTITY;
      process.env.DRIVE_PR_CLAUDE_PROJECTS_DIR = claudeProjectsDir;
      delete process.env.JIG_PROVIDER_IDENTITY;
      try {
        const seen = claudeAdapter.detect({
          cwd: cwdDir,
          since: Temporal.Now.instant().subtract({ minutes: 1 }),
          now: Temporal.Now.instant(),
        });
        expect(seen?.window).toBe("short");
        // ...and that the ONLY thing that changes the answer is the snapshot.
        expect(
          claudeAdapter.detect({
            cwd: cwdDir,
            since: Temporal.Now.instant().subtract({ minutes: 1 }),
            now: Temporal.Now.instant(),
            preexistingSessions: new Set([preexisting]),
          }),
        ).toBeNull();
      } finally {
        if (savedProjects === undefined)
          delete process.env.DRIVE_PR_CLAUDE_PROJECTS_DIR;
        else process.env.DRIVE_PR_CLAUDE_PROJECTS_DIR = savedProjects;
        if (savedProvider === undefined)
          delete process.env.JIG_PROVIDER_IDENTITY;
        else process.env.JIG_PROVIDER_IDENTITY = savedProvider;
      }

      // A pass that fails without writing any transcript of its own. The only
      // wall on disk is the pre-existing one.
      const proc = tree.spawn(
        dir,
        stateDir,
        [
          "--no-head-sync",
          "--max-rounds",
          "2",
          "--",
          "bun",
          "-e",
          "process.exit(1)",
          "--pr-999",
        ],
        {
          DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "100",
          DRIVE_PR_CLAUDE_PROJECTS_DIR: claudeProjectsDir,
        },
        "ignore",
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      // Reported as what it is — an ordinary failed pass — rather than as
      // somebody else's quota wall.
      expect(stderr).toContain("pass failed on round 1");
      expect(stderr).not.toContain("hit a quota wall");
      expect(stderr).not.toContain("SLEEPING");
      expect(exitCode).not.toBe(QUOTA_PARKED_EXIT);
    });

    it("spawns the AMENDED argv and matches the wall on the id it injected", async () => {
      // Binds the two halves to each other. `prepareSpawn` minting an id and
      // `detect` filtering on one are unit-tested separately, but nothing
      // asserted drive.ts injects the SAME id it then filters on — and the
      // failure is silent and total: drop the amendment and Claude Code
      // picks its own session id, every record fails the correlation clause,
      // and Claude quota detection returns null forever while the suite
      // stays green.
      //
      // The pass command is a stub literally named `claude`, invoked by
      // absolute path — `isClaudeCli` compares the BASENAME, so this is
      // claimed exactly as the real CLI would be, with no PATH shimming to
      // leak into other tests. It writes its wall under whichever session id
      // it was GIVEN, or mints its own when it was given none, which is what
      // the real CLI does.
      const { dir, stateDir } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const claudeProjectsDir = join(dir, "claude-projects");
      mkdirSync(join(claudeProjectsDir, "proj"), { recursive: true });

      const stubPath = join(dir, "claude");
      writeFakeProgram(
        stubPath,
        [
          "#!/usr/bin/env bun",
          "import { writeFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          "import { randomUUID } from 'node:crypto';",
          "const argv = process.argv.slice(2);",
          "const i = argv.indexOf('--session-id');",
          // No `--session-id` reaching the stub is exactly the mutation case:
          // the real CLI would mint its own, so the stub does too.
          "const sid = i >= 0 && i + 1 < argv.length ? argv[i + 1] : randomUUID();",
          "const record = {",
          "  type: 'assistant',",
          "  cwd: process.cwd(),",
          "  timestamp: new Date().toISOString(),",
          "  error: 'rate_limit',",
          "  isApiErrorMessage: true,",
          "  apiErrorStatus: 429,",
          "  sessionId: sid,",
          // Deliberately NOT the session-limit wording: an unrecognised
          // phrase classifies `unknown`, which the driver treats like weekly
          // and PARKS on. That keeps this test deterministic and instant —
          // no sleeping, no clock arithmetic.
          "  message: { content: [{ type: 'text', text: 'Usage limit reached (test fixture wording).' }] },",
          "};",
          "writeFileSync(",
          "  join(process.env.DRIVE_PR_TEST_PROJ_DIR, `${sid}.jsonl`),",
          "  `${JSON.stringify(record)}\n`,",
          ");",
          "process.exit(1);",
        ].join("\n"),
      );

      const proc = tree.spawn(
        dir,
        stateDir,
        ["--no-head-sync", "--max-rounds", "2", "--", stubPath, "--pr-999"],
        {
          DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "100",
          DRIVE_PR_CLAUDE_PROJECTS_DIR: claudeProjectsDir,
          DRIVE_PR_TEST_PROJ_DIR: join(claudeProjectsDir, "proj"),
        },
        "ignore",
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      // The driver announces the rewrite it performed...
      expect(stderr).toContain("pass argv amended for quota attribution");
      // ...and then recognises the wall that rewrite made attributable.
      expect(stderr).toContain("hit a quota wall");
      expect(exitCode).toBe(QUOTA_PARKED_EXIT);
    });

    /** Interrupt the waiting drive once its quota park has been recorded. */
    async function attemptQuotaWallSleepInterrupt(
      interrupt: "takeover" | "mailbox-stop" = "takeover",
    ): Promise<{
      passRan: boolean;
      takeoverFired: boolean;
      stopFired: boolean;
      exitCode: number;
      allStderr: string;
      stateDir: string;
    }> {
      // The heartbeat's takeover signal (`compromised`) had nothing to
      // interrupt during a quota-wall sleep: `stopActivePass` is a no-op
      // with no active pass, and nothing else watched `compromised` until
      // the loop's NEXT round-boundary check — up to `maxSleepMs()` (six
      // hours by default) later, all the while still refreshing the
      // compromised lock's claim. A pass command writes a recognisable
      // Claude rate-limit transcript record and exits non-zero, driving the
      // loop into its sleep-and-resume branch; a takeover fired once that
      // sleep has visibly started must end the drive almost immediately
      // instead of after the full wait.
      const { dir, stateDir, worktree } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const mailboxDir = join(dir, "mailbox");
      // The spawn below stands in `tree.dir`, whose worktree lock
      // (`tree.lock`) is what `lockDirs`/`simulateTakeover` address.
      const { proc, passDonePath } = spawnQuotaPass(dir, stateDir, 2, {
        DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "100",
        DRIVE_PR_MAILBOX_DIR: mailboxDir,
      });

      const deadline = setTimeout(() => proc.kill(), 50_000);
      try {
        // The driver announces the quota wait before persisting the park.
        // Wait for that write before interrupting the regular sleep path.
        const reader = proc.stderr.getReader();
        const decoder = new TextDecoder();
        let allStderr = "";
        let takeoverFired = false;
        let stopFired = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (value) allStderr += decoder.decode(value, { stream: true });
          if (!takeoverFired && !stopFired && allStderr.includes("SLEEPING")) {
            expect(
              await pollUntil(() => readQuotaPark(stateDir), 800),
            ).toBeTruthy();
            if (interrupt === "takeover") {
              takeoverFired = true;
              simulateTakeover(worktree, "successor02");
            } else {
              stopFired = true;
              await appendDirective(mailboxDir, "999", "test", "stop");
            }
          }
          if (done) break;
        }

        const exitCode = await proc.exited;
        return {
          passRan: existsSync(passDonePath),
          takeoverFired,
          stopFired,
          exitCode,
          allStderr,
          stateDir,
        };
      } finally {
        clearTimeout(deadline);
        proc.kill();
        await proc.exited;
      }
    }

    /** Hold the quota-park write until a takeover is published and observed, then release it. */
    async function attemptQuotaWallTakeoverDuringRecordQuotaPark(): Promise<{
      passRan: boolean;
      exitCode: number;
      elapsedMs: number;
      allStderr: string;
      stateDir: string;
    }> {
      const { dir, stateDir, worktree } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const holdSignal = join(dir, "quota-park-held");
      const holdRelease = join(dir, "quota-park-release");
      const takeoverObserved = join(dir, "takeover-observed");
      const { proc, passDonePath } = spawnQuotaPass(dir, stateDir, 2, {
        DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "100",
        DRIVE_PR_QUOTA_PARK_TEST_SIGNAL: holdSignal,
        DRIVE_PR_QUOTA_PARK_TEST_RELEASE: holdRelease,
        DRIVE_PR_TAKEOVER_TEST_SIGNAL: takeoverObserved,
      });

      const deadline = setTimeout(() => proc.kill(), 50_000);
      try {
        const stderrPromise = new Response(proc.stderr).text();
        expect(await pollUntil(() => existsSync(holdSignal), 1600)).toBe(true);
        simulateTakeover(worktree, "successor03");
        expect(await pollUntil(() => existsSync(takeoverObserved), 1600)).toBe(
          true,
        );
        expect(readQuotaPark(stateDir)).toBeNull();
        const releasedAt = performance.now();
        writeFileSync(holdRelease, "");

        const [allStderr, exitCode] = await Promise.all([
          stderrPromise,
          proc.exited,
        ]);
        return {
          passRan: existsSync(passDonePath),
          exitCode,
          elapsedMs: performance.now() - releasedAt,
          allStderr,
          stateDir,
        };
      } finally {
        clearTimeout(deadline);
        proc.kill();
        await proc.exited;
      }
    }

    /** A pass that writes a rate-limit transcript, announces it and exits with failure. */
    function spawnQuotaPass(
      dir: string,
      stateDir: string,
      rounds: number,
      env: Record<string, string> = {},
    ) {
      const claudeProjectsDir = join(dir, "claude-projects");
      const projectDir = join(claudeProjectsDir, "proj");
      mkdirSync(projectDir, { recursive: true });
      const passDonePath = join(dir, "quota-pass-done");
      const helperPath = writeFakeProgram(
        join(dir, "claude"),
        [
          "#!/usr/bin/env bun",
          "import { writeFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          "const args = process.argv.slice(2);",
          "const sessionId = args[args.indexOf('--session-id') + 1];",
          `const projDir = ${JSON.stringify(projectDir)};`,
          `const doneMarker = ${JSON.stringify(passDonePath)};`,
          "if (!args.includes('--session-id') || !sessionId) process.exit(2);",
          "const now = new Date();",
          // The notice only carries minutes. Leave at least four minutes
          // after rounding down so CI scheduling cannot erase the wait.
          "const target = new Date(now.getTime() + 5 * 60_000);",
          "const h = target.getUTCHours();",
          "const m = target.getUTCMinutes();",
          "const h12 = h % 12 === 0 ? 12 : h % 12;",
          "const ampm = h < 12 ? 'am' : 'pm';",
          "const resetClause = `resets ${h12}:${String(m).padStart(2, '0')}${ampm} (UTC)`;",
          "const record = {",
          "  type: 'assistant',",
          "  cwd: process.cwd(),",
          "  sessionId,",
          "  timestamp: now.toISOString(),",
          "  error: 'rate_limit',",
          "  isApiErrorMessage: true,",
          "  apiErrorStatus: 429,",
          "  message: {",
          "    content: [",
          "      { type: 'text', text: `You've hit your session limit \\u00b7 ${resetClause}` },",
          "    ],",
          "  },",
          "};",
          "writeFileSync(join(projDir, `${sessionId}.jsonl`), `${JSON.stringify(record)}\\n`);",
          "writeFileSync(doneMarker, String(Date.now()));",
          "process.exit(1);",
        ].join("\n"),
      );

      const proc = tree.spawn(
        dir,
        stateDir,
        [
          "--no-head-sync",
          "--max-rounds",
          String(rounds),
          "--",
          helperPath,
          "--pr-999",
        ],
        { DRIVE_PR_CLAUDE_PROJECTS_DIR: claudeProjectsDir, ...env },
        "ignore",
      );
      return { proc, passDonePath };
    }

    /**
     * The SAME quota-wall fixture `attemptQuotaWallSleepInterrupt` builds,
     * without racing a concurrent takeover against it — for a caller that
     * wants to observe the driver's OWN write (`recordQuotaPark`) landing
     * under ordinary circumstances, not under the artificial, sub-100ms-
     * heartbeat interrupt race that sibling function exists to exercise.
     */
    async function attemptQuotaWallSleepStart(): Promise<{
      passRan: boolean;
      sleeping: boolean;
      stateDir: string;
    }> {
      const { dir, stateDir } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const { proc, passDonePath } = spawnQuotaPass(dir, stateDir, 2, {});

      const deadline = setTimeout(() => proc.kill(), 50_000);
      try {
        const reader = proc.stderr.getReader();
        const decoder = new TextDecoder();
        let allStderr = "";
        let sleeping = false;
        while (!sleeping) {
          const { value, done } = await reader.read();
          if (value) allStderr += decoder.decode(value, { stream: true });
          if (allStderr.includes("SLEEPING")) sleeping = true;
          if (done) break;
        }
        // The "SLEEPING" lines print BEFORE `recordQuotaPark` is awaited
        // (drive.ts: the logs, then the record, then the sleep itself) — the
        // opposite of what one might assume — so
        // the record is still IN FLIGHT when this reader observes them: a
        // spawned `bun drive-state.ts quota-park` that must claim the
        // session lease and queue for the per-PR state mutex before it
        // writes anything. Poll for the write rather than guessing a settle
        // interval a loaded CI machine can exceed.
        await pollUntil(() => readQuotaPark(stateDir), 800);
        return { passRan: existsSync(passDonePath), sleeping, stateDir };
      } finally {
        clearTimeout(deadline);
        proc.kill();
        await proc.exited;
      }
    }

    /**
     * The SAME sleep-eligible quota-wall fixture as
     * {@link attemptQuotaWallSleepStart}, but with `--max-rounds 1` so THIS
     * round is already the last one allowed — the branch that returns exit
     * `6` immediately instead of sleeping (that branch must not return
     * before `recordQuotaPark` runs). Waits for the whole
     * process to EXIT rather than stopping at "SLEEPING", since this path
     * never sleeps at all.
     */
    async function attemptQuotaWallOnFinalRound(): Promise<{
      passRan: boolean;
      exitCode: number;
      allStderr: string;
      stateDir: string;
    }> {
      const { dir, stateDir } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const { proc, passDonePath } = spawnQuotaPass(dir, stateDir, 1, {});

      try {
        const [allStderr, exitCode] = await Promise.all([
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return {
          passRan: existsSync(passDonePath),
          exitCode,
          allStderr,
          stateDir,
        };
      } finally {
        proc.kill();
      }
    }

    /**
     * The SAME last-round quota-wall scenario as {@link attemptQuotaWallOnFinalRound},
     * but with `DRIVE_PR_PROGRESS_TEST_DELAY` holding the `pass-spawned`
     * progress stamp's own write open for a couple of seconds — long enough
     * that, WITHOUT `drive.ts` joining that write before interpreting the
     * pass result, `recordQuotaPark`'s write lands first and the delayed
     * `pass-spawned` stamp then completes afterwards and clobbers
     * `quotaPark` back to `null` via `withProgress`'s own unconditional
     * clear. The pass itself exits almost instantly (it
     * only writes a transcript file and returns), so without the join there
     * is nothing else in this round to make `recordQuotaPark` wait for the
     * delayed stamp.
     */
    async function attemptQuotaWallOnFinalRoundWithDelayedProgress(): Promise<{
      passRan: boolean;
      exitCode: number;
      allStderr: string;
      stateDir: string;
    }> {
      const { dir, stateDir } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const { proc, passDonePath } = spawnQuotaPass(dir, stateDir, 1, {
        DRIVE_PR_PROGRESS_TEST_DELAY: "2",
      });

      try {
        const [allStderr, exitCode] = await Promise.all([
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return {
          passRan: existsSync(passDonePath),
          exitCode,
          allStderr,
          stateDir,
        };
      } finally {
        proc.kill();
      }
    }

    /** Read `quotaPark` back out of a completed attempt's durable state. */
    function readQuotaPark(stateDir: string): { vendor: string } | null {
      const s = readState(stateDir, "999") as {
        quotaPark: { vendor: string } | null;
      } | null;
      return s?.quotaPark ?? null;
    }

    it("interrupts a quota-wall sleep when the lock is recovered mid-sleep", async () => {
      const attempt = await attemptQuotaWallSleepInterrupt();
      expectSpawnExit(
        { stdout: null, exitCode: attempt.exitCode, stderr: attempt.allStderr },
        11,
      );
      expect(attempt.passRan).toBe(true);
      expect(attempt.takeoverFired).toBe(true);
      expect(attempt.allStderr).toContain("recovered by another driver");
    }, 60000);

    it("honors a mailbox stop during quota sleep without waiting for the quota window", async () => {
      const attempt = await attemptQuotaWallSleepInterrupt("mailbox-stop");
      expectSpawnExit(
        { stdout: null, exitCode: attempt.exitCode, stderr: attempt.allStderr },
        MAILBOX_STOPPED_EXIT,
      );
      expect(attempt.passRan).toBe(true);
      expect(attempt.stopFired).toBe(true);
      expect(attempt.allStderr).toContain("stop requested");
    }, 120000);

    it("a takeover detected WHILE recordQuotaPark is still in flight ends the drive promptly, not after the full sleep", async () => {
      // A takeover can arrive before the quota sleep controller exists.
      // The driver must notice it when the quota-park write completes.
      const attempt = await attemptQuotaWallTakeoverDuringRecordQuotaPark();
      expectSpawnExit(
        { stdout: null, exitCode: attempt.exitCode, stderr: attempt.allStderr },
        11,
      );
      expect(attempt.passRan).toBe(true);
      expect(readQuotaPark(attempt.stateDir)?.vendor).toBe("claude");
      expect(attempt.allStderr).not.toContain(
        "could not record the quota park",
      );
      expect(attempt.allStderr).toContain("recovered by another driver");
      // The post-write check continues to the next round boundary, not the sleep's mailbox checkpoint.
      expect(attempt.allStderr).toContain("mid-drive");
      // Measure from release. A full quota wait would
      // exceed it even after the notice's minute precision rounds it down.
      expect(attempt.elapsedMs).toBeLessThan(10_000);
    }, 120000);

    it("recordQuotaPark writes the park on the SLEEP path, observed WITHOUT racing a concurrent takeover", async () => {
      // Observe the durable park while the driver still holds its locks.
      const attempt = await attemptQuotaWallSleepStart();
      expect(attempt.passRan).toBe(true);
      expect(attempt.sleeping).toBe(true);
      const park = readQuotaPark(attempt.stateDir);
      expect(park).not.toBeNull();
      expect(park?.vendor).toBe("claude");
    }, 60000);

    it("recordQuotaPark ALSO writes the park when the wall lands on the LAST allowed round, which never sleeps", async () => {
      // This branch used to `return 6` before either `recordQuotaPark` call
      // could run — a normal exit, so `process.on('exit')` rmdirs the lock
      // slot on the way out, leaving `--doctor` a state-only row with no
      // quota evidence at all (UNKNOWN instead of QUOTA_PARKED for a drive
      // that hit a genuine, real wall — see `lib/doctor.ts`'s own precedence
      // header for why that distinction matters).
      const attempt = await attemptQuotaWallOnFinalRound();
      expect(attempt.passRan).toBe(true);
      expectSpawnExit(
        { stdout: null, exitCode: attempt.exitCode, stderr: attempt.allStderr },
        6,
      );
      expect(attempt.allStderr).toContain(
        "was already the last of --max-rounds",
      );
      const park = readQuotaPark(attempt.stateDir);
      expect(park).not.toBeNull();
      expect(park?.vendor).toBe("claude");
    });

    it("a delayed pass-spawned progress stamp does not clobber recordQuotaPark, because drive.ts joins it first", async () => {
      // Without the join, this reproduces: the pass exits almost instantly
      // (it only writes the quota transcript), so `recordQuotaPark`'s write
      // lands well before the artificially delayed `pass-spawned` stamp
      // does. That stamp then completes afterwards and, via `withProgress`'s
      // own unconditional `quotaPark: null`, erases the park this same
      // round just recorded — the drive exits 6 with a state file that
      // shows no quota evidence at all for a genuine wall.
      const attempt = await attemptQuotaWallOnFinalRoundWithDelayedProgress();
      expect(attempt.passRan).toBe(true);
      expectSpawnExit(
        { stdout: null, exitCode: attempt.exitCode, stderr: attempt.allStderr },
        6,
      );
      expect(attempt.allStderr).toContain(
        "was already the last of --max-rounds",
      );
      const park = readQuotaPark(attempt.stateDir);
      expect(park).not.toBeNull();
      expect(park?.vendor).toBe("claude");
    });

    function portablePassTree(dir: string): string[] {
      // Keep the process tree alive past the test's deadline. A residual
      // child exits on its own if the test fails before it can clean up.
      // Keep a broken fixture bounded below this test's deadline. Its output
      // must not inherit the driver's pipes: a surviving child would otherwise
      // keep stderr open and hide the failed process-identity assertion.
      const childCode = `setTimeout(() => {}, 30_000);`;
      const code = `import {renameSync, writeFileSync} from 'node:fs'; const child = Bun.spawn([process.execPath, '-e', ${JSON.stringify(childCode)}], {stdout:'ignore',stderr:'ignore'}); const marker = ${JSON.stringify(join(dir, "pass-started"))}; const tmp = marker + '.tmp.' + process.pid; writeFileSync(tmp, String(process.pid)); renameSync(tmp, marker); await child.exited;`;
      return [process.execPath, "-e", code, "999"];
    }

    /** `drives.ts --stop`'s cooperative stop: a `now` stop addressed to the holder's generation. */
    async function requestHeldDriverStop(
      prLock: LockSlot,
      mailbox: string,
    ): Promise<void> {
      const held = lockRow(prLock.stateDir, prLock.name);
      const generation =
        parseDiagText(String(held?.detail ?? ""))?.generation ?? 0;
      expect(generation).toBeGreaterThan(0);
      await appendDirective(mailbox, "999", "test", "stop", {
        generation,
        now: true,
      });
    }

    it.each(["SIGTERM", "SIGHUP"] as const)(
      "stops the pass BEFORE releasing the locks on %s",
      async (signal) => {
        // A signal delivered to the driver pid alone — a supervisor, `kill
        // <pid>`, a harness shutting a worker down — does not reach the pass. The
        // old handler released both locks and exited anyway, so the next driver
        // acquired a free lock on a tree that was still being written.
        const { dir, stateDir } = tree.fixture({
          threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
        });
        const { worktree, pr } = lockDirs(dir, stateDir, tree.lock);
        const proc = tree.spawn(
          dir,
          stateDir,
          [
            "--no-head-sync",
            "--max-rounds",
            "1",
            "--",
            ...portablePassTree(dir),
          ],
          {
            DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
          },
        );
        const pid = await awaitFixturePid(join(dir, "pass-started"));
        expect(pid).not.toBeNull();
        const captured = await captureProcessTree(pid ?? 0);
        expect(captured).not.toBeNull();
        const mode = byPlatform(
          "Windows uses the cooperative channel because native signals terminate the driver immediately",
          { windows: "request", posix: "signal" },
        );
        // The DRIVER only. The pass runs in its own process group precisely so
        // this signal cannot reach it by accident, which is what leaves the
        // handler as the only thing that can end it.
        if (mode === "request")
          await requestHeldDriverStop(pr, join(dir, "mailbox"));
        else proc.kill(signal);
        const [stderr, exitCode] = await Promise.all([
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(exitCode).toBe(
          mode === "request" ? 143 : signal === "SIGHUP" ? 129 : 143,
        );
        expect(stderr).toContain("stopping the active pass");
        expect(stderr).toContain(
          `received ${mode === "request" ? "stop request" : signal}`,
        );
        // Both locks released — the pass was provably gone first, so releasing
        // them is safe and the next driver need not recover them as stale.
        expect(lockHeld(worktree)).toBe(false);
        expect(lockHeld(pr)).toBe(false);
        if (captured !== null)
          expect(await identityTargetsGone(captured)).toBe(true);
      },
      60000,
    );

    it("kills the pass GROUP even when the leader closes first", async () => {
      // `settle` clears the stop's escalation timer, so a leader that exits on
      // the SIGTERM cancels the scheduled group SIGKILL — and a descendant that
      // IGNORES SIGTERM then survives while `exited` resolves, telling the
      // driver the pass is gone.
      // The leader here exits promptly; the grandchild traps TERM and would
      // stay alive until group escalation kills it. Capture the tree only
      // after the descendant has installed its TERM handler.
      const { dir, stateDir, worktree } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const mode = byPlatform(
        "POSIX proves escalation after a leader exits on TERM; native Windows proves captured descendant termination",
        { windows: "captured", posix: "leader-first" },
      );
      const command =
        mode === "captured"
          ? portablePassTree(dir)
          : [
              "sh",
              "-c",
              `: pass for 999; sh -c 'trap "" TERM; tmp="$2.tmp.$$"; printf "%s" "$1" > "$tmp" && mv "$tmp" "$2"; n=0; while [ "$n" -lt 30 ]; do sleep 1; n=$((n+1)); done' child "$$" ${JSON.stringify(join(dir, "pass-started"))} >/dev/null 2>&1 & wait`,
            ];
      const proc = tree.spawn(
        dir,
        stateDir,
        ["--no-head-sync", "--max-rounds", "1", "--", ...command],
        {
          DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "100",
        },
      );
      const captured = await capturePassTree(dir);
      simulateTakeover(worktree, "successor02");
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expectSpawnExit({ stdout: null, stderr, exitCode }, 11);
      expect(await identityTargetsGone(captured)).toBe(true);
    }, 60000);

    it("forced or repeated shutdown retains the locks while cancellation settles", async () => {
      // A repeated signal conservatively retains claims while the coordinator
      // still waits for every cancellation. A forced native exit cannot run
      // that coordinator and must likewise leave its claims behind.
      const { dir, stateDir, worktree, pr } = tree.fixture({
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      });
      const mode = byPlatform(
        "native Windows forced termination has no signal handler; POSIX repeats the signal during graceful teardown",
        { windows: "forced", posix: "repeated" },
      );
      const command =
        mode === "forced"
          ? portablePassTree(dir)
          : [
              "sh",
              "-c",
              `: pass for 999; trap "" TERM; : > ${JSON.stringify(join(dir, "pass-started"))}; n=0; while [ $n -lt 100 ]; do sleep 0.1; n=$((n+1)); done`,
            ];
      const proc = Bun.spawn(
        scriptArgv(
          join(SCRIPTS, "drive.ts"),
          "999",
          "--no-head-sync",
          "--max-rounds",
          "1",
          "--",
          ...command,
        ),
        {
          cwd: tree.dir,
          env: {
            ...gitCleanEnv(),
            PATH: `${binDir}${delimiter}${process.env.PATH}`,
            DRIVE_PR_FIXTURES: dir,
            DRIVE_PR_STATE_DIR: stateDir,
            DRIVE_PR_HANDOFF_DIR: join(dir, "handoff"),
            DRIVE_PR_CHURN_ROUNDS: "0",
          },
          // Not piped: the pass ignores SIGTERM and inherits the driver's
          // output, so a pipe stays open until the pass's own loop ends —
          // on a slow runner, past this test's timeout — although the driver
          // itself has long exited. Only the exit code and the locks matter.
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      await awaitPassStart(dir);
      const captured = await captureProcessTree(proc.pid);
      expect(captured).not.toBeNull();
      proc.kill("SIGTERM");
      if (mode === "repeated") {
        expect(
          await pollUntil(
            () =>
              readFileSync(join(stateDir, "drive-pr-999.log"), "utf8").includes(
                "received SIGTERM",
              ),
            100,
            10,
          ),
        ).toBe(true);
        proc.kill("SIGTERM");
      }
      const exitCode = await proc.exited;
      expect(exitCode).toBe(143);
      // Repeated cancellation and forced native exit both preserve the claims.
      expect(lockHeld(worktree)).toBe(true);
      expect(lockHeld(pr)).toBe(true);
      if (captured !== null) {
        expect(await identityTargetsGone(captured)).toBe(mode === "repeated");
        await signalIdentityTargets(captured, "SIGKILL");
      }
      // The pass's own loop can spin for up to 10s (100 x 0.1s)
      // before the escalation SIGKILL lands, on top of spawn/IO overhead —
      // comfortably inside this file's 120s driver budget.
    });
  });
});
