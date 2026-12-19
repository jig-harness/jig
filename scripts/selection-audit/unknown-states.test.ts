// Scope: states of a workflow run the selection audit does not recognise or
// cannot read leave the evidence incomplete, never clean: a job status GitHub
// does not report, a step whose outcome is unknown, a producer still running,
// a job whose steps are not listed, a producer a workflow names differently
// from its display name, and a producer the replayed revision's own workflow
// names differently from the current one.
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { parseRunJobList } from "../nightly/results.ts";
import {
  cleanupTemporary,
  createFixtureRepo,
  gitRun,
  tempDir,
  writeFiles,
} from "./audit-fixtures.ts";
import type { ComputedSelection } from "./compare.ts";
import {
  type AuditFailures,
  configuredProducerJob,
  failedProducersFromRun,
  MAIN_PRODUCER_STEP,
  producerEvidenceGaps,
} from "./records.ts";
import {
  githubFullRunFetcher,
  producerJobsAtRevision,
  replayCommits,
} from "./replay.ts";

afterAll(cleanupTemporary);

const listing =
  (list: unknown[]): GhTransport =>
  () => ({
    ok: true,
    stdout: JSON.stringify({ total_count: list.length, jobs: list }),
    stderr: "",
  });

const LEG = "gates (linux, tests 1)";

const recorded = (job: string, steps = 1): AuditFailures => ({
  tests: [{ file: "a.test.ts", name: "a", job }],
  packages: [],
  unreadable: [],
  producers: [job],
  producerSteps: { [job]: steps },
  recordedGaps: [],
});

const failedJob = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: LEG,
  status: "completed",
  conclusion: "failure",
  steps: [{ name: "Run tests", conclusion: "failure" }],
  ...over,
});

function gapsFor(
  jobs: unknown[],
  failures: AuditFailures,
  configured: ((name: string) => boolean) | null = (name) => name === LEG,
) {
  const failed = failedProducersFromRun(
    "example/repo",
    "9",
    "1",
    listing(jobs),
    30_000,
    MAIN_PRODUCER_STEP,
    configured ?? undefined,
  );
  return { failed, gaps: producerEvidenceGaps(failures, failed, "the run's ") };
}

describe("a job status GitHub does not report", () => {
  test("the job listing names the job and the status it could not read", () => {
    const parsed = parseRunJobList(
      JSON.stringify({
        total_count: 1,
        jobs: [failedJob({ status: "teleported", conclusion: null })],
      }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.reason).toContain(LEG);
      expect(parsed.reason).toContain("teleported");
    }
  });

  test("every status GitHub reports is read", () => {
    for (const status of [
      "queued",
      "in_progress",
      "waiting",
      "requested",
      "pending",
    ])
      expect(
        parseRunJobList(
          JSON.stringify({
            total_count: 1,
            jobs: [failedJob({ status, conclusion: null })],
          }),
        ).ok,
      ).toBe(true);
  });

  test("a failed producer's run is incomplete evidence naming run, job and status", () => {
    const { failed, gaps } = gapsFor(
      [failedJob(), failedJob({ id: 2, name: "x", status: "teleported" })],
      recorded(LEG),
    );
    expect(failed.complete).toBe(false);
    expect(gaps.join("\n")).toContain("run 9");
    expect(gaps.join("\n")).toContain("job x");
    expect(gaps.join("\n")).toContain("teleported");
  });
});

