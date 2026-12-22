/**
 * drive-pr suite: a required check whose runs on the head that count are all
 * completed skips, such as a label event's run on a workflow that skips the
 * required job. Before the hold is first added every run counts; after a
 * release only the runs after it. The drive stops under
 * `skipped-required-run`, naming the check and its skipped run, instead of
 * waiting with CI_HOLD_WAIT for a run no event starts; a newer queued or
 * running run still waits.
 */
import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { CheckRunLite } from "../../../packages/harness/src/skills/drive-pr/lib/ci-hold.ts";
import { holdParkReason } from "../../../packages/harness/src/skills/drive-pr/lib/missing-required-run.ts";
import {
  describeSkipped,
  SKIPPED_RUN_PARK_KEY,
  skippedOnlyRequired,
  skippedRunDecision,
  WORKFLOW_CONVENTION_LINT,
  WORKFLOW_CONVENTION_LINT_COMMAND,
} from "../../../packages/harness/src/skills/drive-pr/lib/skipped-required-run.ts";
import { RELEASED_TIMELINE } from "./ci-hold-fixtures.ts";
import { gitCleanEnv, useDrivePrSuite } from "./drive-pr-harness.ts";
import { createFindingsFinishRoundFixtures } from "./drive-pr-findings-finish-round-fixtures.ts";
import { readState } from "./state-rows.ts";

useDrivePrSuite();

const HEAD = "e".repeat(40);
const REQUIRED = ["tests"];
const HELD = "2026-09-10T10:01:00Z";
const RELEASED = "2026-09-10T10:05:00Z";
const AFTER = "2026-09-10T10:06:00Z";

const run = (
  id: number,
  conclusion: string | null,
  status = "completed",
  startedAt: string | null = HELD,
): CheckRunLite => ({
  id,
  name: "tests",
  headSha: HEAD,
  status,
  conclusion,
  startedAt,
  appId: null,
  suiteId: 40 + id,
});

const release = { after: RELEASED, watermark: 10, strictAfter: false };

describe("skippedOnlyRequired before the hold is first added", () => {
  it("names a required check whose every run is a completed skip, with its newest skip", () => {
    expect(
      skippedOnlyRequired(
        [run(1, "skipped"), run(2, "skipped")],
        REQUIRED,
        HEAD,
      ),
    ).toEqual([{ check: "tests", runId: 2, suiteId: 42 }]);
  });

  it("still waits when a newer run is queued or in progress", () => {
    for (const status of ["queued", "in_progress"])
      expect(
        skippedOnlyRequired(
          [run(1, "skipped"), run(2, null, status, null)],
          REQUIRED,
          HEAD,
        ),
      ).toEqual([]);
  });

  it("leaves a check with a run that is not a skip, or with no run, to the other rules", () => {
    expect(
      skippedOnlyRequired(
        [run(1, "success"), run(2, "skipped")],
        REQUIRED,
        HEAD,
      ),
    ).toEqual([]);
    expect(skippedOnlyRequired([], REQUIRED, HEAD)).toEqual([]);
  });
});

describe("skippedOnlyRequired after a release", () => {
  it("names a check whose runs since the release are all skips, behind a held success", () => {
    expect(
      skippedOnlyRequired(
        [run(5, "success"), run(11, "skipped", "completed", AFTER)],
        REQUIRED,
        HEAD,
        undefined,
        release,
      ),
    ).toEqual([{ check: "tests", runId: 11, suiteId: 51 }]);
  });

  it("still waits when a run since the release is queued or in progress", () => {
    for (const status of ["queued", "in_progress"])
      expect(
        skippedOnlyRequired(
          [
            run(5, "success"),
            run(11, "skipped", "completed", AFTER),
            run(12, null, status, null),
          ],
          REQUIRED,
          HEAD,
          undefined,
          release,
        ),
      ).toEqual([]);
  });

  it("does not count a held skip, nor stop where nothing ran since the release", () => {
    const held = [run(5, "success"), run(9, "skipped")];
    expect(
      skippedOnlyRequired(held, REQUIRED, HEAD, undefined, release),
    ).toEqual([]);
  });
});

