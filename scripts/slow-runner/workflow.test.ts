// Scope: the rights and inputs of the workflow that re-runs a slow runner's
// failed jobs, and the note job in gates.yml it works beside.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import { NOTE_JOB, TEST_JOBS } from "./classify.ts";

const ROOT = resolve(import.meta.dir, "..", "..");

interface Step {
  id?: string;
  if?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  name?: string;
  if?: string;
  needs?: string[];
  permissions?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: unknown;
  permissions?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress": boolean | string };
  jobs: Record<string, Job>;
}

const workflow = (file: string) =>
  loadYaml(
    readFileSync(join(ROOT, ".github/workflows", file), "utf8"),
  ) as Workflow;

const oneLine = (text: string | undefined) =>
  (text ?? "").replace(/\s+/g, " ").trim();

const checkoutOf = (job: Job | undefined) =>
  job?.steps.find((step) => step.uses?.startsWith("actions/checkout@"));

test("the re-run starts from a finished gates run with the rights it needs and no more", () => {
  const wf = workflow("rerun-slow-runner.yml");
  expect(wf.on).toEqual({
    workflow_run: { workflows: ["gates"], types: ["completed"] },
  });
  expect(wf.permissions).toEqual({});
  expect(Object.keys(wf.jobs)).toEqual(["rerun"]);
  expect(wf.jobs.rerun?.permissions).toEqual({
    contents: "read",
    actions: "write",
  });
  expect(wf.concurrency?.["cancel-in-progress"]).toBe(false);
  // Whole, since a part of it could stay while the rest opens it.
  expect(oneLine(wf.jobs.rerun?.if)).toBe(
    "github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.run_attempt == 1 && (github.event.workflow_run.event == 'pull_request' || (github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'main')) && !startsWith(github.event.workflow_run.display_title, 'gates mirror (')",
  );
});

test("the re-run runs main's code and gives a shell nothing but the run's number", () => {
  const job = workflow("rerun-slow-runner.yml").jobs.rerun;
  expect(checkoutOf(job)?.with).toEqual({
    repository: "jig-harness/jig",
    ref: "main",
    "persist-credentials": false,
  });
  const scripts = (job?.steps ?? []).filter((step) => step.run !== undefined);
  expect(scripts).toHaveLength(1);
  expect(scripts[0]?.run).toBe(
    'bun scripts/slow-runner/run.ts --mode rerun --run "$RUN_ID" --results "$RUNNER_TEMP/failure-records"',
  );
  expect(scripts[0]?.env).toEqual({
    GH_TOKEN: `\${{ github.token }}`,
    RUN_ID: `\${{ github.event.workflow_run.id }}`,
  });
  // The records are those of the red run, land outside the checkout, and are
  // read only when all of them arrived.
  const at = job?.steps.findIndex((s) => s.uses?.includes("download-artifact"));
  const download = job?.steps[at ?? -1];
  expect(download?.with).toEqual({
    "run-id": `\${{ github.event.workflow_run.id }}`,
    "github-token": `\${{ github.token }}`,
    pattern: "selection-audit-results-*",
    path: `\${{ runner.temp }}/failure-records`,
  });
  expect(download?.id).toBe("download");
  expect(job?.steps[(at ?? -1) + 1]).toBe(scripts[0]);
  expect(scripts[0]?.if).toBe("steps.download.outcome == 'success'");
});

test("the note waits for every job it judges, writes nothing on GitHub and blocks nothing", () => {
  const { jobs } = workflow("gates.yml");
  const job = jobs["slow-runner-note"];
  expect(job?.name).toBe(NOTE_JOB);
  expect(job?.permissions).toEqual({ contents: "read", actions: "read" });
  expect(checkoutOf(job)?.with).toEqual({ "persist-credentials": false });
  expect(job?.if).toBe(
    `\${{ !cancelled() && github.run_attempt == 1 && (github.event_name == 'pull_request' || github.ref == 'refs/heads/main') && (needs.gate-set.result == 'failure' || needs.drive-pr-suite.result == 'failure' || needs.procedures-suite.result == 'failure') }}`,
  );
  const reader = job?.steps.find((s) => s.run?.includes("slow-runner/run.ts"));
  expect(reader?.if).toBe("steps.download.outcome == 'success'");
  const reporting = new Set([
    "gates",
    "selection-audit",
    "slow-runner-note",
    "mirror-runner",
    "refresh-test-timings",
  ]);
  expect([...(job?.needs ?? [])].sort()).toEqual(
    Object.keys(jobs)
      .filter((id) => !reporting.has(id))
      .sort(),
  );
  expect(jobs.gates?.needs).not.toContain("slow-runner-note");
});

test("a re-run of gates shares no group with a newer run of its pull request", () => {
  expect(workflow("gates.yml").concurrency?.group).toBe(
    `gates-\${{ github.event.label.name && github.event.label.name != 'ci:hold' && format('mirror-{0}', github.run_id) || github.run_attempt > 1 && format('rerun-{0}', github.run_id) || github.event_name == 'pull_request' && github.ref || github.sha }}`,
  );
});

test("each job a slow runner may explain has the one test step it is judged by", () => {
  const { jobs } = workflow("gates.yml");
  const found = Object.values(jobs).flatMap(({ steps }) =>
    steps.filter(({ name }) => TEST_JOBS.some(({ step }) => step === name)),
  );
  expect(found.map(({ name }) => name)).toEqual(
    TEST_JOBS.map(({ step }) => step),
  );
  for (const step of found)
    expect(step.env).toHaveProperty("JIG_SELECTION_AUDIT_RESULTS");
});
