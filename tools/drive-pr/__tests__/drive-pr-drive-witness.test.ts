/**
 * drive-pr suite: drive.ts waiting for a fresh required-check witness — and
 * giving up when one can never arrive.
 * Shared fixtures live in drive-pr-harness.ts and drive-loop-harness.ts.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  type CheckRunFixture,
  REVIEWER_RUN,
  DORMANT_ARM,
  scratchClean,
  writeFixture as rawFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import {
  PASS_LOUD,
  runDriveIn,
  skipLongDriveFixture,
  state,
} from "./drive-loop-harness.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { lastStopEvent } from "../../../packages/harness/src/skills/drive-pr/lib/state/events.ts";
import type { DriveState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  probeStopOf,
  readProbeStop,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/probe-stop.ts";

const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

useDrivePrSuite();

/**
 * One `drive.ts` run's wall-clock budget: the fixture's own startup, the
 * spawned driver and the stub `gh` tree. The run exits within a few seconds
 * on an idle machine; a shard runs four files at once, so the suite's 30 s
 * default leaves too little room for a drive fixture on a loaded runner.
 */
const DRIVE_FIXTURE_TIMEOUT_MS = 60_000;

/** Writes the held-label timeline and records this drive's hold on it. */
const seedHeldCiHold = (dir: string, stateDir: string) => {
  writeFileSync(
    join(dir, "timeline.json"),
    JSON.stringify([
      {
        node_id: "LE_1",
        event: "labeled",
        label: { name: "ci:hold" },
        actor: { login: "drive-user" },
        created_at: "2026-09-10T09:59:00Z",
      },
    ]),
  );
  return state(
    stateDir,
    [
      "set-ci-hold",
      "999",
      "--set",
      "held",
      "--event-id",
      "LE_1",
      "--head",
      scratchClean.head,
      "--actor-name",
      "drive-user",
      "--created-at",
      "2026-09-10T09:59:00Z",
      "--check-run-watermark",
      "10000",
    ],
    scratchClean.dir,
  );
};

