import { expect, test } from "bun:test";
import {
  NIGHTLY_TRIGGERS,
  nightlyEnvAllowed,
  nightlyMatrixPlatforms,
  PR_TRIGGERS,
  runnerAllowed,
  suiteRunner,
} from "./gates-workflow-contract.ts";

const RESULTS = `\${{ runner.temp }}/nightly-results`;

test("a suite's job and step may set only the nightly's baseline variables, naming the checked baseline", () => {
  expect(nightlyEnvAllowed(undefined, "job", true)).toBe(true);
  expect(
    nightlyEnvAllowed({ JIG_NIGHTLY_JOB: "website (macos)" }, "job", true),
  ).toBe(true);
  expect(
    nightlyEnvAllowed(
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
      true,
    ),
  ).toBe(true);
  for (const [env, scope] of [
    [{ JIG_NIGHTLY_JOB: "x", CI: "false" }, "job"],
    [{ JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml" }, "job"],
    [{ JIG_NIGHTLY_BASELINE: "everything-known.yaml" }, "step"],
    [{ JIG_NIGHTLY_RESULTS: RESULTS, BUN_OPTIONS: "--bail" }, "step"],
    [{ JIG_NIGHTLY_RESULTS: 1 }, "step"],
    ["JIG_NIGHTLY_JOB=x", "job"],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, true)).toBe(false);
});

test("a contract that is not the nightly's takes no nightly variable", () => {
  expect(nightlyEnvAllowed(undefined, "step", false)).toBe(true);
  for (const [env, scope] of [
    [{ JIG_NIGHTLY_JOB: "x" }, "job"],
    [
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
    ],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, false)).toBe(false);
});

test("the POSIX-only procedures suite must run on Linux per change and on macOS nightly", () => {
  for (const [workflow, gateJob, on, runner, other] of [
    ["gates.yml", "gate-set", PR_TRIGGERS, "ubuntu-latest", "macos-latest"],
    [
      "nightly.yml",
      "platform-gates",
      NIGHTLY_TRIGGERS,
      "macos-latest",
      "ubuntu-latest",
    ],
  ] as const) {
    const [job, contract] = suiteRunner(
      workflow,
      gateJob,
      "tools/procedures/**",
      on,
    );
    expect(job).toBe("procedures-suite");
    expect(runnerAllowed({ "runs-on": runner }, contract)).toBe(true);
    expect(runnerAllowed({ "runs-on": other }, contract)).toBe(false);
    expect(runnerAllowed({}, contract)).toBe(false);
  }
  // A suite that runs on any platform names no runner.
  const [, drive] = suiteRunner(
    "nightly.yml",
    "platform-gates",
    "plugin/skills/drive-pr/**",
    NIGHTLY_TRIGGERS,
  );
  expect(runnerAllowed({ "runs-on": "windows-latest" }, drive)).toBe(true);
});

test("a nightly matrix job names each platform with its matching runner and no other key", () => {
  const job = (include: unknown) => ({ strategy: { matrix: { include } } });
  expect(
    nightlyMatrixPlatforms(
      job([
        { os: "windows", runner: "windows-latest" },
        { os: "macos", runner: "macos-latest" },
      ]),
    ),
  ).toEqual(["macos", "windows"]);
  expect(
    nightlyMatrixPlatforms(job([{ os: "macos", runner: "macos-latest" }])),
  ).toEqual(["macos"]);
  for (const include of [
    undefined,
    "macos",
    [null],
    [{ os: "macos" }],
    [{ os: "macos", runner: "windows-latest" }],
    [{ os: "macos", runner: "macos-latest", extra: true }],
    [{ os: 1, runner: "1-latest" }],
    [{ os: "macos", runner: "macos-latest" }, null],
    [
      { os: "macos", runner: "macos-latest" },
      { os: "windows", runner: "windows-latest" },
      { os: "macos" },
    ],
  ])
    expect(nightlyMatrixPlatforms(job(include))).toEqual([]);
});
