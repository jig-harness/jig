// Scope: the selection audit's evidence gaps, where a miss could read as clean:
// a leg that never started, a test file that failed to load, package failures
// that could not be read or collided by name, a tracking issue whose native
// fields were not set, and a replay lookup that failed.
import { afterAll, describe, expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import {
  extractPackageRun,
  turboFailedFinding,
} from "../../tools/packages/audit-record.ts";
import type { ComputedSelection } from "./compare.ts";
import { cleanupTemporary, tempDir } from "./audit-fixtures.ts";
import {
  failedProducersFromRun,
  MAIN_PRODUCER_STEP,
  producerEvidenceGaps,
  readAuditFailures,
  recordPackageFailures,
} from "./records.ts";
import { normalizePath, recordTestFailures } from "./failure-record.ts";
import { githubFullRunFetcher, replayCommits } from "./replay.ts";
import {
  githubSelectionTracking,
  PRIORITY_FIELD,
  reconcileSelectionMissIssue,
} from "./tracking.ts";

afterAll(cleanupTemporary);

const REPORT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="2" failures="1">
  <testsuite name="lib/a.test.ts" file="lib/a.test.ts" tests="2" failures="1">
    <testcase name="fails" classname="" file="lib/a.test.ts">
      <failure type="Error" message="no">no</failure>
    </testcase>
    <testcase name="passes" classname="" file="lib/a.test.ts" />
  </testsuite>
</testsuites>
`;

const jobs =
  (list: unknown[]): GhTransport =>
  () => ({
    ok: true,
    stdout: JSON.stringify({ total_count: list.length, jobs: list }),
    stderr: "",
  });

describe("a leg that never started", () => {
  test("a failed job with no steps is a producer that left no record", () => {
    const api = jobs([
      {
        id: 1,
        name: "gates (linux, tests 1)",
        status: "completed",
        conclusion: "failure",
        steps: [],
      },
      {
        id: 2,
        name: "gates",
        status: "completed",
        conclusion: "failure",
        steps: [{ name: "Require every selected job", conclusion: "failure" }],
      },
    ]);
    const failed = failedProducersFromRun(
      "example/repo",
      "9",
      "1",
      api,
      30_000,
      MAIN_PRODUCER_STEP,
      (name) => name.startsWith("gates (linux, "),
    );
    expect(failed.names).toEqual(["gates (linux, tests 1)"]);
    const failures = readAuditFailures({ auditDir: tempDir() });
    expect(producerEvidenceGaps(failures, failed)).toEqual([
      "failed job gates (linux, tests 1) produced no failure records",
    ]);
  });
});

describe("a test file that fails to load", () => {
  const recorded = (summary: Parameters<typeof recordTestFailures>[2]) => {
    const dir = tempDir("jig-load-");
    const report = join(dir, "junit.xml");
    writeFileSync(report, REPORT);
    recordTestFailures(
      report,
      { JIG_SELECTION_AUDIT_RESULTS: dir, JIG_SELECTION_AUDIT_PRODUCER: "leg" },
      summary,
    );
    return readAuditFailures({ auditDir: dir });
  };

  test("an error outside any test is recorded beside the ordinary failure", () => {
    const failures = recorded({ fail: 2, error: 1 });
    expect(failures.tests.map((t) => t.name)).toEqual(["fails"]);
    expect(failures.recordedGaps).toEqual([
      "leg: bun counted 2 failure(s) but the report lists 1",
      "leg: bun reported 1 error(s) outside any test, such as a test file that failed to load",
    ]);
    expect(
      producerEvidenceGaps(failures, { names: ["leg"], complete: true }),
    ).toEqual([
      "failure the records could not name: leg: bun counted 2 failure(s) but the report lists 1",
      "failure the records could not name: leg: bun reported 1 error(s) outside any test, such as a test file that failed to load",
    ]);
  });

  test("a missing summary is recorded, and an agreeing one is not", () => {
    expect(recorded(null).recordedGaps).toEqual([
      "leg: bun's closing summary is missing from its output",
    ]);
    expect(recorded({ fail: 1, error: 0 }).recordedGaps).toEqual([]);
    expect(recorded(undefined).recordedGaps).toEqual([]);
  });

  test("a summary that counts fewer failures than the report lists is a gap too", () => {
    expect(recorded({ fail: 0, error: 0 }).recordedGaps).toEqual([
      "leg: bun counted 0 failure(s) but the report lists 1",
    ]);
  });

  test("a load error with no failing case still leaves a record", () => {
    const dir = tempDir("jig-load-only-");
    const report = join(dir, "junit.xml");
    writeFileSync(
      report,
      '<testsuites><testsuite name="a"><testcase name="ok" /></testsuite></testsuites>',
    );
    recordTestFailures(
      report,
      { JIG_SELECTION_AUDIT_RESULTS: dir, JIG_SELECTION_AUDIT_PRODUCER: "leg" },
      { fail: 1, error: 1 },
    );
    const failures = readAuditFailures({ auditDir: dir });
    expect(failures.tests).toEqual([]);
    expect(failures.producers).toEqual(["leg"]);
    expect(failures.recordedGaps).toHaveLength(2);
  });
});

describe("package failures", () => {
  const required = [
    { package: "@jig/hub", task: "replay" },
    { package: "@jig/hub-tunnel", task: "replay" },
  ];
  const taskFinding = (
    key: { package: string; task: string } | undefined,
    overrides: { rule?: string; problem?: string } = {},
  ) => ({
    rule: overrides.rule ?? "obligation-handler-not-reached",
    problem:
      overrides.problem ??
      `the replay suite of obligation ob-1 in ${key?.package ?? "@jig/hub"} does not import handler.ts`,
    remedy: "import it",
    ...(key ? { package: key.package, task: key.task } : {}),
  });
  const run = (finding: ReturnType<typeof taskFinding>) =>
    extractPackageRun({
      findings: [finding],
      evidence: [],
      required,
      ranStatus: 0,
    });

  test("a finding's structured task identity records its failure, whatever its prose says", () => {
    const recorded = run(
      taskFinding(
        { package: "@jig/hub-tunnel", task: "replay" },
        {
          problem:
            "the replay suite of obligation @jig/hub#replay in @jig/hub-tunnel does not import handler.ts",
        },
      ),
    );
    expect(recorded.packages).toEqual([
      expect.objectContaining({ package: "@jig/hub-tunnel", task: "replay" }),
    ]);
    expect(recorded.unparsed).toEqual([]);
  });

  test("a failing finding naming no required task is preserved as unparsed", () => {
    const none = run(taskFinding(undefined));
    expect(none.packages).toEqual([]);
    expect(none.unparsed).toEqual([
      "obligation-handler-not-reached: the replay suite of obligation ob-1 in @jig/hub does not import handler.ts",
    ]);
    for (const key of [
      { package: "@jig/other", task: "replay" },
      { package: "@jig/hub", task: "nope" },
    ]) {
      const result = run(taskFinding(key));
      expect(result.packages).toEqual([]);
      expect(result.unparsed).toHaveLength(1);
    }
  });

  test("failing findings that cannot be compared stay gaps beside the task failures", () => {
    const result = extractPackageRun({
      findings: [
        {
          rule: "obligation-handler-missing",
          problem:
            "obligation ob-1 points at handler.ts, which no longer exists (moved or deleted)",
          remedy: "point the obligation at the handler's new path",
        },
        {
          rule: "evidence-failed",
          problem: "@jig/hub#replay reported failed",
          remedy: "fix",
          package: "@jig/hub",
          task: "replay",
        },
      ],
      evidence: [],
      required,
      ranStatus: 0,
    });
    expect(result.packages).toEqual([
      expect.objectContaining({ package: "@jig/hub", task: "replay" }),
    ]);
    expect(result.unparsed).toEqual([
      "obligation-handler-missing: obligation ob-1 points at handler.ts, which no longer exists (moved or deleted)",
    ]);
  });

  test("an unreadable evidence file is a gap beside the task failures", () => {
    const result = extractPackageRun({
      findings: [
        {
          rule: "evidence-unreadable",
          problem: "an evidence file cannot be read as evidence: x.json",
          remedy: "rerun",
        },
        {
          rule: "evidence-failed",
          problem: "@jig/hub#replay reported failed",
          remedy: "fix",
          package: "@jig/hub",
          task: "replay",
        },
      ],
      evidence: [],
      required,
      ranStatus: 0,
    });
    expect(result.packages).toHaveLength(1);
    expect(result.unparsed).toEqual([
      "evidence-unreadable: an evidence file cannot be read as evidence: x.json",
    ]);
  });

  test("turbo's failure summary is explained by the failed task, not a gap", () => {
    const result = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [
        {
          package: "@jig/hub",
          task: "replay",
          inputDigest: "d",
          status: "failed",
          cases: 1,
          skipped: 0,
        },
      ],
      required,
      ranStatus: 1,
      // The second task wrote no record, but turbo's run summary shows it ran
      // and failed.
      executions: [
        { package: "@jig/hub", task: "replay", failed: true },
        { package: "@jig/hub-tunnel", task: "replay", failed: true },
      ],
      dependencies: {},
    });
    expect(result.packages.map((p) => `${p.package}#${p.task}`)).toEqual([
      "@jig/hub#replay",
      "@jig/hub-tunnel#replay",
    ]);
    expect(result.unparsed).toEqual([]);
  });

  test("turbo's failure summary stays a gap when no task failure explains it", () => {
    const passed = required.map((key) => ({
      ...key,
      inputDigest: "d",
      status: "passed" as const,
      cases: 1,
      skipped: 0,
    }));
    const result = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: passed,
      required,
      ranStatus: 1,
    });
    expect(result.packages).toEqual([]);
    expect(result.unparsed).toEqual([
      "task-failed: turbo exited 1: at least one task failed",
    ]);
  });

  test("turbo's failure summary stays a gap when turbo failed before any task recorded evidence", () => {
    const result = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [],
      required,
      ranStatus: 1,
    });
    expect(result.packages).toHaveLength(2);
    expect(result.unparsed).toEqual([
      "@jig/hub#replay has no evidence record and no execution result (turbo exited 1)",
      "@jig/hub-tunnel#replay has no evidence record and no execution result (turbo exited 1)",
      "task-failed: turbo exited 1: at least one task failed",
    ]);
  });

  test("a finding's words are written as literal code, never as a live link", () => {
    const dir = tempDir("jig-literal-");
    recordPackageFailures(
      {
        findings: [
          taskFinding(undefined, {
            problem: "see [x](https://example.invalid) @someone `tick`",
          }),
        ],
        evidence: [],
        required,
        ranStatus: 0,
      },
      { JIG_SELECTION_AUDIT_RESULTS: dir },
    );
    expect(readAuditFailures({ auditDir: dir }).recordedGaps).toEqual([
      "package task failure not recognised: `` obligation-handler-not-reached: see [x](https://example.invalid) @someone `tick` ``",
    ]);
  });

  test("an unparsed failure is written as a gap and read back as incomplete evidence", () => {
    const dir = tempDir("jig-unparsed-");
    recordPackageFailures(
      {
        findings: [
          taskFinding(undefined, {
            problem: "a handler nobody named lacks handler.ts",
          }),
        ],
        evidence: [],
        required,
        ranStatus: 0,
      },
      { JIG_SELECTION_AUDIT_RESULTS: dir, JIG_SELECTION_AUDIT_PRODUCER: "leg" },
    );
    const failures = readAuditFailures({ auditDir: dir });
    expect(failures.packages).toEqual([]);
    expect(failures.recordedGaps).toEqual([
      "leg: package task failure not recognised: `obligation-handler-not-reached: a handler nobody named lacks handler.ts`",
    ]);
  });
});