describe("drive.ts loop control", () => {
  it.skipIf(
    skipsOnWindows(
      "fixture-throughput",
      "the full unwitnessed-CI fixture exceeds 30 seconds on native Windows",
    ),
  )(
    "gives up with exit 4 when a fresh required-check witness can never arrive",
    async () => {
      // The unwitnessed shape no fall-through can decide: every required check's
      // fresh run completed `skipped`. That is PASSING to the aggregate verdict
      // (`PASSING_CONCLUSIONS` includes `skipped` — a skipped job is not a
      // failure) and NO WITNESS to `completedRequiredCi`, which wants a success.
      // Nothing red, nothing pending, and nothing that will ever become a witness
      // — so the wait cannot resolve by waiting, however long.
      //
      // The bound is set to 1 poll so the test observes the give-up rather than
      // the 30-minute default.
      const skipped = (name: string): CheckRunFixture => ({
        name,
        status: "completed",
        conclusion: "skipped",
        app: "github-actions",
        started: "2026-09-10T10:01:00Z",
      });
      const { dir, stateDir } = writeFixture({
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        ciHeld: true,
        withoutRequiredSuccess: true,
        checkRuns: [
          REVIEWER_RUN,
          DORMANT_ARM,
          skipped("code-quality-and-build"),
          skipped("tests"),
          skipped("Schema gate"),
        ],
      });
      const seeded = await seedHeldCiHold(dir, stateDir);
      expect(seeded.exitCode).toBe(0);
      rmSync(join(scratchClean.dir, ".context"), {
        recursive: true,
        force: true,
      });
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
        undefined,
        { env: { DRIVE_PR_FINAL_CI_WITNESS_POLLS: "1" } },
      );
      // Exit 4, not a terminal code: retry-safe, and a rerun genuinely can
      // produce the witness this drive could not find.
      expect(r.exitCode).toBe(4);
      expect(r.stderr).toContain("no fresh exact-head required-check witness");
      // It must NOT read as a CI failure — nothing here is red, and pointing at
      // /fix-ci would send an operator to fix code that is fine.
      expect(r.stderr).not.toContain("stopping for /fix-ci");
      expect(r.stderr).not.toContain("RAN_THE_PASS");
      // Final-CI exhaustion is its own not-settled condition, not the
      // preceding CONVERGED status probe. The driver records it under the
      // exit that stopped it so the dispatcher can identify repeated ends.
      const saved = await state(stateDir, ["get", "999"]);
      expectSpawnExit(saved, 0);
      const stop = lastStopEvent(
        (JSON.parse(saved.stdout) as DriveState).events ?? [],
      );
      const probe = probeStopOf(stop?.probe);
      if (probe === null)
        throw Error("the driver did not persist its stop probe");
      expect(probe).toMatchObject({
        code: 4,
        state: "FINAL_CI_WITNESS_MISSING",
      });
      expect(readProbeStop(r.stderr)).toEqual(probe);
    },
    DRIVE_FIXTURE_TIMEOUT_MS,
  );

  /** What the zero-run fixtures set beside the harness's own fields. */
  type ZeroRunFixture = Partial<Parameters<typeof rawFixture>[0]> & {
    /** `.config/jig.yaml` on the default branch. */
    defaultConfig?: string;
    /** The pull request's labels besides the CI hold's. */
    prLabels?: string[];
    /** The workflow runs every listing after the first answers with. */
    laterWorkflowRuns?: unknown[];
  };

  const seedForge = (dir: string, fixture: ZeroRunFixture) => {
    const put = (name: string, value: unknown) =>
      writeFileSync(join(dir, name), JSON.stringify(value));
    const read = (name: string) =>
      JSON.parse(readFileSync(join(dir, name), "utf8"));
    put("repo-view.json", {
      ...read("repo-view.json"),
      defaultBranchRef: { name: "main" },
    });
    put("default-config.json", {
      encoding: "base64",
      content: Buffer.from(fixture.defaultConfig ?? "").toString("base64"),
    });
    const view = read("pr-view.json");
    put("pr-view.json", {
      ...view,
      labels: [
        ...view.labels,
        ...(fixture.prLabels ?? []).map((name) => ({ name })),
      ],
    });
    if (fixture.laterWorkflowRuns !== undefined)
      put("workflow-runs-later.json", {
        workflow_runs: fixture.laterWorkflowRuns,
      });
  };

  /** Drive a converged, CI-held head that never got its required checks. */
  const driveZeroRunHead = async (fixture: ZeroRunFixture, graceMs = 0) => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
      ciHeld: true,
      withoutRequiredSuccess: true,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM],
      ...fixture,
    });
    seedForge(dir, fixture);
    const seeded = await seedHeldCiHold(dir, stateDir);
    expectSpawnExit(seeded, 0);
    rmSync(join(scratchClean.dir, ".context"), {
      recursive: true,
      force: true,
    });
    const result = await runDriveIn(
      dir,
      stateDir,
      ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
      undefined,
      {
        env: {
          DRIVE_PR_FINAL_CI_WITNESS_POLLS: "1",
          DRIVE_PR_MISSING_RUN_GRACE_MS: String(graceMs),
          JIG__dispatch__person: "maintainer",
        },
      },
    );
    const saved = await state(stateDir, ["get", "999"]);
    expectSpawnExit(saved, 0);
    const { parked } = JSON.parse(saved.stdout) as DriveState;
    return { result, parked };
  };

  const zeroRunPark = expect.objectContaining({
    key: "missing-required-run",
    reason: expect.stringContaining("zero workflow runs"),
  });

  it.skipIf(skipLongDriveFixture).each([
    ["", []],
    [
      " beside an unrelated pending status",
      [{ context: "external/scan", state: "pending", description: "" }],
    ],
  ])(
    "parks a converged head with zero workflow runs past the grace%s",
    async (_, statuses) => {
      const { result, parked } = await driveZeroRunHead({ statuses });
      expectSpawnExit({ ...result, stdout: "" }, 8);
      expect(result.stderr).not.toContain("FINAL_CI_WITNESS_MISSING");
      expect(parked).toContainEqual(zeroRunPark);
    },
    DRIVE_FIXTURE_TIMEOUT_MS,
  );

  it.skipIf(skipLongDriveFixture)(
    "counts the grace from its own wait, not from an older run on the head",
    async () => {
      // The reviewer's run on this head started long before the drive did.
      const { result, parked } = await driveZeroRunHead(
        {
          checkRuns: [
            { ...REVIEWER_RUN, started: "2026-09-10T10:00:00Z" },
            DORMANT_ARM,
          ],
        },
        // Longer than the drive's first reads and its witness bound, and
        // short enough to leave the drive room within the test's deadline.
        5_000,
      );
      expectSpawnExit({ ...result, stdout: "" }, 8);
      expect(result.stderr).toContain(
        "waiting for a fresh exact-head required-check witness",
      );
      expect(parked).toContainEqual(zeroRunPark);
    },
    DRIVE_FIXTURE_TIMEOUT_MS,
  );

  it.skipIf(skipLongDriveFixture).each([
    [
      "the default branch's dispatch hold label is on the pull request",
      {
        defaultConfig: "dispatch:\n  labels:\n    prefix: 'line:'\n",
        prLabels: ["line:hold"],
      },
    ],
    [
      "a workflow run appears after the first listing",
      {
        laterWorkflowRuns: [
          {
            id: 1,
            workflow_id: 7,
            status: "queued",
            conclusion: null,
            check_suite_id: 3,
            created_at: "2026-09-10T10:00:00Z",
          },
        ],
      },
    ],
  ])(
    "does not park a head with no runs when %s",
    async (_, fixture) => {
      const { result, parked } = await driveZeroRunHead(fixture);
      expectSpawnExit({ ...result, stdout: "" }, 4);
      expect(parked).toEqual([]);
    },
    DRIVE_FIXTURE_TIMEOUT_MS,
  );

  it.skipIf(skipLongDriveFixture)(
    "bounds a required check stuck queued/in-progress forever, not just skipped",
    async () => {
      // Another shape reaching the same unwitnessed state as the test above: a
      // required check that never leaves queued/in-progress. `ciVerdictOf()`
      // reports this as `pending: tests` (never `failing:`), and an
      // unconditional `await sleep(10); continue;` on every `pending:` verdict
      // at the top of the decision chain — regardless of `finalCi.code` — would
      // loop there forever, never once touching `witnessWaits`. A `pending:`
      // verdict under `finalCi.code === 4` (final-ready could not confirm
      // freshness — true here, since 'tests' has no completed run at all) falls
      // through to the SAME bounded wait a `skipped` required check hits.
      const inProgress = (name: string): CheckRunFixture => ({
        name,
        status: "in_progress",
        conclusion: null,
        app: "github-actions",
        started: "2026-09-10T10:01:00Z",
      });
      const { dir, stateDir } = writeFixture({
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        ciHeld: true,
        checkRuns: [
          REVIEWER_RUN,
          DORMANT_ARM,
          inProgress("tests"),
          {
            name: "code-quality-and-build",
            status: "completed",
            conclusion: "success",
            app: "github-actions",
            started: "2026-09-10T10:01:00Z",
          },
          {
            name: "Schema gate",
            status: "completed",
            conclusion: "success",
            app: "github-actions",
            started: "2026-09-10T10:01:00Z",
          },
        ],
      });
      const seeded = await seedHeldCiHold(dir, stateDir);
      expect(seeded.exitCode).toBe(0);
      rmSync(join(scratchClean.dir, ".context"), {
        recursive: true,
        force: true,
      });
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
        undefined,
        { env: { DRIVE_PR_FINAL_CI_WITNESS_POLLS: "1" } },
      );
      // Against the OLD code this hangs (the test would time out on the
      // unbounded `sleep(10)` loop) rather than exiting 4 — bounding it is the
      // whole fix.
      expect(r.exitCode).toBe(4);
      expect(r.stderr).toContain("no fresh exact-head required-check witness");
      expect(r.stderr).toContain("verdict has stayed 'pending: tests'");
      expect(r.stderr).not.toContain("stopping for /fix-ci");
      expect(r.stderr).not.toContain("RAN_THE_PASS");
    },
    DRIVE_FIXTURE_TIMEOUT_MS,
  );

  it.skipIf(skipLongDriveFixture)(
    "converges when the required checks passed after the release and then gained label events' skips, and again on a re-arm",
    async () => {
      // A repository whose CI mirrors results on label events: each label
      // change adds a newer completed skip of every required check on the
      // unchanged head. The harness lists these skips above the required
      // checks' successful runs, and the release moves both past the
      // watermark, so each check's newest run after the release is a skip
      // that follows a fresh success.
      const labelSkip = (name: string): CheckRunFixture => ({
        name,
        status: "completed",
        conclusion: "skipped",
        app: "github-actions",
        started: "2026-09-10T10:03:00Z",
      });
      const { dir, stateDir } = writeFixture({
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        ciHeld: true,
        checkRuns: [
          REVIEWER_RUN,
          DORMANT_ARM,
          labelSkip("code-quality-and-build"),
          labelSkip("tests"),
          labelSkip("Schema gate"),
        ],
      });
      const seeded = await seedHeldCiHold(dir, stateDir);
      expectSpawnExit(seeded, 0);
      rmSync(join(scratchClean.dir, ".context"), {
        recursive: true,
        force: true,
      });
      const drive = () =>
        runDriveIn(
          dir,
          stateDir,
          ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
          undefined,
          { env: { DRIVE_PR_FINAL_CI_WITNESS_POLLS: "1" } },
        );
      for (const r of [await drive(), await drive()]) {
        expect(r.stderr).not.toContain(
          "no fresh exact-head required-check witness",
        );
        expectSpawnExit({ ...r, stdout: "" }, 0);
        expect(r.stderr).not.toContain("RAN_THE_PASS");
      }
    },
    90_000,
  );
});
