import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import {
  REVIEWER_RUN,
  DORMANT_ARM,
  scratchClean,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { FAILING_RUN, PASS_TASK } from "./drive-loop-harness.ts";
import { runDrive } from "./scratch-policy.ts";
import {
  NO_REPAIR,
  DIAGNOSING_DRIVE_TIMEOUT,
  driveWithRepairSetting,
} from "./final-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

describe("drive.ts loop control", () => {
  it(
    "spends the repository's drive.ci_repair_rounds",
    async () => {
      const r = await driveWithRepairSetting({});
      expect(r.stderr).toContain("Running CI-repair pass 1/1");
      expect(r.stderr).toContain("TASK=ci-diagnose");
      expectSpawnExit({ ...r, stdout: null }, CI_REPAIR_SPENT_EXIT);
    },
    DIAGNOSING_DRIVE_TIMEOUT,
  );

  it("lets DRIVE_PR_CI_REPAIR_ROUNDS override drive.ci_repair_rounds for one run", async () => {
    const r = await driveWithRepairSetting(NO_REPAIR);
    expect(r.stderr).toContain("stopping for /fix-ci");
    expect(r.stderr).not.toContain("Running CI-repair pass");
    expectSpawnExit({ ...r, stdout: null }, 1);
  });

  it("stops on a malformed drive.ci_repair_rounds rather than guessing a budget", async () => {
    const r = await driveWithRepairSetting({}, "two");
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain("drive.ci_repair_rounds");
    expect(r.stderr).toContain("must be a whole number of at least 0");
    expect(r.stderr).not.toContain("Running CI-repair pass");
    expect(r.stderr).not.toContain("TASK=ci-");
  });

  it("--dry-run against a converged PR with a red final verdict previews the CI-repair pass", async () => {
    // Unlike case 9 (PR_CONFLICTING), this preview lives inside CONVERGED
    // (code 3) handling. `UNRECONCILED_STOPPERS` (drive-status.ts) only
    // withholds certification for codes {2,7,8,9,10} under `--no-count` —
    // code 3 is explicitly exempted (see its own `convergedUnswept` guard,
    // a narrower and different condition) — so a `--dry-run` probe's
    // `--no-count --once` flags never stood between this branch and a real
    // CONVERGED verdict the way they did for case 9's. This pins the preview
    // the way its sibling (the CONFLICTING dry-run test above) is pinned;
    // there is no reachability bug here, only coverage.
    const r = await runDrive(
      {
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
      },
      [
        "--dry-run",
        "--keep-draft",
        "--no-head-sync",
        "--",
        "sh",
        "-c",
        // `PASS_TASK` alone never echoes an unconditional marker, so
        // `not.toContain('RAN_THE_PASS')` against it can't fail either way —
        // it'd read the same whether the pass ran or not. This adds one
        // (`RAN_THE_PASS`) while keeping the task echo, so the assertion
        // below actually pins that the pass was never invoked.
        'echo "pass for 999: RAN_TH""E_PASS TASK=$DRIVE_PR_ROUND_TASK DETAIL=$DRIVE_PR_ROUND_TASK_DETAIL" >&2; exit 0',
      ],
      undefined,
      { env: { DRIVE_PR_CI_REPAIR_ROUNDS: "1" } },
    );
    expect(r.stderr).toContain(
      "(dry-run) would run a CI-repair pass for: code-quality-and-build",
    );
    expect(r.exitCode).toBe(1);
    expect(r.stderr).not.toContain("RAN_THE_PASS");
    expect(r.stderr).not.toContain("TASK=ci-repair");
  });

  it("does not spend CI-repair budget on a verdict that names no failing check", async () => {
    // `unknown:`/unreadable is an absence of evidence, not evidence of
    // failure — a /fix-ci pass handed no run and no check name has nothing to
    // work from, so this must take the stop directly even with budget left.
    const r = await runDrive(
      {
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        statusesUnreadable: true,
      },
      ["--keep-draft", "--no-head-sync", "--", ...PASS_TASK],
      undefined,
      { env: { DRIVE_PR_CI_REPAIR_ROUNDS: "2" } },
    );
    expect(r.stderr).toContain("stopping for /fix-ci");
    expect(r.stderr).not.toContain("TASK=ci-repair");
    expect(r.exitCode).toBe(1);
  });

  it("never leaks a repair task into an ordinary review round", async () => {
    // An operator (or an outer driver) with the variable exported must not
    // turn a round that has live findings into a repair round — the pass
    // would skip triage entirely and leave those findings unanswered.
    const r = await runDrive(
      {
        threads: [{ id: "PRRT_leak", path: "a.ts", bot: true }],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
      },
      [
        "--keep-draft",
        "--no-head-sync",
        "--max-rounds",
        "1",
        "--",
        ...PASS_TASK,
      ],
      undefined,
      {
        env: {
          DRIVE_PR_ROUND_TASK: "ci-repair",
          DRIVE_PR_ROUND_TASK_DETAIL: "inherited noise",
        },
      },
    );
    // The complete echoed line, not merely `toContain('TASK=')`: that
    // substring also matches `TASK=ci-repair`, so it cannot
    // tell a genuinely CLEARED pair from one the driver merely replaced with
    // some other non-empty noise — only pinning both variables empty proves
    // the leak is closed, not just that these two particular values didn't
    // survive.
    expect(r.stderr).toContain("pass for 999: TASK= DETAIL=");
    expect(r.stderr).not.toContain("TASK=ci-repair");
    expect(r.stderr).not.toContain("DETAIL=inherited noise");
  });
});