describe("the tracking issue's native fields", () => {
  const created = { number: 7, node_id: "I_node", title: "t", body: "b" };
  const transport = (
    failures: { type?: boolean; priority?: boolean },
    calls: string[][],
    response?: ReturnType<GhTransport>,
  ): GhTransport => {
    return (args) => {
      calls.push(args);
      const endpoint = args[0] ?? "";
      if (endpoint.startsWith("repos/example/repo/issues?"))
        return { ok: true, stdout: "[]", stderr: "" };
      if (args.includes("POST") && endpoint === "repos/example/repo/issues")
        return { ok: true, stdout: JSON.stringify(created), stderr: "" };
      if (args.includes("PATCH"))
        return failures.type
          ? { ok: false, stdout: "", stderr: "type not enabled" }
          : { ok: true, stdout: "{}", stderr: "" };
      if (endpoint === "graphql") {
        const query = args.find((a) => a.startsWith("query=")) ?? "";
        // Only the issue-field mutation is answered as a success, so a query
        // that drops the update or sets another operation cannot pass.
        if (
          !/updateIssue\(/.test(query) ||
          !/issueFieldUpdates: \[\{fieldName: \$field, operation: SET, value: \$value\}\]/.test(
            query,
          )
        )
          return { ok: false, stdout: "", stderr: "not the field mutation" };
        return failures.priority
          ? {
              ok: true,
              stdout: '{"errors":[{"message":"no field"}]}',
              stderr: "",
            }
          : (response ?? {
              ok: true,
              stdout: '{"data":{"updateIssue":{"issue":{"id":"I_node"}}}}',
              stderr: "",
            });
      }
      return { ok: false, stdout: "", stderr: `unexpected ${args.join(" ")}` };
    };
  };
  const create = (
    failures: { type?: boolean; priority?: boolean },
    response?: ReturnType<GhTransport>,
  ) => {
    const calls: string[][] = [];
    const port = githubSelectionTracking(
      "example/repo",
      "github-actions[bot]",
      transport(failures, calls, response),
    );
    return reconcileSelectionMissIssue(port, {
      hasMiss: true,
      report: "miss",
    }).then((result) => ({ result, calls }));
  };

  test("priority is set through the native field", async () => {
    const { result, calls } = await create({});
    expect(result.warnings).toBeUndefined();
    const graphql = calls.find((c) => c[0] === "graphql");
    expect(graphql).toContain("id=I_node");
    expect(PRIORITY_FIELD).toBe("Priority");
    expect(graphql).toContain("field=Priority");
    expect(graphql).toContain("value=High");
  });

  test("an empty, foreign or unreadable mutation answer is a warning", async () => {
    for (const stdout of [
      "",
      "not json",
      '{"data":{}}',
      '{"data":{"updateIssue":{"issue":{"id":"other"}}}}',
    ]) {
      const { result } = await create({}, { ok: true, stdout, stderr: "" });
      expect(result.action).toBe("created");
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings?.[0]).toContain("Priority field to High failed");
    }
  });

  test("a field update that outlasts its budget leaves the created issue and its report", async () => {
    const issue = { id: "7", title: "t", body: "b" };
    const result = await reconcileSelectionMissIssue(
      {
        listOpen: async () => [],
        create: async () => ({ ...issue, nodeId: "I_node" }),
        comment: async () => undefined,
        setFields: async () => {
          throw new Error("deadline spent");
        },
      },
      { hasMiss: true, report: "miss" },
    );
    expect(result.action).toBe("created");
    expect(result.issue).toEqual(issue);
    expect(result.warnings?.[0]).toContain("deadline spent");
  });

  test("a failed type update and a failed priority update are reported", async () => {
    const { result } = await create({ type: true, priority: true });
    expect(result.action).toBe("created");
    expect(result.issue?.id).toBe("7");
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings?.[0]).toContain("type not enabled");
    expect(result.warnings?.[1]).toContain("no field");
  });
});