describe("the skipped-required-run stop", () => {
  it("names the check, the skipped run and its event, and points to the lint", () => {
    const named = describeSkipped(
      { check: "tests", runId: 11, suiteId: 51 },
      "pull_request",
    );
    expect(named).toBe("'tests' (skipped check run 11, event: pull_request)");
    const decision = skippedRunDecision(HEAD, [named]);
    expect(decision.call.question).toContain(named);
    expect(decision.call.recommended).toBe("mirror");
    expect(decision.steps.join(" ")).toContain("workflow-convention lint");
    expect(holdParkReason(`${SKIPPED_RUN_PARK_KEY}\n`)).toContain(
      SKIPPED_RUN_PARK_KEY,
    );
  });
});

describe("the lint the stop names", () => {
  it("is reachable from a repository that holds only its own files", () => {
    const steps = skippedRunDecision(HEAD, ["'tests'"]).steps.join(" ");
    expect(steps).toContain(WORKFLOW_CONVENTION_LINT_COMMAND);
    expect(steps).toContain(WORKFLOW_CONVENTION_LINT);
    // Every mention of Jig's tree is a web address or inside the clone.
    const bare = steps
      .replaceAll(/https:\/\/\S+/g, "")
      .replaceAll(/"\$jig_dir\/[^"]+"/g, "");
    expect(bare).not.toContain("modules/");
  });

  it("names files Jig's repository holds", () => {
    const root = join(import.meta.dir, "../../..");
    const script = /"\$jig_dir\/([^"]+)"/.exec(
      WORKFLOW_CONVENTION_LINT_COMMAND,
    )?.[1];
    const page = WORKFLOW_CONVENTION_LINT.split("/blob/main/")[1];
    for (const path of [script, page])
      expect(path !== undefined && existsSync(join(root, path))).toBe(true);
  });
});

/** The drive's parked items, as the state keeps them. */
const parkedIn = (stateDir: string) =>
  (readState(stateDir, "999")?.parked ?? []) as Array<{
    key: string;
    reason: string;
  }>;