describe("a step whose outcome is unknown", () => {
  const steps = (second: Record<string, unknown>) => [
    { name: "Run tests", conclusion: "failure" },
    { name: "Run website tests", ...second },
  ];

  test("a null conclusion beside a recorded failure is a gap naming the step", () => {
    const { gaps } = gapsFor(
      [failedJob({ steps: steps({ conclusion: null }) })],
      recorded(LEG, 1),
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("Run website tests");
    expect(gaps[0]).toContain(LEG);
    expect(gaps[0]).toContain("run 9");
  });

  test("an absent conclusion is a gap naming the step", () => {
    const { gaps } = gapsFor(
      [failedJob({ steps: steps({}) })],
      recorded(LEG, 1),
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("Run website tests");
  });

  test("a conclusion GitHub does not report, or a step not completed, is a gap", () => {
    for (const second of [
      { conclusion: "exploded" },
      { conclusion: "success", status: "in_progress" },
    ])
      expect(
        gapsFor([failedJob({ steps: steps(second) })], recorded(LEG, 1)).gaps,
      ).toEqual(
        expect.arrayContaining([expect.stringContaining("Run website tests")]),
      );
  });

  test("steps that all ended with a reported conclusion are no gap", () => {
    const { gaps } = gapsFor(
      [
        failedJob({
          steps: steps({ conclusion: "skipped", status: "completed" }),
        }),
      ],
      recorded(LEG, 1),
    );
    expect(gaps).toEqual([]);
  });

  test("a failed producer whose listing has no steps has unknown step outcomes", () => {
    const { failed, gaps } = gapsFor(
      [failedJob({ steps: undefined })],
      recorded(LEG, 1),
    );
    expect(failed.names).toEqual([LEG]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain(LEG);
  });

  test("a failed producer with an empty step list never started and has no unknown step", () => {
    const { failed, gaps } = gapsFor(
      [failedJob({ steps: [] })],
      recorded(LEG, 0),
    );
    expect(failed.neverStarted).toEqual([LEG]);
    expect(gaps.join("\n")).not.toContain("unread");
    expect(gaps.every((gap) => gap.includes("never started"))).toBe(true);
  });
});

describe("a producer whose own state is unknown", () => {
  test("a completed producer with a conclusion GitHub does not report is a gap", () => {
    const { gaps } = gapsFor(
      [failedJob({ conclusion: "exploded" })],
      recorded(LEG, 1),
    );
    expect(gaps.join("\n")).toContain("exploded");
    expect(gaps.join("\n")).toContain(LEG);
  });

  test("a producer still running, named by the workflow or by its record step, is a gap", () => {
    const running = failedJob({
      status: "in_progress",
      conclusion: null,
      steps: [{ name: "Run tests", conclusion: null }],
    });
    const named = gapsFor([running], recorded(LEG, 0), (n) => n === LEG);
    expect(named.gaps.join("\n")).toContain(LEG);
    expect(named.gaps.join("\n")).toContain("in_progress");
    const listed = gapsFor(
      [
        {
          ...running,
          steps: [{ name: MAIN_PRODUCER_STEP, conclusion: null }],
        },
      ],
      recorded(LEG, 0),
      null,
    );
    expect(listed.gaps.join("\n")).toContain(LEG);
  });

  test("a job in progress that is not known to be a producer is no gap", () => {
    const running = failedJob({
      status: "in_progress",
      conclusion: null,
      steps: [{ name: "Audit", conclusion: null }],
    });
    expect(
      gapsFor([running], recorded("other"), (n) => n === "other").gaps,
    ).toEqual([]);
    // Without a readable workflow the job is not positively identified.
    expect(gapsFor([running], recorded("other"), null).gaps).toEqual([]);
  });

  test("a failed job that cannot be told from a producer is a gap, not a producer", () => {
    const { failed, gaps } = gapsFor([failedJob()], recorded(LEG, 1), null);
    expect(failed.names).toEqual([]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain(LEG);
    expect(gaps[0]).toContain("no definition of its workflow");
    expect(gaps[0]).toContain("run 9");
  });

  test("passing jobs and failed jobs known not to be producers add no gap", () => {
    const passing = failedJob({
      id: 2,
      name: "passing",
      conclusion: "success",
      steps: [{ name: "Run tests", conclusion: null }],
    });
    const aggregate = failedJob({ id: 3, name: "gates" });
    expect(
      gapsFor(
        [passing, aggregate],
        recorded("other"),
        (name) => name === "other",
      ).gaps,
    ).toEqual([]);
  });
});

describe("a producer a workflow does not give a display name", () => {
  const write = (jobs: string[]): string => {
    const file = join(tempDir("jig-unnamed-jobs-"), "gates.yml");
    writeFileSync(file, `jobs:\n${jobs.join("\n")}\n`);
    return file;
  };
  const step = `      - name: ${MAIN_PRODUCER_STEP}`;

  test("a matrix job with no name is named by its id and the matrix values", () => {
    const file = write([
      "  gates:",
      "    strategy:",
      "      matrix:",
      "        part: [a, b]",
      "    steps:",
      step,
      "  packages:",
      "    name: packages (linux)",
      "    steps:",
      step,
    ]);
    const matches = configuredProducerJob(file, MAIN_PRODUCER_STEP);
    expect(matches?.("gates (a)")).toBe(true);
    expect(matches?.("gates")).toBe(true);
    expect(matches?.("packages (linux)")).toBe(true);
    expect(matches?.("other (a)")).toBe(false);
  });

  test("a matrix job whose name has no expression shows the matrix values after it", () => {
    const file = write([
      "  gates:",
      "    name: tests",
      "    strategy:",
      "      matrix:",
      "        part: [a, b]",
      "    steps:",
      step,
    ]);
    const matches = configuredProducerJob(file, MAIN_PRODUCER_STEP);
    expect(matches?.("tests (a, b)")).toBe(true);
    expect(matches?.("tests")).toBe(true);
    expect(matches?.("tests-other")).toBe(false);
  });

  test("a job whose strategy is an expression may be a matrix", () => {
    const file = write([
      "  gates:",
      `    strategy: ${"$"}{{ fromJSON(needs.areas.outputs.strategy) }}`,
      "    steps:",
      step,
    ]);
    const matches = configuredProducerJob(file, MAIN_PRODUCER_STEP);
    expect(matches?.("gates (a)")).toBe(true);
  });

  test("a scalar non-string name is its string form, a null or empty name is the id", () => {
    const file = write([
      "  one:",
      "    name: 5",
      "    steps:",
      step,
      "  two:",
      "    name:",
      "    steps:",
      step,
      "  three:",
      '    name: ""',
      "    steps:",
      step,
    ]);
    const matches = configuredProducerJob(file, MAIN_PRODUCER_STEP);
    for (const name of ["5", "two", "three"])
      expect(matches?.(name)).toBe(true);
  });

  test("a producer that cannot be named, or a job entry that is not an object, leaves the definition unreadable", () => {
    expect(
      configuredProducerJob(
        write(["  a:", "    name: [x]", "    steps:", step]),
        MAIN_PRODUCER_STEP,
      ),
    ).toBeUndefined();
    expect(
      configuredProducerJob(
        write(["  a:", "    name: ok", "    steps:", step, "  b: 5"]),
        MAIN_PRODUCER_STEP,
      ),
    ).toBeUndefined();
  });

  test("a failed unnamed matrix leg whose listing ends before the record step is still compared", () => {
    const file = write([
      "  gates:",
      "    strategy:",
      "      matrix:",
      "        part: [a, b]",
      "    steps:",
      step,
      "  packages:",
      "    name: packages (linux)",
      "    steps:",
      step,
    ]);
    const { failed, gaps } = gapsFor(
      [failedJob({ name: "gates (a)" })],
      recorded("packages (linux)"),
      configuredProducerJob(file, MAIN_PRODUCER_STEP),
    );
    expect(failed.names).toEqual(["gates (a)"]);
    expect(gaps.join("\n")).toContain("gates (a) produced no failure records");
  });
});

describe("a replay reads each commit's own workflow definition", () => {
  const WORKFLOW = "  gates:\n    name: %NAME%\n    steps:\n";
  const workflow = (name: string): string =>
    `jobs:\n${WORKFLOW.replace("%NAME%", name)}      - name: ${MAIN_PRODUCER_STEP}\n`;
  const OLD = "gates (linux, tests 1)";
  const RENAMED = "checks (linux, tests 1)";
  const OTHER = "gates (linux, checks)";
  const emptySelection: ComputedSelection = {
    changedFiles: [],
    areas: [],
    wholeTestSuite: false,
    testDirs: [],
    testFiles: [],
    separateSuiteDirs: [],
    selectedSeparateSuiteDirs: [],
    allPackages: false,
    packages: [],
    packageTasks: [],
  };

  /** A repository whose replayed commit names its producer OLD and whose head renames it. */
  function repoWith(replayedWorkflow: string | undefined) {
    const repo = createFixtureRepo();
    const parent = gitRun(repo, ["rev-parse", "HEAD"]);
    if (replayedWorkflow !== undefined)
      writeFiles(repo, { ".github/workflows/gates.yml": replayedWorkflow });
    writeFiles(repo, { "src/alpha/a.ts": "export const alpha = 2;\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-qm", "feat: replayed"]);
    const sha = gitRun(repo, ["rev-parse", "HEAD"]);
    writeFiles(repo, {
      ".github/workflows/gates.yml": workflow(RENAMED),
    });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-qm", "chore: rename the producer"]);
    return { repo, candidate: { sha, parent, subject: "feat: replayed" } };
  }

  const api: GhTransport = (args) => {
    const path = args[0] ?? "";
    const body = path.includes("/jobs")
      ? {
          total_count: 2,
          jobs: [
            failedJob({ id: 1, name: OLD }),
            failedJob({
              id: 2,
              name: OTHER,
              steps: [
                { name: "Run tests", conclusion: "failure" },
                { name: MAIN_PRODUCER_STEP, conclusion: "success" },
              ],
            }),
          ],
        }
      : path.includes("/artifacts")
        ? {
            total_count: 1,
            artifacts: [{ id: 7, name: "selection-audit-results-x" }],
          }
        : {
            total_count: 1,
            workflow_runs: [
              {
                id: 5,
                status: "completed",
                conclusion: "failure",
                run_attempt: 1,
              },
            ],
          };
    return { ok: true, stdout: JSON.stringify(body), stderr: "" };
  };
  const download = () => ({
    failures: recorded(OTHER),
    gaps: [] as string[],
  });

  function replay(
    repo: string,
    candidate: { sha: string; parent: string; subject: string },
  ) {
    const fetcher = githubFullRunFetcher(
      "example/repo",
      api,
      "token",
      producerJobsAtRevision(
        repo,
        ".github/workflows/gates.yml",
        MAIN_PRODUCER_STEP,
      ),
      { download },
    );
    return replayCommits(
      repo,
      [candidate],
      fetcher,
      new Map([[candidate.sha, emptySelection]]),
    );
  }

  test("a producer the head renamed is still compared by the name its commit gave it", () => {
    const { repo, candidate } = repoWith(workflow(OLD));
    const result = replay(repo, candidate);
    expect(result.unverified).toHaveLength(1);
    expect(result.unverified[0]?.reason).toContain(OLD);
    expect(result.unverified[0]?.reason).toContain(
      "produced no failure records",
    );
  });

  test("a commit whose workflow cannot be read leaves the failed job unverified, naming it", () => {
    const { repo, candidate } = repoWith(undefined);
    const result = replay(repo, candidate);
    expect(result.unverified).toHaveLength(1);
    expect(result.unverified[0]?.reason).toContain(OLD);
    expect(result.unverified[0]?.reason).toContain(
      "no definition of its workflow",
    );
  });
});
