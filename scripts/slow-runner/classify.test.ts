// Scope: which red test jobs count as a slow hosted runner. The three-shard
// cases are the red shards of 2026-12-24, with the failed tests' files as
// their failure records gave them and the durations of the job listing.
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
  failedSteps: 1,
  ...over,
});

const aggregators = [
  red("gates", 4, { id: 90 }),
  red("selection audit", 30, { id: 91 }),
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
  times: Record<string, number> = { [TESTS_7]: 250, [DRIVE_2]: 240 },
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
  "tools/design/hub-read-model-benchmark.test.ts",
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
      medianSeconds: 250,
      ratio: 2.16,
      timeouts: 9,
      files: 6,
    },
  ]);
});

test("a slow shard beside another red job is classified, and the run is not re-run", () => {
  const verdict = classify(
    [
      red(TESTS_7, 714),
      red("packages (linux, program)", 700, { id: 2 }),
      ...aggregators,
    ],
    [timeouts(TESTS_7, F523B)],
  );
  expect(verdict.jobs.map((job) => job.slowRunner)).toEqual([true, false]);
  expect(verdict.rerun).toBe(false);
});

test("timeouts in two files never classify, however many tests and however slow", () => {
  const passModel =
    "tools/drive-pr/__tests__/drive-pr-drive-pass-model.test.ts";
  const verdict = classify(
    [red(DRIVE_2, 558)],
    [
      timeouts(DRIVE_2, [
        ...Array.from({ length: 5 }, () => passModel),
        "tools/drive-pr/__tests__/growth-budget-e2e.test.ts",
      ]),
    ],
  );
  expect(verdict.rerun).toBe(false);
  expect(verdict.jobs[0]).toMatchObject({
    slowRunner: false,
    reason: "timeouts in 2 file(s), fewer than 3",
  });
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
rejects("just under the ratio", [red(TESTS_7, 449)], [evidence]);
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
  "two failed steps",
  [red(TESTS_7, 540, { failedSteps: 2 })],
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
  expect(classify([red(TESTS_7, 450)], [evidence]).rerun).toBe(true);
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

test.each<[string, number | undefined, boolean]>([
  ["test timed out", 0.1, true],
  ["The request deadline has passed", 8.7, true],
  ["exit 2\nstderr: deadline-passed: The request deadline has passed", 9, true],
  // A longer test whose own wait or child gave up first.
  ["never saw: the event started", 67.3, true],
  ["expected exit 3, got -1", 30, true],
  ["never saw: the event started", 29.9, false],
  ["never saw: the event started", undefined, false],
  ['expected "deadline-passed", received "ok"', 1, false],
  ["", 1, false],
])("%j after %p s is a timeout: %p", (message, seconds, expected) => {
  expect(timedOut(message, seconds)).toBe(expected);
});
