/**
 * drive-pr suite: what a stall's stop records — `round-budget.ts`'s
 * `recordStallOutcome`. The CI hold deadlock name needs positive evidence on
 * both sides: local commits the pull request head lacks, and a failing check
 * the gate's fresh CI read names on that head — a wait over checks that are
 * merely queued or running clears on its own and is not one. A pull request
 * head the clone cannot read falls back to the normal upstream-relative
 * measurement of the stop's left work, so an unreadable probe never records
 * "no work" over commits the remote lacks.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  checkRunCompletionFrom,
  completedStatusNames,
  pendingCheckRunNamesFrom,
  pendingStatusNames,
  unsettledStatusNames,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/check-completion.ts";
import {
  gitCleanEnv,
  makeScratchRepo,
  SCRIPTS,
  tmpRoot,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

const HELD = { state: "CI_HOLD_WAIT", reason: "the CI hold is not ready" };

let sequence = 0;

/**
 * A scratch repo whose HEAD is one commit ahead of its upstream, as a drive
 * whose passes committed a repair the CI hold refused to push: the pull
 * request head is the commit the upstream ref names.
 */
function repoAheadOfUpstream(name: string): { dir: string; prHead: string } {
  const repo = makeScratchRepo(name);
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: repo.dir,
      env: gitCleanEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
  const prHead = git("rev-parse", "HEAD~1");
  expectSpawnExit(prHead, 0);
  const head = prHead.stdout.toString().trim();
  expectSpawnExit(git("remote", "add", "origin", "."), 0);
  expectSpawnExit(git("update-ref", "refs/remotes/origin/main", head), 0);
  expectSpawnExit(git("branch", "--set-upstream-to=origin/main"), 0);
  return { dir: repo.dir, prHead: head };
}

/**
 * Run `recordStallOutcome` in a subprocess from `dir`, the driven tree, and
 * read back what it recorded on the driver runtime. The probe runs outside
 * the repo so its own file is never an untracked edit the measurement reads.
 */
