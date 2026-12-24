// Scope: the rights and inputs of the workflow that re-runs a slow runner's
// failed jobs, and the note job in gates.yml it works beside.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import { NOTE_JOB } from "./classify.ts";

const ROOT = resolve(import.meta.dir, "..", "..");

interface Step {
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
  concurrency?: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
}

const workflow = (file: string) =>
  loadYaml(
    readFileSync(join(ROOT, ".github/workflows", file), "utf8"),
  ) as Workflow;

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
  const condition = wf.jobs.rerun?.if ?? "";
  for (const part of [
    "github.event.workflow_run.conclusion == 'failure'",
    "github.event.workflow_run.run_attempt == 1",
    "github.event.workflow_run.head_branch == 'main'",
    "!startsWith(github.event.workflow_run.display_title, 'gates mirror (')",
  ])
    expect(condition).toContain(part);
});

test("the re-run runs main's code and gives a shell nothing but the run's number", () => {
  const job = workflow("rerun-slow-runner.yml").jobs.rerun;
  expect(checkoutOf(job)?.with).toEqual({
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
  // The records land outside the checkout.
  const download = job?.steps.find((s) =>
    s.uses?.includes("download-artifact"),
  );
  expect(download?.with?.path).toBe(`\${{ runner.temp }}/failure-records`);
});

test("the note waits for every job it judges, writes nothing on GitHub and blocks nothing", () => {
  const { jobs } = workflow("gates.yml");
  const job = jobs["slow-runner-note"];
  expect(job?.name).toBe(NOTE_JOB);
  expect(job?.permissions).toEqual({ contents: "read", actions: "read" });
  expect(checkoutOf(job)?.with).toEqual({ "persist-credentials": false });
  expect(job?.if).toContain("github.run_attempt == 1");
  const reporting = new Set([
    "gates",
    "selection-audit",
    "slow-runner-note",
    "mirror-runner",
  ]);
  expect([...(job?.needs ?? [])].sort()).toEqual(
    Object.keys(jobs)
      .filter((id) => !reporting.has(id))
      .sort(),
  );
  expect(jobs.gates?.needs).not.toContain("slow-runner-note");
});