describe("an open tracking issue that lacks native fields", () => {
  const issue = { id: "7", title: "t", body: "b" };
  const content = {
    title: "t",
    body: "b",
    labels: [],
    type: "Bug",
    priority: "High" as const,
  };
  const repaired = (
    state: { type: unknown; values: unknown },
    graphqlRead = true,
  ) => {
    const calls: string[][] = [];
    const api: GhTransport = (args) => {
      calls.push(args);
      if (args[0] === "repos/example/repo/issues/7" && !args.includes("PATCH"))
        return {
          ok: true,
          stdout: JSON.stringify({ node_id: "I_node", type: state.type }),
          stderr: "",
        };
      if (args[0] === "repos/example/repo/issues/7")
        return { ok: true, stdout: "{}", stderr: "" };
      const query = args.find((a) => a.startsWith("query=")) ?? "";
      if (query.includes("issueFieldValues"))
        return graphqlRead
          ? { ok: true, stdout: JSON.stringify(state.values), stderr: "" }
          : { ok: false, stdout: "", stderr: "HTTP 502" };
      return {
        ok: true,
        stdout: '{"data":{"updateIssue":{"issue":{"id":"I_node"}}}}',
        stderr: "",
      };
    };
    const port = githubSelectionTracking("example/repo", "bot", api);
    return port
      .repairFields?.(issue, content)
      .then((warnings) => ({ warnings, calls }));
  };
  const values = (nodes: unknown[], more = false) => ({
    data: {
      node: { issueFieldValues: { pageInfo: { hasNextPage: more }, nodes } },
    },
  });
  const priority = {
    __typename: "IssueFieldSingleSelectValue",
    field: { name: "Priority" },
  };

  test("a missing type and priority are set", async () => {
    const out = await repaired({ type: null, values: values([]) });
    expect(out?.warnings).toEqual([]);
    expect(out?.calls.some((c) => c.includes("PATCH"))).toBe(true);
    expect(out?.calls.some((c) => c.includes("field=Priority"))).toBe(true);
  });

  test("a field someone set is left as it is", async () => {
    const out = await repaired({
      type: { name: "Task" },
      values: values([priority]),
    });
    expect(out?.warnings).toEqual([]);
    expect(out?.calls.some((c) => c.includes("PATCH"))).toBe(false);
    expect(out?.calls.some((c) => c.includes("field=Priority"))).toBe(false);
  });

  test("an unreadable or partial field list sets no priority and says so", async () => {
    const singleSelect = (field: unknown) => ({
      __typename: "IssueFieldSingleSelectValue",
      field,
    });
    for (const read of [
      repaired({ type: null, values: values([], true) }),
      repaired({ type: null, values: values([null]) }),
      repaired({ type: null, values: values([{}]) }),
      repaired({ type: null, values: values([singleSelect(null)]) }),
      repaired({ type: null, values: values([singleSelect({})]) }),
      repaired({ type: null, values: values([singleSelect({ name: 3 })]) }),
      repaired({ type: null, values: {} }),
      repaired({ type: null, values: {} }, false),
      repaired({
        type: null,
        values: { data: { node: { issueFieldValues: { nodes: [] } } } },
      }),
      repaired({
        type: null,
        values: { ...values([]), errors: [{ message: "partial" }] },
      }),
    ]) {
      const out = await read;
      expect(out?.warnings).toHaveLength(1);
      expect(out?.warnings?.[0]).toContain("Priority field failed");
      expect(out?.calls.some((c) => c.includes("field=Priority"))).toBe(false);
      // The type read was sound, so the missing type is still set.
      expect(out?.calls.some((c) => c.includes("PATCH"))).toBe(true);
    }
  });

  test("a response with no explicit type value proves nothing and sets nothing", async () => {
    for (const type of [undefined, "Bug", 3]) {
      const out = await repaired({ type, values: values([]) });
      expect(out?.warnings).toHaveLength(1);
      expect(out?.warnings?.[0]).toContain("native fields failed");
      expect(out?.calls.some((c) => c.includes("PATCH"))).toBe(false);
      expect(out?.calls.some((c) => c.includes("field=Priority"))).toBe(false);
    }
  });

  test("a value of another field type is not mistaken for an unreadable Priority", async () => {
    const out = await repaired({
      type: { name: "Task" },
      values: values([{ __typename: "IssueFieldTextValue" }]),
    });
    expect(out?.warnings).toEqual([]);
    expect(out?.calls.some((c) => c.includes("field=Priority"))).toBe(true);
  });

  test("reconcile carries a repair's warnings beside the comment", async () => {
    const result = await reconcileSelectionMissIssue(
      {
        listOpen: async () => [
          { ...issue, body: "<!-- jig:selection-audit-tracking-issue -->" },
        ],
        create: async () => issue,
        comment: async () => undefined,
        repairFields: async () => {
          throw new Error("deadline spent");
        },
      },
      { hasMiss: true, report: "miss" },
    );
    expect(result.action).toBe("commented");
    expect(result.warnings?.[0]).toContain("deadline spent");
  });
});

