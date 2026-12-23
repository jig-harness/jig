/**
 * drive-pr suite: a required check whose newest run on the head is a
 * completed skip, such as a label event's run on a workflow that skips the
 * required job. Before the hold is first added, the hold's precondition looks
 * past completed skips to the newest run that is not one; a queued or running
 * run still waits, a cancelled one is left to the cancelled-run recovery, and
 * a skip is never itself complete. After a hold release, it looks past
 * completed skips only to a successful run that started after the release and
 * above the check-run watermark.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type CheckRunLite,
  completedHoldPrecondition,
  completedRequiredCi,
  pastCompletedSkips,
  pastReleasedSkips,
  requiredCiStartedAt,
} from "../../../packages/harness/src/skills/drive-pr/lib/ci-hold.ts";
import { RELEASED_TIMELINE } from "./ci-hold-fixtures.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { createFindingsFinishRoundFixtures } from "./drive-pr-findings-finish-round-fixtures.ts";
import { readState } from "./state-rows.ts";

useDrivePrSuite();

const HEAD = "d".repeat(40);
const REQUIRED = ["tests", "Schema gate"];
const STARTED = "2026-09-10T10:01:00Z";
const LATER = "2026-09-10T10:03:00Z";

const run = (
  id: number,
  name: string,
  conclusion: string | null,
  status = "completed",
  startedAt: string | null = STARTED,
): CheckRunLite => ({
  id,
  name,
  headSha: HEAD,
  status,
  conclusion,
  startedAt,
  appId: null,
});

/** Each required check's run `first`, then a newer completed skip of it. */
const thenSkipped = (
  first: (id: number, name: string) => CheckRunLite,
): CheckRunLite[] =>
  REQUIRED.flatMap((name, i) => [
    first(i + 1, name),
    run(i + 100, name, "skipped", "completed", LATER),
  ]);

const neverHeld = (runs: CheckRunLite[]) =>
  completedHoldPrecondition(runs, REQUIRED, HEAD, null);

describe("the hold precondition on a head whose newest run is a skip", () => {
  it("looks past a newer skip to the completed run before it", () => {
    expect(neverHeld(thenSkipped((id, n) => run(id, n, "success")))).toBe(true);
  });

  it("counts a failed run before the skip as complete, since the precondition certifies no success", () => {
    expect(neverHeld(thenSkipped((id, n) => run(id, n, "failure")))).toBe(true);
  });

  it("still waits for a queued or running run, before or after the skip", () => {
    for (const status of ["queued", "in_progress"]) {
      expect(
        neverHeld(thenSkipped((id, n) => run(id, n, null, status, null))),
      ).toBe(false);
      const newer = REQUIRED.flatMap((name, i) => [
        run(i + 1, name, "success"),
        run(i + 100, name, "skipped", "completed", LATER),
        run(i + 200, name, null, status, null),
      ]);
      expect(neverHeld(newer)).toBe(false);
    }
  });

  it("leaves a cancelled run before the skip to the cancelled-run recovery", () => {
    expect(neverHeld(thenSkipped((id, n) => run(id, n, "cancelled")))).toBe(
      false,
    );
  });

  it("does not count a completed run without a conclusion before the skip", () => {
    expect(neverHeld(thenSkipped((id, n) => run(id, n, null)))).toBe(false);
  });

  it("never reads a head with only skipped runs as complete", () => {
    const skips = REQUIRED.map((name, i) =>
      run(i + 100, name, "skipped", "completed", LATER),
    );
    expect(neverHeld(skips)).toBe(false);
  });

  it("needs every required check: one with only a skip keeps the head waiting", () => {
    const runs = [
      run(1, "tests", "success"),
      run(100, "tests", "skipped", "completed", LATER),
      run(101, "Schema gate", "skipped", "completed", LATER),
    ];
    expect(neverHeld(runs)).toBe(false);
  });

  it("looks past skips separately for each pinned app", () => {
    const runs = [
      { ...run(1, "tests", "success"), appId: 11 },
      { ...run(2, "tests", "skipped"), appId: 22 },
      { ...run(3, "tests", "skipped"), appId: 11 },
      { ...run(4, "tests", "success"), appId: 33 },
      { ...run(5, "tests", "skipped"), appId: 33 },
    ];
    const apps = new Map([["tests", [11, 22]]]);
    const judged = pastCompletedSkips(runs, ["tests"], HEAD, apps);
    expect(judged.map(({ id }) => id)).toEqual([1, 2, 4, 5]);
  });

  it("judges the newest run when given unfiltered evidence", () => {
    const runs = thenSkipped((id, n) => run(id, n, "success"));
    expect(completedRequiredCi(runs, REQUIRED, HEAD)).toBe(false);
    expect(completedRequiredCi(runs, REQUIRED, HEAD, undefined, true)).toBe(
      false,
    );
    expect(
      completedRequiredCi(
        runs,
        REQUIRED,
        HEAD,
        "2026-09-10T10:00:00Z",
        true,
        0,
        true,
      ),
    ).toBe(false);
  });
});

