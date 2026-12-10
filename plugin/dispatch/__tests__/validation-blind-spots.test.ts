import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordResourceLockSample } from "../../shared/resource-lock-samples.ts";
import { isoFromMs } from "../../shared/time.ts";
import type { ReadRecord } from "../lib/launches.ts";
import {
  judge,
  loadState,
  shiftOutstanding,
  type LoadState,
} from "../lib/load.ts";
import { LOAD_DEFAULTS } from "../lib/load-config.ts";
import type { LoadReading } from "../lib/load-read.ts";
import {
  measureValidation,
  measurementsFor,
  runMsFor,
  validationDemand,
  type ValidationMeasurements,
  type ValidationPass,
  type ValidationSample,
} from "../lib/validation-capacity.ts";
import {
  passLockWait,
  readValidationLoad,
  validationGauge,
  validationHold,
  validationRefusal,
  type ValidationLoad,
} from "../lib/validation-load.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GIB = 1024 ** 3;
const NOW = 1_800_000_000_000;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function sample(
  requestedAtMs: number,
  holdMs: number,
  workspace: string | null,
): ValidationSample {
  return { requestedAtMs, waitMs: 0, holdMs, workspace };
}

function endedPass(
  repo: string,
  workspace: string,
  launchedAtMs: number,
  holds: readonly number[],
  kind: ValidationPass["kind"] = "pickup",
  delayMs = MINUTE,
): { pass: ValidationPass; samples: ValidationSample[] } {
  return {
    pass: {
      kind,
      workspace,
      repo,
      launchedAtMs,
      endedAtMs: launchedAtMs + 2 * HOUR,
    },
    samples: holds.map((hold, i) =>
      sample(launchedAtMs + delayMs + i * MINUTE, hold, workspace),
    ),
  };
}

function launchRecord(
  repo: string,
  workspace: string,
  launchedAtMs: number,
  endedAtMs?: number,
): ReadRecord {
  return {
    record: {
      action: "pickup",
      repo,
      createdAt: isoFromMs(launchedAtMs),
      workspace: { id: workspace, path: workspace },
    },
    state:
      endedAtMs === undefined
        ? {
            kind: "running",
            process: { claimedAt: isoFromMs(launchedAtMs) },
          }
        : {
            kind: "ended",
            process: { claimedAt: isoFromMs(launchedAtMs) },
            exit: { at: isoFromMs(endedAtMs) },
          },
  } as unknown as ReadRecord;
}

function idleLoadState(validation: ValidationLoad): LoadState {
  const reading: LoadReading = {
    host: { load1: 1, cores: 16, availableBytes: 64 * GIB },
    totalBytes: 128 * GIB,
    platform: "linux",
    disk: { freeBytes: 200 * GIB, totalBytes: 500 * GIB, path: "/work" },
    lock: { holders: 0, waiters: 0, settled: 0, runs: [] },
    forge: { remaining: 4000, limit: 5000 },
    sessions: new Map(),
  };
  const state = loadState(
    { ...LOAD_DEFAULTS, enforce: true, validation: 1 },
    reading,
    { held: 0, capacity: 20 },
    new Map(),
  );
  state.validation = validation;
  return state;
}

