/**
 * drive-pr suite: drive.ts picking a stopped drive up — the pass-deadline
 * restart and its budget, the re-arm after a quota park by another account,
 * the re-arm once every parked item is answered, and `--take-over`.
 * Shared fixtures live in drive-pr-harness.ts and drive-loop-harness.ts.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { readDriverReport } from "../../../shared/driver-report.ts";
import {
  gitCleanEnv,
  hold,
  park,
  scratchClean,
  tmpRoot,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  pollUntil,
  runDrive,
  runDriveIn,
  state,
} from "./drive-loop-harness.ts";
import {
  alive,
  deadPid,
  fakeDriver,
  ownTree,
  plantPrLock,
  progressAt,
  stale,
  loginAccount,
  loginEnv,
  trackedTree,
  trackedLinkedTree,
} from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();

/** The commit `tree` has checked out. */
function gitHead(tree: string): string {
  const r = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: tree,
    env: gitCleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0);
  return r.stdout.toString().trim();
}

describe("drive.ts restarts a pass killed at its deadline", () => {
  it("restarts the round, tells the next pass what the killed one left, and drives on", async () => {
    const tree = ownTree("deadline-retry");
    const marker = join(tmpRoot, "pickup-deadline-retry-killed");
    const reportFile = join(tmpRoot, "pickup-deadline-retry-report.json");
    const launch = "pickup-deadline-retry";
    // The first pass leaves an uncommitted file and hangs past its deadline;
    // the restarted one reads its notice and completes.
    const pass = [
      "sh",
      "-c",
      [
        ": pass for 999",
        `if [ ! -e '${marker}' ]; then : > '${marker}'; echo wip > wip.txt; sleep 60; fi`,
        // The retried pass finds the killed one's edit, contents intact.
        '[ "$(cat wip.txt 2>/dev/null)" = wip ] || exit 0',
        'case "$DRIVE_PR_PASS_NOTICE" in "RESTARTED AFTER A PASS DEADLINE"*) echo "pass for 999: RETRY_""PASS_OK" >&2 ;; esac',
        "exit 0",
      ].join("\n"),
    ];
    const r = await runDrive(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      [
        "--no-head-sync",
        "--pass-timeout",
        "1",
        "--max-rounds",
        "2",
        "--",
        ...pass,
      ],
      tree,
      { env: { JIG_DRIVER_REPORT: reportFile, JIG_LAUNCH: launch } },
    );
    expectSpawnExit({ ...r, stdout: null }, 6);
    expect(r.stderr).toContain("deadline retry 1 of 2");
    expect(r.stderr).toContain("wip.txt");
    expect(r.stderr).toContain("RETRY_PASS_OK");
    expect(r.stderr).not.toContain("retry budget is spent");
    const report = readDriverReport(reportFile, launch);
    expect(report).toMatchObject({ ok: true, value: { launch } });
    if (report.ok) expect(report.value?.drivePassesCompleted).toBeUndefined();
  }, 120_000);

  it("dispatches the restarted pass over a commit the killed one left unpushed, under head synchronization", async () => {
    const tree = trackedTree("deadline-unpushed");
    const reviewed = gitHead(tree);
    const marker = join(tmpRoot, "pickup-deadline-unpushed-killed");
    const noticeFile = join(tmpRoot, "pickup-deadline-unpushed-notice");
    const headFile = join(tmpRoot, "pickup-deadline-unpushed-head");
    // The first pass commits and hangs before pushing. The retried one checks
    // the commit is still there, records its notice, and stands in for the
    // push by returning the tree to the head the API reports.
    const pass = [
      "sh",
      "-c",
      [
        ": pass for 999",
        `if [ ! -e '${marker}' ]; then : > '${marker}'; echo wip > wip.txt; git add wip.txt; git -c user.email=p@example.invalid -c user.name=p commit -qm wip --no-verify; sleep 60; fi`,
        '[ "$(git show HEAD:wip.txt 2>/dev/null)" = wip ] || exit 0',
        `printf '%s' "$DRIVE_PR_PASS_NOTICE" > '${noticeFile}'`,
        `git rev-parse HEAD > '${headFile}'`,
        "echo 'pass for 999: RETRY_PASS_OK' >&2",
        `git reset -q --hard ${reviewed}`,
        "exit 0",
      ].join("\n"),
    ];
    const r = await runDrive(
      {
        head: reviewed,
        threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
      },
      [
        "--timeout",
        "5",
        "--interval",
        "5",
        "--pass-timeout",
        "2",
        "--max-rounds",
        "2",
        "--",
        ...pass,
      ],
      tree,
    );
    expectSpawnExit({ ...r, stdout: null }, 6);
    expect(r.stderr).toContain("deadline retry 1 of 2");
    expect(r.stderr).toContain("Unpushed commits: 1");
    expect(r.stderr).toContain("RETRY_PASS_OK");
    expect(r.stderr).not.toContain("HEAD_LAG");
    const notice = readFileSync(noticeFile, "utf8");
    expect(notice).toStartWith("RESTARTED AFTER A PASS DEADLINE");
    expect(notice).toContain("finish-round");
    const inherited = readFileSync(headFile, "utf8").trim();
    expect(inherited).not.toBe(reviewed);
    expect(notice).toContain(`--inherited-head ${inherited}`);
  }, 120_000);

  it("carries the restart count across a re-arm instead of granting a fresh budget", async () => {
    const tree = ownTree("deadline-carried");
    const hang = ["sh", "-c", ": pass for 999; sleep 60"];
    const args = ["--no-head-sync", "--pass-timeout", "1", "--", ...hang];
    const env = { env: { JIG__DRIVE__PASS_DEADLINE_RETRIES: "1" } };
    const { dir, stateDir } = writeFixture(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      tree,
    );
    const first = await runDriveIn(dir, stateDir, args, tree, env);
    expectSpawnExit({ ...first, stdout: null }, 15);
    expect(first.stderr).toContain("deadline retry 1 of 1");
    // The re-arm finds the budget already spent: one killed pass, no restart.
    const again = await runDriveIn(dir, stateDir, args, tree, env);
    expectSpawnExit({ ...again, stdout: null }, 15);
    expect(again.stderr).not.toContain("Restarting");
    expect(again.stderr.match(/was killed/g)?.length).toBe(1);
    // Only admitted restarts are counted: a deadline that stops the drive is not one.
    expect(again.stderr).toContain("1 restart(s) already taken by this drive");
    const after = await state(stateDir, ["get", "999"], tree);
    expect(JSON.parse(after.stdout).deadlineRetries).toBe(1);
    // A re-arm with a larger budget can still grant the restart it now allows.
    const raised = await runDriveIn(dir, stateDir, args, tree, {
      env: { JIG__DRIVE__PASS_DEADLINE_RETRIES: "2" },
    });
    expectSpawnExit({ ...raised, stdout: null }, 15);
    expect(raised.stderr).toContain("deadline retry 2 of 2");
  }, 120_000);

  it("stops as PASS_DEADLINE once drive.pass_deadline_retries is spent", async () => {
    const r = await runDrive(
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      [
        "--no-head-sync",
        "--pass-timeout",
        "1",
        "--",
        "sh",
        "-c",
        ": pass for 999; sleep 60",
      ],
      ownTree("deadline-spent"),
      { env: { JIG__DRIVE__PASS_DEADLINE_RETRIES: "1" } },
    );
    expectSpawnExit({ ...r, stdout: null }, 15);
    expect(r.stderr).toContain("deadline retry 1 of 1");
    expect(r.stderr).toContain("retry budget is spent (1");
    expect(r.stderr.match(/was killed/g)?.length).toBe(2);
    expect(r.stderr).toContain("git status --short");
  }, 120_000);
});