describe("a replay lookup that failed", () => {
  const sha = "a".repeat(40);
  const candidate = { sha, parent: "b".repeat(40), subject: "feat: x" };
  const selection: ComputedSelection = {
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

  const unverifiedReason = (api: GhTransport): string | undefined => {
    const fetcher = githubFullRunFetcher("example/repo", api, "token");
    const result = replayCommits(
      ".",
      [candidate],
      fetcher,
      new Map([[sha, selection]]),
    );
    return result.unverified[0]?.reason;
  };

  test("an API error looking up the run is an error with its stderr, not no run", () => {
    const api: GhTransport = () => ({
      ok: false,
      stdout: "",
      stderr: "HTTP 502 bad gateway",
    });
    const fetched = githubFullRunFetcher("example/repo", api, "token")(sha);
    expect(fetched.status).toBe("error");
    expect(fetched.error).toContain("HTTP 502 bad gateway");
    const reason = unverifiedReason(api);
    expect(reason).toContain("could not be looked up");
    expect(reason).toContain("HTTP 502 bad gateway");
    expect(reason).not.toContain("no completed gates.yml");
  });

  test("an API error listing artifacts is an error, not no artifacts", () => {
    const api: GhTransport = (args) =>
      (args[0] ?? "").includes("/artifacts")
        ? { ok: false, stdout: "", stderr: "rate limit exceeded" }
        : {
            ok: true,
            stdout: JSON.stringify({
              total_count: 1,
              workflow_runs: [
                { id: 5, status: "completed", conclusion: "failure" },
              ],
            }),
            stderr: "",
          };
    const fetched = githubFullRunFetcher("example/repo", api, "token")(sha);
    expect(fetched.status).toBe("error");
    expect(fetched.noArtifacts).toBeUndefined();
    expect(fetched.error).toContain("rate limit exceeded");
  });

  test("a run that does not exist is still missing", () => {
    const api: GhTransport = () => ({
      ok: true,
      stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }),
      stderr: "",
    });
    expect(githubFullRunFetcher("example/repo", api, "token")(sha).status).toBe(
      "missing",
    );
  });
});

