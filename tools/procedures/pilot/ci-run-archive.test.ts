/**
 * A run is claimed for a change only when every one of its records is there
 * and is that change's.
 */
import { describe, expect, it } from "bun:test";
import { type ExpectedRun, recordedRun } from "./ci-run-archive.ts";

const sha = (digit: string) => digit.repeat(40);
/** The change: a squash commit, its parent and its tree. */
const [BASE, HEAD, TREE] = [sha("1"), sha("2"), sha("3")];
/** The pull request's head, and the merge its run checked out. */
const [PR_HEAD, MERGE] = [sha("4"), sha("5")];
const WORKFLOW = ".github/workflows/gates.yml";

const EXPECTED: ExpectedRun = {
  repository: "example/app",
  base: BASE,
  head: HEAD,
  tree: TREE,
  workflow: WORKFLOW,
  jobs: new Map([
    ["gate-set", ["gates (", ", ", ")"]],
    ["browser-suite", ["browser suite"]],
    ["gates", ["gates"]],
  ]),
  hold: "ci:hold",
};

/** A whole record of the change's run, each part as a test may replace it. */
const run = () => ({
  event: {
    name: "pull_request",
    label: null as string | null,
    labels: ["area:tools"],
  },
  pull_request: {
    repository: "example/app",
    base: BASE,
    head: PR_HEAD,
    merged_as: HEAD,
  },
  merge: { commit: MERGE, base: BASE, head: PR_HEAD, tree: TREE },
  workflow: { path: WORKFLOW, revision: MERGE },
  jobs: [
    { name: "gates (linux, checks)", conclusion: "success", seconds: 100 },
    { name: "gates (linux, tests 1/1)", conclusion: "success", seconds: 50 },
    { name: "browser suite", conclusion: "skipped", seconds: 0 },
    { name: "gates", conclusion: "success", seconds: 5 },
  ] as Record<string, unknown>[],
});
type Run = ReturnType<typeof run>;

/** What is made of an archive whose one run `change` has edited. */
function edited(change: (record: Run) => unknown) {
  const record = run();
  change(record);
  return recordedRun({ version: 1, runs: [record] }, EXPECTED);
}

describe("recordedRun", () => {
  it("claims the run whose every record is the change's, with each job's results", () => {
    expect(edited(() => undefined)).toEqual({
      state: "recorded",
      held: false,
      mirrored: false,
      jobs: [
        { job: "gate-set", results: { success: 2 }, seconds: 150 },
        { job: "browser-suite", results: { skipped: 1 }, seconds: 0 },
        { job: "gates", results: { success: 1 }, seconds: 5 },
      ],
    });
  });

  it("says when the run was held, or only mirrored another", () => {
    const held = edited(({ event }) => event.labels.push("ci:hold"));
    expect(held).toMatchObject({ held: true, mirrored: false });
    const labelled = (label: string) =>
      edited((record) => {
        record.event.label = label;
      });
    expect(labelled("area:tools")).toMatchObject({ mirrored: true });
    expect(labelled("ci:hold")).toMatchObject({ mirrored: false });
  });

  const without = (part: keyof Run) =>
    [
      `without its ${part}`,
      (record: Run) => Reflect.deleteProperty(record, part),
      `missing:${part}`,
    ] as const;
  const other = sha("9");
  const wrong: (readonly [string, (record: Run) => unknown, string])[] = [
    without("event"),
    without("pull_request"),
    without("merge"),
    without("workflow"),
    without("jobs"),
    [
      "started by a push",
      ({ event }) => Object.assign(event, { name: "push" }),
      "mismatch:event.name",
    ],
    [
      "without the labels of its event",
      ({ event }) => Reflect.deleteProperty(event, "labels"),
      "missing:event.labels",
    ],
    [
      "of another repository",
      (record) => Object.assign(record.pull_request, { repository: "a/b" }),
      "mismatch:pull_request.repository",
    ],
    [
      "of a pull request merged as another commit",
      (record) => Object.assign(record.pull_request, { merged_as: other }),
      "mismatch:pull_request.merged_as",
    ],
    [
      "of a pull request against another base",
      (record) => Object.assign(record.pull_request, { base: other }),
      "mismatch:pull_request.base",
    ],
    [
      "of an earlier head of the pull request",
      (record) => Object.assign(record.merge, { head: other }),
      "mismatch:merge.head",
    ],
    [
      "of a merge into another base",
      (record) => Object.assign(record.merge, { base: other }),
      "mismatch:merge.base",
    ],
    [
      "that checked out other files",
      (record) => Object.assign(record.merge, { tree: other }),
      "mismatch:merge.tree",
    ],
    [
      "of another workflow",
      (record) => Object.assign(record.workflow, { path: "other.yml" }),
      "mismatch:workflow.path",
    ],
    [
      "of the workflow at another commit",
      (record) => Object.assign(record.workflow, { revision: other }),
      "mismatch:workflow.revision",
    ],
    [
      "with a short identifier",
      (record) => Object.assign(record.merge, { commit: "5".repeat(7) }),
      "missing:merge.commit",
    ],
    [
      "without one job",
      ({ jobs }) => jobs.splice(2, 1),
      "missing:jobs.browser-suite",
    ],
    [
      "with a job that has not ended",
      ({ jobs }) => Object.assign(jobs[1] ?? {}, { conclusion: null }),
      "missing:jobs.conclusion",
    ],
    [
      "with a job the workflow does not have",
      ({ jobs }) => jobs.push({ name: "deploy", conclusion: "success" }),
      "mismatch:jobs",
    ],
    ["with no job", ({ jobs }) => jobs.splice(0), "missing:jobs"],
  ];
  for (const [what, change, because] of wrong)
    it(`leaves the execution unknown for a run ${what}`, () => {
      const got = edited(change);
      expect(got).toMatchObject({ state: "unknown" });
      expect("because" in got ? got.because : []).toContain(because);
    });

  it("claims none of two runs of one change, nor one of another change", () => {
    const twice = { version: 1, runs: [run(), run()] };
    expect(recordedRun(twice, EXPECTED)).toEqual({
      state: "unknown",
      because: ["several:run"],
    });
    const elsewhere = { ...EXPECTED, head: sha("7"), tree: sha("8") };
    expect(recordedRun({ version: 1, runs: [run()] }, elsewhere)).toEqual({
      state: "unknown",
      because: ["missing:run"],
    });
  });

  it("takes no archive, and nothing of another form, for a run", () => {
    const none = { state: "unknown" as const, because: ["missing:run"] };
    expect(recordedRun(null, EXPECTED)).toEqual(none);
    expect(recordedRun({ version: 1, runs: [] }, EXPECTED)).toEqual(none);
    expect(recordedRun({ version: 1, runs: [null, 3] }, EXPECTED)).toEqual(
      none,
    );
    for (const archive of [
      [run()],
      { version: 2, runs: [run()] },
      { version: 1, runs: Array.from({ length: 5_001 }, run) },
    ])
      expect(recordedRun(archive, EXPECTED)).toEqual({
        state: "unknown",
        because: ["unreadable:archive"],
      });
  });
});
