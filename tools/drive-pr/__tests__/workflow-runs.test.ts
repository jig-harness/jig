/**
 * drive-pr suite: how a head's check runs read once the workflow runs behind
 * them are known. A cancelled check is an absence of evidence: never a failure
 * to repair and never a pass. No test here looks at a check's name for meaning.
 */

import { describe, expect, it } from "bun:test";
import {
  createdUnderHold,
  type LabelTransition,
} from "../../../packages/harness/src/skills/drive-pr/lib/ci-hold.ts";
import {
  failedRunsField,
  runsOutsideHold,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/failed-runs.ts";
import {
  type CheckRun,
  ciVerdictOf,
  failingCheckRunNames,
  failingNames,
  failingRunsOf,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/evidence.ts";
import {
  type WorkflowRun,
  rerunAwaitsResult,
  withoutRerunning,
  withoutSuperseded,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/workflow-runs.ts";

const HEAD = "a".repeat(40);
const T0 = "2026-09-10T10:00:00Z";
const T1 = "2026-09-10T10:01:00Z";
const T2 = "2026-09-10T10:02:00Z";
const T3 = "2026-09-10T10:03:00Z";
const T4 = "2026-09-10T10:04:00Z";

const workflowRun = (
  id: number,
  conclusion: string | null,
  startedAt = T1,
  opts: Partial<WorkflowRun> = {},
): WorkflowRun => ({
  id,
  workflowId: 7,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  checkSuiteId: id,
  createdAt: startedAt,
  startedAt,
  attempt: 1,
  ...opts,
});

let nextId = 1000;
const job = (
  name: string,
  conclusion: string | null,
  suiteId: number | null,
  opts: Partial<CheckRun> = {},
): CheckRun => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: "github-actions",
  title: "",
  id: nextId++,
  started: T1,
  completed: conclusion === null ? null : T2,
  suiteId,
  ...opts,
});

const verdict = (runs: CheckRun[], workflowRuns: WorkflowRun[] | null) =>
  ciVerdictOf(runs, [], false, HEAD, workflowRuns);

describe("a cancelled run and the run that replaced it", () => {
  it("drops an old matrix template after a later attempt of the same run expands it", () => {
    const jobs = [
      job("matrix-template", "cancelled", 40, { started: T0 }),
      job("matrix-0", "success", 40, { started: T2 }),
    ];
    const runs = [workflowRun(40, "success", T2, { attempt: 2 })];
    expect(verdict(jobs, runs)).toBe("green");
    expect(withoutSuperseded(jobs, runs).map((j) => j.name)).toEqual([
      "matrix-0",
    ]);
  });

  it("retains old passing jobs on a partial rerun and replaces a cancelled job the successful attempt skipped", () => {
    const passed = job("retained-pass", "success", 40, { started: T0 });
    const cancelled = job("tests", "cancelled", 40, { started: T0 });
    const jobs = [
      passed,
      cancelled,
      job("tests", "skipped", 40, { started: T2 }),
      job("lint", "success", 40, { started: T2 }),
    ];
    const kept = withoutSuperseded(jobs, [
      workflowRun(40, "success", T2, { attempt: 2 }),
    ]);
    expect(kept).toContain(passed);
    expect(kept).not.toContain(cancelled);
  });
  it("reads the sibling's result once it has one, whatever the order of the ids", () => {
    // Measured on one head, both orders: the concurrency group cancelled the
    // higher run id in favour of a lower one started in the same second, and
    // the cancelled run's check runs can carry the higher ids too.
    const workflowRuns = [
      workflowRun(50, "cancelled"),
      workflowRun(40, "success"),
    ];
    const runs = [
      job("gates", "success", 40),
      job("gates", "cancelled", 50),
      job("tests", "cancelled", 50),
      job("tests", "success", 40),
    ];
    expect(verdict(runs, workflowRuns)).toBe("green");
    expect(failingCheckRunNames(runs, false, workflowRuns)).toEqual([]);
  });

  it("waits while the sibling has no result yet, and never reads green", () => {
    const cancelled = job("gates", "cancelled", 40);
    // The replacing run exists and has no check runs at all yet.
    expect(
      verdict(
        [cancelled],
        [workflowRun(40, "cancelled"), workflowRun(41, null)],
      ),
    ).toBe("cancelled: gates");
    // Its check runs exist and are still going.
    expect(
      verdict(
        [cancelled, job("tests", null, 41)],
        [workflowRun(40, "cancelled"), workflowRun(41, null)],
      ),
    ).toBe("pending: tests");
  });

  it("lets a live job speak through a cancelled one with a higher id", () => {
    const runs = [job("gates", null, 41), job("gates", "cancelled", 40)];
    expect(
      verdict(runs, [workflowRun(40, "cancelled"), workflowRun(41, null)]),
    ).toBe("pending: gates");
  });

  it("drops a check no later run reports under that name", () => {
    // A run cancelled before its matrix expanded leaves a check named after
    // the template. Nothing about the text decides this: a plain name reads
    // the same.
    for (const name of [
      `suite (linux, \${{ matrix.shard }}/3)`,
      "a job only that run had",
    ]) {
      const workflowRuns = [
        workflowRun(40, "cancelled"),
        workflowRun(41, "success"),
      ];
      const runs = [
        job(name, "cancelled", 40),
        job("suite (linux, 1/3)", "success", 41),
      ];
      expect(verdict(runs, workflowRuns)).toBe("green");
      // Nothing replaced it: the same check is unknown.
      expect(
        verdict([runs[0] as CheckRun], [workflowRun(40, "cancelled")]),
      ).toBe(`cancelled: ${name}`);
    }
  });

  it("does not depend on the event that started either run", () => {
    // A released CI hold can leave a `pull_request` run beside a
    // `workflow_dispatch` one. The event is not an input: both are one
    // workflow's runs on the head.
    const parsed = [
      workflowRun(40, "cancelled"),
      { ...workflowRun(41, "success"), event: "workflow_dispatch" },
    ];
    const runs = [job("gates", "cancelled", 40), job("gates", "success", 41)];
    expect(verdict(runs, parsed)).toBe("green");
  });

  it("is a real failure when the replacing run failed", () => {
    const workflowRuns = [
      workflowRun(40, "cancelled"),
      workflowRun(41, "failure"),
    ];
    const runs = [job("gates", "cancelled", 40), job("gates", "failure", 41)];
    expect(verdict(runs, workflowRuns)).toBe("failing: gates");
    expect(failingRunsOf(runs, workflowRuns)?.map((r) => r.id)).toEqual([41]);
  });

  it("takes a re-run of an earlier run as a replacement, by its latest start", () => {
    const workflowRuns = [
      workflowRun(40, "success", T3, { createdAt: T0 }),
      workflowRun(41, "cancelled", T1),
    ];
    const runs = [job("gates", "cancelled", 41), job("gates", "success", 40)];
    expect(verdict(runs, workflowRuns)).toBe("green");
  });

  it("does not take a run of another workflow as a replacement", () => {
    const workflowRuns = [
      workflowRun(40, "cancelled"),
      workflowRun(41, "success", T2, { workflowId: 8 }),
    ];
    const runs = [job("gates", "cancelled", 40), job("lint", "success", 41)];
    expect(verdict(runs, workflowRuns)).toBe("cancelled: gates");
  });
});

describe("a cancelled check never reads as passing", () => {
  it("stays unknown beside an older green run: the shape of a held run", () => {
    // The CI hold's held run cancels itself so that a required check blocks
    // the merge, beside the green the opening run left on the same head.
    const workflowRuns = [
      workflowRun(30, "success", T0),
      workflowRun(40, "cancelled", T2),
    ];
    const runs = [job("gates", "success", 30), job("gates", "cancelled", 40)];
    expect(verdict(runs, workflowRuns)).toBe("cancelled: gates");
    // The required-check proof keeps seeing the cancelled check as the newest.
    expect(withoutSuperseded(runs, workflowRuns)).toEqual(runs);
  });

  it("is not replaced by a run that looked at nothing", () => {
    const opened = job("gates", "cancelled", 40);
    for (const successor of [
      // Skipped outright.
      { run: workflowRun(41, "skipped"), jobs: [job("gates", "skipped", 41)] },
      // Concluded success with every job skipped.
      { run: workflowRun(41, "success"), jobs: [job("gates", "skipped", 41)] },
      // Concluded failure without a job ever starting.
      { run: workflowRun(41, "failure"), jobs: [] },
      { run: workflowRun(41, "startup_failure"), jobs: [] },
      { run: workflowRun(41, "action_required"), jobs: [] },
      // Cancelled too.
      {
        run: workflowRun(41, "cancelled"),
        jobs: [job("gates", "cancelled", 41)],
      },
    ]) {
      expect(
        verdict(
          [opened, ...successor.jobs],
          [workflowRun(40, "cancelled"), successor.run],
        ),
      ).toBe("cancelled: gates");
    }
  });

  const replacementVerdict = (
    name: string,
    runConclusion: string,
    reports: readonly (readonly [string, string])[],
  ) =>
    verdict(
      [
        job(name, "cancelled", 40),
        job("lint", "success", 41),
        ...reports.map(([report, conclusion]) => job(report, conclusion, 41)),
      ],
      [workflowRun(40, "cancelled"), workflowRun(41, runConclusion, T4)],
    );

  it.each([
    ["success", "green"],
    ["failure", "cancelled: tests"],
    ["cancelled", "cancelled: tests"],
    ["startup_failure", "cancelled: tests"],
    ["skipped", "cancelled: tests"],
  ])(
    "reads an exact skip in a %s successor as %s",
    (runConclusion, expected) => {
      expect(
        replacementVerdict("tests", runConclusion, [["tests", "skipped"]]),
      ).toBe(expected);
    },
  );

  const otherRun = workflowRun(41, "cancelled", T1);
  const successfulRerun = workflowRun(40, "success", T2, {
    createdAt: T0,
    attempt: 2,
  });

  it.each([
    {
      scenario: "only a retained earlier-attempt skip names the cancelled job",
      first: [
        ["tests", "skipped"],
        ["lint", "failure"],
      ],
      latest: [["lint", "success"]],
      expected: "cancelled: tests",
    },
    {
      scenario: "the only result witness is from an earlier attempt",
      first: [["lint", "success"]],
      latest: [["tests", "skipped"]],
      expected: "cancelled: tests",
    },
    {
      scenario: "the latest attempt runs lint and skips the cancelled job",
      first: [["tests", "skipped"]],
      latest: [
        ["lint", "success"],
        ["tests", "skipped"],
      ],
      expected: "green",
    },
  ] as const)("reads a rerun when $scenario", ({ first, latest, expected }) => {
    const cancelled = job("tests", "cancelled", 41, { started: T1 });
    const jobs = [
      cancelled,
      ...first.map(([name, conclusion]) =>
        job(name, conclusion, 40, { started: T0 }),
      ),
      ...latest.map(([name, conclusion]) =>
        job(name, conclusion, 40, { started: T2 }),
      ),
    ];
    const runs = [successfulRerun, otherRun];
    expect(withoutSuperseded(jobs, runs).includes(cancelled)).toBe(
      expected === "cancelled: tests",
    );
    expect(verdict(jobs, runs)).toBe(expected);
  });

  it.each([
    { cancelledName: "tests", leg: "tests", ownAttempt: false },
    {
      cancelledName: `tests (linux, \${{ matrix.shard }}/3)`,
      leg: "tests (linux, 1/3)",
      ownAttempt: false,
    },
    { cancelledName: "tests", leg: "tests", ownAttempt: true },
  ])(
    "counts omitted matrix legs for $cancelledName (own attempt: $ownAttempt)",
    ({ cancelledName, leg, ownAttempt }) => {
      const cancelled = ownAttempt
        ? job(cancelledName, "cancelled", 40, { started: T0 })
        : job(cancelledName, "cancelled", 41, { started: T1 });
      const retainedLeg = () => job(leg, "skipped", 40, { started: T0 });
      const newLeg = () => job(leg, "skipped", 40, { started: T2 });
      const partial = [
        cancelled,
        retainedLeg(),
        ...(ownAttempt ? [] : [retainedLeg()]),
        newLeg(),
        job("lint", "success", 40, { started: T2 }),
      ];
      const runs = ownAttempt ? [successfulRerun] : [successfulRerun, otherRun];
      expect(withoutSuperseded(partial, runs)).toContain(cancelled);
      expect(withoutSuperseded([...partial, newLeg()], runs)).not.toContain(
        cancelled,
      );
    },
  );

  type Reports = readonly (readonly [string, string])[];
  // Run 41 is cancelled at T1; run 40's first attempt starts at `firstAt`, and
  // its successful second attempt at T3.
  const partialRerunEvidence = (
    cancelled: readonly string[],
    first: Reports,
    latest: Reports,
    firstAt = T2,
  ): [CheckRun[], WorkflowRun[]] => [
    [
      ...cancelled.map((name) => job(name, "cancelled", 41)),
      ...first.map(([name, conclusion]) =>
        job(name, conclusion, 40, { started: firstAt }),
      ),
      ...latest.map(([name, conclusion]) =>
        job(name, conclusion, 40, { started: T3 }),
      ),
    ],
    [
      workflowRun(40, "success", T3, { createdAt: firstAt, attempt: 2 }),
      otherRun,
    ],
  ];
  type PartialRerun = Parameters<typeof partialRerunEvidence>;
  const partialRerun = (...args: PartialRerun) =>
    verdict(...partialRerunEvidence(...args));
  // The verdict reads the newest check of a name; recovery reads every
  // cancelled job that is left.
  const cancelledLeft = (...args: PartialRerun) =>
    withoutSuperseded(...partialRerunEvidence(...args)).filter(
      (check) => check.conclusion === "cancelled",
    ).length;
  const lint = ["lint", "success"] as const;

  it.each([
    { carried: "its matrix leg", first: [["gate (1/1)", "success"]] },
    { carried: "its own name", first: [["gate", "success"]] },
  ] as const)(
    "keeps the result a partial rerun carried under $carried",
    ({ first }) => {
      expect(partialRerun(["gate"], first, [lint])).toBe("green");
      // The carried job is the only one that ran.
      expect(partialRerun(["gate"], first, [["lint", "skipped"]])).toBe(
        "green",
      );
      // Started before the cancelled run, it says nothing about it.
      expect(cancelledLeft(["gate"], first, [lint], T0)).toBe(1);
    },
  );

  it("joins carried legs with the ones the partial rerun repeated", () => {
    const first = [
      ["gate (1/2)", "success"],
      ["gate (2/2)", "cancelled"],
    ] as const;
    expect(partialRerun(["gate"], first, [["gate (2/2)", "success"]])).toBe(
      "green",
    );
    expect(
      partialRerun(["gate"], first, [["gate (2/2)", "skipped"], lint]),
    ).toContain("cancelled: gate");
  });

  it("does not take a carried skip for a result", () => {
    expect(partialRerun(["gate"], [["gate", "skipped"]], [lint])).toBe(
      "cancelled: gate",
    );
  });

  it("needs a skip for every cancelled leg that shares a name", () => {
    const legs = ["gate", "gate"];
    const skip = ["gate", "skipped"] as const;
    expect(partialRerun(legs, [skip], [skip, lint])).toBe("cancelled: gate");
    // The check-run reader's default listing leaves the earlier skip out.
    expect(partialRerun(legs, [], [skip, lint])).toBe("cancelled: gate");
    // A skip can be of the leg that passed before.
    expect(cancelledLeft(legs, [["gate", "success"]], [skip, lint])).toBe(2);
    expect(partialRerun(legs, [skip], [skip, skip, lint])).toBe("green");
  });

  it("needs a partial rerun's results to cover every cancelled leg that shares a name", () => {
    const legs = ["gate", "gate"];
    const passed = ["gate", "success"] as const;
    expect(cancelledLeft(legs, [], [passed, lint])).toBe(2);
    expect(cancelledLeft(legs, [passed], [lint])).toBe(2);
    // Both passes can be of one leg, unless one attempt lists two.
    expect(cancelledLeft(legs, [passed], [passed, lint])).toBe(2);
    const failed = ["gate", "failure"] as const;
    expect(cancelledLeft(legs, [passed, failed], [passed, lint])).toBe(0);
    expect(cancelledLeft(legs, [], [passed, passed])).toBe(0);
  });

  it("keeps a passed leg's result when its own run repeats the cancelled one", () => {
    const jobs = [
      job("gate", "success", 40, { started: T0 }),
      job("gate", "cancelled", 40, { started: T0 }),
      job("gate", "success", 40, { started: T2 }),
    ];
    expect(verdict(jobs, [successfulRerun])).toBe("green");
  });

  it("keeps a cancelled job when a successful successor only skips prefix-extending jobs without matrix evidence", () => {
    for (const legs of [
      [["tests (integration)", "skipped"]],
      [
        ["tests (1/2)", "skipped"],
        ["tests (2/2)", "skipped"],
      ],
      [
        ["tests (1/2)", "success"],
        ["tests (2/2)", "skipped"],
      ],
    ] as const)
      expect(replacementVerdict("tests", "success", legs)).toBe(
        "cancelled: tests",
      );
    expect(
      replacementVerdict("tests", "success", [
        ["tests (1/2)", "success"],
        ["tests (2/2)", "success"],
      ]),
    ).toBe("green");
  });

  const template = `suite (linux, \${{ matrix.shard }}/3)`;

  it.each(["success", "failure"])(
    "reads skipped template legs in a %s successor",
    (conclusion) => {
      const expected =
        conclusion === "success" ? "green" : `cancelled: ${template}`;
      for (const firstLeg of ["skipped", "success"]) {
        expect(
          replacementVerdict(template, conclusion, [
            ["suite (linux, 1/3)", firstLeg],
            ["suite (linux, 2/3)", "skipped"],
          ]),
        ).toBe(expected);
      }
    },
  );

  it("keeps an unexpanded template when the skipped leg does not match its literal parts", () => {
    expect(
      replacementVerdict(template, "success", [
        ["suite (integration)", "skipped"],
      ]),
    ).toBe(`cancelled: ${template}`);
  });

  it("judges each replacing run's reports on their own", () => {
    // One successor skipped the exact name; another ran every expanded leg.
    expect(
      verdict(
        [
          job("tests", "cancelled", 40),
          job("tests", "skipped", 41),
          job("lint", "success", 41),
          job("tests (1/2)", "success", 42),
          job("tests (2/2)", "success", 42),
        ],
        [
          workflowRun(40, "cancelled"),
          workflowRun(41, "success", T3),
          workflowRun(42, "success", T4),
        ],
      ),
    ).toBe("green");
  });

  it("reads matrix legs by the cancelled job's own name, or its unexpanded template", () => {
    const runs = [workflowRun(40, "cancelled"), workflowRun(41, "failure", T4)];
    // Another job whose name only shares the text before its parenthesis is
    // not a leg of this one.
    expect(
      verdict(
        [
          job("Tests (unit)", "cancelled", 40),
          job("Tests (unit) (1/2)", "success", 41),
          job("Tests (unit) (2/2)", "success", 41),
          job("Tests (integration)", "skipped", 41),
        ],
        runs,
      ),
    ).toBe("green");
    // A template cancelled before its matrix expanded, whose legs skipped.
    const template = `suite (linux, \${{ matrix.shard }}/3)`;
    expect(
      verdict(
        [
          job(template, "cancelled", 40),
          job("suite (1/3)", "skipped", 41),
          job("lint", "success", 41),
        ],
        runs,
      ),
    ).toBe(`cancelled: ${template}`);
  });

  it("needs a result from every leg that shares a name unless a successful run skipped it", () => {
    for (const name of ["tests", "tests (linux)"]) {
      const cancelled = job(name, "cancelled", 40);
      const kept = (conclusion: string, runConclusion: string) =>
        withoutSuperseded(
          [cancelled, job(name, "success", 41), job(name, conclusion, 41)],
          [workflowRun(40, "cancelled"), workflowRun(41, runConclusion, T4)],
        ).includes(cancelled);
      expect(kept("skipped", "failure")).toBe(true);
      expect(kept("failure", "failure")).toBe(false);
      expect(kept("skipped", "success")).toBe(false);
    }
  });

  it.each([
    [
      `suite (linux, \${{ format(' ({0})', matrix.shard) }}/3)`,
      "suite (linux, 1/3)",
    ],
    [`suite (\${{ matrix.os }} (unit))`, "suite (linux (unit))"],
    [`suite (\${{ matrix.os || '}} )' }} (unit))`, "suite (linux (unit))"],
    [
      `suite (\${{ matrix.os || 'it''s }} )' }} (unit))`,
      "suite (linux (unit))",
    ],
  ])(
    "finds the matrix suffix around expressions and literal parentheses in %s",
    (name, leg) => {
      expect(replacementVerdict(name, "failure", [[leg, "skipped"]])).toBe(
        `cancelled: ${name}`,
      );
      expect(replacementVerdict(name, "failure", [[leg, "success"]])).toBe(
        "green",
      );
    },
  );

  it("stays unknown when the workflow runs cannot be read, or there is none", () => {
    const runs = [job("gates", "cancelled", 40), job("gates", "success", 41)];
    // Unreadable: nothing is dropped, and the check runs read on their own.
    expect(verdict([job("gates", "cancelled", 40)], null)).toBe(
      "cancelled: gates",
    );
    expect(verdict(runs, null)).toBe("green");
    // A check no workflow run stands behind, from another app.
    expect(verdict([job("scan", "cancelled", null)], [])).toBe(
      "cancelled: scan",
    );
  });
});

describe("an aggregator that fails on cancelled needs", () => {
  const cancelledRun = workflowRun(40, "cancelled");
  const need = () =>
    job("suite", "cancelled", 40, { started: T1, completed: T2 });
  const aggregator = (started = T3) =>
    job("gates", "failure", 40, { started, completed: T4 });

  it("keeps a failed job failing even when it starts after cancellation", () => {
    const runs = [need(), aggregator()];
    expect(verdict(runs, [cancelledRun])).toBe("failing: gates");
    expect(failingNames(runs, [], false, [cancelledRun])).toEqual(["gates"]);
    expect(failingRunsOf(runs, [cancelledRun])?.map((r) => r.id)).toEqual([40]);
  });

  it("goes with the run once another run replaced it", () => {
    const runs = [need(), aggregator(), job("gates", "success", 41)];
    expect(verdict(runs, [cancelledRun, workflowRun(41, "success", T4)])).toBe(
      "green",
    );
  });

  it("stays a failure in a run that was not cancelled", () => {
    const runs = [
      job("suite", "cancelled", 40, { completed: T2 }),
      job("gates", "failure", 40, { started: T3 }),
    ];
    const failedRun = [workflowRun(40, "failure")];
    expect(verdict(runs, failedRun)).toBe("failing: gates");
    expect(failingRunsOf(runs, failedRun)?.map((r) => r.id)).toEqual([40]);
  });

  it("stays a failure beside a need that truly failed before the cancellation", () => {
    const runs = [
      job("unit", "failure", 40, { started: T0, completed: T1 }),
      need(),
      aggregator(),
    ];
    expect(verdict(runs, [cancelledRun])).toBe("failing: gates, unit");
    expect(failingRunsOf(runs, [cancelledRun])?.map((r) => r.id)).toEqual([40]);
  });

  it("stays a failure when no job of the run was cancelled", () => {
    expect(verdict([aggregator()], [cancelledRun])).toBe("failing: gates");
  });

  it("stays a failure when the runs cannot be read", () => {
    expect(verdict([need(), aggregator()], null)).toBe("failing: gates");
  });

  it("stays a failure when it could have run beside a cancelled job", () => {
    // Same-second starts and completions cannot be ordered.
    expect(verdict([need(), aggregator(T2)], [cancelledRun])).toBe(
      "failing: gates",
    );
  });

  it("stays a failure when another job of the run completed after it started", () => {
    const late = job("cleanup", "success", 40, { started: T1, completed: T4 });
    expect(verdict([need(), late, aggregator()], [cancelledRun])).toBe(
      "failing: gates",
    );
  });

  it("does not explain a timed-out job", () => {
    const runs = [need(), job("slow", "timed_out", 40, { started: T3 })];
    expect(verdict(runs, [cancelledRun])).toBe("failing: slow");
  });
});

describe("a true failure beside a cancelled sibling", () => {
  it("names the run that failed, not the cancelled one, when the cancelled is older", () => {
    const workflowRuns = [
      workflowRun(40, "cancelled"),
      workflowRun(41, "failure"),
    ];
    const runs = [
      job("unit", "cancelled", 40),
      job("unit", "failure", 41),
      job("gates", "failure", 41),
    ];
    expect(verdict(runs, workflowRuns)).toBe("failing: gates, unit");
    expect(failingRunsOf(runs, workflowRuns)).toEqual([
      {
        id: 41,
        createdAt: T1,
        conclusion: "failure",
        jobNames: ["gates", "unit"],
      },
    ]);
  });

  it("names the run that failed when the cancelled one has the newer ids", () => {
    // Nothing replaced the cancelled run, but an absence of evidence must not
    // hide the evidence under the same name.
    const workflowRuns = [
      workflowRun(41, "failure", T1),
      workflowRun(42, "cancelled", T2),
    ];
    const runs = [job("unit", "failure", 41), job("unit", "cancelled", 42)];
    expect(verdict(runs, workflowRuns)).toBe("failing: unit");
    expect(failingRunsOf(runs, workflowRuns)?.map((r) => r.id)).toEqual([41]);
  });

  it("repairs the failure and leaves the cancelled name out of it", () => {
    const workflowRuns = [
      workflowRun(41, "failure", T1),
      workflowRun(42, "cancelled", T2),
    ];
    const runs = [job("unit", "failure", 41), job("lint", "cancelled", 42)];
    expect(verdict(runs, workflowRuns)).toBe("failing: unit");
    expect(failingCheckRunNames(runs, false, workflowRuns)).toEqual(["unit"]);
  });

  it("waits for a failed run a repair pass has just re-run", () => {
    // The first attempt's failed job is still on the list while the second is
    // queued. Read as failing, it would spend the next repair on the same run.
    const rerun = workflowRun(41, null, T2, { attempt: 2 });
    const runs = [job("unit", "failure", 41), job("lint", "success", 41)];
    expect(verdict(runs, [rerun])).toBe("pending: unit");
    expect(failingCheckRunNames(runs, false, [rerun])).toEqual([]);
    // Its first attempt still running, a job that failed has failed.
    expect(verdict(runs, [workflowRun(41, null, T2)])).toBe("failing: unit");
  });

  it("has no run to name for a check from outside the workflow runs", () => {
    const runs = [job("scan", "failure", null)];
    expect(failingRunsOf(runs, [])).toEqual([]);
    expect(failingRunsOf(runs, null)).toBeNull();
  });
});

describe("createdUnderHold", () => {
  const event = (
    kind: "labeled" | "unlabeled",
    createdAt: string,
  ): LabelTransition => ({
    id: createdAt,
    event: kind,
    actor: "drive-user",
    createdAt,
  });
  const window = [event("labeled", T1), event("unlabeled", T3)];

  it("is true from the label's application up to its removal", () => {
    expect(createdUnderHold(T0, window)).toBe(false);
    expect(createdUnderHold(T1, window)).toBe(true);
    expect(createdUnderHold(T2, window)).toBe(true);
    expect(createdUnderHold(T3, window)).toBe(false);
    expect(createdUnderHold(T4, window)).toBe(false);
  });

  it("is true for a label still on", () => {
    expect(createdUnderHold(T4, [event("labeled", T1)])).toBe(true);
  });

  it("is false without a transition, and true for an unreadable time", () => {
    expect(createdUnderHold(T1, [])).toBe(false);
    expect(createdUnderHold("not a time", window)).toBe(true);
  });

  it("leaves a run under the hold out of what a repair pass may re-run", () => {
    const failed = [
      { id: 1, createdAt: T0 },
      { id: 2, createdAt: T2 },
      { id: 3, createdAt: T4 },
    ];
    expect(runsOutsideHold(failed, window)).toEqual([1, 3]);
    expect(runsOutsideHold(failed, [])).toEqual([1, 2, 3]);
    // Unreadable label history: no run is named at all.
    expect(runsOutsideHold(failed, null)).toEqual([]);
  });

  it("reads failingRuns off a report defensively", () => {
    expect(failedRunsField(null)).toEqual([]);
    expect(failedRunsField("41")).toEqual([]);
    expect(
      failedRunsField([{ id: 41, createdAt: T0 }, { id: "42" }, null]),
    ).toEqual([{ id: 41, createdAt: T0 }]);
  });
});

describe("a run being re-run", () => {
  it("witnesses nothing through its failed jobs, and keeps its passing ones", () => {
    const rerun = workflowRun(41, null, T2, { attempt: 2 });
    const runs = [job("tests", "failure", 41), job("lint", "success", 41)];
    expect(withoutRerunning(runs, [rerun]).map((r) => r.name)).toEqual([
      "lint",
    ]);
    expect(withoutRerunning(runs, null)).toEqual(runs);
  });
});

describe("evidence is dropped only when a successor supplies a result", () => {
  it("keeps a failed job when the successor skips it", () => {
    const workflowRuns = [
      workflowRun(40, "cancelled", T1),
      workflowRun(41, "success", T2),
    ];
    const runs = [
      job("tests", "cancelled", 40, { started: T1, completed: T2 }),
      job("gates", "failure", 40, { started: T3, completed: T4 }),
      job("tests", "success", 41),
      job("gates", "skipped", 41),
    ];
    expect(withoutSuperseded(runs, workflowRuns)).toContain(
      runs.filter(
        (r) => r.name === "gates" && r.conclusion === "failure",
      )[0] as never,
    );
    expect(verdict(runs, workflowRuns)).toBe("failing: gates");
  });

  it("lets a successor that ran replace a job another successor skipped", () => {
    const workflowRuns = [
      workflowRun(40, "cancelled", T1),
      workflowRun(41, "success", T2),
      workflowRun(42, "success", T2),
    ];
    const runs = [
      job("tests", "cancelled", 40),
      job("lint", "success", 41),
      job("tests", "skipped", 41),
      job("tests", "success", 42),
    ];
    expect(withoutSuperseded(runs, workflowRuns)).not.toContain(runs[0]);
  });

  it("keeps an independent failure when the successor skips its name", () => {
    const workflowRuns = [
      workflowRun(40, "cancelled", T1),
      workflowRun(41, "success", T2),
    ];
    const runs = [
      job("unit", "failure", 40, { started: T1, completed: T2 }),
      job("other", "cancelled", 40, { started: T1, completed: T2 }),
      job("lint", "success", 41),
      job("unit", "skipped", 41),
    ];
    expect(verdict(runs, workflowRuns)).toBe("failing: unit");
    expect(failingCheckRunNames(runs, false, workflowRuns)).toEqual(["unit"]);
  });

  it("lets a newer skip answer an earlier failure of an uncancelled run", () => {
    const workflowRuns = [
      workflowRun(40, "failure", T1),
      workflowRun(41, "success", T2),
    ];
    const runs = [
      job("unit", "failure", 40, { started: T1, completed: T2 }),
      job("lint", "success", 41),
      job("unit", "skipped", 41),
    ];
    expect(verdict(runs, workflowRuns)).not.toContain("failing");
  });

  it("keeps a rerunning job pending behind a newer skip of its name", () => {
    const rerun = workflowRun(40, null, T1, { attempt: 2 });
    const workflowRuns = [rerun, workflowRun(41, "success", T2)];
    const runs = [
      job("unit", "failure", 40, { started: T1, completed: T2 }),
      job("lint", "success", 41),
      job("unit", "skipped", 41),
    ];
    expect(verdict(runs, workflowRuns)).toBe("pending: unit");
  });

  it("owes the result of a rerunning job that only a newer skip remains behind", () => {
    const rerun = workflowRun(40, null, T1, { attempt: 2 });
    const workflowRuns = [rerun, workflowRun(41, "success", T2)];
    const failed = job("unit", "failure", 40, { started: T1, completed: T2 });
    expect(
      rerunAwaitsResult([failed, job("unit", "skipped", 41)], workflowRuns),
    ).toBe(true);
    expect(
      rerunAwaitsResult([failed, job("unit", "success", 41)], workflowRuns),
    ).toBe(true);
    expect(rerunAwaitsResult([failed], [workflowRun(40, "failure", T1)])).toBe(
      false,
    );
  });

  it("owes the result of a rerunning job behind only an older success", () => {
    const rerun = workflowRun(41, null, T2, { attempt: 2 });
    const workflowRuns = [workflowRun(40, "success", T1), rerun];
    const runs = [
      job("unit", "success", 40),
      job("unit", "failure", 41, { started: T2, completed: T2 }),
    ];
    expect(rerunAwaitsResult(runs, workflowRuns)).toBe(true);
    expect(verdict(runs, workflowRuns)).toBe("pending: unit");
  });

  it("keeps a rerun owed regardless of other runs' chronology", () => {
    const failed = job("unit", "failure", 40, { started: T1, completed: T2 });
    const rerun = workflowRun(40, null, T3, { attempt: 2 });
    expect(
      rerunAwaitsResult(
        [failed, job("unit", "success", 41)],
        [rerun, workflowRun(41, "success", T1)],
      ),
    ).toBe(true);
    const lowerRerun = workflowRun(41, null, T1, { attempt: 2 });
    expect(
      rerunAwaitsResult(
        [
          job("unit", "failure", 41, { started: T1, completed: T2 }),
          job("unit", "success", 40),
        ],
        [lowerRerun, workflowRun(40, "success", T3)],
      ),
    ).toBe(true);
  });

  it("keeps a rerun pending beside a later success with the lower check id", () => {
    // The success is created first, so its check-run id is the lower one.
    const success = job("unit", "success", 40);
    const failed = job("unit", "failure", 41, { started: T1, completed: T2 });
    const workflowRuns = [
      workflowRun(41, null, T1, { attempt: 2 }),
      workflowRun(40, "success", T3),
    ];
    expect(success.id).toBeLessThan(failed.id);
    expect(rerunAwaitsResult([failed, success], workflowRuns)).toBe(true);
    expect(verdict([failed, success], workflowRuns)).toBe("pending: unit");
  });

  it("does not let a retained success in a rerunning run replace another run's failure", () => {
    const workflowRuns = [
      workflowRun(40, null, T3, { attempt: 2 }),
      workflowRun(41, null, T2, { attempt: 2 }),
    ];
    const runs = [
      job("unit", "success", 40),
      job("unit", "failure", 41, { started: T1, completed: T1 }),
    ];
    expect(rerunAwaitsResult(runs, workflowRuns)).toBe(true);
    expect(verdict(runs, workflowRuns)).toBe("pending: unit");
  });

  it("keeps a rerun owed beside a completed partial rerun's retained success", () => {
    const workflowRuns = [
      workflowRun(40, "success", T3, { attempt: 2 }),
      workflowRun(41, null, T2, { attempt: 2 }),
    ];
    const runs = [
      job("unit", "success", 40, { started: T0, completed: T1 }),
      job("lint", "success", 40, { started: T3, completed: T4 }),
      job("unit", "failure", 41, { started: T1, completed: T2 }),
    ];
    expect(rerunAwaitsResult(runs, workflowRuns)).toBe(true);
    expect(verdict(runs, workflowRuns)).toBe("pending: unit");
    expect(
      verdict(runs, [
        workflowRun(40, "success", T3, { attempt: 2 }),
        workflowRun(41, "success", T4, { attempt: 2 }),
      ]),
    ).toBe("failing: unit");
  });

  it("keeps sequential failures after a cancellation failing", () => {
    const workflowRuns = [workflowRun(40, "cancelled", T1)];
    const runs = [
      job("tests", "cancelled", 40, { started: T0, completed: T1 }),
      job("a", "failure", 40, { started: T2, completed: T3 }),
      job("b", "failure", 40, { started: T4, completed: T4 }),
    ];
    expect(failingCheckRunNames(runs, false, workflowRuns)).toEqual(["a", "b"]);
  });

  it("does not explain two failures that started together as aggregators", () => {
    const workflowRuns = [workflowRun(40, "cancelled", T1)];
    const runs = [
      job("tests", "cancelled", 40, { started: T1, completed: T2 }),
      job("a", "failure", 40, { started: T3, completed: T4 }),
      job("b", "failure", 40, { started: T3, completed: T4 }),
    ];
    expect(failingCheckRunNames(runs, false, workflowRuns)).toEqual(["a", "b"]);
  });
});
