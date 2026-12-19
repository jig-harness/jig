// Scope: a required package task whose outcome the run cannot show keeps the
// evidence incomplete, however another task failed. Turbo runs with
// `--continue`, so one task can write a failed record while another crashes
// before writing any: the run summary's per-task executions say what each did,
// and a task turbo skipped because a dependency failed is explained by it.
import { describe, expect, test } from "bun:test";
import {
  extractPackageRun,
  turboFailedFinding,
} from "../../tools/packages/audit-record.ts";
import { parseExecutions } from "../../tools/packages/turbo.ts";

const FAILED = { package: "@jig/hub", task: "replay" };
const OTHER = { package: "@jig/hub-tunnel", task: "replay" };
const required = [FAILED, OTHER];

const record = (status: "passed" | "failed", key = FAILED) => ({
  ...key,
  inputDigest: "d",
  status,
  cases: 1,
  skipped: 0,
});

const ids = (run: ReturnType<typeof extractPackageRun>) =>
  run.packages.map((p) => `${p.package}#${p.task}`);

describe("a required task with no record and no execution result", () => {
  test("is a gap naming the task, beside another task's failed record", () => {
    const run = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [record("failed")],
      required,
      ranStatus: 1,
      executions: [{ ...FAILED, failed: true }],
      dependencies: {},
    });
    expect(ids(run)).toEqual(["@jig/hub#replay", "@jig/hub-tunnel#replay"]);
    expect(run.unparsed).toHaveLength(1);
    expect(run.unparsed[0]).toContain("@jig/hub-tunnel#replay");
  });

  test("is a gap when the executions could not be read", () => {
    const run = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [record("failed")],
      required,
      ranStatus: 1,
      executions: undefined,
    });
    expect(run.unparsed).toHaveLength(1);
    expect(run.unparsed[0]).toContain("@jig/hub-tunnel#replay");
  });

  test("is a named failure, not a gap, when its execution failed", () => {
    const run = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [record("failed")],
      required,
      ranStatus: 1,
      executions: [
        { ...FAILED, failed: true },
        { ...OTHER, failed: true },
      ],
      dependencies: {},
    });
    expect(ids(run)).toEqual(["@jig/hub#replay", "@jig/hub-tunnel#replay"]);
    expect(run.unparsed).toEqual([]);
  });

  test("a failed execution of a task outside the required list is a named failure and explains the exit", () => {
    const outside = { package: "@jig/protocol", task: "build" };
    const run = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [],
      required: [],
      ranStatus: 1,
      executions: [{ ...outside, failed: true }],
      dependencies: {},
    });
    expect(ids(run)).toEqual(["@jig/protocol#build"]);
    expect(run.unparsed).toEqual([]);
  });

  test("a dependent skipped after its dependency failed is no gap", () => {
    const run = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [],
      required: [{ package: "@jig/hub", task: "build" }, OTHER],
      ranStatus: 1,
      executions: [{ package: "@jig/hub", task: "build", failed: true }],
      dependencies: {
        "@jig/hub-tunnel#replay": ["@jig/hub-tunnel#build"],
        "@jig/hub-tunnel#build": ["@jig/hub#build"],
      },
    });
    expect(run.unparsed).toEqual([]);
  });

  test("a task turbo started whose result is unreadable is a gap, even behind a failed dependency", () => {
    const run = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [],
      required: [{ package: "@jig/hub", task: "build" }, OTHER],
      ranStatus: 1,
      executions: [
        { package: "@jig/hub", task: "build", failed: true },
        { ...OTHER, failed: undefined },
      ],
      dependencies: { "@jig/hub-tunnel#replay": ["@jig/hub#build"] },
    });
    expect(run.unparsed).toEqual([
      "@jig/hub-tunnel#replay has no evidence record and no execution result (turbo exited 1)",
    ]);
  });

  test("a dependent whose dependencies all passed is still a gap", () => {
    const run = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [],
      required: [{ package: "@jig/hub", task: "build" }, OTHER],
      ranStatus: 1,
      executions: [
        { package: "@jig/hub", task: "build", failed: false },
        { package: "@jig/other", task: "build", failed: true },
      ],
      dependencies: { "@jig/hub-tunnel#replay": ["@jig/hub#build"] },
    });
    expect(run.unparsed.join("\n")).toContain("@jig/hub-tunnel#replay");
  });

  test("a task skipped after a dependency's failed record is no gap", () => {
    const run = extractPackageRun({
      findings: [turboFailedFinding(1)],
      evidence: [record("failed", { package: "@jig/hub", task: "build" })],
      required: [{ package: "@jig/hub", task: "build" }, OTHER],
      ranStatus: 1,
      executions: [],
      dependencies: { "@jig/hub-tunnel#replay": ["@jig/hub#build"] },
    });
    expect(run.unparsed).toEqual([]);
  });

  test("is no gap when turbo succeeded", () => {
    const run = extractPackageRun({
      findings: [],
      evidence: [],
      required,
      ranStatus: 0,
      executions: undefined,
    });
    expect(run.unparsed).toEqual([]);
  });
});

describe("turbo's run summary", () => {
  const entry = (execution?: unknown) => ({ ...FAILED, execution });

  test("an exit code or an error says how a task ended, anything else does not", () => {
    const ended = (execution?: unknown) =>
      parseExecutions({ tasks: [entry(execution)] })?.[0]?.failed;
    expect(ended({ exitCode: 0 })).toBe(false);
    expect(ended({ exitCode: 137 })).toBe(true);
    expect(ended({ error: "could not start" })).toBe(true);
    for (const unread of [
      undefined,
      null,
      {},
      { exitCode: "0" },
      { exitCode: 0, error: { code: 1 } },
    ])
      expect(ended(unread)).toBeUndefined();
  });

  test("a summary with no task list, or an entry that names no task, is unreadable", () => {
    for (const summary of [
      null,
      {},
      { tasks: [entry({ exitCode: 0 }), { execution: { exitCode: 1 } }] },
    ])
      expect(parseExecutions(summary)).toBeUndefined();
  });
});
