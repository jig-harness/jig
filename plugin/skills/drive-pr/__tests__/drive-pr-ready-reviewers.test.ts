/**
 * drive-pr suite: a drive that converges on a Ready pull request waits for the
 * reviewers `review.draft_skipping_reviewers` names, which marking a draft
 * Ready summons, before it reports convergence
 * (`scripts/lib/driver/ready-reviewers.ts`).
 *
 * The forge is a fixture directory. Marking Ready does not add its timeline
 * event, so a test plays the reviewer by writing that event and the reviewer's
 * check run once the stub has seen `gh pr ready` (or, for a re-armed drive,
 * before it starts), and the drive's own polls pick them up.
 */
import { describe, expect, it } from "bun:test";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type CheckRunFixture,
  type Fixture,
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import {
  PASS_LOUD,
  PASS_NOOP,
  pollUntil,
  spawnDriveIn,
} from "./drive-loop-harness.ts";

useDrivePrSuite();

const writeFixture = (f: Fixture) => rawFixture(f, scratchClean.dir);

const SKIPPER = "coderabbitai";
/** When the stub's Ready mark is taken to have happened. */
const READY_AT = "2026-11-11T08:00:00Z";
const BEFORE_READY = "2026-11-11T07:00:00Z";
const AFTER_READY = "2026-11-11T09:00:00Z";

const skipperRun = (
  started: string,
  over: Partial<CheckRunFixture> = {},
): CheckRunFixture => ({
  name: "CodeRabbit",
  app: SKIPPER,
  status: "completed",
  conclusion: "success",
  title: "Review completed",
  started,
  ...over,
});

const draftSkip = skipperRun(BEFORE_READY, {
  conclusion: "skipped",
  title: "Review skipped: draft pull request",
});

const readyEvent = [
  {
    event: "ready_for_review",
    created_at: READY_AT,
    actor: { login: "drive-user" },
  },
];

/** Replace a fixture file atomically, so a poll never reads half of it. */
function replace(dir: string, name: string, text: string): void {
  writeFileSync(join(dir, `${name}.next`), text);
  renameSync(join(dir, `${name}.next`), join(dir, name));
}

/** Take another fixture's served file as this one's: the forge's answer changed. */
function adopt(dir: string, other: { dir: string }, name: string): void {
  copyFileSync(join(other.dir, name), join(dir, `${name}.next`));
  renameSync(join(dir, `${name}.next`), join(dir, name));
}

const converged = (over: Partial<Fixture> = {}): Fixture => ({
  threads: [],
  reviewedSha: scratchClean.head,
  head: scratchClean.head,
  isDraft: true,
  ...over,
});

/** The default review runs plus `extra`, as a fixture's `checkRuns`. */
const runsWith = (...extra: CheckRunFixture[]): CheckRunFixture[] => [
  {
    name: "AI review (shadow)",
    status: "completed",
    conclusion: "neutral",
    app: "example-review",
  },
  {
    name: "AI review",
    status: "completed",
    conclusion: "skipped",
    app: "github-actions",
  },
  ...extra,
];

interface Driven {
  exitCode: number;
  stderr: string;
  dir: string;
}

/**
 * Drive the fixture to its end. `during` runs once the stub has recorded the
 * Ready mark, playing the forge's side.
 */
