import { expect, test } from "bun:test";
import {
  classifyRun,
  type ForgeRead,
  readDeployRun,
  type RunFacts,
  STUCK_AFTER_MS,
} from "../../../../packages/harness/src/skills/followup/lib/deploy.ts";
import { failed, ok } from "../../../../plugin/shared/outcome.ts";
import { isoFromMs, parseMs } from "../../../../plugin/shared/time.ts";

const NOW = parseMs("2026-11-19T12:00:00.000Z");

function baseRun(id: number, over: Partial<RunFacts> = {}): RunFacts {
  return {
    id,
    url: `https://github.com/o/r/actions/runs/${id}`,
    status: "completed",
    conclusion: "cancelled",
    createdAt: isoFromMs(NOW - (100 - id) * 60_000),
    startedAt: "",
    workflowId: 9,
    branch: "main",
    ...over,
  };
}

function run(id: number, over: Partial<RunFacts> = {}): RunFacts {
  const made = baseRun(id, over);
  return { ...made, startedAt: over.startedAt ?? made.createdAt };
}

const waiting = (ageMs: number) =>
  run(100, {
    status: "pending",
    conclusion: null,
    createdAt: isoFromMs(NOW - ageMs),
  });

// The holder started first; the cancelled runs since waited on it.
const holder = () =>
  run(96, {
    status: "in_progress",
    conclusion: null,
    createdAt: isoFromMs(NOW - 3 * STUCK_AFTER_MS),
  });
const cancelledBefore = [run(97), run(98), run(99)];
const queue = [holder(), ...cancelledBefore];

test("a run with no jobs, a running holder and only cancelled runs since, past the bound, is stuck", () => {
  const read = classifyRun(waiting(STUCK_AFTER_MS + 60_000), 0, queue, NOW);
  expect(read.state).toBe("stuck");
  expect(read.holder?.id).toBe(96);
  expect(read.before).toEqual(["cancelled", "cancelled", "cancelled"]);
  expect(read.reason).toContain("concurrency group is held");
});

test("the age is the blockage's, so a young pending run replacing old ones is still stuck", () => {
  const old = run(97, { createdAt: isoFromMs(NOW - 3 * STUCK_AFTER_MS) });
  const read = classifyRun(waiting(60_000), 0, [holder(), old], NOW);
  expect(read.state).toBe("stuck");
});

test("a blockage younger than the bound is still moving", () => {
  const young = [holder(), run(99, { createdAt: isoFromMs(NOW - 60_000) })];
  const read = classifyRun(waiting(30_000), 0, young, NOW);
  expect(read.state).toBe("moving");
  expect(read.reason).toContain("under the 30m bound");
});

test("a run that has jobs is moving, however old", () => {
  expect(classifyRun(waiting(5 * STUCK_AFTER_MS), 2, queue, NOW).state).toBe(
    "moving",
  );
});

test("a run with no running holder among the runs read is moving", () => {
  expect(
    classifyRun(waiting(5 * STUCK_AFTER_MS), 0, cancelledBefore, NOW).state,
  ).toBe("moving");
  expect(classifyRun(waiting(5 * STUCK_AFTER_MS), 0, [], NOW).state).toBe(
    "moving",
  );
});

test("a run that finished otherwise since the holder started keeps it moving, one from before the holder does not", () => {
  const since = [holder(), run(97), run(98, { conclusion: "success" })];
  expect(classifyRun(waiting(5 * STUCK_AFTER_MS), 0, since, NOW).state).toBe(
    "moving",
  );
  const earlier = [run(90, { conclusion: "success" }), ...queue];
  const read = classifyRun(waiting(5 * STUCK_AFTER_MS), 0, earlier, NOW);
  expect(read.state).toBe("stuck");
  expect(read.before).toEqual(["cancelled", "cancelled", "cancelled"]);
});

test("a completed run is finished with its conclusion", () => {
  const read = classifyRun(run(100, { conclusion: "success" }), 3, queue, NOW);
  expect(read.state).toBe("finished");
  expect(read.reason).toBe("the run completed: success");
});

test("the bound is the caller's", () => {
  expect(
    classifyRun(waiting(10 * 60_000), 0, queue, NOW, 5 * 60_000).state,
  ).toBe("stuck");
});

/** A forge that answers each path from `answers`, recording what it was asked. */
function forge(answers: Record<string, unknown>, asked: string[]): ForgeRead {
  return async (path) => {
    asked.push(path);
    return path in answers
      ? ok(answers[path])
      : failed("unreadable", `no answer for ${path}`);
  };
}

