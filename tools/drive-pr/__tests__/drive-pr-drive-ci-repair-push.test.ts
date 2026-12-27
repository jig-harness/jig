/**
 * drive-pr suite: drive.ts after a CI-repair pass that ended with a non-zero
 * exit. A pass that moved the pull request's head first is gated on that head;
 * an unmoved or unreadable head, or an unwitnessed kill, stops the drive, and
 * a pull request that is no longer open ends it as such.
 * Shared fixtures live in drive-pr-harness.ts and drive-loop-harness.ts.
 */

import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { settleFailedRepair } from "../../../packages/harness/src/skills/drive-pr/lib/driver/ci-repair-pass.ts";
import { PUSH_HOLD_TIMEOUT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import type { DriveRoundContext } from "../../../packages/harness/src/skills/drive-pr/lib/driver/round-context.ts";
import { readProbeStop } from "../../../packages/harness/src/skills/drive-pr/lib/status/probe-stop.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { FAILING_RUN } from "./drive-loop-harness.ts";
import {
  DORMANT_ARM,
  gitCleanEnv,
  makeScratchRepo,
  REVIEWER_RUN,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

useDrivePrSuite();

// Each drive runs a real driver, a pass and several status reads.
setDefaultTimeout(120_000);

/** Shell steps that move the pull request to a head whose checks are green. */
const PUSH_FIX = `git reset --hard "$FIXED_HEAD"
for name in pr-view check-runs issue-comments; do
  cp "$FIXED_EVIDENCE/$name.json" "$DRIVE_PR_FIXTURES/$name.json"
done`;

/** Drive a converged red head with a pass that runs `body`. */
async function driveRepair(
  name: string,
  body: string,
  opts: {
    flags?: string[];
    env?: Record<string, string>;
    holdPush?: boolean;
  } = {},
) {
  const tree = makeScratchRepo(name);
  const git = (...args: string[]) => {
    const spawn = Bun.spawnSync(["git", ...args], {
      cwd: tree.dir,
      env: gitCleanEnv(),
    });
    expectSpawnExit(spawn, 0);
    return spawn.stdout.toString().trim();
  };
  git("commit", "--allow-empty", "-qm", "CI repair");
  const pushedHead = git("rev-parse", "HEAD");
  git("reset", "--hard", tree.head);
  const red = writeFixture(
    {
      threads: [],
      head: tree.head,
      reviewedSha: tree.head,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
    },
    tree.dir,
  );
  const green = writeFixture({ head: pushedHead }, tree.dir);
  if (opts.holdPush === true)
    await appendDirective(
      join(red.dir, "drive-mailbox"),
      "999",
      "test",
      "hold-push",
    );
  const result = await runDriveIn(
    red.dir,
    red.stateDir,
    [
      "--keep-draft",
      "--no-head-sync",
      ...(opts.flags ?? []),
      "--",
      "sh",
      "-c",
      `: pass for 999\n${body}`,
    ],
    tree.dir,
    {
      env: {
        // Two repairs, so a spent budget cannot explain a re-gate.
        DRIVE_PR_CI_REPAIR_ROUNDS: "2",
        FIXED_HEAD: pushedHead,
        FIXED_EVIDENCE: green.dir,
        ...(opts.env ?? {}),
      },
    },
  );
  return { result, head: tree.head, pushedHead };
}

describe("drive.ts after a failed CI-repair pass", () => {
  it("gates the head the pass pushed before its deadline killed it", async () => {
    const { result, head, pushedHead } = await driveRepair(
      "ci-repair-push-kill",
      `${PUSH_FIX}\nsleep 120`,
      { flags: ["--pass-timeout", "15"] },
    );
    expect(result.stderr).toContain(
      `ended with exit 124, but the pull request moved from ${head} to ${pushedHead}`,
    );
    expect(result.stderr).not.toContain("FINAL_CI_FAILURE");
    expect(result.stderr.match(/Charged CI repair/g)?.length).toBe(1);
    expectSpawnExit({ ...result, stdout: null }, 0);
  });

  for (const [name, body, reason] of [
    ["did not move the head", "exit 7", "failed with exit 7; stopping"],
    [
      "left a head that cannot be read",
      `git reset --hard "$FIXED_HEAD"; rm "$DRIVE_PR_FIXTURES/pr-view.json"; exit 7`,
      "failed with exit 7 and the pull request's head could not be read",
    ],
  ] as const) {
    it(`stops for /fix-ci when the pass ${name}`, async () => {
      const { result } = await driveRepair("ci-repair-failed", body);
      expectSpawnExit({ ...result, stdout: null }, 1);
      const probe = readProbeStop(result.stderr);
      expect(probe).toMatchObject({
        state: "FINAL_CI_FAILURE",
        failure: "tool",
      });
      expect(probe?.reason).toContain(reason);
      expect(probe?.reason).toContain("stopping for /fix-ci by hand");
      expect(result.stderr.match(/Charged CI repair/g)?.length).toBe(1);
    });
  }

  for (const state of ["CLOSED", "MERGED"] as const)
    for (const [where, live] of [
      ["the same head", "a".repeat(40)],
      ["a moved head", "b".repeat(40)],
    ] as const)
      it(`reports the pull request ${state} on ${where}, not a CI stop`, async () => {
        const outcome = await settleFailedRepair(
          { pr: "999", held: [] } as unknown as DriveRoundContext,
          "a".repeat(40),
          { code: 7 },
          () => Promise.resolve(ok({ state, head: live, held: false })),
        );
        expect(outcome).toBe(5);
      });

  it("stops without reading the head when the kill was not witnessed", async () => {
    let reads = 0;
    const outcome = await settleFailedRepair(
      { pr: "999", held: [] } as unknown as DriveRoundContext,
      "a".repeat(40),
      { code: 124, unwitnessed: true },
      () => {
        reads += 1;
        return Promise.resolve(
          ok({ state: "OPEN", head: "b".repeat(40), held: false }),
        );
      },
    );
    expect(outcome).toBe(1);
    expect(reads).toBe(0);
  });

  it("waits out and retries a CI-repair push held by a hold-push directive, without charging it", async () => {
    const writer = join(
      import.meta.dir,
      "drive-pr-push-held-finish-fixtures.ts",
    );
    const heldFinish = `'${process.execPath}' '${writer}' || exit 70`;
    const body = [
      'if [ ! -e "$DRIVE_PR_FIXTURES/repair-runs" ]; then',
      '  echo run > "$DRIVE_PR_FIXTURES/repair-runs"',
      `  ${heldFinish}`,
      '  echo "HELD_REPAIR_PASS" >&2',
      "  exit 17",
      "fi",
      'echo run >> "$DRIVE_PR_FIXTURES/repair-runs"',
      'echo "RETRIED_REPAIR_PASS" >&2',
      PUSH_FIX,
      "exit 0",
    ].join("\n");
    const { result } = await driveRepair("ci-repair-held", body, {
      env: { DRIVE_PR_CI_REPAIR_ROUNDS: "1" },
    });
    expect(result.stderr).toContain("CI-repair pass's push on round");
    expect(result.stderr).toContain(
      "was held by a mailbox hold-push directive; hold already cleared — re-running the round",
    );
    expect(result.stderr).toContain("HELD_REPAIR_PASS");
    expect(result.stderr).toContain("RETRIED_REPAIR_PASS");
    expect(result.stderr.match(/Charged CI repair/g)?.length).toBe(1);
    expect(result.stderr.match(/Running CI-repair pass 1\/1/g)?.length).toBe(2);
    expectSpawnExit({ ...result, stdout: null }, 0);
  });

  it("ends a held CI-repair push wait with PUSH_HOLD_TIMEOUT without charging it", async () => {
    const writer = join(
      import.meta.dir,
      "drive-pr-push-held-finish-fixtures.ts",
    );
    const heldFinish = `'${process.execPath}' '${writer}' || exit 70`;
    const { result } = await driveRepair(
      "ci-repair-held-timeout",
      `${heldFinish}; exit 17`,
      {
        holdPush: true,
        env: {
          DRIVE_PR_CI_REPAIR_ROUNDS: "1",
          DRIVE_PR_PAUSE_MAX_SEC: "1",
        },
      },
    );
    expectSpawnExit({ ...result, stdout: null }, PUSH_HOLD_TIMEOUT_EXIT);
    expect(result.stderr).toContain("push remained held");
    expect(result.stderr).not.toContain("Charged CI repair");
  });
});