describe("drive.ts re-arms a quota-parked drive only from another account", () => {
  const future = () => new Date(Date.now() + 24 * 3600_000).toISOString();
  const CLAUDE_PASS = ["claude", "-p", "/jig:drive-pr 999"];

  async function quotaParked(account: string | null) {
    const { dir, stateDir } = writeFixture(
      { prState: "MERGED" },
      scratchClean.dir,
    );
    const parked = await state(
      stateDir,
      [
        "quota-park",
        "999",
        "--vendor",
        "claude",
        "--window",
        "weekly",
        "--reset-at",
        future(),
        ...(account === null ? [] : ["--account", account]),
      ],
      scratchClean.dir,
    );
    expectSpawnExit({ ...parked, stderr: null }, 0);
    return { dir, stateDir };
  }

  it("admits a pass that bills a different account", async () => {
    const { dir, stateDir } = await quotaParked(
      loginAccount("wall@example.invalid"),
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...CLAUDE_PASS],
      undefined,
      { env: loginEnv("other@example.invalid") },
    );
    // Past the admission the gate finds the PR merged.
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("a different account — driving on");
  });

  it("refuses a pass that bills the account the wall belongs to", async () => {
    const wall = loginAccount("wall@example.invalid");
    const { dir, stateDir } = await quotaParked(wall);
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...CLAUDE_PASS],
      undefined,
      { env: loginEnv("wall@example.invalid") },
    );
    expectSpawnExit({ ...r, stdout: null }, 16);
    expect(r.stderr).toContain(
      `the same account the wall belongs to (${wall})`,
    );
  });

  it("refuses when the pass's account is unknown", async () => {
    const { dir, stateDir } = await quotaParked(
      loginAccount("wall@example.invalid"),
    );
    const r = await runDriveIn(dir, stateDir, [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      ": pass for 999",
    ]);
    expectSpawnExit({ ...r, stdout: null }, 16);
    expect(r.stderr).toContain("the account this pass bills is unknown");
  });

  it("never reads a token fingerprint as the account on either side", async () => {
    const { dir, stateDir } = await quotaParked(
      loginAccount("wall@example.invalid"),
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...CLAUDE_PASS],
      undefined,
      {
        env: {
          ...loginEnv("wall@example.invalid"),
          CLAUDE_CODE_OAUTH_TOKEN: "tok-other",
        },
      },
    );
    // A second credential can bill the same account, so it is not "another".
    expectSpawnExit({ ...r, stdout: null }, 16);
    expect(r.stderr).toContain("the account this pass bills is unknown");
    // The refusal still names the wall's account and the command to re-arm,
    // which carries the pass model and the empty pass-args choice the drive decided.
    expect(r.stderr).toContain(
      `The wall belongs to account ${loginAccount("wall@example.invalid")}`,
    );
    expect(r.stderr).toContain(
      "drive.ts 999 --pass-args '' -- claude --model sonnet -p '/jig:drive-pr 999'",
    );
  });

  it("refuses when the wall's account was not recorded", async () => {
    const { dir, stateDir } = await quotaParked(null);
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...CLAUDE_PASS],
      undefined,
      { env: loginEnv("other@example.invalid") },
    );
    expectSpawnExit({ ...r, stdout: null }, 16);
    expect(r.stderr).toContain("did not record the account");
  });
});

