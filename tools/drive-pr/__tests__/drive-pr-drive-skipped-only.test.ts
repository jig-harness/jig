/**
 * drive-pr suite: the final-CI wait after the hold's release on a head whose
 * required checks' runs since the release are all completed skips. No event
 * starts a real run there, so the drive stops under `skipped-required-run`
 * instead of waiting for a witness; a newer queued run still waits.
 * Shared fixtures live in drive-pr-harness.ts and drive-loop-harness.ts.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  REVIEWER_RUN,
  DORMANT_ARM,
  scratchClean,
  writeFixture as rawFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { PASS_TASK, state } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

useDrivePrSuite();

const STARTED = "2026-09-10T10:01:00Z";

/** A drive over a held head whose required checks' runs are skips, or queued. */
async function driveReleased(
  status: "completed" | "queued",
  seed?: (fixtureDir: string) => void,
) {
  const { dir, stateDir } = writeFixture({
    threads: [],
    head: scratchClean.head,
    reviewedSha: scratchClean.head,
    ciHeld: true,
    withoutRequiredSuccess: true,
    checkRuns: [
      REVIEWER_RUN,
      DORMANT_ARM,
      ...["Schema gate", "code-quality-and-build", "tests"].map((name) => ({
        name,
        status,
        conclusion: status === "completed" ? "skipped" : null,
        app: "github-actions",
        started: status === "completed" ? STARTED : null,
      })),
    ],
  });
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
  const seeded = await state(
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
  expectSpawnExit(seeded, 0);
  seed?.(dir);
  rmSync(join(scratchClean.dir, ".context"), { recursive: true, force: true });
  return runDriveIn(
    dir,
    stateDir,
    ["--keep-draft", "--no-head-sync", "--max-rounds", "1", "--", ...PASS_TASK],
    undefined,
    {
      env: {
        DRIVE_PR_FINAL_CI_WITNESS_POLLS: "1",
        JIG__dispatch__person: "maintainer",
      },
    },
  );
}

describe("the final-CI wait after a release whose runs are all skips", () => {
  it("stops under skipped-required-run, naming the check and its run", async () => {
    const r = await driveReleased("completed");
    expectSpawnExit({ ...r, stdout: "" }, 8);
    expect(r.stderr).toContain("CI hold label removed");
    expect(r.stderr).toMatch(/'tests' \(skipped check run \d+, event: /);
    expect(r.stderr).toContain("parking skipped-required-run");
  }, 120_000);

  it("names the release event even when the held check was red", async () => {
    const r = await driveReleased("completed", (dir) => {
      const path = join(dir, "check-runs.json");
      const { check_runs: runs } = JSON.parse(readFileSync(path, "utf8")) as {
        check_runs: Array<{ name: string; id: number }>;
      };
      writeFileSync(
        path,
        JSON.stringify({
          check_runs: [
            ...runs.map((run) => ({
              ...run,
              check_suite: { id: 77_777 },
            })),
            ...runs
              .filter((run) => run.name === "tests")
              .map((run) => ({
                ...run,
                id: run.id - 1_000,
                keep_held: true,
                conclusion: "failure",
                started_at: "2026-09-10T09:59:30Z",
              })),
          ],
        }),
      );
      writeFileSync(
        join(dir, "workflow-runs.json"),
        JSON.stringify({
          workflow_runs: [
            {
              id: 900,
              workflow_id: 9,
              status: "completed",
              conclusion: "success",
              check_suite_id: 77_777,
              created_at: STARTED,
              event: "pull_request",
            },
          ],
        }),
      );
    });
    expectSpawnExit({ ...r, stdout: "" }, 8);
    expect(r.stderr).toMatch(
      /'tests' \(skipped check run \d+, event: pull_request\)/,
    );
  }, 120_000);

  it("does not stop under it while a newer run of the check is queued", async () => {
    const r = await driveReleased("queued");
    expect(r.stderr).toContain("CI hold label removed");
    expect(r.stderr).not.toContain("parking skipped-required-run");
  }, 120_000);

  it("does not stop under it while a workflow run on the head is unfinished", async () => {
    const r = await driveReleased("completed", (dir) =>
      writeFileSync(
        join(dir, "workflow-runs.json"),
        JSON.stringify({
          workflow_runs: [
            {
              id: 900,
              workflow_id: 9,
              status: "in_progress",
              conclusion: null,
              check_suite_id: 77_777,
              created_at: STARTED,
            },
          ],
        }),
      ),
    );
    expect(r.stderr).toContain("a workflow run on the head has not finished");
    expectSpawnExit({ ...r, stdout: "" }, 4);
    expect(r.stderr).toContain("FINAL_CI_WITNESS_MISSING");
    expect(r.stderr).not.toContain("parking skipped-required-run");
  }, 120_000);
});
