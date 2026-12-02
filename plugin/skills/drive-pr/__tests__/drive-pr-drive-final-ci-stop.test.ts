import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { lastStopEvent } from "../scripts/lib/state/events.ts";
import type { DriveState } from "../scripts/lib/state/schema.ts";
import {
  probeStopOf,
  readProbeStop,
} from "../scripts/lib/status/probe-stop.ts";
import { PASS_LOUD, spawnDriveIn, state } from "./drive-loop-harness.ts";
import {
  DORMANT_ARM,
  REVIEWER_RUN,
  scratchClean,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

for (const [mode, step, detail, failure] of [
  ["proof", "ci-hold.ts final-ready", "fixture CI child stderr", "tool"],
  ["proof-read", "ci-hold.ts final-ready", "fixture CI child stderr", "read"],
  ["read", "drive-status.ts final read", "fixture CI child stderr", "read"],
  [
    "read-crash",
    "drive-status.ts final read",
    "fixture CI child stderr",
    "tool",
  ],
  [
    "malformed",
    "drive-status.ts final read",
    "unreadable status report",
    "read",
  ],
  ["throw", "driver", "unexpected final CI failure", "tool"],
] as const) {
  test(`final CI ${mode} failure reaches the driver log and durable stop`, async () => {
    const { dir, stateDir } = writeFixture(
      {
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
      },
      scratchClean.dir,
    );
    const child = spawnDriveIn(
      dir,
      stateDir,
      ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
      undefined,
      {
        env: {
          FINAL_CI_FAILURE_FIXTURE: mode,
          DRIVE_PR_FINAL_REGATE_LIMIT: "0",
        },
        preload: join(import.meta.dir, "fixtures/final-ci-failure-preload.ts"),
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ stdout, stderr, exitCode }, 1);
    const log = readFileSync(join(stateDir, "drive-pr-999.log"), "utf8");
    expect(log).toContain(detail);
    const storage = await state(stateDir, ["get", "999"]);
    expectSpawnExit(storage, 0);
    const saved = JSON.parse(storage.stdout) as DriveState;
    const stop = lastStopEvent(saved.events ?? []);
    const probe = probeStopOf(stop?.probe);
    if (probe === null)
      throw new Error(
        `No durable probe in ${JSON.stringify(stop)}. Driver stderr:\n${stderr}`,
      );
    expect(stop).toMatchObject({
      cause: "1",
      probe: { code: 1, failure, reason: expect.stringContaining(detail) },
    });
    expect(probe.reason).toContain(step);
    expect(readProbeStop(stderr)).toEqual(probe);
  }, 30_000);
}