describe("after a hold release, a label event's skip that follows a fresh success", () => {
  const RELEASED = "2026-09-10T10:00:00Z";
  const BEFORE = "2026-09-10T09:59:00Z";
  const unlabel = {
    id: "LE_2",
    event: "unlabeled" as const,
    actor: "drive-user",
    createdAt: RELEASED,
  };

  /** The final-CI proof's reading: success required, from the release on. */
  const witnessed = (
    runs: CheckRunLite[],
    { watermark = 0, strict = false, success = true } = {},
    apps?: ReadonlyMap<string, readonly number[]>,
  ) =>
    completedRequiredCi(
      pastReleasedSkips(
        runs,
        REQUIRED,
        HEAD,
        RELEASED,
        watermark,
        strict,
        apps,
      ),
      REQUIRED,
      HEAD,
      RELEASED,
      success,
      watermark,
      strict,
      false,
      apps === undefined ? {} : { apps },
    );

  it("judges the successful run after the release, and reports its start", () => {
    const runs = thenSkipped((id, n) => run(id, n, "success"));
    expect(witnessed(runs)).toBe(true);
    expect(witnessed(runs, { strict: true })).toBe(true);
    const judged = pastReleasedSkips(runs, REQUIRED, HEAD, RELEASED);
    expect(requiredCiStartedAt(judged, REQUIRED, HEAD)).toBe(STARTED);
    expect(completedHoldPrecondition(runs, REQUIRED, HEAD, unlabel)).toBe(true);
  });

  it("judges each pinned publisher separately in the re-add precondition", () => {
    const apps = new Map([["tests", [11, 22]]]);
    const runs: CheckRunLite[] = [
      { ...run(1, "tests", "success"), appId: 11 },
      { ...run(2, "tests", "skipped", "completed", LATER), appId: 22 },
      { ...run(3, "Schema gate", "success") },
    ];
    const required = ["tests", "Schema gate"];
    expect(
      completedHoldPrecondition(runs, required, HEAD, unlabel, 0, false, apps),
    ).toBe(false);
    expect(
      completedHoldPrecondition(
        [...runs, { ...run(4, "tests", "success"), appId: 22 }],
        required,
        HEAD,
        unlabel,
        0,
        false,
        apps,
      ),
    ).toBe(true);
  });

  it("looks past several label events' skips", () => {
    const runs = REQUIRED.flatMap((name, i) => [
      run(i + 1, name, "success"),
      ...[100, 200, 300].map((id) =>
        run(id + i, name, "skipped", "completed", LATER),
      ),
    ]);
    expect(witnessed(runs)).toBe(true);
  });

  it("never witnesses through a held run started before the release", () => {
    const runs = thenSkipped((id, n) =>
      run(id, n, "success", "completed", BEFORE),
    );
    expect(witnessed(runs)).toBe(false);
    expect(completedHoldPrecondition(runs, REQUIRED, HEAD, unlabel)).toBe(
      false,
    );
  });

  it("never witnesses through a run at or below the watermark", () => {
    const runs = thenSkipped((id, n) => run(id, n, "success"));
    expect(witnessed(runs, { watermark: 2 })).toBe(false);
    expect(completedHoldPrecondition(runs, REQUIRED, HEAD, unlabel, 2)).toBe(
      false,
    );
  });

  it("needs a start strictly after an external release", () => {
    const runs = thenSkipped((id, n) =>
      run(id, n, "success", "completed", RELEASED),
    );
    expect(witnessed(runs)).toBe(true);
    expect(witnessed(runs, { strict: true })).toBe(false);
  });

  it("still waits for a queued or running run newer than the skips", () => {
    for (const status of ["queued", "in_progress"]) {
      const runs = REQUIRED.flatMap((name, i) => [
        run(i + 1, name, "success"),
        run(i + 100, name, "skipped", "completed", LATER),
        run(i + 200, name, null, status, null),
      ]);
      expect(witnessed(runs)).toBe(false);
      expect(witnessed(runs, { success: false })).toBe(false);
    }
  });

  it.each(["failure", "cancelled", "timed_out"])(
    "does not witness a %s run before the skips",
    (conclusion) => {
      const runs = thenSkipped((id, n) => run(id, n, conclusion));
      expect(witnessed(runs)).toBe(false);
      expect(witnessed(runs, { success: false })).toBe(false);
    },
  );

  it("does not witness a completed run without a conclusion before the skips", () => {
    expect(witnessed(thenSkipped((id, n) => run(id, n, null)))).toBe(false);
  });

  it("never reads a check with only skips after the release as witnessed", () => {
    const runs = [
      run(1, "tests", "success"),
      run(100, "tests", "skipped", "completed", LATER),
      run(101, "Schema gate", "skipped", "completed", LATER),
    ];
    expect(witnessed(runs)).toBe(false);
  });

  it("judges each pinned app on its own runs", () => {
    const pinned = (id: number, name: string, c: string, appId: number) => ({
      ...run(id, name, c, "completed", c === "skipped" ? LATER : STARTED),
      appId,
    });
    const apps = new Map(REQUIRED.map((name) => [name, [11, 22]]));
    const both = REQUIRED.flatMap((name, i) => [
      pinned(i + 1, name, "success", 11),
      pinned(i + 10, name, "success", 22),
      pinned(i + 100, name, "skipped", 11),
      pinned(i + 110, name, "skipped", 22),
    ]);
    expect(witnessed(both, {}, apps)).toBe(true);
    // App 22's only run is a skip: app 11's success does not stand in for it.
    const oneApp = REQUIRED.flatMap((name, i) => [
      pinned(i + 1, name, "success", 11),
      pinned(i + 100, name, "skipped", 11),
      pinned(i + 110, name, "skipped", 22),
    ]);
    expect(witnessed(oneApp, {}, apps)).toBe(false);
  });

  it("sets nothing aside when the release time cannot be read", () => {
    const runs = thenSkipped((id, n) => run(id, n, "success"));
    expect(pastReleasedSkips(runs, REQUIRED, HEAD, "not a time")).toBe(runs);
  });
});

