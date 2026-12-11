/**
 * drive-pr suite: a required check that already failed on the head lets the
 * round's repair push go out unheld, instead of waiting on a hold
 * precondition the head can never meet. The failure may be a check run's
 * failing conclusion or a failing commit status, after a release or with no
 * hold ever added, and one failed check is enough whatever the others show.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import type { CommitStatus } from "../../../shared/ci-status.ts";
import {
  type CheckRunLite,
  requiredFailedOnHead,
} from "../scripts/lib/ci-hold.ts";
import { RELEASED_TIMELINE } from "./ci-hold-fixtures.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { createFindingsFinishRoundFixtures } from "./drive-pr-findings-finish-round-fixtures.ts";

useDrivePrSuite();

const HEAD = "e".repeat(40);
const REQUIRED = ["tests", "Schema gate"];
const STARTED = "2026-09-10T10:01:00Z";

const run = (
  id: number,
  name: string,
  conclusion: string | null,
  status = "completed",
  appId: number | null = null,
): CheckRunLite => ({
  id,
  name,
  headSha: HEAD,
  status,
  conclusion,
  startedAt: status === "queued" ? null : STARTED,
  appId,
});

const status = (
  context: string,
  state: string,
  description: string | null = null,
): CommitStatus => ({
  context,
  state,
  description,
});

const failed = (
  runs: readonly CheckRunLite[],
  statuses: readonly CommitStatus[] = [],
  apps?: ReadonlyMap<string, readonly number[]>,
): boolean => requiredFailedOnHead(runs, statuses, REQUIRED, HEAD, apps);

describe("requiredFailedOnHead", () => {
  it.each(["failure", "timed_out", "action_required", "startup_failure"])(
    "reads a required check run that concluded %s as failed",
    (conclusion) => {
      expect(failed([run(1, "tests", conclusion)])).toBe(true);
    },
  );

  it.each(["success", "cancelled", "neutral", "skipped"])(
    "does not read a %s run as failed",
    (conclusion) => {
      expect(failed([run(1, "tests", conclusion)])).toBe(false);
    },
  );

  it("needs only one failed required check, whatever the others show", () => {
    const runs = [
      run(1, "tests", "failure"),
      run(2, "Schema gate", "skipped"),
      run(3, "Schema gate", null, "in_progress"),
    ];
    expect(failed(runs)).toBe(true);
  });

  it("looks past newer skips to the failed run", () => {
    expect(
      failed([run(1, "tests", "failure"), run(9, "tests", "skipped")]),
    ).toBe(true);
  });

  it.each(["queued", "in_progress"])(
    "waits when a newer %s run supersedes the failure",
    (state) => {
      const runs = [run(1, "tests", "failure"), run(9, "tests", null, state)];
      expect(failed(runs)).toBe(false);
    },
  );

  it("ignores a failure of a check that is not required", () => {
    expect(
      failed([run(1, "lint", "failure")], [status("lint", "failure")]),
    ).toBe(false);
  });

  it("ignores a failed run on another head", () => {
    const other = { ...run(1, "tests", "failure"), headSha: "f".repeat(40) };
    expect(failed([other])).toBe(false);
  });

  it.each(["failure", "error"])(
    "reads a required commit status in %s as failed when its check runs are skipped or green",
    (state) => {
      const runs = [run(1, "tests", "success"), run(9, "tests", "skipped")];
      expect(failed(runs, [status("tests", state)])).toBe(true);
      expect(failed([], [status("Schema gate", state)])).toBe(true);
    },
  );

  it("does not read a pending, green or aborted status as failed", () => {
    for (const s of [
      status("tests", "pending"),
      status("tests", "success"),
      status("tests", "error", "Build was aborted"),
    ])
      expect(failed([], [s])).toBe(false);
  });

  it("waits on a failed status while a run of the same check is still running", () => {
    const runs = [run(1, "tests", null, "in_progress")];
    expect(failed(runs, [status("tests", "failure")])).toBe(false);
  });

  it("judges a pinned check by its pinned app's runs only", () => {
    const apps = new Map([["tests", [11]]]);
    expect(
      failed([run(1, "tests", "failure", "completed", 22)], [], apps),
    ).toBe(false);
    expect(
      failed([run(1, "tests", "failure", "completed", 11)], [], apps),
    ).toBe(true);
  });
});

describe("finish-round on a head whose required check already failed", () => {
  const { finishRound } = createFindingsFinishRoundFixtures();
  const FIXTURE_REQUIRED = ["code-quality-and-build", "tests", "Schema gate"];
  const LATER = "2026-09-10T10:03:00Z";

  type Runs = { check_runs: Array<Record<string, unknown>> };

  const editRuns = (fixtureDir: string, edit: (runs: Runs) => void) => {
    const path = join(fixtureDir, "check-runs.json");
    const runs = JSON.parse(readFileSync(path, "utf8")) as Runs;
    edit(runs);
    writeFileSync(path, JSON.stringify(runs));
  };

  /** A newer run of each required check, as a label event starts one. */
  const newerRuns = (
    runs: Runs,
    statusOf: (name: string) => "skipped" | "queued",
  ) => {
    const newer = runs.check_runs
      .filter((r) => FIXTURE_REQUIRED.includes(String(r.name)))
      .map((r, i) => {
        const skipped = statusOf(String(r.name)) === "skipped";
        return {
          ...r,
          id: 30_000 + i,
          status: skipped ? "completed" : "queued",
          conclusion: skipped ? "skipped" : null,
          created_at: LATER,
          started_at: skipped ? LATER : null,
        };
      });
    runs.check_runs = [...newer, ...runs.check_runs];
  };

  const failingStatus = (fixtureDir: string, context: string) =>
    writeFileSync(
      join(fixtureDir, "status.json"),
      JSON.stringify({
        state: "failure",
        statuses: [{ context, state: "failure", description: "gate failed" }],
      }),
    );

  const released = (fixtureDir: string) =>
    writeFileSync(
      join(fixtureDir, "timeline.json"),
      JSON.stringify(JSON.parse(RELEASED_TIMELINE)[0]),
    );

  const expectUnheldPush = (r: Awaited<ReturnType<typeof finishRound>>) => {
    expectSpawnExit(r, 0);
    expect(r.report).toMatchObject({
      pushed: true,
      ciHoldOutcome: "required-check-failed",
    });
    expect(r.pushed).not.toBe("");
  };

  it("after a release, pushes unheld on a failed commit status whose check runs are only skips", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => {
        editRuns(fixtureDir, (runs) => {
          newerRuns(runs, () => "skipped");
          for (const run of runs.check_runs)
            if (run.name === "tests") run.conclusion = "skipped";
        });
        failingStatus(fixtureDir, "tests");
        released(fixtureDir);
      },
    });
    expectUnheldPush(r);
  });

  it("after a release, pushes unheld on one failed check while another required check is only skips", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => {
        editRuns(fixtureDir, (runs) => {
          newerRuns(runs, () => "skipped");
          for (const run of runs.check_runs) {
            if (run.id === 30_000 || run.id === 30_001 || run.id === 30_002)
              continue;
            if (run.name === "tests") run.conclusion = "failure";
            if (run.name === "Schema gate") run.conclusion = "skipped";
          }
        });
        released(fixtureDir);
      },
    });
    expectUnheldPush(r);
  });

  it("with no hold ever added, pushes unheld on a failed commit status", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => {
        editRuns(fixtureDir, (runs) =>
          newerRuns(runs, (name) => (name === "tests" ? "queued" : "skipped")),
        );
        failingStatus(fixtureDir, "Schema gate");
        writeFileSync(join(fixtureDir, "timeline.json"), "[]");
      },
    });
    expectUnheldPush(r);
  });

  it("still waits while the failed check's newer run is queued", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => {
        editRuns(fixtureDir, (runs) =>
          newerRuns(runs, (name) => (name === "tests" ? "queued" : "skipped")),
        );
        failingStatus(fixtureDir, "tests");
        released(fixtureDir);
      },
    });
    expectSpawnExit(r, 4);
    expect(r.report.state).toBe("CI_HOLD_WAIT");
    expect(r.pushed).toBe("");
  });
});
