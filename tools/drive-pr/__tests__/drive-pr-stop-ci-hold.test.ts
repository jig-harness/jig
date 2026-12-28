import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { lastStopEvent } from "../../../packages/harness/src/skills/drive-pr/lib/state/events.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { writeState } from "./state-rows.ts";
import { QUOTA_PARKED_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import {
  DORMANT_ARM,
  REVIEWER_RUN,
  SCRIPTS,
  binDir,
  gitCleanEnv,
  scratchClean,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  PASS_LOUD,
  skipLongDriveFixture,
  spawnDriveIn,
  state,
} from "./drive-loop-harness.ts";

const PASS_FAIL = ["sh", "-c", "echo 'pass for 999 failed' >&2; exit 1"];

useDrivePrSuite();

// Every case starts a real driver that settles the CI hold on its stop or
// park. Measured on an idle machine, the slowest case takes about 1 s; a
// shared runner starved of CPU has taken these past the suite's 30s per-test
// default. This is the end-to-end budget the suite's other driver cases
// declare.
setDefaultTimeout(120_000);

const SPENT_CREDIT = readFileSync(
  join(
    import.meta.dir,
    "../../../plugin/shared/__tests__/fixtures/provider-answers/opencode-200-spent-credit.txt",
  ),
  "utf8",
).trimEnd();

const HOLD_OVERLAY = [
  "repository:",
  "  base_branch: develop",
  "review:",
  '  bots: ["review-bot[bot]"]',
  "  reviewer_app: example-review",
  "ci:",
  "  hold_label: ci:hold",
  "  required_checks: [build]",
  "",
].join("\n");

function writeHoldOverlay(dir: string): string {
  const overlay = join(dir, "ci-hold-stop-overlay.yaml");
  writeFileSync(overlay, HOLD_OVERLAY);
  return overlay;
}

function seedHeld(
  dir: string,
  stateDir: string,
  opts: { adopted?: boolean; parkedKey?: string } = {},
): void {
  writeFileSync(
    join(dir, "timeline.json"),
    JSON.stringify([
      {
        node_id: "LE_1",
        event: "labeled",
        label: { name: "ci:hold" },
        actor: { login: opts.adopted ? "other-user" : "drive-user" },
        created_at: "2026-09-10T09:59:00Z",
      },
    ]),
  );
  writeState(stateDir, "999", {
    ...freshState(999),
    lastCountedHead: scratchClean.head,
    ciHold: {
      phase: "held",
      ...(opts.adopted ? { adopted: true } : {}),
      eventId: "LE_1",
      addedAtHead: scratchClean.head,
      actor: opts.adopted ? "other-user" : "drive-user",
      createdAt: "2026-09-10T09:59:00Z",
      checkRunWatermark: 10000,
    },
    ...(opts.parkedKey === undefined
      ? {}
      : {
          parked: [
            {
              key: opts.parkedKey,
              kind: "thread" as const,
              reason: "Needs a product choice",
              class: "human-decision",
              round: 1,
              at: "2026-09-10T10:00:00Z",
            },
          ],
        }),
  });
}

function liveLabels(dir: string): string[] {
  const view = JSON.parse(readFileSync(join(dir, "pr-view.json"), "utf8")) as {
    labels: { name: string }[];
  };
  return view.labels.map((label) => label.name);
}

async function readSavedState(stateDir: string): Promise<DriveState> {
  const storage = await state(stateDir, ["get", "999"]);
  expectSpawnExit(storage, 0);
  return JSON.parse(storage.stdout) as DriveState;
}

async function runDrive(
  dir: string,
  stateDir: string,
  args: string[],
  env: Record<string, string> = {},
  preload?: string,
) {
  const child = spawnDriveIn(dir, stateDir, args, undefined, {
    env: { JIG_OVERLAY: writeHoldOverlay(dir), ...env },
    ...(preload === undefined ? {} : { preload }),
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function runHelper(
  script: string,
  dir: string,
  stateDir: string,
  args: string[],
) {
  const proc = Bun.spawn(scriptArgv(join(SCRIPTS, script), ...args), {
    cwd: scratchClean.dir,
    env: {
      ...gitCleanEnv(),
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      DRIVE_PR_FIXTURES: dir,
      DRIVE_PR_STATE_DIR: stateDir,
      JIG_OVERLAY: writeHoldOverlay(dir),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe.skipIf(skipLongDriveFixture)(
  "drive.ts CI hold settlement on stop and park",
  () => {
    it("releases a drive-owned CI hold at the parked head on HITL_PARKED", async () => {
      const { dir, stateDir } = writeFixture(
        {
          threads: [{ id: "PRRT_parked", path: "a.ts", bot: true }],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          ciHeld: true,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        },
        scratchClean.dir,
      );
      seedHeld(dir, stateDir, { parkedKey: "PRRT_parked" });

      const res = await runDrive(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
        { DRIVE_PR_HANDOFF_DIR: join(dir, "handoff") },
      );
      expectSpawnExit(res, 8);
      expect(liveLabels(dir)).not.toContain("ci:hold");
      const saved = await readSavedState(stateDir);
      expect(saved.ciHold).toMatchObject({
        phase: "released",
        head: scratchClean.head,
        source: "drive",
      });
      expect(lastStopEvent(saved.events ?? [])?.ciHold).toBeUndefined();
    });

    it("keeps an adopted CI hold on HITL_PARKED with reason and guarded release command in the stop record and status output", async () => {
      const { dir, stateDir } = writeFixture(
        {
          threads: [{ id: "PRRT_parked", path: "a.ts", bot: true }],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          ciHeld: true,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        },
        scratchClean.dir,
      );
      seedHeld(dir, stateDir, { adopted: true, parkedKey: "PRRT_parked" });

      const res = await runDrive(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
        { DRIVE_PR_HANDOFF_DIR: join(dir, "handoff") },
      );
      expectSpawnExit(res, 8);
      expect(liveLabels(dir)).toContain("ci:hold");
      const saved = await readSavedState(stateDir);
      expect(saved.ciHold).toMatchObject({
        phase: "held",
        adopted: true,
        eventId: "LE_1",
      });
      const stop = lastStopEvent(saved.events ?? []);
      const expectedArgs = `release 999 --expect-head ${scratchClean.head} --expect-transition LE_1`;
      expect(stop?.ciHold).toMatchObject({
        reason: expect.stringContaining("adopted"),
        head: scratchClean.head,
        transition: "LE_1",
      });

      const status = await runHelper("drive-status.ts", dir, stateDir, [
        "999",
        "--once",
        "--no-head-sync",
        "--json",
      ]);
      expectSpawnExit(status, 8);
      const statusJson = JSON.parse(status.stdout) as {
        ciHoldKept?: { reason: string; command: string };
      };
      expect(statusJson.ciHoldKept).toMatchObject({
        reason: expect.stringContaining("adopted"),
        command: expect.stringContaining(expectedArgs),
      });

      const statusPlain = await runHelper("drive-status.ts", dir, stateDir, [
        "999",
        "--once",
        "--no-head-sync",
      ]);
      expectSpawnExit(statusPlain, 8);
      expect(statusPlain.stderr).toContain("CI hold kept:");
      expect(statusPlain.stderr).toContain("adopted");
      expect(statusPlain.stderr).toContain(expectedArgs);

      const doctor = await runHelper("drives.ts", dir, stateDir, [
        "--doctor",
        "--pr",
        "999",
        "--json",
      ]);
      expectSpawnExit(doctor, 0);
      const doctorJson = JSON.parse(doctor.stdout) as {
        rows: Array<{
          key: string;
          doctor: {
            reason: string;
            recovery: string | null;
            ciHold?: {
              recovery: string | null;
              kept?: { reason: string; head: string; transition: string };
            };
          };
        }>;
      };
      const row = doctorJson.rows.find((entry) => entry.key === "999");
      expect(row?.doctor.ciHold?.kept).toMatchObject({
        reason: expect.stringContaining("adopted"),
        head: scratchClean.head,
        transition: "LE_1",
      });
      expect(row?.doctor.reason).toContain("adopted");
      // The diagnosis refused a release, so the kept record offers none either.
      expect(row?.doctor.ciHold?.recovery).toBeNull();
      expect(row?.doctor.recovery ?? "").not.toContain("--expect-head");

      const handoff = join(dir, "handoff", "pr-drive-999.md");
      expect(existsSync(handoff)).toBe(true);
      const text = readFileSync(handoff, "utf8");
      expect(text).toContain("CI hold kept");
      expect(text).toContain("adopted");
      expect(text).toContain(expectedArgs);
    });

    it("releases a drive-owned CI hold on QUOTA_PARKED (wall-park.ts)", async () => {
      const { dir, stateDir } = writeFixture(
        {
          threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          ciHeld: true,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        },
        scratchClean.dir,
      );
      await seedHeld(dir, stateDir);
      const agent = join(dir, "opencode");
      writeFileSync(
        agent,
        ["#!/bin/sh", 'printf "%s" "$1"', "exit 1"].join("\n"),
        { mode: 0o755 },
      );

      const res = await runDrive(
        dir,
        stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          agent,
          SPENT_CREDIT,
          "pass for 999",
        ],
        { JIG_PROVIDER_IDENTITY: "provider:example:0123456789ab" },
      );
      expectSpawnExit(res, QUOTA_PARKED_EXIT);
      expect(liveLabels(dir)).not.toContain("ci:hold");
      const saved = await readSavedState(stateDir);
      expect(saved.ciHold).toMatchObject({
        phase: "released",
        head: scratchClean.head,
        source: "drive",
      });
    });

    it("releases a drive-owned CI hold on a pass error exit (INDETERMINATE)", async () => {
      const { dir, stateDir } = writeFixture(
        {
          threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          ciHeld: true,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        },
        scratchClean.dir,
      );
      await seedHeld(dir, stateDir);

      const res = await runDrive(dir, stateDir, [
        "--keep-draft",
        "--no-head-sync",
        "--",
        ...PASS_FAIL,
      ]);
      expectSpawnExit(res, 1);
      expect(liveLabels(dir)).not.toContain("ci:hold");
      const saved = await readSavedState(stateDir);
      expect(saved.ciHold).toMatchObject({
        phase: "released",
        head: scratchClean.head,
        source: "drive",
      });
    });

    it("releases a drive-owned CI hold on an uncaught driver exception (failure-stop.ts)", async () => {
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
      await seedHeld(dir, stateDir);

      const res = await runDrive(
        dir,
        stateDir,
        ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
        {},
        join(import.meta.dir, "fixtures/throw-before-hold-release-preload.ts"),
      );
      expectSpawnExit(res, 1);
      expect(res.stderr).toContain(
        "unexpected driver failure before convergence",
      );
      expect(liveLabels(dir)).not.toContain("ci:hold");
      const saved = await readSavedState(stateDir);
      expect(saved.ciHold).toMatchObject({
        phase: "released",
        head: scratchClean.head,
        source: "drive",
      });
    });

    it("records the kept-hold reason and guarded release command when release fails on an error exit", async () => {
      const { dir, stateDir } = writeFixture(
        {
          threads: [{ id: "PRRT_a", path: "a.ts", bot: true }],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          ciHeld: true,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        },
        scratchClean.dir,
      );
      await seedHeld(dir, stateDir);
      writeFileSync(join(dir, "timeline-unreachable"), "");

      const res = await runDrive(dir, stateDir, [
        "--keep-draft",
        "--no-head-sync",
        "--",
        ...PASS_FAIL,
      ]);
      expectSpawnExit(res, 1);
      expect(liveLabels(dir)).toContain("ci:hold");
      const saved = await readSavedState(stateDir);
      const stop = lastStopEvent(saved.events ?? []);
      expect(stop?.ciHold).toMatchObject({
        reason: expect.stringContaining("release was not confirmed"),
        head: scratchClean.head,
        transition: "LE_1",
      });
    });

    it("keeps a drive-owned CI hold on PR_CONFLICTING with reason and release command in the stop record", async () => {
      const { dir, stateDir } = writeFixture(
        {
          threads: [],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          ciHeld: true,
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
          checkRuns: [REVIEWER_RUN, DORMANT_ARM],
        },
        scratchClean.dir,
      );
      await seedHeld(dir, stateDir);

      const res = await runDrive(dir, stateDir, [
        "--keep-draft",
        "--no-head-sync",
        "--escalate-conflicts",
        "--",
        ...PASS_LOUD,
      ]);
      expectSpawnExit(res, 9);
      expect(liveLabels(dir)).toContain("ci:hold");
      const saved = await readSavedState(stateDir);
      expect(saved.ciHold).toMatchObject({ phase: "held", eventId: "LE_1" });
      const stop = lastStopEvent(saved.events ?? []);
      expect(stop?.ciHold).toMatchObject({
        reason: expect.stringContaining("conflicts with its base"),
        head: scratchClean.head,
        transition: "LE_1",
      });
    });
  },
);
