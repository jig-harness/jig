// Scope: which red test jobs count as a slow hosted runner. The three-shard
// cases are the red shards of 2026-12-24: the failed tests' files are those of
// their failure records, and the lengths and medians, in seconds, those that a
// dry run read from GitHub's job listings that day.
import { expect, test } from "bun:test";
import {
  type SelectionAuditRecord,
  timedOut,
} from "../selection-audit/failure-record.ts";
import {
  classifyRun,
  type JobTimes,
  medianSeconds,
  type RunJob,
} from "./classify.ts";

const TESTS_7 = "gates (linux, tests 7/8)";
const DRIVE_2 = "drive-pr suite (linux, 2/4)";

const red = (name: string, seconds: number, over: Partial<RunJob> = {}) => ({
  id: 1,
  name,
  completed: true,
  conclusion: "failure",
  seconds,
  badSteps: [
    name.startsWith("drive-pr")
      ? "Run this shard of the drive-pr suite"
      : "Run gate set",
  ],
  ...over,
});

const aggregators = [
  red("gates", 4, { id: 90 }),
  red("selection audit", 30, { id: 91 }),
  // On main this one is still running when the note reads the jobs.
  red("refresh test timings", 30, {
    id: 92,
    completed: false,
    conclusion: undefined,
  }),
];

/** A record of one timed-out test per named file. */
const timeouts = (job: string, files: string[]): SelectionAuditRecord => ({
  kind: "test-failures",
  job,
  tests: files.map((file, i) => ({
    file,
    name: `test ${i}`,
    job,
    timedOut: true as const,
  })),
});

const medians =
  (times: Record<string, number>): JobTimes =>
  (name) =>
    times[name];

const classify = (
  jobs: RunJob[],
  records: SelectionAuditRecord[],
  times: Record<string, number> = { [TESTS_7]: 235.5, [DRIVE_2]: 240 },
) => classifyRun({ jobs, records, median: medians(times) });

const E5BF = [
  "tools/packages/dispatcher-restore-greet.test.ts",
  "tools/packages/harness/orders-that-fit.test.ts",
  "tools/packages/hub-install-owner-chores.test.ts",
  "tools/packages/hub-linear-claim-races.test.ts",
  "tools/packages/hub-merge-branch.test.ts",
  "tools/packages/hub-merge-branch.test.ts",
  "tools/packages/hub-priorities.test.ts",
  "tools/packages/hub-priorities.test.ts",
  "tools/packages/hub-priorities.test.ts",
];
const F523B = [
  ...Array.from(
    { length: 4 },
    () => "tools/design/hub-read-model-benchmark.test.ts",
  ),
  "tools/formal/check-hub-replay.test.ts",
  "tools/packages/dispatcher-pickup-effort.test.ts",
  "tools/packages/harness/resolve-conflicts/rates-cli.test.ts",
  "tools/packages/hub-linear-polling.test.ts",
  "tools/packages/hub-web-push-batch.test.ts",
];

test("a slow shard as the run's only red test job is re-run, and the note's figures are its own", () => {
  const verdict = classify(
    [red(TESTS_7, 540), ...aggregators],
    [timeouts(TESTS_7, E5BF)],
  );
  expect(verdict.rerun).toBe(true);
  expect(verdict.jobs).toEqual([
    {
      id: 1,
      name: TESTS_7,
      slowRunner: true,
      seconds: 540,
      medianSeconds: 235.5,
      ratio: 2.29,
      timeouts: 9,
      files: 6,
    },
  ]);
});

test("a slow shard beside another red job is classified, and the run is not re-run", () => {
  const verdict = classify(
    [
      red(TESTS_7, 712),
      red("packages (linux, program)", 700, { id: 2 }),
      ...aggregators,
    ],
    [timeouts(TESTS_7, F523B)],
  );
  expect(verdict.jobs).toMatchObject([
    { slowRunner: true, ratio: 3.02, timeouts: 9, files: 6 },
    { slowRunner: false },
  ]);
  expect(verdict.rerun).toBe(false);
});

const D46DE = [
  ...Array.from(
    { length: 5 },
    () => "tools/drive-pr/__tests__/drive-pr-drive-pass-model.test.ts",
  ),
  "tools/drive-pr/__tests__/growth-budget-e2e.test.ts",
];

test("a slow shard with its timeouts in two files is classified", () => {
  const verdict = classify([red(DRIVE_2, 558)], [timeouts(DRIVE_2, D46DE)]);
  expect(verdict.rerun).toBe(true);
  expect(verdict.jobs[0]).toMatchObject({
    slowRunner: true,
    timeouts: 6,
    files: 2,
  });
});

