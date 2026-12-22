import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";
import {
  HEAD,
  RELEASED_TIMELINE,
  runsWith,
  seedReleasedHold,
} from "./ci-hold-fixtures.ts";

const HOLD_OVERLAY = join(import.meta.dir, "fixtures", "overlay.yaml");
function writeGhStub(path: string, body: string): void {
  const rest = body.replace(/^#!\/[^\n]*\n/, "");
  writeFakeProgram(path, `#!/usr/bin/env bash\n${rest}`);
}

function withNewerRun(
  conclusion: string,
  status: string,
  newerConclusion: string | null,
) {
  const [page] = JSON.parse(runsWith(conclusion, "success"));
  page.check_runs.push({
    ...page.check_runs[1],
    id: 100,
    status,
    conclusion: newerConclusion,
    started_at: "2026-09-10T10:03:00Z",
  });
  return JSON.stringify([page]);
}

function fakeGh(
  checkRunsJson: string,
  timelineJson = "[[]]",
): { bin: string; stateDir: string } {
  const root = mkdtempSync(join(tmpdir(), "drive-pr-ci-hold-skips-"));
  const bin = join(root, "bin");
  const stateDir = scopedStateDir(join(root, "state"));
  Bun.spawnSync(["mkdir", "-p", bin, stateDir]);
  writeGhStub(
    join(bin, "gh"),
    `#!/bin/sh
case "$1" in
  pr) printf '%s\\n' '{"state":"OPEN","headRefOid":"${HEAD}","labels":[]}' ;;
  api)
    case "$*" in
      *timeline*) printf '%s\\n' '${timelineJson}' ;;
      *'/status?'*) printf '%s\\n' '[{"statuses":[]}]' ;;
      *) printf '%s\\n' '${checkRunsJson}' ;;
    esac ;;
  *) exit 1 ;;
esac
`,
  );
  return { bin, stateDir };
}

function invoke(
  bin: string,
  stateDir: string,
  requireSuccess = false,
  verify = false,
) {
  return Bun.spawnSync(
    scriptArgv(
      join(
        import.meta.dir,
        "../../../packages/harness/src/skills/drive-pr",
        verify ? "drive-state.ts" : "ci-hold.ts",
      ),
      ...(verify
        ? ["set-verified", "999", "--sha", HEAD]
        : [
            "final-ready",
            "999",
            "--expect-head",
            HEAD,
            ...(requireSuccess ? ["--require-success"] : []),
          ]),
    ),
    {
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        JIG_OVERLAY: HOLD_OVERLAY,
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

describe("ci-hold.ts final-ready with skipped runs and strict proof timing", () => {
  it("uses the passing run and its start time when a newer skip follows it before any hold", () => {
    const { bin, stateDir } = fakeGh(
      withNewerRun("success", "completed", "skipped"),
    );
    for (const strict of [false, true]) {
      const result = invoke(bin, stateDir, strict);
      expectSpawnExit(result, 0);
      expect(result.stdout.toString().trim()).toBe("2026-09-10T10:01:00Z");
    }
    expectSpawnExit(invoke(bin, stateDir, false, true), 0);
  });

  it("counts failure followed by a skip as complete but refuses to certify success", () => {
    const { bin, stateDir } = fakeGh(
      withNewerRun("failure", "completed", "skipped"),
    );
    const ready = invoke(bin, stateDir);
    expectSpawnExit(ready, 0);
    expect(ready.stdout.toString().trim()).toBe("2026-09-10T10:01:00Z");
    const strict = invoke(bin, stateDir, true);
    expectSpawnExit(strict, 4);
    expect(strict.stdout.toString()).toBe("");
    const verified = invoke(bin, stateDir, false, true);
    expectSpawnExit(verified, 4);
    expect(verified.stdout.toString()).toBe("");
  });

  it.each([
    ["success", "queued", null],
    ["success", "in_progress", null],
    ["cancelled", "completed", "skipped"],
    ["skipped", "completed", "skipped"],
  ] as const)(
    "keeps waiting for %s followed by %s (%s)",
    (prior, status, conclusion) => {
      const { bin, stateDir } = fakeGh(withNewerRun(prior, status, conclusion));
      expectSpawnExit(invoke(bin, stateDir), 4);
    },
  );

  /** A released hold whose required checks then gained a label event's skip. */
  const released = (prior: string, status: string, newer: string | null) => {
    const gh = fakeGh(withNewerRun(prior, status, newer), RELEASED_TIMELINE);
    seedReleasedHold(gh.stateDir);
    return gh;
  };

  it("after a release, is ready on the passing post-release run when a label event's skip follows it", () => {
    const { bin, stateDir } = released("success", "completed", "skipped");
    for (const strict of [false, true]) {
      const result = invoke(bin, stateDir, strict);
      expectSpawnExit(result, 0);
      // After a release, final-ready reports the release's time.
      expect(result.stdout.toString().trim()).toBe("2026-09-10T10:00:00Z");
    }
    expectSpawnExit(invoke(bin, stateDir, false, true), 0);
  });

  it.each([
    ["failure", "completed", "skipped"],
    ["success", "queued", null],
    ["success", "in_progress", null],
  ] as const)(
    "after a release, does not witness %s followed by %s (%s)",
    (prior, status, conclusion) => {
      const { bin, stateDir } = released(prior, status, conclusion);
      expectSpawnExit(invoke(bin, stateDir, true), 4);
      expectSpawnExit(invoke(bin, stateDir, false, true), 4);
    },
  );

  it("after a release, never witnesses through a held run started before it", () => {
    const [page] = JSON.parse(withNewerRun("success", "completed", "skipped"));
    for (const r of page.check_runs)
      if (r.id !== 100) r.started_at = "2026-09-10T09:59:00Z";
    const { bin, stateDir } = fakeGh(JSON.stringify([page]), RELEASED_TIMELINE);
    seedReleasedHold(stateDir);
    const strict = invoke(bin, stateDir, true);
    expectSpawnExit(strict, 4);
    expect(strict.stdout.toString()).toBe("");
    expectSpawnExit(invoke(bin, stateDir, false, true), 4);
  });

  it("reports the start time from the final strict CI proof", () => {
    const root = mkdtempSync(join(tmpdir(), "drive-pr-ci-hold-proof-time-"));
    const bin = join(root, "bin");
    const stateDir = scopedStateDir(join(root, "state"));
    Bun.spawnSync(["mkdir", "-p", bin, stateDir]);
    const gh = join(bin, "gh");
    const calls = join(root, "check-runs-calls");
    writeFileSync(calls, "0");
    const firstRuns = runsWith("success", "success");
    const [newerPage] = JSON.parse(firstRuns);
    for (const run of newerPage.check_runs)
      run.started_at = "2026-09-10T10:03:00Z";
    const newerRuns = JSON.stringify([newerPage]);
    writeGhStub(
      gh,
      `#!/bin/sh
case "$1" in
  pr) printf '%s\\n' '{"state":"OPEN","headRefOid":"${HEAD}","labels":[]}' ;;
  api)
    case "$*" in
      *timeline*) printf '%s\\n' '[[]]' ;;
      *'/status?'*) printf '%s\\n' '[{"statuses":[]}]' ;;
      *)
        n=$(cat ${calls})
        echo $((n + 1)) > ${calls}
        if [ "$n" -lt 2 ]; then
          printf '%s\\n' '${firstRuns}'
        else
          printf '%s\\n' '${newerRuns}'
        fi
        ;;
    esac ;;
  *) exit 1 ;;
esac
`,
    );
    const result = invoke(bin, stateDir, true);
    expectSpawnExit(result, 0);
    expect(result.stdout.toString().trim()).toBe("2026-09-10T10:03:00Z");
  });

  it("--require-success refuses when a required check gains a NEWER running run only at the re-check", () => {
    const root = mkdtempSync(join(tmpdir(), "drive-pr-ci-hold-skip-race-"));
    const bin = join(root, "bin");
    const stateDir = scopedStateDir(join(root, "state"));
    Bun.spawnSync(["mkdir", "-p", bin, stateDir]);
    seedReleasedHold(stateDir);
    const gh = join(bin, "gh");
    const counter = join(root, "check-runs-calls");
    writeFileSync(counter, "0");
    const goodRuns = runsWith("success", "success");
    const supersededRuns = JSON.stringify([
      {
        check_runs: [
          {
            id: 1,
            name: "code-quality-and-build",
            head_sha: HEAD,
            status: "completed",
            conclusion: "success",
            created_at: "2026-09-10T10:01:00Z",
            started_at: "2026-09-10T10:01:00Z",
          },
          {
            id: 2,
            name: "tests",
            head_sha: HEAD,
            status: "completed",
            conclusion: "success",
            created_at: "2026-09-10T10:01:00Z",
            started_at: "2026-09-10T10:01:00Z",
          },
          {
            id: 4,
            name: "tests",
            head_sha: HEAD,
            status: "in_progress",
            conclusion: null,
            created_at: "2026-09-10T10:02:00Z",
            started_at: "2026-09-10T10:02:00Z",
          },
          {
            id: 3,
            name: "Schema gate",
            head_sha: HEAD,
            status: "completed",
            conclusion: "success",
            created_at: "2026-09-10T10:01:00Z",
            started_at: "2026-09-10T10:01:00Z",
          },
        ],
      },
    ]);
    writeGhStub(
      gh,
      `#!/bin/sh
case "$1" in
  pr) printf '%s\\n' '{"state":"OPEN","headRefOid":"${HEAD}","labels":[]}' ;;
  api)
    case "$*" in
      *timeline*) printf '%s\\n' '${RELEASED_TIMELINE}' ;;
      *'/status?'*) printf '%s\\n' '[{"statuses":[]}]' ;;
      *)
        n=$(cat ${counter})
        echo $((n + 1)) > ${counter}
        if [ "$n" -lt 2 ]; then
          printf '%s\\n' '${goodRuns}'
        else
          printf '%s\\n' '${supersededRuns}'
        fi
        ;;
    esac ;;
  *) exit 1 ;;
esac
`,
    );
    expect(invoke(bin, stateDir, true).exitCode).toBe(4);
  });
});