describe("finish-round on a head whose newest required run is a label event's skip", () => {
  const { finishRound } = createFindingsFinishRoundFixtures();
  const FIXTURE_REQUIRED = ["code-quality-and-build", "tests", "Schema gate"];

  /**
   * After each required check's successful run, a newer run of it that a
   * label event started: skipped, or still `queued`. No hold was ever added.
   */
  const withNewerRun = (fixtureDir: string, status: "skipped" | "queued") => {
    const path = join(fixtureDir, "check-runs.json");
    const runs = JSON.parse(readFileSync(path, "utf8")) as {
      check_runs: Array<Record<string, unknown>>;
    };
    const newer = runs.check_runs
      .filter((r) => FIXTURE_REQUIRED.includes(String(r.name)))
      .map((r, i) => ({
        ...r,
        id: 30_000 + i,
        status: status === "skipped" ? "completed" : "queued",
        conclusion: status === "skipped" ? "skipped" : null,
        created_at: LATER,
        started_at: status === "skipped" ? LATER : null,
      }));
    runs.check_runs = [...newer, ...runs.check_runs];
    writeFileSync(path, JSON.stringify(runs));
    writeFileSync(join(fixtureDir, "timeline.json"), "[]");
  };

  it.each(["completed", "queued", "in_progress"])(
    "after a release, handles a failed check followed by skips and a %s run",
    async (status) => {
      const r = await finishRound({
        fixture: { threads: [] },
        seedState: async ({ fixtureDir }) => {
          withNewerRun(fixtureDir, "skipped");
          const path = join(fixtureDir, "check-runs.json");
          const runs = JSON.parse(readFileSync(path, "utf8")) as {
            check_runs: Array<Record<string, unknown>>;
          };
          const failed = runs.check_runs.find(
            (run) => run.name === "tests" && run.conclusion === "success",
          );
          if (failed === undefined) throw new Error("fixture has no tests run");
          failed.conclusion = "failure";
          runs.check_runs.unshift({
            ...failed,
            id: 40_000,
            status,
            conclusion: status === "completed" ? "skipped" : null,
            started_at: status === "queued" ? null : LATER,
          });
          writeFileSync(path, JSON.stringify(runs));
          writeFileSync(
            join(fixtureDir, "timeline.json"),
            JSON.stringify(JSON.parse(RELEASED_TIMELINE)[0]),
          );
        },
      });
      if (status === "completed") {
        expectSpawnExit(r, 0);
        expect(r.report).toMatchObject({
          pushed: true,
          ciHoldOutcome: "required-check-failed",
          ciRepairRecorded: true,
        });
        expect(r.pushed).not.toBe("");
        expect(readState(r.stateDir, "999")).toMatchObject({
          ciHold: { phase: "released" },
          ciActions: [
            {
              action: "repair",
              detail: `required-check-failed: pushed ${r.repo.head} without the CI hold`,
            },
          ],
        });
      } else {
        expectSpawnExit(r, 4);
        expect(r.report.state).toBe("CI_HOLD_WAIT");
        expect(r.pushed).toBe("");
      }
    },
  );

  it("adds the hold and pushes instead of waiting on CI_HOLD_WAIT", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => withNewerRun(fixtureDir, "skipped"),
    });
    expectSpawnExit(r, 0);
    expect(r.report.state).not.toBe("CI_HOLD_WAIT");
    expect(r.pushed).not.toBe("");
    const state = readState(r.stateDir, "999") as {
      ciHold: { phase: string };
    };
    expect(state.ciHold).toMatchObject({ phase: "held" });
  });

  it("still waits with CI_HOLD_WAIT while the newer run is queued", async () => {
    const r = await finishRound({
      fixture: { threads: [] },
      seedState: async ({ fixtureDir }) => withNewerRun(fixtureDir, "queued"),
    });
    expectSpawnExit(r, 4);
    expect(r.report.state).toBe("CI_HOLD_WAIT");
    expect(r.pushed).toBe("");
  });
});
