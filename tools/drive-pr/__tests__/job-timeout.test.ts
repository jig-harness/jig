import { describe, expect, test } from "bun:test";
import { failed, ok } from "../../../plugin/shared/outcome.ts";
import type { CheckRunLite } from "../../../packages/harness/src/skills/drive-pr/lib/ci-hold.ts";
import { parseCheckRuns } from "../../../packages/harness/src/skills/drive-pr/lib/ci-hold.ts";
import {
  skipKeptTimeoutIds,
  timedOutJobs,
  timeLimitOf,
  timeoutWording,
  type TimedOutJob,
} from "../../../packages/harness/src/skills/drive-pr/lib/job-timeout.ts";
import type { WorkflowRun } from "../../../packages/harness/src/skills/drive-pr/lib/status/workflow-runs.ts";

const HEAD = "a".repeat(40);
const annotation = (message: string) => [
  { path: ".github", annotation_level: "failure", message },
];

describe("the runner's time-limit annotation", () => {
  test("reads a limit given in minutes", () => {
    expect(
      timeLimitOf(
        annotation(
          "The job running on runner GitHub Actions 12 has exceeded the maximum execution time of 360 minutes.",
        ),
      ),
    ).toBe(360 * 60_000);
  });

  test("reads a limit given as a duration", () => {
    expect(
      timeLimitOf(
        annotation("The job has exceeded the maximum execution time of 5m0s"),
      ),
    ).toBe(5 * 60_000);
    expect(
      timeLimitOf(
        annotation(
          "The job running on runner ci-7 has exceeded the maximum execution time of 1h0m0s.",
        ),
      ),
    ).toBe(60 * 60_000);
  });

  test("a concurrency group's cancellation is not a time limit", () => {
    expect(
      timeLimitOf(
        annotation(
          "Canceling since a higher priority waiting request for 'ci-refs/pull/5/merge' exists",
        ),
      ),
    ).toBeNull();
    expect(timeLimitOf(annotation("The operation was canceled."))).toBeNull();
  });

  test("an answer that is not a list of annotations names no limit", () => {
    expect(timeLimitOf({ message: "exceeded" })).toBeNull();
    expect(timeLimitOf([{ message: 7 }])).toBeNull();
    expect(
      timeLimitOf(
        annotation("The job has exceeded the maximum execution time of soon"),
      ),
    ).toBeNull();
  });
});

describe("the check runs' list", () => {
  test("keeps when a run completed and how many annotations it carries", () => {
    const [run] = parseCheckRuns({
      check_runs: [
        {
          id: 3,
          name: "tests",
          head_sha: HEAD,
          status: "completed",
          conclusion: "cancelled",
          started_at: "2026-09-10T10:00:00Z",
          completed_at: "2026-09-10T10:30:04Z",
          output: { annotations_count: 2 },
        },
      ],
    }) ?? [undefined];
    expect(run).toMatchObject({
      completedAt: "2026-09-10T10:30:04Z",
      annotationsCount: 2,
    });
  });

  test("an absent annotation count is unknown, not zero", () => {
    const [run] = parseCheckRuns({
      check_runs: [
        {
          id: 3,
          name: "tests",
          head_sha: HEAD,
          status: "completed",
          conclusion: "cancelled",
          started_at: "2026-09-10T10:00:00Z",
        },
      ],
    }) ?? [undefined];
    expect(run).toMatchObject({ completedAt: null, annotationsCount: null });
  });
});

const job = (over: Partial<CheckRunLite> = {}): CheckRunLite => ({
  id: 11,
  name: "tests",
  headSha: HEAD,
  status: "completed",
  conclusion: "cancelled",
  startedAt: "2026-09-10T10:00:00Z",
  completedAt: "2026-09-10T10:30:04Z",
  annotationsCount: 1,
  appId: 15368,
  suiteId: 40,
  ...over,
});

const RUNS: WorkflowRun[] = [
  {
    id: 400,
    workflowId: 7,
    status: "completed",
    conclusion: "cancelled",
    checkSuiteId: 40,
    createdAt: "2026-09-10T09:59:00Z",
    startedAt: "2026-09-10T09:59:00Z",
    attempt: 1,
  },
];

const TIMEOUT = annotation(
  "The job running on runner r1 has exceeded the maximum execution time of 30 minutes.",
);