describe("what a test run's record owes beyond its named failures", () => {
  const record = (
    junit: string | undefined,
    summary: Parameters<typeof recordTestFailures>[2],
    status: number | undefined,
  ) => {
    const dir = tempDir("jig-owed-");
    const report = join(dir, "junit.xml");
    if (junit !== undefined) writeFileSync(report, junit);
    recordTestFailures(
      report,
      { JIG_SELECTION_AUDIT_RESULTS: dir, JIG_SELECTION_AUDIT_PRODUCER: "leg" },
      summary,
      status,
    );
    return readAuditFailures({ auditDir: dir });
  };

  test("a missing or truncated report is recorded, not dropped", () => {
    for (const junit of [undefined, "<testsuites><testsuite"]) {
      const failures = record(junit, { fail: 1, error: 0 }, 1);
      expect(failures.tests).toEqual([]);
      expect(failures.producers).toEqual(["leg"]);
      expect(failures.recordedGaps.join("\n")).toContain(
        "leg: the test report could not be read",
      );
    }
  });

  test("two failed cases with one name are one failure, and not a gap", () => {
    const twice = REPORT.replace(
      '<testcase name="passes" classname="" file="lib/a.test.ts" />',
      '<testcase name="fails" classname="" file="lib/a.test.ts"><failure type="Error" message="no">no</failure></testcase>',
    );
    const failures = record(twice, { fail: 2, error: 0 }, 1);
    expect(failures.tests.map((t) => t.name)).toEqual(["fails"]);
    expect(failures.recordedGaps).toEqual([]);
  });

  test("an abnormal exit is never explained by the tests the report lists", () => {
    const failures = record(REPORT, { fail: 1, error: 0 }, 137);
    expect(failures.tests.map((t) => t.name)).toEqual(["fails"]);
    expect(failures.recordedGaps).toEqual([
      "leg: the suite exited 137, not 1, the status of failing tests: it was stopped or crashed",
    ]);
    expect(record(REPORT, { fail: 1, error: 0 }, 1).recordedGaps).toEqual([]);
  });
});

