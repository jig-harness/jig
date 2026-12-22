import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { lastStopEvent } from "../../../packages/harness/src/skills/drive-pr/lib/state/events.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  probeStopOf,
  readProbeStop,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/probe-stop.ts";
import { PASS_LOUD, spawnDriveIn, state } from "./drive-loop-harness.ts";
import { writeState } from "./state-rows.ts";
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

for (const mode of [
  "ready",
  "ready-adopted",
  "ready-adopted-long-transition",
  "ready-release-refused",
] as const) {
  test(`a converged drive settles its CI hold on a Ready-mark error (${mode})`, async () => {
    const { dir, stateDir } = writeFixture(
      {
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        ciHeld: true,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
      },
      scratchClean.dir,
    );
    const adopted = mode.startsWith("ready-adopted");
    const transition =
      mode === "ready-adopted-long-transition"
        ? `LE_${"x".repeat(253)}`
        : "LE_1";
    writeFileSync(
      join(dir, "timeline.json"),
      JSON.stringify([
        {
          node_id: transition,
          event: "labeled",
          label: { name: "ci:hold" },
          actor: { login: adopted ? "other-user" : "drive-user" },
          created_at: "2026-09-10T09:59:00Z",
        },
      ]),
    );
    if (adopted) {
      writeState(stateDir, "999", {
        ...freshState(999),
        ciHold: {
          phase: "held",
          adopted: true,
          eventId: transition,
          addedAtHead: scratchClean.head,
          actor: "other-user",
          createdAt: "2026-09-10T09:59:00Z",
          checkRunWatermark: 10000,
        },
      });
    } else {
      expectSpawnExit(
        await state(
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
        ),
        0,
      );
    }
    const child = spawnDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...PASS_LOUD],
      undefined,
      {
        env: { FINAL_CI_FAILURE_FIXTURE: mode },
        preload: join(import.meta.dir, "fixtures/final-ci-failure-preload.ts"),
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ stdout, stderr, exitCode }, 1);
    const storage = await state(stateDir, ["get", "999"]);
    expectSpawnExit(storage, 0);
    const saved = JSON.parse(storage.stdout) as DriveState;
    if (mode === "ready") {
      expect(saved.ciHold).toMatchObject({
        phase: "released",
        head: scratchClean.head,
      });
    } else {
      expect(saved.ciHold).toMatchObject({
        phase: "held",
        eventId: transition,
      });
      const probe = probeStopOf(lastStopEvent(saved.events ?? [])?.probe);
      if (adopted) {
        expect(probe?.reason).toContain("The drive kept an adopted CI hold.");
      } else {
        expect(probe?.reason).toContain("fixture hold transition changed");
      }
      const command = `jig skill drive-pr ci-hold release 999 --expect-head ${scratchClean.head} --expect-transition ${transition}`;
      const fallback =
        'bun --no-env-file --config="PLUGIN_DIR/runtime/bunfig.toml" "PLUGIN_DIR/runtime/standalone-harness.ts" --';
      const instruction =
        mode === "ready-adopted-long-transition" ? stderr : probe?.reason;
      expect(instruction).toContain(`\`${command}\``);
      expect(instruction).toContain(`\`${fallback}\``);
      expect(instruction).toContain(
        "replace `PLUGIN_DIR` with the plugin directory",
      );
      if (mode === "ready-adopted-long-transition")
        expect(probe?.reason).toContain(
          "See the drive output for the full guarded release command.",
        );
      expect(probe?.reason).not.toContain("ci-hold.ts");
      expect(probe?.reason).not.toContain("packages/harness");
      expect(probe?.reason).not.toContain(scratchClean.dir);
    }
  }, 30_000);
}