describe("which cancelled jobs ran out of time", () => {
  test("a job stopped at its limit is timed out, with its limit, run time and run", async () => {
    const asked: number[] = [];
    const jobs = await timedOutJobs([job()], RUNS, async (id) => {
      asked.push(id);
      return ok(TIMEOUT);
    });
    expect(asked).toEqual([11]);
    expect(jobs).toEqual([
      {
        name: "tests",
        checkRunId: 11,
        limitMs: 30 * 60_000,
        ranMs: 30 * 60_000 + 4_000,
        run: {
          id: 400,
          createdAt: "2026-09-10T09:59:00Z",
          conclusion: "cancelled",
          jobNames: ["tests"],
        },
      },
    ]);
  });

  test("only a known-zero annotation count rules out a read", async () => {
    const asked: number[] = [];
    const read = async (id: number) => {
      asked.push(id);
      return ok(TIMEOUT);
    };
    const timedOut = await timedOutJobs(
      [job({ annotationsCount: 0 }), job({ id: 12, annotationsCount: null })],
      RUNS,
      read,
    );
    expect(timedOut.map((job) => job.checkRunId)).toEqual([12]);
    expect(asked).toEqual([12]);
  });

  test("annotations that cannot be read leave the job a cancellation", async () => {
    expect(
      await timedOutJobs([job()], RUNS, async () =>
        failed("server-fault", "HTTP 502"),
      ),
    ).toEqual([]);
  });

  test("a job cancelled by its concurrency group is not timed out", async () => {
    expect(
      await timedOutJobs(
        [job({ completedAt: "2026-09-10T10:02:00Z" })],
        RUNS,
        async () =>
          ok(
            annotation(
              "Canceling since a higher priority waiting request for 'ci-5' exists",
            ),
          ),
      ),
    ).toEqual([]);
  });

  test("a job whose workflow has a run still going is not asked about", async () => {
    const asked: number[] = [];
    const rerun: WorkflowRun = {
      ...(RUNS[0] as WorkflowRun),
      id: 401,
      checkSuiteId: 41,
      status: "queued",
      conclusion: null,
    };
    expect(
      await timedOutJobs([job()], [...RUNS, rerun], async (id) => {
        asked.push(id);
        return ok(TIMEOUT);
      }),
    ).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("only a completed cancelled job is asked about", async () => {
    const asked: number[] = [];
    await timedOutJobs(
      [job({ conclusion: "failure" }), job({ status: "in_progress" })],
      RUNS,
      async (id) => {
        asked.push(id);
        return ok(TIMEOUT);
      },
    );
    expect(asked).toEqual([]);
  });

  test("skipKeptTimeoutIds holds timed-out and unreadable jobs out of skip replacement while retiring ordinary cancellations", async () => {
    const successor: WorkflowRun = {
      ...(RUNS[0] as WorkflowRun),
      id: 401,
      checkSuiteId: 41,
      conclusion: "success",
      startedAt: "2026-09-10T10:35:00Z",
    };
    const jobs = [
      job({ id: 11, name: "tests", suiteId: 40, annotationsCount: 1 }),
      job({
        id: 21,
        name: "lint",
        conclusion: "success",
        suiteId: 41,
        annotationsCount: 0,
      }),
      job({
        id: 22,
        name: "tests",
        conclusion: "skipped",
        suiteId: 41,
        annotationsCount: 0,
      }),
    ];
    expect(
      await skipKeptTimeoutIds(jobs, [...RUNS, successor], {
        read: async () => ok(TIMEOUT),
      }),
    ).toEqual(new Set([11]));
    expect(
      await skipKeptTimeoutIds(jobs, [...RUNS, successor], {
        read: async () => failed("server-fault", "HTTP 502"),
      }),
    ).toEqual(new Set([11]));
    expect(
      await skipKeptTimeoutIds(jobs, [...RUNS, successor], {
        read: async () => ok(annotation("The operation was canceled.")),
      }),
    ).toEqual(new Set());
    const asked: number[] = [];
    expect(
      await skipKeptTimeoutIds(
        [
          job({ id: 11, name: "tests", suiteId: 40, annotationsCount: 0 }),
          ...jobs.slice(1),
        ],
        [...RUNS, successor],
        {
          read: async (id) => {
            asked.push(id);
            return ok(TIMEOUT);
          },
        },
      ),
    ).toEqual(new Set());
    expect(asked).toEqual([]);
  });
});

describe("the escalation's words", () => {
  const timedOut: TimedOutJob = {
    name: "test",
    checkRunId: 1,
    limitMs: 30 * 60_000,
    ranMs: 30 * 60_000 + 4_000,
    run: null,
  };

  test("name the job, its run time and its limit", () => {
    expect(timeoutWording(timedOut)).toBe(
      "job `test` ran 30m 4s and stopped at its 30-minute limit (timeout-minutes)",
    );
  });

  test("an unknown run time is left out", () => {
    expect(timeoutWording({ ...timedOut, ranMs: null })).toBe(
      "job `test` stopped at its 30-minute limit (timeout-minutes)",
    );
  });

  test("a limit of hours and seconds is written as a duration", () => {
    expect(
      timeoutWording({ ...timedOut, limitMs: 90_500, ranMs: 3_723_000 }),
    ).toBe(
      "job `test` ran 1h 2m 3s and stopped at its 1m 30s limit (timeout-minutes)",
    );
  });
});