describe("slotted lock samples in validation capacity", () => {
  test("a repository with four slot-0 samples and one slot-1 sample reaches OWN_RUN_TIME and overlapping slots raise concurrency", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "jig-val-slots-")));
    dirs.push(home);
    const fastWs = join(home, "fast-ws");
    const slowWs = join(home, "slow-ws");
    mkdirSync(fastWs);
    mkdirSync(slowWs);
    const env = { HOME: home, USERPROFILE: home, LOCK_NAME: "heavy" };

    // Slow repo holds slot 0 for 40 minutes across five runs.
    for (let i = 0; i < 5; i++) {
      const start = NOW - 6 * HOUR + i * HOUR;
      recordResourceLockSample(
        {
          name: "heavy",
          workspace: slowWs,
          requestedAt: isoFromMs(start),
          waitMs: 0,
          holdMs: 40 * MINUTE,
        },
        start + 40 * MINUTE,
        env,
      );
    }

    // Fast repo records four non-overlapping runs on slot 0 (after slow repo's
    // last run ends) and one run on slot 1 that overlaps slow repo's first run
    // on slot 0. Without slot 1, fast/repo stays at 4/5 samples and concurrency
    // stays at 1; with slot 1, fast/repo reaches 5/5 samples and concurrency is 2.
    const fastAfterSlow = NOW - HOUR;
    const slotNames = [
      "heavy",
      "heavy",
      "heavy",
      "heavy",
      "heavy-slot-1",
    ] as const;
    slotNames.forEach((lockName, i) => {
      const start =
        i === 4 ? NOW - 6 * HOUR + 5 * MINUTE : fastAfterSlow + i * 6 * MINUTE;
      recordResourceLockSample(
        {
          name: lockName,
          workspace: fastWs,
          requestedAt: isoFromMs(start),
          waitMs: 0,
          holdMs: 5 * MINUTE,
        },
        start + 5 * MINUTE,
        env,
      );
    });

    const records: ReadRecord[] = [
      launchRecord("slow/repo", slowWs, NOW - 7 * HOUR, NOW - 30 * MINUTE),
      launchRecord("fast/repo", fastWs, NOW - 7 * HOUR, NOW - 30 * MINUTE),
    ];
    const vload = readValidationLoad(
      records,
      { holders: 0, waiters: 0, settled: 0, runs: [] },
      NOW,
      90 * MINUTE,
      env,
      { load1: 20, cores: 16, availableBytes: 32 * GIB },
    );
    expect(runMsFor(vload.measured, "fast/repo")).toBe(5 * MINUTE);
    expect(vload.measured.concurrency).toBe(2);
  });
});

describe("per-repository run time on same-tick admissions", () => {
  test("admitting multiple passes of a fast repository within one tick charges each run its own run time", () => {
    const measured: ValidationMeasurements = {
      ...measureValidation([], []),
      runMs: 40 * MINUTE,
      runMsPerRepository: new Map([
        ["fast/repo", 5 * MINUTE],
        ["slow/repo", 40 * MINUTE],
      ]),
      concurrency: 1,
      kinds: {
        pickup: {
          runsPerPass: 1,
          runsPerRepository: new Map([
            ["fast/repo", 2],
            ["slow/repo", 1],
          ]),
          timeToValidationMs: 10 * MINUTE,
        },
        drive: {
          runsPerPass: 1,
          runsPerRepository: new Map([
            ["fast/repo", 1],
            ["slow/repo", 1],
          ]),
          timeToValidationMs: 10 * MINUTE,
        },
      },
      defaults: [],
    };
    const validation: ValidationLoad = {
      measured,
      demand: { atLock: 0, toArrive: 0 },
      ...passLockWait({ LOCK_TIMEOUT: "3600" }),
      driveDeadlineMs: 90 * MINUTE,
      admittedRuns: 0,
    };
    const state = idleLoadState(validation);

    // Three fast pickups in one tick (6 runs x 5 min = 30 min, plus drive reserve
    // 5 min = 35 min <= 60 min wait window) must all be admitted. Charged at
    // host-wide 40 min, even the second pickup would wait 80 min > 60 min.
    expect(judge(state, "pickup", "fast/repo", "#1", 3 * HOUR)).toBeNull();
    expect(judge(state, "pickup", "fast/repo", "#2", 3 * HOUR)).toBeNull();
    expect(judge(state, "pickup", "fast/repo", "#3", 3 * HOUR)).toBeNull();
    expect(validation.admittedRuns).toBe(6);

    // With 30 min of fast runs admitted, a 40-min slow pickup's drive reserve
    // needs 70 min > 60 min wait window, so it is held.
    expect(
      validationHold(validation, 1, "pickup", 3 * HOUR, "slow/repo"),
    ).toContain("keep room for a drive");

    // Undoing admissions with shiftOutstanding restores capacity cleanly so the
    // slow pickup fits again.
    shiftOutstanding(state, "pickup", "fast/repo", -1);
    shiftOutstanding(state, "pickup", "fast/repo", -1);
    shiftOutstanding(state, "pickup", "fast/repo", -1);
    expect(validation.admittedRuns).toBe(0);
    expect(judge(state, "pickup", "slow/repo", "#9", 3 * HOUR)).toBeNull();
  });
});

