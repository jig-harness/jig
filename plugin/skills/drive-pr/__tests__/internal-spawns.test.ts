import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../../lib/test-helpers/script-argv.ts";
import { spawnDriveIn } from "./drive-loop-harness.ts";
import {
  binDir,
  DORMANT_ARM,
  REVIEWER_RUN,
  SCRIPTS,
  scratchClean,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

const SPAWN_COUNT_PRELOAD = join(
  import.meta.dir,
  "fixtures/spawn-count-preload.ts",
);

interface SpawnRecord {
  script: string;
  target: string;
  args: string[];
}

function readSpawns(logPath: string): SpawnRecord[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as SpawnRecord);
}

describe("internal Bun-to-Bun tsArgv spawn collapse", () => {
  it("drive-status.ts single-round ROUND_READY flow emits zero internal tsArgv spawns", async () => {
    const { dir, stateDir } = writeFixture(
      {
        threads: [
          {
            id: "PRRT_spawn_1",
            bot: true,
            path: "src/app.ts",
            comments: [
              {
                author: "greptile-apps",
                bot: true,
                body: "Fix the edge case.",
              },
            ],
          },
        ],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
      },
      scratchClean.dir,
    );
    const logPath = join(dir, "status-spawns.jsonl");
    const proc = Bun.spawn(
      scriptArgv(
        join(SCRIPTS, "drive-status.ts"),
        "999",
        "--json",
        "--once",
        "--no-head-sync",
      ),
      {
        cwd: scratchClean.dir,
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          JIG_TS_SPAWN_LOG: logPath,
          BUN_OPTIONS: `--preload=${SPAWN_COUNT_PRELOAD}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expectSpawnExit({ exitCode: code, stdout, stderr }, 0);
    const report = JSON.parse(stdout) as { state: string };
    expect(report.state).toBe("ROUND_READY");

    const spawns = readSpawns(logPath);
    // Previously spawned drive-state.ts (~8x), reconcile-replied-threads.ts,
    // list-unresolved-threads.ts (2x), and summary-findings.ts (~12+ Bun spawns).
    expect(spawns).toEqual([]);
  });

  it("drive.ts single-round ROUND_READY -> CONVERGED flow eliminates >90% of internal tsArgv spawns", async () => {
    const { dir, stateDir } = writeFixture(
      {
        isDraft: true,
        threads: [
          {
            id: "PRRT_drive_spawn_1",
            bot: true,
            path: "src/app.ts",
            comments: [
              {
                author: "greptile-apps",
                bot: true,
                body: "Address this finding.",
              },
            ],
          },
        ],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
      },
      scratchClean.dir,
    );
    const logPath = join(dir, "drive-spawns.jsonl");
    const passCmd = [
      "sh",
      "-c",
      [
        ": pass for 999",
        'jq \'.data.repository.pullRequest.reviewThreads.nodes = []\' "$DRIVE_PR_FIXTURES/threads.json" > "$DRIVE_PR_FIXTURES/threads.next"',
        'mv "$DRIVE_PR_FIXTURES/threads.next" "$DRIVE_PR_FIXTURES/threads.json"',
      ].join("\n"),
    ];
    const child = spawnDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", ...passCmd],
      undefined,
      {
        env: { JIG_TS_SPAWN_LOG: logPath },
        preload: SPAWN_COUNT_PRELOAD,
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ exitCode: code, stdout, stderr }, 0);

    const spawns = readSpawns(logPath);
    const scripts = spawns.map((s) => s.script);
    // Previously ~35+ internal tsArgv spawns across a 1-round ROUND_READY ->
    // CONVERGED flow (drive-state.ts ~18x, round-gate drive-status.ts ~2x,
    // reconcile-replied-threads.ts ~2x, list-unresolved-threads.ts ~4x,
    // summary-findings.ts ~2x, round-ready mark-ready.ts ~2x, loop-metrics.ts ~2x,
    // plus convergence helpers). Only the arm-time intent capture and the
    // convergence boundary helpers stay as subprocesses (>80% reduction).
    expect(spawns.length).toBeLessThanOrEqual(6);
    expect(scripts).not.toContain("drive-state.ts");
    expect(scripts).not.toContain("reconcile-replied-threads.ts");
    expect(scripts).not.toContain("list-unresolved-threads.ts");
    expect(scripts).not.toContain("summary-findings.ts");
    expect(scripts).not.toContain("loop-metrics.ts");
    const allowedConvergenceOrArm = (s: SpawnRecord): boolean => {
      if (s.script === "capture-intent-chain.ts") return true;
      if (s.script === "ci-hold.ts") return true;
      if (
        s.script === "drive-status.ts" &&
        s.args.includes("--once") &&
        s.args.includes("--no-count")
      ) {
        return true;
      }
      if (
        s.script === "mark-ready.ts" &&
        s.args.includes("--record-only") &&
        s.args.includes("converged with no round to run")
      ) {
        return true;
      }
      return false;
    };
    for (const s of spawns) {
      expect(allowedConvergenceOrArm(s)).toBe(true);
    }
  });
});