const rest = (r: RunFacts) => ({
  id: r.id,
  html_url: r.url,
  status: r.status,
  conclusion: r.conclusion,
  created_at: r.createdAt,
  run_started_at: r.startedAt,
  workflow_id: r.workflowId,
  head_branch: r.branch,
});

const groupListing = () => ({
  total_count: 1,
  concurrency_groups: [
    {
      group_name: "deploy-prod",
    },
  ],
});

const groupWith = (target: RunFacts, held: RunFacts) => ({
  group_name: "deploy-prod",
  group_members: [
    { run_id: held.id, status: held.status },
    { run_id: target.id, status: target.status },
  ],
});

test("readDeployRun reads the run, its job count and its workflow's runs", async () => {
  const stuck = waiting(STUCK_AFTER_MS * 2);
  const asked: string[] = [];
  const base = "repos/{owner}/{repo}/actions";
  const read = await readDeployRun(
    100,
    forge(
      {
        [`${base}/runs/100`]: rest(stuck),
        [`${base}/runs/100/jobs?per_page=1`]: { total_count: 0, jobs: [] },
        [`${base}/workflows/9/runs?per_page=20`]: {
          workflow_runs: [stuck, ...queue].map(rest),
        },
        [`${base}/runs/100/concurrency_groups?per_page=100`]: groupListing(),
        [`${base}/concurrency_groups/deploy-prod?ahead_of_run=100`]: groupWith(
          stuck,
          holder(),
        ),
      },
      asked,
    ),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("stuck");
  expect(asked).toHaveLength(5);
});

test("readDeployRun leaves a heuristic holder moving unless GitHub places both runs in one group", async () => {
  const stuck = waiting(STUCK_AFTER_MS * 2);
  const base = "repos/{owner}/{repo}/actions";
  const read = await readDeployRun(
    100,
    forge(
      {
        [`${base}/runs/100`]: rest(stuck),
        [`${base}/runs/100/jobs?per_page=1`]: { total_count: 0, jobs: [] },
        [`${base}/workflows/9/runs?per_page=20`]: {
          workflow_runs: [stuck, ...queue].map(rest),
        },
        [`${base}/runs/100/concurrency_groups?per_page=100`]: {
          total_count: 0,
          concurrency_groups: [],
        },
      },
      [],
    ),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("moving");
  expect(read.ok && read.value.reason).toContain("does not show");
});

test("readDeployRun skips inactive or job-level groups before finding the workflow holder", async () => {
  const stuck = waiting(STUCK_AFTER_MS * 2);
  const base = "repos/{owner}/{repo}/actions";
  const read: ForgeRead = async (path) => {
    if (path.endsWith("concurrency_groups/idle?ahead_of_run=100"))
      return failed("not-in-group", "HTTP 404");
    return forge(
      {
        [`${base}/runs/100`]: rest(stuck),
        [`${base}/runs/100/jobs?per_page=1`]: { total_count: 0, jobs: [] },
        [`${base}/workflows/9/runs?per_page=20`]: {
          workflow_runs: [stuck, ...queue].map(rest),
        },
        [`${base}/runs/100/concurrency_groups?per_page=100`]: {
          total_count: 2,
          concurrency_groups: [
            { group_name: "idle" },
            { group_name: "deploy-prod" },
          ],
        },
        [`${base}/concurrency_groups/deploy-prod?ahead_of_run=100`]: groupWith(
          stuck,
          holder(),
        ),
      },
      [],
    )(path);
  };
  const result = await readDeployRun(100, read, NOW);
  expect(result.ok && result.value.state).toBe("stuck");
});

test("readDeployRun refuses an incomplete or malformed concurrency-group answer", async () => {
  const stuck = waiting(STUCK_AFTER_MS * 2);
  const base = "repos/{owner}/{repo}/actions";
  const baseAnswers = {
    [`${base}/runs/100`]: rest(stuck),
    [`${base}/runs/100/jobs?per_page=1`]: { total_count: 0, jobs: [] },
    [`${base}/workflows/9/runs?per_page=20`]: {
      workflow_runs: [stuck, ...queue].map(rest),
    },
  };
  const incomplete = await readDeployRun(
    100,
    forge(
      {
        ...baseAnswers,
        [`${base}/runs/100/concurrency_groups?per_page=100`]: {
          total_count: 101,
          concurrency_groups: [{ group_name: "deploy-prod" }],
        },
      },
      [],
    ),
    NOW,
  );
  expect(!incomplete.ok && incomplete.failure.code).toBe("unreadable");

  const malformed = await readDeployRun(
    100,
    forge(
      {
        ...baseAnswers,
        [`${base}/runs/100/concurrency_groups?per_page=100`]: groupListing(),
        [`${base}/concurrency_groups/deploy-prod?ahead_of_run=100`]: {
          group_members: [{}],
        },
      },
      [],
    ),
    NOW,
  );
  expect(!malformed.ok && malformed.failure.code).toBe("unreadable");
});

test("readDeployRun passes a forge failure on and refuses an answer that is not a run", async () => {
  const none = await readDeployRun(5, forge({}, []), NOW);
  expect(!none.ok && none.failure.code).toBe("unreadable");
  const odd = await readDeployRun(
    5,
    forge({ "repos/{owner}/{repo}/actions/runs/5": { id: "x" } }, []),
    NOW,
  );
  expect(!odd.ok && odd.failure.reason).toContain("is not a run");
});

test("readDeployRun refuses a queue holding a run whose start time is unreadable", async () => {
  const base = "repos/{owner}/{repo}/actions";
  const read = await readDeployRun(
    100,
    forge(
      {
        [`${base}/runs/100`]: rest(waiting(STUCK_AFTER_MS * 2)),
        [`${base}/runs/100/jobs?per_page=1`]: { total_count: 0 },
        [`${base}/workflows/9/runs?per_page=20`]: {
          workflow_runs: [
            ...cancelledBefore.map(rest),
            { ...rest(run(50, { conclusion: "success" })), run_started_at: "" },
          ],
        },
      },
      [],
    ),
    NOW,
  );
  expect(!read.ok && read.failure.code).toBe("unreadable");
});

test("readDeployRun refuses to judge a queue from a run list it could not read whole", async () => {
  const base = "repos/{owner}/{repo}/actions";
  const read = await readDeployRun(
    100,
    forge(
      {
        [`${base}/runs/100`]: rest(waiting(STUCK_AFTER_MS * 2)),
        [`${base}/runs/100/jobs?per_page=1`]: { total_count: 0 },
        [`${base}/workflows/9/runs?per_page=20`]: {
          workflow_runs: [...cancelledBefore.map(rest), { id: 1 }],
        },
      },
      [],
    ),
    NOW,
  );
  expect(!read.ok && read.failure.reason).toContain("cannot be judged");
});

test("a queued run does not hold the queue", () => {
  const age = waiting(STUCK_AFTER_MS + 60_000);
  const queued = [
    run(96, { status: "queued", conclusion: null }),
    ...cancelledBefore,
  ];
  expect(classifyRun(age, 0, queued, NOW).state).toBe("moving");
});

test("a finished run is read from the run alone", async () => {
  const done = run(100, { conclusion: "success" });
  const asked: string[] = [];
  const read: ForgeRead = async (path) => {
    asked.push(path);
    return ok(rest(done));
  };
  const reading = await readDeployRun(100, read, NOW);
  expect(reading.ok && reading.value.state).toBe("finished");
  expect(asked).toHaveLength(1);
});

test("a running run of another branch is named but never makes a run stuck", () => {
  const other = run(96, {
    status: "in_progress",
    conclusion: null,
    branch: "feature",
    createdAt: isoFromMs(NOW - 3 * STUCK_AFTER_MS),
  });
  const read = classifyRun(
    waiting(STUCK_AFTER_MS + 60_000),
    0,
    [other, ...cancelledBefore],
    NOW,
  );
  expect(read.state).toBe("moving");
  expect(read.reason).toContain(other.url);
  expect(read.reason).toContain("not judged stuck");
});

test("a holder restarted recently makes the blockage young, whatever the waiting runs' ids say", () => {
  const restarted = run(96, {
    status: "in_progress",
    conclusion: null,
    createdAt: isoFromMs(NOW - 3 * STUCK_AFTER_MS),
    startedAt: isoFromMs(NOW - 60_000),
  });
  const old = run(97, { createdAt: isoFromMs(NOW - 3 * STUCK_AFTER_MS) });
  const read = classifyRun(waiting(30_000), 0, [restarted, old], NOW);
  expect(read.state).toBe("moving");
});

test("a success from before the holder's restart does not make an aged blocked queue moving", () => {
  const restarted = run(96, {
    status: "in_progress",
    conclusion: null,
    createdAt: isoFromMs(NOW - 5 * STUCK_AFTER_MS),
    startedAt: isoFromMs(NOW - 2 * STUCK_AFTER_MS),
  });
  const earlier = run(97, {
    conclusion: "success",
    createdAt: isoFromMs(NOW - 4 * STUCK_AFTER_MS),
  });
  const cancelled = [98, 99].map((id) =>
    run(id, { createdAt: isoFromMs(NOW - 2 * STUCK_AFTER_MS + id * 1000) }),
  );
  const read = classifyRun(
    waiting(STUCK_AFTER_MS + 60_000),
    0,
    [restarted, earlier, ...cancelled],
    NOW,
  );
  expect(read.state).toBe("stuck");
  expect(read.before).toEqual(["cancelled", "cancelled"]);
});

test("runs with no branch name share no queue that can be shown", () => {
  const nameless = (r: RunFacts) => ({ ...r, branch: null });
  const read = classifyRun(
    nameless(waiting(STUCK_AFTER_MS + 60_000)),
    0,
    [nameless(holder()), ...cancelledBefore.map(nameless)],
    NOW,
  );
  expect(read.state).toBe("moving");
  expect(read.holder).toBeNull();
});

test("a run waiting on its environment's approval holds the queue", () => {
  const approval = run(96, {
    status: "waiting",
    conclusion: null,
    createdAt: isoFromMs(NOW - 3 * STUCK_AFTER_MS),
  });
  const read = classifyRun(
    waiting(STUCK_AFTER_MS + 60_000),
    0,
    [approval, ...cancelledBefore],
    NOW,
  );
  expect(read.state).toBe("stuck");
  expect(read.holder?.id).toBe(96);
});

// A holder older than the newest runs read.
const actions = "repos/{owner}/{repo}/actions";
const runsOf = (query: string) => `${actions}/workflows/9/runs?${query}`;
// The holder waits on its environment's approval, long before the window.
const aged = run(10, {
  status: "waiting",
  conclusion: null,
  createdAt: isoFromMs(NOW - 100 * STUCK_AFTER_MS),
});
// The newest runs read: twenty cancelled runs, the oldest past the bound.
const window = Array.from({ length: 20 }, (_, i) =>
  run(80 + i, { createdAt: isoFromMs(NOW - (20 - i) * 2 * 60_000) }),
);
const since = encodeURIComponent(`>${aged.startedAt}`);
const answers = (
  pending: RunFacts,
  over: {
    held?: RunFacts[];
    running?: RunFacts[];
    completed?: number;
    cancelled?: number;
    listed?: RunFacts[];
  } = {},
) => ({
  [`${actions}/runs/100`]: rest(pending),
  [`${actions}/runs/100/jobs?per_page=1`]: { total_count: 0, jobs: [] },
  [runsOf("per_page=20")]: {
    workflow_runs: [pending, ...(over.listed ?? window)].slice(0, 20).map(rest),
  },
  [runsOf("branch=main&status=waiting&per_page=20")]: {
    workflow_runs: (over.held ?? [aged]).map(rest),
  },
  [runsOf("branch=main&status=in_progress&per_page=20")]: {
    workflow_runs: (over.running ?? []).map(rest),
  },
  [runsOf(`branch=main&status=completed&created=${since}&per_page=1`)]: {
    total_count: over.completed ?? 89,
  },
  [runsOf(`branch=main&status=cancelled&created=${since}&per_page=1`)]: {
    total_count: over.cancelled ?? 89,
  },
  [`${actions}/runs/100/concurrency_groups?per_page=100`]: groupListing(),
  [`${actions}/concurrency_groups/deploy-prod?ahead_of_run=100`]: groupWith(
    pending,
    over.held?.[0] ?? over.running?.[0] ?? aged,
  ),
});

test("a holder older than the newest runs read: reads the current run stuck once the age bound is met", async () => {
  const asked: string[] = [];
  const pending = waiting(60_000);
  const read = await readDeployRun(100, forge(answers(pending), asked), NOW);
  expect(read.ok && read.value.state).toBe("stuck");
  expect(read.ok && read.value.holder?.id).toBe(10);
  expect(read.ok && read.value.finishedSince).toEqual({
    completed: 89,
    cancelled: 89,
  });
  // Every read is one bounded page: the lookups and the counts.
  expect(asked.slice(3)).toEqual([
    runsOf("branch=main&status=in_progress&per_page=20"),
    runsOf("branch=main&status=waiting&per_page=20"),
    runsOf(`branch=main&status=cancelled&created=${since}&per_page=1`),
    runsOf(`branch=main&status=completed&created=${since}&per_page=1`),
    `${actions}/runs/100/concurrency_groups?per_page=100`,
    `${actions}/concurrency_groups/deploy-prod?ahead_of_run=100`,
  ]);
});

test("a holder older than the newest runs read: keeps the run moving while the waiting it can see is under the bound", async () => {
  const young = window.map((r) => ({
    ...r,
    createdAt: isoFromMs(NOW - 60_000),
    startedAt: isoFromMs(NOW - 60_000),
  }));
  const read = await readDeployRun(
    100,
    forge(answers(waiting(30_000), { listed: young }), []),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("moving");
  expect(read.ok && read.value.reason).toContain("under the 30m bound");
});

test("a holder older than the newest runs read: keeps the run moving when a run since the holder started ended otherwise", async () => {
  const read = await readDeployRun(
    100,
    forge(answers(waiting(60_000), { completed: 95, cancelled: 89 }), []),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("moving");
  expect(read.ok && read.value.reason).toContain("ended other than cancelled");
});

test("a holder older than the newest runs read: keeps the run moving when the runs since the holder are too many to count", async () => {
  const read = await readDeployRun(
    100,
    forge(answers(waiting(60_000), { completed: 1000, cancelled: 1000 }), []),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("moving");
  expect(read.ok && read.value.reason).toContain("too many");
});

test("a holder older than the newest runs read: keeps a queue with no holder anywhere moving, after the bounded lookups", async () => {
  const asked: string[] = [];
  const read = await readDeployRun(
    100,
    forge(answers(waiting(60_000), { held: [] }), asked),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("moving");
  expect(read.ok && read.value.holder).toBeNull();
  expect(asked).toHaveLength(5);
});

test("a holder older than the newest runs read: looks no further when the newest runs read are all the workflow has", async () => {
  const asked: string[] = [];
  const read = await readDeployRun(
    100,
    forge(answers(waiting(60_000), { listed: window.slice(10) }), asked),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("moving");
  expect(asked).toHaveLength(3);
});

test("a holder older than the newest runs read: refuses a lookup answer that is not a list of runs", async () => {
  const read = await readDeployRun(
    100,
    forge(
      {
        ...answers(waiting(60_000)),
        [runsOf("branch=main&status=waiting&per_page=20")]: {
          workflow_runs: [{ id: 1 }],
        },
      },
      [],
    ),
    NOW,
  );
  expect(!read.ok && read.failure.code).toBe("unreadable");
});

test("a holder older than the newest runs read: a running one is found too", async () => {
  const running = { ...aged, status: "in_progress" };
  const read = await readDeployRun(
    100,
    forge(answers(waiting(60_000), { held: [], running: [running] }), []),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("stuck");
  expect(read.ok && read.value.holder?.status).toBe("in_progress");
});

test("a holder older than the newest runs read: a run in view that ended otherwise needs no count", async () => {
  const asked: string[] = [];
  const listed = [run(99, { conclusion: "success" }), ...window.slice(0, 19)];
  const read = await readDeployRun(
    100,
    forge(answers(waiting(60_000), { listed }), asked),
    NOW,
  );
  expect(read.ok && read.value.state).toBe("moving");
  expect(read.ok && read.value.before).toContain("success");
  expect(asked).toHaveLength(5);
});

test("a holder older than the newest runs read: a run cancelled between the two counts never makes it stuck", async () => {
  // One run since the holder succeeded; another is cancelled after the first count.
  const counts = { completed: 5, cancelled: 4 };
  const fixed = forge(answers(waiting(60_000)), []);
  let counted = 0;
  const racing: ForgeRead = async (path) => {
    const status = /status=(completed|cancelled)&created=/.exec(path)?.[1];
    if (status !== "completed" && status !== "cancelled") return fixed(path);
    const total = counts[status];
    if (++counted === 1) {
      counts.completed += 1;
      counts.cancelled += 1;
    }
    return ok({ total_count: total });
  };
  const read = await readDeployRun(100, racing, NOW);
  expect(read.ok && read.value.state).toBe("moving");
});