async function stallOutcome(
  dir: string,
  status: Record<string, unknown>,
): Promise<{
  stallFinish: { state: string; reason: string } | null;
  stopLeftWork: { leftWork: boolean; tree: string } | null;
  stderr: string;
}> {
  const probeDir = join(tmpRoot, `stall-outcome-${++sequence}`);
  mkdirSync(probeDir, { recursive: true });
  const script = join(probeDir, "probe.ts");
  writeFileSync(
    script,
    [
      `import { recordStallOutcome } from ${JSON.stringify(join(SCRIPTS, "lib", "driver", "round-budget.ts"))};`,
      `import { driverRuntime } from ${JSON.stringify(join(SCRIPTS, "lib", "driver", "runtime.ts"))};`,
      `await recordStallOutcome(${JSON.stringify(status)}, ${JSON.stringify(HELD)});`,
      "console.log(JSON.stringify({",
      "  stallFinish: driverRuntime.stallFinish,",
      "  stopLeftWork: driverRuntime.stopLeftWork,",
      "}));",
    ].join("\n"),
  );
  const r = Bun.spawnSync([process.execPath, script], {
    cwd: dir,
    env: gitCleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0);
  return {
    ...JSON.parse(r.stdout.toString()),
    stderr: r.stderr.toString(),
  };
}

describe("what a stall's stop records", () => {
  const ALL_REQUIRED = ["code-quality-and-build", "tests", "Schema gate"];

  it("names the CI hold deadlock when a required check failed and every required check completed", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-deadlock");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["tests"],
      failingCheckRunNames: ["tests"],
      failingStatusNames: [],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      unsettledCheckRunNames: [],
      unsettledStatusNames: [],
      completedCheckRunNames: ALL_REQUIRED,
      completedStatusNames: [],
    });
    expect(out.stallFinish).toMatchObject({ state: "CI_HOLD_DEADLOCK" });
    expect(out.stopLeftWork?.leftWork).toBe(true);
    expect(out.stderr).toContain("CI hold deadlock");
  });

  it("names the CI hold deadlock when a required commit status failed (case-insensitive) and every required check completed", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-deadlock-status");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["Tests"],
      failingCheckRunNames: [],
      failingStatusNames: ["Tests"],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      unsettledCheckRunNames: [],
      unsettledStatusNames: [],
      completedCheckRunNames: ["code-quality-and-build", "Schema gate"],
      completedStatusNames: ["Tests"],
    });
    expect(out.stallFinish).toMatchObject({ state: "CI_HOLD_DEADLOCK" });
    expect(out.stderr).toContain("CI hold deadlock");
  });

  it("keeps the wait ordinary when only an optional check failed while a required check is still queued or running", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-optional-failure");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["optional-lint"],
      failingCheckRunNames: ["optional-lint"],
      failingStatusNames: [],
      pendingCheckRunNames: ["Schema gate"],
      pendingStatusNames: [],
      unsettledCheckRunNames: ["Schema gate"],
      unsettledStatusNames: [],
      completedCheckRunNames: [
        "optional-lint",
        "code-quality-and-build",
        "tests",
      ],
      completedStatusNames: [],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stopLeftWork?.leftWork).toBe(true);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });

  it("keeps the wait ordinary when only an optional check failed even if all required checks completed", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-optional-only");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["optional-lint"],
      failingCheckRunNames: ["optional-lint"],
      failingStatusNames: [],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      unsettledCheckRunNames: [],
      unsettledStatusNames: [],
      completedCheckRunNames: ["optional-lint", ...ALL_REQUIRED],
      completedStatusNames: [],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });

  it("keeps the wait ordinary when a required check failed but another required check is still queued or running", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-required-pending");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["tests"],
      failingCheckRunNames: ["tests"],
      failingStatusNames: [],
      pendingCheckRunNames: ["Schema gate"],
      pendingStatusNames: [],
      unsettledCheckRunNames: ["Schema gate"],
      unsettledStatusNames: [],
      completedCheckRunNames: ["code-quality-and-build", "tests"],
      completedStatusNames: ["Schema gate"],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stopLeftWork?.leftWork).toBe(true);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });

  it("keeps the wait ordinary when a required check failed but another required check has not completed yet", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-required-missing");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["tests"],
      failingCheckRunNames: ["tests"],
      failingStatusNames: [],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      unsettledCheckRunNames: [],
      unsettledStatusNames: [],
      completedCheckRunNames: ["code-quality-and-build", "tests"],
      completedStatusNames: [],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });

  it("keeps the wait ordinary when a required commit status failed but a check run of the same check is pending", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-status-superseded-pending");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["tests"],
      failingCheckRunNames: [],
      failingStatusNames: ["tests"],
      pendingCheckRunNames: ["tests"],
      pendingStatusNames: [],
      unsettledCheckRunNames: ["tests"],
      unsettledStatusNames: [],
      completedCheckRunNames: ["code-quality-and-build", "Schema gate"],
      completedStatusNames: ["tests"],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });

  it("keeps the wait ordinary while no check has failed on the head", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-ordinary-wait");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: [],
      failingCheckRunNames: [],
      failingStatusNames: [],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      unsettledCheckRunNames: [],
      unsettledStatusNames: [],
      completedCheckRunNames: ALL_REQUIRED,
      completedStatusNames: [],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stopLeftWork?.leftWork).toBe(true);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });

  it("reads no failing check from an unreadable CI listing, and no deadlock either", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-unreadable-ci");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: null,
      failingCheckRunNames: null,
      failingStatusNames: null,
      pendingCheckRunNames: null,
      pendingStatusNames: null,
      completedCheckRunNames: null,
      completedStatusNames: null,
    });
    expect(out.stallFinish).toEqual(HELD);
  });

  it("measures the stop's left work against the upstream when the pull request head is unreadable", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-unreadable-head");
    const out = await stallOutcome(repo.dir, {
      // A head no local object answers: the PR-head-relative probe cannot
      // measure, so the deadlock's own evidence is missing and the left-work
      // reading falls back to the upstream, which sees the stranded commit.
      head: { api: "e".repeat(40) },
      failingCheckNames: ["tests"],
      failingCheckRunNames: ["tests"],
      failingStatusNames: [],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      unsettledCheckRunNames: [],
      unsettledStatusNames: [],
      completedCheckRunNames: ALL_REQUIRED,
      completedStatusNames: [],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stopLeftWork?.leftWork).toBe(true);
    expect(out.stderr).toContain(
      "could not read local commits against the pull request head",
    );
  });

  it("keeps the wait ordinary when a completed commit status shares a name with a cancelled or skip-only check run", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-unsettled-check-run");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["tests"],
      failingCheckRunNames: ["tests"],
      failingStatusNames: [],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      unsettledCheckRunNames: ["Schema gate"],
      unsettledStatusNames: [],
      completedCheckRunNames: ["code-quality-and-build", "tests"],
      completedStatusNames: ["Schema gate"],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });

  it("keeps the wait ordinary when a completed check run shares a name with an aborted commit status", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-unsettled-status");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["tests"],
      failingCheckRunNames: ["tests"],
      failingStatusNames: [],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      unsettledCheckRunNames: [],
      unsettledStatusNames: ["schema gate"],
      completedCheckRunNames: ALL_REQUIRED,
      completedStatusNames: [],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });

  it("fails closed when unsettled check-name lists are absent from the status payload", async () => {
    const repo = repoAheadOfUpstream("stall-outcome-missing-unsettled");
    const out = await stallOutcome(repo.dir, {
      head: { api: repo.prHead },
      failingCheckNames: ["tests"],
      failingCheckRunNames: ["tests"],
      failingStatusNames: [],
      pendingCheckRunNames: [],
      pendingStatusNames: [],
      completedCheckRunNames: ALL_REQUIRED,
      completedStatusNames: [],
    });
    expect(out.stallFinish).toEqual(HELD);
    expect(out.stderr).not.toContain("CI hold deadlock");
  });
});