describe("a nightly result the classifier could not explain", () => {
  test("its unexplained detail is evidence beyond the failures it names", () => {
    const dir = tempDir("jig-nightly-detail-");
    writeFileSync(
      join(dir, "result.json"),
      JSON.stringify({
        job: "nightly (linux)",
        platform: "linux",
        status: 1,
        verdict: "new",
        newFailures: [{ file: "lib/a.test.ts", name: "fails" }],
        knownFailures: [],
        stale: [],
        detail: "bun reported 1 error(s) outside any test",
      }),
    );
    const failures = readAuditFailures({ nightlyDir: dir });
    expect(failures.tests.map((t) => t.name)).toEqual(["fails"]);
    expect(failures.recordedGaps).toEqual([
      "nightly (linux): `bun reported 1 error(s) outside any test`",
    ]);
  });
});

describe("a replay that is fed through any fetcher", () => {
  const sha = "c".repeat(40);
  const candidate = { sha, parent: "d".repeat(40), subject: "feat: y" };
  const selection: ComputedSelection = {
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
  const replayed = (api: GhTransport) =>
    replayCommits(
      ".",
      [candidate],
      githubFullRunFetcher("example/repo", api, "token"),
      new Map([[sha, selection]]),
    ).unverified[0]?.reason;

  test("a recorded gap beside a named failure keeps the comparison unverified, once", () => {
    const failures = {
      tests: [{ file: "lib/a.test.ts", name: "fails", job: "leg" }],
      packages: [],
      unreadable: ["bad.json"],
      producers: ["leg"],
      recordedGaps: ["leg: bun counted 2 failure(s) but the report lists 1"],
    };
    const result = replayCommits(
      ".",
      [candidate],
      () => ({ status: "failed", failures }),
      new Map([[sha, selection]]),
    );
    const reason = result.unverified[0]?.reason ?? "";
    expect(reason).toContain("bad.json could not be read");
    expect(reason.match(/bun counted 2 failure/g)).toHaveLength(1);
    expect(reason).not.toContain("held no failure records");
  });

  test("a gap-only record is not also reported as no records", () => {
    const result = replayCommits(
      ".",
      [candidate],
      () => ({
        status: "failed",
        failures: {
          tests: [],
          packages: [],
          unreadable: [],
          producers: ["leg"],
          recordedGaps: ["leg: a gap"],
        },
      }),
      new Map([[sha, selection]]),
    );
    expect(result.unverified[0]?.reason).not.toContain("no failure records");
    expect(result.unverified[0]?.reason).toContain("leg: a gap");
  });

  test("a malformed or incomplete listing never reads as a verdict", () => {
    const runs =
      (body: unknown): GhTransport =>
      () => ({
        ok: true,
        stdout: JSON.stringify(body),
        stderr: "",
      });
    const ok = { id: 4, status: "completed", conclusion: "success" };
    expect(
      replayed(runs({ total_count: 2, workflow_runs: [ok, { id: "x" }] })),
    ).toContain("malformed or incomplete");
    expect(replayed(runs({ total_count: 5, workflow_runs: [ok] }))).toContain(
      "malformed or incomplete",
    );
    expect(replayed(runs({ workflow_runs: [ok] }))).toContain(
      "malformed or incomplete",
    );
    for (const bad of [
      { ...ok, id: 4.5 },
      { ...ok, id: -4 },
      { ...ok, run_attempt: 0 },
      { ...ok, status: "teleported" },
      { ...ok, conclusion: null },
    ])
      expect(
        replayed(runs({ total_count: 1, workflow_runs: [bad] })),
      ).toContain("malformed or incomplete");
    expect(
      replayed(runs({ total_count: 2, workflow_runs: [ok, { ...ok }] })),
    ).toContain("malformed or incomplete");
    const artifacts =
      (list: unknown[], total: number): GhTransport =>
      (args) =>
        (args[0] ?? "").includes("/artifacts")
          ? {
              ok: true,
              stdout: JSON.stringify({ total_count: total, artifacts: list }),
              stderr: "",
            }
          : {
              ok: true,
              stdout: JSON.stringify({
                total_count: 1,
                workflow_runs: [
                  { id: 5, status: "completed", conclusion: "failure" },
                ],
              }),
              stderr: "",
            };
    expect(replayed(artifacts([{ id: 1 }], 1))).toContain(
      "malformed or incomplete",
    );
    expect(replayed(artifacts([], 3))).toContain("malformed or incomplete");
    expect(
      replayed(
        artifacts(
          [
            { id: 1, name: "a" },
            { id: 1, name: "a" },
          ],
          2,
        ),
      ),
    ).toContain("malformed or incomplete");
  });
});

describe("a failed job that never started", () => {
  test("a record under its name from an earlier attempt does not cover it", () => {
    const dir = tempDir("jig-attempt-");
    writeFileSync(
      join(dir, "test-failures-1.json"),
      JSON.stringify({
        kind: "test-failures",
        job: "leg",
        tests: [{ file: "lib/a.test.ts", name: "fails", job: "leg" }],
      }),
    );
    const failed = failedProducersFromRun(
      "example/repo",
      "9",
      "2",
      jobs([
        {
          id: 1,
          name: "leg",
          status: "completed",
          conclusion: "failure",
          steps: [],
        },
      ]),
      30_000,
      MAIN_PRODUCER_STEP,
    );
    expect(
      producerEvidenceGaps(readAuditFailures({ auditDir: dir }), failed),
    ).toEqual([
      "failed job leg never started in this attempt, so a failure record under its name is from an earlier one",
    ]);
  });
});

describe("scripts/test.ts with a test file that fails to load", () => {
  const root = resolve(import.meta.dir, "..", "..");
  const run = (files: Record<string, string>) => {
    const work = realpathSync(tempDir("jig-load-cli-"));
    const out = join(work, "out");
    const paths = Object.entries(files).map(([name, body]) => {
      const path = join(work, name);
      writeFileSync(path, body);
      return path;
    });
    const ran = spawnSync(
      process.execPath,
      [join(root, "scripts/test.ts"), ...paths],
      {
        cwd: root,
        env: {
          ...withoutLeakyGitEnv(process.env),
          RESOURCE_LOCK_BYPASS: "1",
          JIG_SELECTION_AUDIT_RESULTS: out,
          JIG_SELECTION_AUDIT_PRODUCER: "leg",
        },
      },
    );
    expectSpawnExit({ ...ran, exitCode: ran.status }, 1);
    return {
      failures: readAuditFailures({ auditDir: out }),
      // A fixture sits outside the repository, so a record names it in full.
      fileOf: (name: string) => normalizePath(join(work, name)),
    };
  };
  const failing =
    'import { expect, test } from "bun:test";\ntest("ordinary failure", () => expect(1).toBe(2));\n';
  const unloadable = 'import "./does-not-exist.ts";\n';

  test("the named failure and the load error are both recorded", () => {
    const { failures, fileOf } = run({
      "a-fail.test.ts": failing,
      "b-load.test.ts": unloadable,
    });
    expect(
      failures.tests
        .map(({ name, file }) => ({ name, file }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual([
      { name: "(unhandled error)", file: fileOf("b-load.test.ts") },
      { name: "ordinary failure", file: fileOf("a-fail.test.ts") },
    ]);
    expect(failures.recordedGaps).toEqual([
      "leg: bun reported 1 error(s) outside any test, such as a test file that failed to load",
    ]);
  });

  test("a load error alone still leaves a record that names the file", () => {
    const { failures, fileOf } = run({ "b-load.test.ts": unloadable });
    expect(failures.tests.map((t) => t.name)).toEqual(["(unhandled error)"]);
    expect(failures.tests[0]?.file).toBe(fileOf("b-load.test.ts"));
    expect(failures.producers).toEqual(["leg"]);
    expect(failures.recordedGaps.join("\n")).toContain(
      "error(s) outside any test",
    );
  });
});