describe("drive.ts re-arms a HITL-parked drive once every item is answered", () => {
  const PASS = [
    "sh",
    "-c",
    [
      ": pass for 999",
      'case "$DRIVE_PR_PASS_NOTICE" in "RE-ARMED WITH HUMAN ANSWERS"*) echo "pass for 999: HUMAN_V""ERDICTS" >&2 ;; esac',
      'printf "%s" "$DRIVE_PR_PASS_NOTICE" | grep -q "option B" && echo "pass for 999: ANSWE""R_SEEN" >&2',
      "exit 0",
    ].join("\n"),
  ];

  async function parkedThread(answered: boolean, isResolved = false) {
    const { dir, stateDir } = writeFixture(
      {
        ...(isResolved ? { head: gitHead(scratchClean.dir) } : {}),
        threads: [
          {
            id: "PRRT_p",
            path: "a.ts",
            bot: true,
            isResolved,
            comments: [
              { body: "a finding", bot: true },
              ...(answered
                ? [
                    {
                      author: "maintainer",
                      authorAssociation: "OWNER",
                      body: "Go with option B.",
                      bot: false,
                    },
                  ]
                : []),
            ],
          },
        ],
      },
      scratchClean.dir,
    );
    await park(stateDir, "PRRT_p", "thread");
    // The fixture dates every comment before the park; the answer comes after.
    const file = join(dir, "threads.json");
    const threads = JSON.parse(readFileSync(file, "utf8"));
    for (const c of threads.data.repository.pullRequest.reviewThreads.nodes[0]
      .comments.nodes)
      if (c.author.login === "maintainer")
        c.createdAt = new Date(Date.now() + 60_000).toISOString();
    writeFileSync(file, JSON.stringify(threads));
    return { dir, stateDir };
  }

  it("unparks the answered items and hands the answers to the first round", async () => {
    const { dir, stateDir } = await parkedThread(true);
    const r = await runDriveIn(dir, stateDir, [
      "--no-head-sync",
      "--max-rounds",
      "1",
      "--",
      ...PASS,
    ]);
    expectSpawnExit({ ...r, stdout: null }, 6);
    expect(r.stderr).toContain("every parked item on PR #999 is answered");
    expect(r.stderr).toContain("HUMAN_VERDICTS");
    expect(r.stderr).toContain("ANSWER_SEEN");
    const after = JSON.parse((await state(stateDir, ["get", "999"])).stdout);
    expect(after.parked).toEqual([]);
    // The unpark leaves the park's resolution receipt, with the answer it consumed.
    expect(
      after.resolvedParks.map((p: { key: string; outcome: string }) => [
        p.key,
        p.outcome,
      ]),
    ).toEqual([["PRRT_p", "answered"]]);
    expect(after.resolvedParks[0].answers[0].author).toBe("maintainer");
  });

  it.each([true, false])(
    "clears a resolved review thread only with explicit re-arm (%s)",
    async (explicit) => {
      const { dir, stateDir } = await parkedThread(false, true);
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--no-head-sync", "--", ...PASS],
        undefined,
        explicit ? { env: { DRIVE_PR_RESOLVED_PARKS_PR: "999" } } : {},
      );
      // Without the explicit re-arm the resolved thread's park still waits.
      expectSpawnExit({ ...r, stdout: null }, explicit ? 0 : 8);
      if (explicit)
        expect(r.stderr).toContain("cleared 1 parked review thread(s)");
      else expect(r.stderr).not.toContain("cleared 1 parked review thread(s)");
      expect(r.stderr).not.toContain("HUMAN_VERDICTS");
      const after = JSON.parse((await state(stateDir, ["get", "999"])).stdout);
      expect(after.parked.map((park: { key: string }) => park.key)).toEqual(
        explicit ? [] : ["PRRT_p"],
      );
      // A cleared resolved thread keeps its receipt as evidence.
      expect(
        (after.resolvedParks ?? []).map(
          (p: { key: string; outcome: string }) => [p.key, p.outcome],
        ),
      ).toEqual(explicit ? [["PRRT_p", "resolved-thread"]] : []);
    },
    120_000,
  );

  it("keeps the answers for the next pass when the first one is killed at its deadline", async () => {
    const { dir, stateDir } = await parkedThread(true);
    const marker = join(tmpRoot, "pickup-answers-kept-killed");
    const pass = [
      "sh",
      "-c",
      [
        ": pass for 999",
        `if [ ! -e '${marker}' ]; then : > '${marker}'; sleep 60; fi`,
        'case "$DRIVE_PR_PASS_NOTICE" in "RESTARTED AFTER A PASS DEADLINE"*) echo "pass for 999: RESTART""_NOTICE" >&2 ;; esac',
        'printf "%s" "$DRIVE_PR_PASS_NOTICE" | grep -q "option B" && echo "pass for 999: ANSWE""R_KEPT" >&2',
        "exit 0",
      ].join("\n"),
    ];
    const r = await runDriveIn(dir, stateDir, [
      "--no-head-sync",
      "--pass-timeout",
      "1",
      "--max-rounds",
      "2",
      "--",
      ...pass,
    ]);
    expectSpawnExit({ ...r, stdout: null }, 6);
    expect(r.stderr).toContain("RESTART_NOTICE");
    expect(r.stderr).toContain("ANSWER_KEPT");
  }, 120_000);

  it("leaves every item parked and stops HITL_PARKED while one is unanswered", async () => {
    const { dir, stateDir } = await parkedThread(false);
    const r = await runDriveIn(dir, stateDir, [
      "--no-head-sync",
      "--",
      ...PASS,
    ]);
    expectSpawnExit({ ...r, stdout: null }, 8);
    expect(r.stderr).toContain("still waiting on thread PRRT_p");
    expect(r.stderr).not.toContain("HUMAN_VERDICTS");
    expect(r.stderr).toContain("Once every one is answered, re-arm");
  });
});