describe("pending and completed check-name extraction", () => {
  const run = (
    id: number,
    name: string,
    status: string,
    conclusion: string | null,
    app = "github-actions",
  ) => ({
    id,
    name,
    app,
    status,
    conclusion,
    title: "",
    started: "",
    suiteId: null,
  });

  it("treats trailing skips behind a completed run as completed, but skip-only or multi-app pending as unsettled", () => {
    const testsPass = run(1, "tests", "completed", "success");
    const testsSkip = run(2, "tests", "completed", "skipped");
    const skipOnly = run(3, "skip-only", "completed", "skipped");
    const dualA = run(4, "dual-app", "completed", "success", "app-a");
    const dualB = run(5, "dual-app", "in_progress", null, "app-b");
    const cancelled = run(6, "cancelled-check", "completed", "cancelled");
    const own = [testsPass, testsSkip, skipOnly, dualA, dualB, cancelled];
    const latest = [testsSkip, skipOnly, dualA, dualB, cancelled];
    const pending = [dualB];
    expect(pendingCheckRunNamesFrom(pending, false)).toEqual(["dual-app"]);
    expect(pendingCheckRunNamesFrom(pending, true)).toBeNull();
    expect(
      checkRunCompletionFrom(
        own,
        false,
        [],
        new Set(["dual-app", "cancelled-check"]),
        latest,
      ),
    ).toEqual({
      completed: ["tests"],
      unsettled: ["dual-app", "cancelled-check", "skip-only"],
    });
    expect(checkRunCompletionFrom(own, true, [], new Set(), latest)).toEqual({
      completed: null,
      unsettled: null,
    });
    expect(checkRunCompletionFrom(own, false, null, new Set(), latest)).toEqual(
      {
        completed: null,
        unsettled: null,
      },
    );
  });

  it("separates pending, completed, and aborted legacy commit statuses", () => {
    const statuses = [
      { context: "tests", state: "failure", description: "failed" },
      { context: "build", state: "success", description: "ok" },
      { context: "lint", state: "pending", description: "running" },
      { context: "aborted", state: "error", description: "build was aborted" },
    ];
    expect(pendingStatusNames(statuses)).toEqual(["lint"]);
    expect(unsettledStatusNames(statuses)).toEqual(["lint", "aborted"]);
    expect(completedStatusNames(statuses)).toEqual(["tests", "build"]);
    expect(pendingStatusNames(null)).toBeNull();
    expect(unsettledStatusNames(null)).toBeNull();
    expect(completedStatusNames(null)).toBeNull();
  });
});