describe("rounding of same-tick admissions across repositories", () => {
  test("fractional admitted runs of two repositories round once, not per repository", () => {
    const validation: ValidationLoad = {
      measured: {
        ...measureValidation([], []),
        runMs: 40 * MINUTE,
        runMsPerRepository: new Map([
          ["one/repo", 5 * MINUTE],
          ["two/repo", 5 * MINUTE],
        ]),
        concurrency: 1,
        defaults: [],
      },
      demand: { atLock: 0, toArrive: 0 },
      ...passLockWait({ LOCK_TIMEOUT: "60" }),
      driveDeadlineMs: 90 * MINUTE,
      admittedRuns: 3,
      admittedRunsByRepository: new Map([
        ["one/repo", 1.5],
        ["two/repo", 1.5],
      ]),
    };
    expect(
      validationRefusal(validation, 0, "pickup", 3 * HOUR)?.detail,
    ).toContain(": 3 runs ahead");
  });
});

describe("unmeasured-repository visibility and short-window check", () => {
  test("refusals and gauge explicitly name repositories falling back to host-wide run time", () => {
    const slow = endedPass(
      "slow/repo",
      "slow-ws",
      0,
      Array(5).fill(40 * MINUTE),
    );
    const partial = endedPass(
      "partial/repo",
      "partial-ws",
      2 * HOUR,
      Array(4).fill(5 * MINUTE),
    );
    const silentInFlight: ValidationPass = {
      kind: "drive",
      workspace: "silent-flight",
      repo: "silent/repo",
      launchedAtMs: 5 * HOUR,
    };
    const measured = measureValidation(
      [...slow.samples, ...partial.samples],
      [slow.pass, partial.pass, silentInFlight],
      1,
      1,
    );
    const demand = validationDemand(
      measured,
      [{ workspace: null }, { workspace: null }],
      [silentInFlight],
      [...slow.samples, ...partial.samples],
    );
    const state: ValidationLoad = {
      measured,
      demand,
      ...passLockWait({ LOCK_TIMEOUT: "3600" }),
      driveDeadlineMs: 90 * MINUTE,
      admittedRuns: 0,
    };

    const silentRefusal = validationRefusal(
      state,
      1,
      "pickup",
      3 * HOUR,
      "silent/repo",
    );
    expect(silentRefusal?.detail).toContain(
      "silent/repo has no attributed lock samples, using host-wide 40 min",
    );

    const partialRefusal = validationRefusal(
      state,
      1,
      "pickup",
      3 * HOUR,
      "partial/repo",
    );
    expect(partialRefusal?.detail).toContain(
      "partial/repo has 4/5 attributed lock samples",
    );
    expect(partialRefusal?.detail).toContain("using host-wide 40 min");

    const gauge = validationGauge(state, 1);
    expect(gauge.reads).toContain(
      "silent/repo has no attributed lock samples, using host-wide 40 min",
    );

    // An unmeasured repository admitted earlier in the same tick is also surfaced.
    const admittedState: ValidationLoad = {
      ...state,
      demand: { atLock: 0, toArrive: 0 },
      admittedRuns: 1,
      admittedRunsByRepository: new Map([["silent/repo", 1]]),
    };
    expect(validationGauge(admittedState, 1).reads).toContain(
      "silent/repo has no attributed lock samples, using host-wide 40 min",
    );
  });

  test("the short-window note compares against the candidate repository's run time, not host-wide run time", () => {
    const measured: ValidationMeasurements = {
      ...measureValidation([], []),
      runMs: 40 * MINUTE,
      runMsPerRepository: new Map([["fast/repo", 2 * MINUTE]]),
      concurrency: 1,
      kinds: {
        pickup: { runsPerPass: 1, timeToValidationMs: 0 },
        drive: { runsPerPass: 1, timeToValidationMs: 0 },
      },
      defaults: [],
    };
    const state: ValidationLoad = {
      measured,
      demand: { atLock: 2, toArrive: 0 },
      ...passLockWait({ LOCK_TIMEOUT: "1200" }), // 20 min wait window (< 40m host-wide, > 2m fast/repo)
      driveDeadlineMs: 90 * MINUTE,
      admittedRuns: 0,
    };
    const heldAt20Min = validationHold(
      state,
      1,
      "pickup",
      3 * HOUR,
      "fast/repo",
    );
    expect(heldAt20Min).not.toBeNull();
    expect(heldAt20Min).not.toContain("wait window is shorter than one run");

    const heldAt1Min = validationHold(
      { ...state, ...passLockWait({ LOCK_TIMEOUT: "60" }) },
      1,
      "pickup",
      3 * HOUR,
      "fast/repo",
    );
    expect(heldAt1Min).toContain("wait window is shorter than one run");
  });
});