async function drive(
  f: Fixture,
  opts: {
    apps?: unknown;
    wait?: string;
    args?: string[];
    pass?: string[];
    /** Runs on the written fixture before the drive starts. */
    before?: (dir: string) => void;
    during?: (
      dir: string,
      waiting: () => Promise<void>,
    ) => void | Promise<void>;
  } = {},
): Promise<Driven> {
  const { dir, stateDir } = writeFixture(f);
  opts.before?.(dir);
  const env: Record<string, string> = {
    DRIVE_PR_READY_REVIEW_WAIT: opts.wait ?? "60",
  };
  if (opts.apps === null) env.JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS = "";
  else if (opts.apps !== undefined)
    env.JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS = JSON.stringify(opts.apps);
  const proc = spawnDriveIn(
    dir,
    stateDir,
    ["--no-head-sync", ...(opts.args ?? []), "--", ...(opts.pass ?? PASS_NOOP)],
    undefined,
    { env },
  );
  const settled = Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (opts.during !== undefined) {
    const seen = await pollUntil(
      () => existsSync(join(dir, "ready-calls")),
      2400,
    );
    expect(seen).toBe(true);
    // The drive's own log says when it is waiting, so the reviewer reports
    // after that and not by luck of timing.
    const waiting = async () => {
      const said = await pollUntil(
        () =>
          [...new Bun.Glob("**/drive-pr-999.log").scanSync(stateDir)].some(
            (log) =>
              readFileSync(join(stateDir, log), "utf8").includes(
                "waiting for the reviewers that skip drafts",
              ),
          ),
        2400,
      );
      expect(said).toBe(true);
    };
    await opts.during(dir, waiting);
  }
  const [stderr, exitCode] = await settled;
  return { dir, stderr, exitCode };
}

const result = (r: Driven) => ({ ...r, stdout: "" });