describe("drive.ts --take-over", () => {
  it("refuses against a HEALTHY holder, naming its verdict, and leaves it running", async () => {
    const owner = fakeDriver();
    try {
      const { dir, stateDir } = writeFixture(
        { prState: "MERGED" },
        scratchClean.dir,
      );
      plantPrLock(stateDir, owner.pid, scratchClean.dir);
      await progressAt(stateDir, new Date().toISOString());
      const r = await runDriveIn(dir, stateDir, [
        "--take-over",
        "--no-head-sync",
        "--",
        "sh",
        "-c",
        ": pass for 999",
      ]);
      expectSpawnExit({ ...r, stdout: null }, 11);
      expect(r.stderr).toContain("refusing to take over PR #999");
      expect(r.stderr).toContain("Doctor verdict: HEALTHY");
      expect(r.stderr).toContain(
        "Do not stop a driver that is making progress",
      );
      expect(alive(owner.pid)).toBe(true);
    } finally {
      owner.kill();
      await owner.exited;
    }
  });

  it("stops a WEDGED holder, records the takeover, reconciles, and reopens an unlanded hold", async () => {
    const owner = fakeDriver();
    try {
      const { dir, stateDir } = writeFixture(
        { prState: "MERGED" },
        scratchClean.dir,
      );
      await hold(stateDir, "PRRT_h", "thread");
      plantPrLock(stateDir, owner.pid, scratchClean.dir);
      await progressAt(stateDir, stale());
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--take-over", "--no-head-sync", "--", "sh", "-c", ": pass for 999"],
        undefined,
        { env: { DRIVE_PR_STOP_GRACE_SEC: "1" } },
      );
      // Past the takeover the gate finds the PR merged.
      expectSpawnExit({ ...r, stdout: null }, 5);
      expect(r.stderr).toContain("driver is WEDGED; stopping it");
      expect(r.stderr).toContain(
        "ran reconcile-replied-threads.ts before the first triage",
      );
      expect(r.stderr).toContain("takeover: recorded in the drive state");
      // The stop witnessed the holder gone before the takeover went on.
      expect(await pollUntil(() => !alive(owner.pid), 200)).toBe(true);
      const after = JSON.parse((await state(stateDir, ["get", "999"])).stdout);
      expect(after.takeovers).toHaveLength(1);
      const record = after.takeovers[0];
      expect(record.verdict).toBe("WEDGED");
      expect(record.reopened).toEqual(["PRRT_h"]);
      expect(record.fromActor).toBe(record.toActor);
      // Reopened: held again unconfirmed, which claim-held refuses until a
      // pass confirms the fix or replies afresh.
      const reheld = after.held.find(
        (h: { key: string }) => h.key === "PRRT_h",
      );
      expect(reheld?.round).toBe(-1);
    } finally {
      owner.kill();
      await owner.exited;
    }
  }, 120_000);

  it("refuses a dead holder on this machine while its tree holds leftovers", async () => {
    const tree = trackedLinkedTree("takeover-leftovers");
    writeFileSync(join(tree, "stranded.txt"), "unfinished fix\n");
    const { dir, stateDir } = writeFixture(
      { prState: "MERGED" },
      scratchClean.dir,
    );
    plantPrLock(stateDir, await deadPid(), tree);
    await progressAt(stateDir, new Date().toISOString());
    const r = await runDriveIn(dir, stateDir, [
      "--take-over",
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      ": pass for 999",
    ]);
    expectSpawnExit({ ...r, stdout: null }, 11);
    expect(r.stderr).toContain("DEAD_WITH_LEFTOVERS");
    expect(r.stderr).toContain("uncommitted changes");
    expect(r.stderr).toContain("Push or discard them first");
  });
});
