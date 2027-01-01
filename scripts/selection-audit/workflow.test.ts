// Scope: workflow wiring contracts for the selection audit in gates.yml and
// nightly.yml, plus subprocess verification that scripts/test.ts records
// failing tests (and nothing on pass) when JIG_SELECTION_AUDIT_RESULTS is
// set.
import { afterAll, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import { nightlyEnvAllowed } from "../gates-workflow-contract.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import {
  AUDIT_PRODUCER_ENV,
  AUDIT_RESULTS_ENV,
  DOWNLOAD_ENV,
  FAILED_JOBS_ENV,
  readAuditFailures,
  withoutSelectionAuditEnv,
} from "./records.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const temporary: string[] = [];
function tempDir(prefix = "jig-selection-wf-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

type Step = Record<string, unknown>;
type Job = {
  name?: string;
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  steps?: Step[];
};

const readWorkflow = (file: string) =>
  loadYaml(readFileSync(join(ROOT, ".github/workflows", file), "utf8")) as {
    jobs: Record<string, Job>;
  };

const runIncludes = (needle: string) => (step: Step) =>
  typeof step.run === "string" && step.run.includes(needle);

const auditStepEnv = (step: Step | undefined): Record<string, unknown> =>
  isRecord(step?.env) ? step.env : {};

function expectDownloadOutcomeWired(step: Step | undefined): void {
  const env = auditStepEnv(step);
  expect(env[DOWNLOAD_ENV]).toBe(`\${{ steps.download.outcome }}`);
  expect(env[FAILED_JOBS_ENV]).toBeUndefined();
}

function expectRecordSteps(
  wf: { jobs: Record<string, Job> },
  id: string,
  producer: string,
  recording: number,
): void {
  const jobSteps = (wf.jobs[id]?.steps ?? []).filter(isRecord);
  const recordSteps = jobSteps.filter(
    (s) => isRecord(s.env) && typeof s.env[AUDIT_RESULTS_ENV] === "string",
  );
  // Each step that runs tests records its own failures: one that lost the
  // variable would leave the others' records looking complete.
  expect({ id, recording: recordSteps.length }).toEqual({ id, recording });
  for (const step of recordSteps) {
    const env = auditStepEnv(step);
    const auditEnv: Record<string, unknown> = {
      [AUDIT_RESULTS_ENV]: env[AUDIT_RESULTS_ENV],
    };
    if (env[AUDIT_PRODUCER_ENV] !== undefined)
      auditEnv[AUDIT_PRODUCER_ENV] = env[AUDIT_PRODUCER_ENV];
    // The allowlist accepts any job's producer name; each job must carry its own.
    expect({
      id,
      producer: env[AUDIT_PRODUCER_ENV],
      allowed: nightlyEnvAllowed(auditEnv, "step", false),
    }).toEqual({ id, producer, allowed: true });
  }
  const upload = jobSteps.find(
    (s) =>
      typeof s.uses === "string" &&
      s.uses.startsWith("actions/upload-artifact@"),
  );
  expect(upload?.if).toBe(
    `\${{ failure() && (github.event_name == 'pull_request' || github.ref == 'refs/heads/main') }}`,
  );
}

test("gates.yml wires failure capture and a lightweight selection-audit job outside gates.needs", () => {
  const wf = readWorkflow("gates.yml");
  const auditJob = wf.jobs["selection-audit"];
  expect(auditJob).toBeDefined();
  expect(auditJob?.if).toBe(
    `\${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}`,
  );
  expect(auditJob?.permissions).toEqual({
    contents: "read",
    actions: "read",
    issues: "write",
  });
  // `gates` (the required branch-protection check) must not depend on `selection-audit`.
  expect(wf.jobs.gates?.needs).not.toContain("selection-audit");

  const steps = (auditJob?.steps ?? []).filter(isRecord);
  const mainAudit = runIncludes("scripts/selection-audit/audit.ts --mode main");
  expect(steps.some(mainAudit)).toBe(true);
  // The audit step reads the run's failed job legs from the job listing
  // (with actions: read) and the download outcome, so lost failure records
  // from one leg or a failed download read as unverified instead of clean.
  expectDownloadOutcomeWired(steps.find(mainAudit));
  const downloadStep = steps.find((s) => s.id === "download");
  expect(downloadStep).toBeDefined();
  expect(
    typeof downloadStep?.uses === "string" &&
      downloadStep.uses.startsWith("actions/download-artifact@"),
  ).toBe(true);
  // Runs with Bun built-ins only — no `bun install` overhead on push to main.
  expect(steps.some(runIncludes("bun install"))).toBe(false);

  // Every suite job records failures, attributed
  // to its own readable job name (the matrix leg that ran), and uploads only
  // on failure. The expected producer is the job's own `name` field, so a
  // rename that leaves the producer string behind fails here.
  for (const [id, recording] of [
    ["gate-set", 2],
    ["drive-pr-suite", 1],
    ["procedures-suite", 1],
    ["formal-proofs", 2],
    ["packages", 2],
  ] as const) {
    const name = wf.jobs[id]?.name;
    expect({ id, named: typeof name === "string" && name !== "" }).toEqual({
      id,
      named: true,
    });
    expect(auditJob?.needs).toContain(id);
    expect(downloadStep?.if).toContain(`needs.${id}.result == 'failure'`);
    expectRecordSteps(wf, id, name ?? "", recording);
  }
});

test("nightly.yml wires package failure capture and nightly/weekly selection audit in the report job", () => {
  const wf = readWorkflow("nightly.yml");
  const platformSteps = (wf.jobs["platform-gates"]?.steps ?? []).filter(
    isRecord,
  );
  const gatesStep = platformSteps.find((s) => s.run === "bun run gates");
  expect(auditStepEnv(gatesStep)[AUDIT_RESULTS_ENV]).toBe(
    `\${{ runner.temp }}/nightly-results/selection-audit`,
  );

  const reportSteps = (wf.jobs.report?.steps ?? []).filter(isRecord);
  const checkout = reportSteps.find(
    (s) => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"),
  );
  // Full history so a checkpoint beyond the time window stays reachable.
  expect(isRecord(checkout?.with) ? checkout.with["fetch-depth"] : -1).toBe(0);
  const auditStep = reportSteps.find(
    runIncludes("scripts/selection-audit/audit.ts --mode nightly"),
  );
  expect(auditStep).toBeDefined();
  // The audit runs even when the report step failed on incomplete results.
  expect(auditStep?.if).toBe(`\${{ !cancelled() }}`);
  expectDownloadOutcomeWired(auditStep);
});

test("scripts/test.ts records failing tests when JIG_SELECTION_AUDIT_RESULTS is set and writes nothing on pass", () => {
  const work = tempDir("jig-test-capture-");
  const failTest = join(work, "sample-fail.test.ts");
  const passTest = join(work, "sample-pass.test.ts");
  writeFileSync(
    failTest,
    [
      'import { expect, test } from "bun:test";',
      'test("audit env is scrubbed from child", () => {',
      `  expect(process.env.${AUDIT_RESULTS_ENV}).toBeUndefined();`,
      "});",
      'test("intentional failure", () => {',
      "  expect(1).toBe(2);",
      "});",
      'test("never ends", async () => {',
      "  await new Promise(() => {});",
      "}, 50);",
      "",
    ].join("\n"),
  );
  writeFileSync(
    passTest,
    [
      'import { expect, test } from "bun:test";',
      'test("passes cleanly", () => expect(1).toBe(1));',
      "",
    ].join("\n"),
  );

  const failOut = join(work, "out-fail");
  const failRun = spawnSync(
    process.execPath,
    [join(ROOT, "scripts/test.ts"), failTest],
    {
      cwd: ROOT,
      env: {
        ...withoutLeakyGitEnv(process.env),
        RESOURCE_LOCK_BYPASS: "1",
        [AUDIT_RESULTS_ENV]: failOut,
        [AUDIT_PRODUCER_ENV]: "gates (linux, tests 1)",
      },
    },
  );
  expectSpawnExit({ ...failRun, exitCode: failRun.status }, 1);
  const recorded = readAuditFailures({ auditDir: failOut });
  expect(recorded.unreadable).toEqual([]);
  expect(recorded.tests.map((failure) => failure.name)).toEqual([
    "intentional failure",
    "never ends",
  ]);
  // Only the test that bun stopped at its limit is recorded as timed out.
  const [file] = readdirSync(failOut);
  expect(
    JSON.parse(readFileSync(join(failOut, file ?? ""), "utf8")).tests,
  ).toMatchObject([
    { name: "intentional failure" },
    { name: "never ends", timedOut: true },
  ]);
  expect(
    readFileSync(join(failOut, file ?? ""), "utf8").match(/timedOut/g),
  ).toHaveLength(1);
  expect(recorded.producers).toEqual(["gates (linux, tests 1)"]);

  const passOut = join(work, "out-pass");
  const passRun = spawnSync(
    process.execPath,
    [join(ROOT, "scripts/test.ts"), passTest],
    {
      cwd: ROOT,
      env: {
        ...withoutLeakyGitEnv(process.env),
        RESOURCE_LOCK_BYPASS: "1",
        [AUDIT_RESULTS_ENV]: passOut,
      },
    },
  );
  expectSpawnExit({ ...passRun, exitCode: passRun.status }, 0);
  expect(() => readdirSync(passOut)).toThrow();
  const envInput: Record<string, string | undefined> = {
    [AUDIT_RESULTS_ENV]: "/tmp/x",
    [AUDIT_PRODUCER_ENV]: "gates (linux, checks)",
    [FAILED_JOBS_ENV]: "gate-set",
    [DOWNLOAD_ENV]: "failure",
    KEEP: "1",
  };
  expect(withoutSelectionAuditEnv(envInput)).toEqual({ KEEP: "1" });
});