describe("ci-hold.ts ensure on a required check whose runs are all skips", () => {
  const { finishRound, scratchWithOrigin } =
    createFindingsFinishRoundFixtures();

  /** The fixture's `tests` runs, each made a completed skip, then `extra` added. */
  const skippedTests = (
    fixtureDir: string,
    extra: Array<Record<string, unknown>> = [],
  ) => {
    const path = join(fixtureDir, "check-runs.json");
    const runs = JSON.parse(readFileSync(path, "utf8")) as {
      check_runs: Array<Record<string, unknown>>;
    };
    runs.check_runs = [
      ...runs.check_runs.map((r) =>
        r.name === "tests"
          ? { ...r, status: "completed", conclusion: "skipped" }
          : r,
      ),
      ...extra.map((r) => ({
        ...(runs.check_runs.find((c) => c.name === "tests") ?? {}),
        ...r,
      })),
    ];
    writeFileSync(path, JSON.stringify(runs));
    writeFileSync(join(fixtureDir, "timeline.json"), "[]");
  };

  it("parks skipped-required-run, naming the check and its run, and pushes nothing", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => skippedTests(fixtureDir),
    });
    expectSpawnExit(r, 8);
    expect(r.report.state).toBe("HITL_PARKED");
    expect(String(r.report.reason)).toContain(SKIPPED_RUN_PARK_KEY);
    expect(r.pushed).toBe("");
    expect(r.stderr).toMatch(/'tests' \(skipped check run \d+, event: /);
    const parked = parkedIn(r.stateDir);
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ key: SKIPPED_RUN_PARK_KEY });
    expect(parked[0]?.reason).toMatch(/'tests' \(skipped check run \d+/);
  });

  /**
   * After a release: the fixture's `tests` runs start before it (held), and
   * the release's own run of `tests` is a newer `status` run after it.
   */
  const skippedAfterRelease = (fixtureDir: string, status: string) => {
    const path = join(fixtureDir, "check-runs.json");
    const runs = JSON.parse(readFileSync(path, "utf8")) as {
      check_runs: Array<Record<string, unknown>>;
    };
    const held = runs.check_runs.map((r) =>
      r.name === "tests" ? { ...r, started_at: "2026-09-10T09:59:00Z" } : r,
    );
    const tests = held.find((r) => r.name === "tests");
    if (tests === undefined) throw new Error("fixture has no tests run");
    runs.check_runs = [
      {
        ...tests,
        id: 40_000,
        status,
        conclusion: status === "completed" ? "skipped" : null,
        started_at: status === "queued" ? null : "2026-09-10T10:03:00Z",
      },
      ...held,
    ];
    writeFileSync(path, JSON.stringify(runs));
    writeFileSync(
      join(fixtureDir, "timeline.json"),
      JSON.stringify(JSON.parse(RELEASED_TIMELINE)[0]),
    );
  };

  it("parks skipped-required-run before re-adding the hold when the release's run skipped", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) =>
        skippedAfterRelease(fixtureDir, "completed"),
    });
    expectSpawnExit(r, 8);
    expect(r.report.state).toBe("HITL_PARKED");
    expect(String(r.report.reason)).toContain(SKIPPED_RUN_PARK_KEY);
    expect(r.stderr).toContain("'tests' (skipped check run 40000");
    expect(r.stderr).toContain("since the hold's release");
    expect(parkedIn(r.stateDir)[0]).toMatchObject({
      key: SKIPPED_RUN_PARK_KEY,
    });
  });

  it.each(["queued", "in_progress"])(
    "still waits before re-adding the hold while the release's run is %s",
    async (status) => {
      const r = await finishRound({
        fixture: { threads: [] },
        seedState: async ({ fixtureDir }) =>
          skippedAfterRelease(fixtureDir, status),
      });
      expectSpawnExit(r, 4);
      expect(r.report.state).toBe("CI_HOLD_WAIT");
      expect(parkedIn(r.stateDir)).toEqual([]);
    },
  );

  it("still waits with CI_HOLD_WAIT while a newer run of the check is queued", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) =>
        skippedTests(fixtureDir, [
          {
            id: 999_999,
            status: "queued",
            conclusion: null,
            started_at: null,
          },
        ]),
    });
    expectSpawnExit(r, 4);
    expect(r.report.state).toBe("CI_HOLD_WAIT");
    expect(parkedIn(r.stateDir)).toEqual([]);
  });

  /** The head's one workflow run, of another workflow, in `status`. */
  const workflowRun = (fixtureDir: string, status: string) =>
    writeFileSync(
      join(fixtureDir, "workflow-runs.json"),
      JSON.stringify({
        workflow_runs: [
          {
            id: 900,
            workflow_id: 9,
            status,
            conclusion: status === "completed" ? "success" : null,
            check_suite_id: 77_777,
            created_at: "2026-09-10T10:03:00Z",
          },
        ],
      }),
    );

  it.each(["queued", "in_progress", "waiting"])(
    "still waits while a workflow run that has not reported the check is %s",
    async (status) => {
      const r = await finishRound({
        fixture: { threads: [] },
        seedState: async ({ fixtureDir }) => {
          skippedTests(fixtureDir);
          workflowRun(fixtureDir, status);
        },
      });
      expectSpawnExit(r, 4);
      expect(r.report.state).toBe("CI_HOLD_WAIT");
      expect(r.stderr).toContain("a workflow run on the head has not finished");
      expect(parkedIn(r.stateDir)).toEqual([]);
    },
  );

  it("parks once every workflow run on the head finished", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => {
        skippedTests(fixtureDir);
        workflowRun(fixtureDir, "completed");
      },
    });
    expectSpawnExit(r, 8);
    expect(parkedIn(r.stateDir)[0]).toMatchObject({
      key: SKIPPED_RUN_PARK_KEY,
    });
  });

  it("waits when a run of the check registered while the workflow runs were read", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => {
        const path = join(fixtureDir, "check-runs.json");
        const before = readFileSync(path, "utf8");
        skippedTests(fixtureDir, [
          { id: 999_999, status: "queued", conclusion: null, started_at: null },
        ]);
        // The stub swaps this listing in after it answers the workflow runs.
        renameSync(path, join(fixtureDir, "check-runs-next.json"));
        writeFileSync(path, before);
        skippedTests(fixtureDir);
      },
    });
    expectSpawnExit(r, 4);
    expect(r.report.state).toBe("CI_HOLD_WAIT");
    expect(parkedIn(r.stateDir)).toEqual([]);
  });

  it.each([
    ["failure", 4],
    ["error", 4],
    ["pending", 8],
  ])(
    "judges a required commit status that turned %s since the failure check, exiting %i",
    async (state, exit) => {
      const r = await finishRound({
        fixture: { threads: [] },
        seedState: async ({ fixtureDir }) => {
          skippedTests(fixtureDir);
          // The stub swaps this answer in after the first status read.
          writeFileSync(
            join(fixtureDir, "status-next.json"),
            JSON.stringify({
              state,
              statuses: [{ context: "Schema gate", state, description: "ci" }],
            }),
          );
        },
      });
      expectSpawnExit(r, exit);
      expect(r.pushed).toBe("");
      expect(r.stderr.includes("a required check failed there")).toBe(
        exit === 4,
      );
      expect(parkedIn(r.stateDir)).toHaveLength(exit === 4 ? 0 : 1);
    },
  );

  it("waits when the head's workflow runs do not read", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => {
        skippedTests(fixtureDir);
        rmSync(join(fixtureDir, "workflow-runs.json"));
      },
    });
    expectSpawnExit(r, 4);
    expect(r.stderr).toContain("its workflow runs cannot be read");
    expect(parkedIn(r.stateDir)).toEqual([]);
  });

  /** A finish from a tree one unpushed commit, which adds `path`, past the head. */
  const finishWithUnpushed = async (path: string) => {
    const repo = scratchWithOrigin();
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), "on: push\n");
    for (const args of [
      ["add", "."],
      ["commit", "-qm", "repair"],
    ])
      expectSpawnExit(
        Bun.spawnSync(["git", ...args], {
          cwd: repo.dir,
          env: gitCleanEnv(),
          stdout: "pipe",
          stderr: "pipe",
        }),
        0,
      );
    return finishRound({
      repo,
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => {
        skippedTests(fixtureDir);
        // The push is refused, so the round ends at it: no head to sync.
        writeFileSync(join(fixtureDir, "push-fails"), "");
      },
    });
  };

  it("pushes unheld, parking nothing, when the round's own commits change the workflows", async () => {
    const r = await finishWithUnpushed(".github/workflows/ci.yml");
    expectSpawnExit(r, 1);
    expect(r.report.state).toBe("PUSH_FAILED");
    expect(r.stderr).toContain(
      "pushing unheld so the change can start a real run",
    );
    expect(r.stderr).not.toContain("CI hold label");
    expect(parkedIn(r.stateDir)).toEqual([]);
  });

  it("parks when the round's own commits change only files beside the workflows", async () => {
    const r = await finishWithUnpushed(".github/workflows-notes/ci.yml");
    expectSpawnExit(r, 8);
    expect(parkedIn(r.stateDir)[0]).toMatchObject({
      key: SKIPPED_RUN_PARK_KEY,
    });
  });
});
