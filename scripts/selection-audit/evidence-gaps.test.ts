// Scope: the selection audit's evidence gaps, where a miss could read as clean:
// a leg that never started, a test file that failed to load, package failures
// that could not be read or collided by name, a tracking issue whose native
// fields were not set, and a replay lookup that failed.
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { extractPackageRun } from "../../tools/packages/audit-record.ts";
import type { ComputedSelection } from "./compare.ts";
import { cleanupTemporary, tempDir } from "./audit-fixtures.ts";
import {
  failedProducersFromRun,
  MAIN_PRODUCER_STEP,
  producerEvidenceGaps,
  readAuditFailures,
  recordPackageFailures,
  recordTestFailures,
} from "./records.ts";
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
        name: "gates (linux, tests 1)",
        status: "completed",
        conclusion: "failure",
        steps: [],
      },
      {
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
  const finding = (problem: string) => ({
    rule: "obligation-handler-not-reached",
    problem,
    remedy: "import it",
  });
  const run = (problem: string) =>
    extractPackageRun({
      findings: [finding(problem)],
      evidence: [],
      required,
      ranStatus: 0,
    });

  test("a package whose name prefixes another does not collide", () => {
    expect(
      run("the replay suite of ob-1 in @jig/hub-tunnel lacks handler.ts"),
    ).toEqual({
      packages: [
        expect.objectContaining({ package: "@jig/hub-tunnel", task: "replay" }),
      ],
      unparsed: [],
    });
    expect(
      run("the replay suite of ob-1 in @jig/hub lacks handler.ts.").packages,
    ).toEqual([expect.objectContaining({ package: "@jig/hub" })]);
  });

  test("a failure naming two packages, or none, is recorded as unparsed", () => {
    const both = run("ob-1 in @jig/hub and @jig/hub-tunnel lacks handler.ts");
    expect(both.packages).toEqual([]);
    expect(both.unparsed).toHaveLength(1);
    const none = run("a handler nobody named lacks handler.ts");
    expect(none.packages).toEqual([]);
    expect(none.unparsed).toEqual([
      "obligation-handler-not-reached: a handler nobody named lacks handler.ts",
    ]);
  });

  test("an unparsed failure is written as a gap and read back as incomplete evidence", () => {
    const dir = tempDir("jig-unparsed-");
    recordPackageFailures(
      {
        findings: [finding("a handler nobody named lacks handler.ts")],
        evidence: [],
        required,
        ranStatus: 0,
      },
      { JIG_SELECTION_AUDIT_RESULTS: dir, JIG_SELECTION_AUDIT_PRODUCER: "leg" },
    );
    const failures = readAuditFailures({ auditDir: dir });
    expect(failures.packages).toEqual([]);
    expect(failures.recordedGaps).toEqual([
      "leg: package task failure not recognised: obligation-handler-not-reached: a handler nobody named lacks handler.ts",
    ]);
  });
});

describe("the tracking issue's native fields", () => {
  const created = { number: 7, node_id: "I_node", title: "t", body: "b" };
  const transport = (
    failures: { type?: boolean; priority?: boolean },
    calls: string[][],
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
      if (endpoint === "graphql")
        return failures.priority
          ? {
              ok: true,
              stdout: '{"errors":[{"message":"no field"}]}',
              stderr: "",
            }
          : { ok: true, stdout: '{"data":{}}', stderr: "" };
      return { ok: false, stdout: "", stderr: `unexpected ${args.join(" ")}` };
    };
  };
  const create = (failures: { type?: boolean; priority?: boolean }) => {
    const calls: string[][] = [];
    const port = githubSelectionTracking(
      "example/repo",
      "github-actions[bot]",
      transport(failures, calls),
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
    expect(graphql).toContain(`field=${PRIORITY_FIELD}`);
    expect(graphql).toContain("value=High");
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
      stdout: JSON.stringify({ workflow_runs: [] }),
      stderr: "",
    });
    expect(githubFullRunFetcher("example/repo", api, "token")(sha).status).toBe(
      "missing",
    );
  });
});