describe("a drive that marks a draft Ready waits for the reviewers that skip drafts", () => {
  it("does not converge while a named reviewer never reports", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      wait: "1",
    });
    expectSpawnExit(result(r), 4);
    expect(readFileSync(join(r.dir, "ready-calls"), "utf8").trim()).toBe("999");
    expect(r.stderr).toContain(SKIPPER);
    expect(r.stderr).toContain("DRIVE_PR_READY_REVIEW_WAIT");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("stops on the first missing report when the wait is 0", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      wait: "0",
    });
    expectSpawnExit(result(r), 4);
    expect(r.stderr).not.toContain("waiting for");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("converges once the reviewer reports with nothing to fix", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      during: async (dir, waiting) => {
        await waiting();
        replace(dir, "timeline.json", JSON.stringify(readyEvent));
        adopt(
          dir,
          writeFixture(
            converged({
              checkRuns: runsWith(skipperRun(AFTER_READY)),
            }),
          ),
          "check-runs.json",
        );
      },
    });
    expectSpawnExit(result(r), 0);
    expect(r.stderr).toContain("converged after");
  }, 120_000);

  it("works the findings the reviewer posts, and does not converge while they are open", async () => {
    const withFinding = writeFixture(
      converged({
        threads: [{ id: "PRRT_late", path: "a.ts", bot: true }],
        checkRuns: runsWith(skipperRun(AFTER_READY)),
      }),
    );
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      pass: PASS_LOUD,
      args: ["--max-rounds", "1"],
      during: async (dir, waiting) => {
        await waiting();
        replace(dir, "timeline.json", JSON.stringify(readyEvent));
        adopt(dir, withFinding, "check-runs.json");
        adopt(dir, withFinding, "threads.json");
      },
    });
    expectSpawnExit(result(r), 6);
    expect(r.stderr).toContain("RAN_THE_PASS");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("waits again on an already-Ready pull request whose reviewer has not run since Ready", async () => {
    const f = converged({
      isDraft: false,
      checkRuns: runsWith(skipperRun(BEFORE_READY)),
    });
    const stale = await drive(f, {
      apps: [SKIPPER],
      wait: "1",
      before: (dir) =>
        replace(dir, "timeline.json", JSON.stringify(readyEvent)),
    });
    expectSpawnExit(result(stale), 4);
    expect(stale.stderr).toContain(SKIPPER);
    expect(stale.stderr).not.toContain("converged after");
    expect(existsSync(join(stale.dir, "ready-calls"))).toBe(false);
  }, 120_000);

  it("converges once when the reviewer already ran since Ready, after one re-gate", async () => {
    const r = await drive(
      converged({
        isDraft: false,
        checkRuns: runsWith(skipperRun(AFTER_READY)),
      }),
      {
        apps: [SKIPPER],
        wait: "1",
        before: (dir) =>
          replace(dir, "timeline.json", JSON.stringify(readyEvent)),
      },
    );
    expectSpawnExit(result(r), 0);
    // The reviewer could have completed between the converged gate and this
    // check, so the first positive observation gates once more.
    expect(r.stderr).toContain("gating once more to read what they posted");
    expect(r.stderr).toContain("converged after");
  }, 120_000);

  it("fails closed when the base policy cannot be read and no trusted list names the reviewers", async () => {
    const r = await drive(
      converged({
        isDraft: false,
        checkRuns: runsWith(skipperRun(AFTER_READY)),
      }),
      {
        apps: null,
        wait: "1",
        before: (dir) =>
          replace(dir, "timeline.json", JSON.stringify(readyEvent)),
      },
    );
    expectSpawnExit(result(r), 1);
    expect(r.stderr).toContain("fails closed");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("does not converge over a named secondary reviewer's summary-only findings", async () => {
    const body = readFileSync(
      join(
        import.meta.dir,
        "fixtures",
        "coderabbit",
        "current-outside-diff.md",
      ),
      "utf8",
    );
    const r = await drive(
      converged({
        isDraft: false,
        checkRuns: runsWith(skipperRun(AFTER_READY)),
        reviews: [
          {
            id: 1,
            user: { login: "coderabbitai[bot]" },
            state: "COMMENTED",
            commit_id: scratchClean.head,
            submitted_at: AFTER_READY,
            body,
          },
        ],
      }),
      {
        apps: [SKIPPER],
        pass: PASS_LOUD,
        args: ["--max-rounds", "1"],
        before: (dir) =>
          replace(dir, "timeline.json", JSON.stringify(readyEvent)),
      },
    );
    expectSpawnExit(result(r), 6);
    expect(r.stderr).toContain("RAN_THE_PASS");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("stops at once when the reviewer answers that it will not review the head", async () => {
    const r = await drive(
      converged({
        isDraft: false,
        checkRuns: runsWith(
          skipperRun(AFTER_READY, {
            conclusion: "skipped",
            title: "Review skipped: manual review required",
          }),
        ),
      }),
      {
        apps: [SKIPPER],
        before: (dir) =>
          replace(dir, "timeline.json", JSON.stringify(readyEvent)),
      },
    );
    expectSpawnExit(result(r), 4);
    expect(r.stderr).toContain("Waiting brings no review");
    expect(r.stderr).not.toContain("waiting for the reviewers");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("converges as before when no reviewer is named", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [],
      wait: "0",
    });
    expectSpawnExit(result(r), 0);
    expect(r.stderr).not.toContain("re-run");
    // The fixture's base policy cannot be read, which the drive says rather
    // than let it pass for a policy that names nobody.
    expect(r.stderr).toContain("names no reviewer to wait for");
  }, 120_000);

  it("converges as before on a draft the drive keeps", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      wait: "0",
      args: ["--keep-draft"],
    });
    expectSpawnExit(result(r), 0);
    expect(existsSync(join(r.dir, "ready-calls"))).toBe(false);
  }, 120_000);

  it("treats a Ready mark the timeline has not shown yet as not reported", async () => {
    // The reviewer's run is newer than anything, but the timeline has no
    // ready_for_review event: right after this drive's own mark that is the
    // forge lagging, not a pull request that never was a draft.
    const r = await drive(
      converged({ checkRuns: runsWith(skipperRun(AFTER_READY)) }),
      { apps: [SKIPPER], wait: "1" },
    );
    expectSpawnExit(result(r), 4);
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);

  it("never converges when the timeline cannot be read", async () => {
    const r = await drive(converged({ checkRuns: runsWith(draftSkip) }), {
      apps: [SKIPPER],
      wait: "1",
      during: (dir) => writeFileSync(join(dir, "timeline-unreachable"), ""),
    });
    expectSpawnExit(result(r), 1);
    expect(r.stderr).toContain("could not be read to have reported");
    expect(r.stderr).not.toContain("converged after");
  }, 120_000);
});