test.each<[string, number[], boolean]>([
  ["three files with one timeout each", [1, 1, 1], true],
  ["two files with five between them", [4, 1], true],
  ["two files with four between them", [3, 1], false],
  ["one file, however many", [12], false],
])("%s", (_, perFile, expected) => {
  const files = perFile.flatMap((count, i) =>
    Array.from({ length: count }, () => `${i}.test.ts`),
  );
  const verdict = classify([red(TESTS_7, 540)], [timeouts(TESTS_7, files)]);
  expect(verdict.rerun).toBe(expected);
  expect(verdict.jobs[0]?.slowRunner).toBe(expected);
});

const rejects = (
  why: string,
  jobs: RunJob[],
  records: SelectionAuditRecord[],
  times?: Record<string, number>,
) =>
  test(`not a slow runner: ${why}`, () => {
    const verdict = classify(jobs, records, times);
    expect(verdict.rerun).toBe(false);
    expect(verdict.jobs.some((job) => job.slowRunner)).toBe(false);
  });

const slow = red(TESTS_7, 540);
const evidence = timeouts(TESTS_7, E5BF);
const oneTest: SelectionAuditRecord = {
  kind: "test-failures",
  job: TESTS_7,
  tests: [{ file: "a.test.ts", name: "wrong value", job: TESTS_7 }],
};

rejects("a one-test flake", [slow], [timeouts(TESTS_7, ["a.test.ts"])]);
rejects(
  "one failure that is not a timeout",
  [slow],
  [
    {
      ...evidence,
      tests: [...(evidence.tests ?? []), ...(oneTest.tests ?? [])],
    },
  ],
);
rejects(
  "another record of the job with such a failure",
  [slow],
  [evidence, oneTest],
);
rejects(
  "a failure the record could not name",
  [slow],
  [{ ...evidence, gaps: ["bun reported 1 error(s) outside any test"] }],
);
rejects("a shard at its normal speed", [red(TESTS_7, 260)], [evidence]);
rejects("just under the ratio", [red(TESTS_7, 423)], [evidence]);
rejects("no median for the job", [slow], [evidence], {});
rejects("a median of zero", [slow], [evidence], { [TESTS_7]: 0 });
rejects("a median that is not a number", [slow], [evidence], {
  [TESTS_7]: Number.NaN,
});
rejects(
  "no length for the job",
  [red(TESTS_7, 540, { seconds: undefined })],
  [evidence],
);
rejects("no failure record", [slow], []);
rejects("a record of another job alone", [slow], [timeouts(DRIVE_2, E5BF)]);
rejects(
  "a second step that failed",
  [red(TESTS_7, 540, { badSteps: ["Run gate set", "Upload records"] })],
  [evidence],
);
rejects(
  "a failed step other than its tests, beside a record of timeouts",
  [red(TESTS_7, 540, { badSteps: ["Install strace"] })],
  [evidence],
);
rejects(
  "a job whose steps are not listed",
  [red(TESTS_7, 540, { badSteps: undefined })],
  [evidence],
);
rejects(
  "a job stopped at its own limit",
  [red(TESTS_7, 540, { conclusion: "timed_out" })],
  [evidence],
);
rejects(
  "a job whose other failures leave no test record",
  [red("gates (linux, checks)", 540)],
  [timeouts("gates (linux, checks)", E5BF)],
  { "gates (linux, checks)": 100 },
);

test("the ratio itself classifies", () => {
  expect(classify([red(TESTS_7, 424)], [evidence]).rerun).toBe(true);
});

test("a job still going, or a run with no red test job, is never re-run", () => {
  const going = red("recovery gate (linux)", 0, {
    id: 3,
    completed: false,
    conclusion: undefined,
  });
  const verdict = classify([slow, going], [evidence]);
  expect(verdict.jobs[0]?.slowRunner).toBe(true);
  expect(verdict.rerun).toBe(false);
  expect(classify(aggregators, []).rerun).toBe(false);
  const green = red(TESTS_7, 540, { conclusion: "success" });
  expect(classify([green, ...aggregators], [evidence])).toEqual({
    rerun: false,
    jobs: [],
  });
});

test("the median needs enough samples and ignores the order they come in", () => {
  expect(medianSeconds([5, 1, 3, 2, 4])).toBe(3);
  expect(medianSeconds([6, 5, 1, 3, 2, 4])).toBe(3.5);
  expect(medianSeconds([1, 2, 3, 4])).toBeUndefined();
  expect(medianSeconds([])).toBeUndefined();
});

test("one test recorded twice counts once", () => {
  const verdict = classify([slow], [evidence, evidence]);
  expect(verdict.jobs[0]?.timeouts).toBe(9);
});

test.each<[string, boolean]>([
  ["test timed out", true],
  ["The request deadline has passed", true],
  ["exit 2\nstderr: deadline-passed: The request deadline has passed", true],
  ["never saw: the event started", true],
  // However long the test ran, a wrong value is no timeout.
  ["expect(received).toBe(expected)", false],
  ["expected exit 3, got -1", false],
  ["it was never saw: anything", false],
  ['expected "deadline-passed", received "ok"', false],
  ["", false],
])("%j says a time limit was reached: %p", (message, expected) => {
  expect(timedOut(message)).toBe(expected);
});