describe("per-repository time to validation", () => {
  test("repositories with at least three attributed passes use their own time to validation while smaller ones fall back", () => {
    const entries = [
      // Repo A: 3 pickups taking 5 minutes to reach validation.
      endedPass("fast-start/repo", "a0", 0, [5 * MINUTE], "pickup", 5 * MINUTE),
      endedPass(
        "fast-start/repo",
        "a1",
        3 * HOUR,
        [5 * MINUTE],
        "pickup",
        5 * MINUTE,
      ),
      endedPass(
        "fast-start/repo",
        "a2",
        6 * HOUR,
        [5 * MINUTE],
        "pickup",
        5 * MINUTE,
      ),
      // Repo B: 3 pickups taking 45 minutes to reach validation.
      endedPass(
        "slow-start/repo",
        "b0",
        0,
        [5 * MINUTE],
        "pickup",
        45 * MINUTE,
      ),
      endedPass(
        "slow-start/repo",
        "b1",
        3 * HOUR,
        [5 * MINUTE],
        "pickup",
        45 * MINUTE,
      ),
      endedPass(
        "slow-start/repo",
        "b2",
        6 * HOUR,
        [5 * MINUTE],
        "pickup",
        45 * MINUTE,
      ),
      // Repo C: only 2 pickups (below OWN_MEASURE = 3).
      endedPass("few/repo", "c0", 0, [5 * MINUTE], "pickup", 15 * MINUTE),
      endedPass(
        "few/repo",
        "c1",
        3 * HOUR,
        [5 * MINUTE],
        "pickup",
        15 * MINUTE,
      ),
    ];
    const samples = entries.flatMap((e) => e.samples);
    const passes = entries.map((e) => e.pass);
    const measured = measureValidation(samples, passes, 1);

    expect(
      measurementsFor(measured, "fast-start/repo").kinds.pickup
        .timeToValidationMs,
    ).toBe(5 * MINUTE);
    expect(
      measurementsFor(measured, "slow-start/repo").kinds.pickup
        .timeToValidationMs,
    ).toBe(45 * MINUTE);
    expect(
      measurementsFor(measured, "few/repo").kinds.pickup.timeToValidationMs,
    ).toBe(measured.kinds.pickup.timeToValidationMs);

    // Arrival estimates for in-flight passes use each pass's own repository's time.
    const nowMs = 10 * HOUR + 10 * MINUTE;
    const inFlight: ValidationPass[] = [
      {
        kind: "pickup",
        workspace: "flight-a",
        repo: "fast-start/repo",
        launchedAtMs: 10 * HOUR, // 10m elapsed > 5m -> already past arrival -> unestimated
      },
      {
        kind: "pickup",
        workspace: "flight-b",
        repo: "slow-start/repo",
        launchedAtMs: 10 * HOUR, // 10m elapsed, 35m left until 45m -> estimated at 35m
      },
    ];
    const demand = validationDemand(measured, [], inFlight, [], nowMs);
    expect(demand.arrivals).toEqual([{ atMs: 35 * MINUTE, runs: 1 }]);

    // Candidate deadline-capped wait window also uses each repository's own time.
    const state: ValidationLoad = {
      measured,
      demand: { atLock: 0, toArrive: 3 },
      ...passLockWait({ LOCK_TIMEOUT: "3600" }),
      driveDeadlineMs: 90 * MINUTE,
      admittedRuns: 0,
    };
    // 50-minute pickup deadline: fast-start/repo has 45m wait window (fits 15m wait),
    // while slow-start/repo has only 5m wait window (cannot fit 15m wait).
    expect(
      validationHold(state, 1, "pickup", 50 * MINUTE, "fast-start/repo"),
    ).toBeNull();
    expect(
      validationHold(state, 1, "pickup", 50 * MINUTE, "slow-start/repo"),
    ).toContain("5 min wait window");
  });
});
