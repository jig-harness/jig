import { expect, test } from "bun:test";
import {
  nightlyEnvAllowed,
  nightlyMatrixPlatforms,
  TIMINGS_STEP_ENV,
} from "./gates-workflow-contract.ts";

const RESULTS = `\${{ runner.temp }}/nightly-results`;
const AUDIT_RESULTS = `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('{0}/selection-audit-results', runner.temp) || '' }}`;
const DRIVE_PR_PRODUCER = `drive-pr suite (linux, \${{ matrix.shard }}/4)`;
const GATE_SET_PRODUCER = `gates (linux, \${{ matrix.part }}\${{ matrix.shard && format(' {0}', matrix.shard) || '' }})`;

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

test("a timing step sets exactly its job's pair of variables and nothing else", () => {
  const expected = TIMINGS_STEP_ENV["gates.yml"]?.["drive-pr-suite"];
  if (expected === undefined) throw new Error("no drive-pr timing contract");
  expect(nightlyEnvAllowed({ ...expected }, "step", false, expected)).toBe(
    true,
  );
  // A step under a timing contract may not omit the pair entirely: no env and
  // an env without a timing variable are both rejected.
  expect(nightlyEnvAllowed(undefined, "step", false, expected)).toBe(false);
  expect(nightlyEnvAllowed({}, "step", false, expected)).toBe(false);
  expect(nightlyEnvAllowed(undefined, "job", false, expected)).toBe(true);
  expect(
    nightlyEnvAllowed(
      { ...expected, JIG_NIGHTLY_RESULTS: RESULTS },
      "step",
      false,
      expected,
    ),
  ).toBe(false);
  // An absent, half or unexpected timing variable is not the contracted step.
  for (const env of [
    { JIG_TEST_TIMINGS: expected.JIG_TEST_TIMINGS },
    { JIG_TEST_TIMINGS_OUT: expected.JIG_TEST_TIMINGS_OUT },
    { ...expected, JIG_TEST_TIMINGS_EXTRA: "x" },
    { ...expected, JIG_TEST_UPDATE_TIMINGS: "1" },
    {
      JIG_TEST_TIMINGS_OUT: expected.JIG_TEST_TIMINGS_OUT,
      JIG_TEST_TIMINGS: "/tmp/other.json",
    },
  ] as const)
    expect(nightlyEnvAllowed(env, "step", false, expected)).toBe(false);
  // The filename, leg condition and index belong to one job: another job's
  // expression, or a mix of two, is not that job's step.
  const other = TIMINGS_STEP_ENV["gates.yml"]?.["gate-set"];
  if (other === undefined) throw new Error("no gate-set timing contract");
  for (const env of [
    other,
    {
      JIG_TEST_TIMINGS: expected.JIG_TEST_TIMINGS,
      JIG_TEST_TIMINGS_OUT: other.JIG_TEST_TIMINGS_OUT,
    },
    {
      JIG_TEST_TIMINGS_OUT: expected.JIG_TEST_TIMINGS_OUT?.replace(
        "drive-pr-",
        "gate-set-",
      ) as string,
      JIG_TEST_TIMINGS: expected.JIG_TEST_TIMINGS,
    },
  ] as Record<string, string>[])
    expect(nightlyEnvAllowed(env, "step", false, expected)).toBe(false);
  // Without a contracted pair, either variable is refused at every job scope.
  for (const env of [
    { JIG_TEST_TIMINGS: expected.JIG_TEST_TIMINGS },
    { JIG_TEST_TIMINGS_OUT: expected.JIG_TEST_TIMINGS_OUT },
  ]) {
    expect(nightlyEnvAllowed(env, "step", false)).toBe(false);
    expect(nightlyEnvAllowed(env, "step", true)).toBe(false);
    expect(nightlyEnvAllowed(env, "job", false)).toBe(false);
    expect(nightlyEnvAllowed(env, "job", true)).toBe(false);
  }
});

test("a non-nightly step may set only the main-push audit results variable, exactly", () => {
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS },
      "step",
      false,
    ),
  ).toBe(true);
  for (const [env, scope] of [
    [{ JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS }, "job"],
    [{ JIG_SELECTION_AUDIT_RESULTS: "results" }, "step"],
    [{ JIG_SELECTION_AUDIT_RESULTS: RESULTS }, "step"],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS:
          "github.event_name == 'push' && github.ref == 'refs/heads/main'",
      },
      "step",
    ],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS: `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('{0}/selection-audit-results', runner.temp) }}`,
      },
      "step",
    ],
    [{ JIG_NIGHTLY_RESULTS: RESULTS }, "step"],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
    ],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, false)).toBe(false);
});

test("a non-nightly step may attribute audit records only to its own job leg name", () => {
  expect(
    nightlyEnvAllowed(
      {
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
        JIG_SELECTION_AUDIT_PRODUCER: DRIVE_PR_PRODUCER,
      },
      "step",
      false,
    ),
  ).toBe(true);
  for (const producer of [
    GATE_SET_PRODUCER,
    "dashboard browser suite (linux)",
    "formal proofs (linux)",
    "packages (linux)",
  ] as const)
    expect(
      nightlyEnvAllowed(
        { JIG_SELECTION_AUDIT_PRODUCER: producer },
        "step",
        false,
      ),
    ).toBe(true);
  for (const value of [
    "gate-set",
    "gates (linux, checks)",
    "gates (linux, tests, 1)",
    "drive-pr suite (linux, 1/4)",
    `drive-pr suite (linux, \${{ matrix.shard }}/3)`,
    "",
    1,
  ] as const)
    expect(
      nightlyEnvAllowed({ JIG_SELECTION_AUDIT_PRODUCER: value }, "step", false),
    ).toBe(false);
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_PRODUCER: DRIVE_PR_PRODUCER },
      "job",
      false,
    ),
  ).toBe(false);
});

test("a nightly step does not accept the main-push audit results expression", () => {
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS },
      "step",
      true,
    ),
  ).toBe(false);
  expect(
    nightlyEnvAllowed(
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
      },
      "step",
      true,
    ),
  ).toBe(false);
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
