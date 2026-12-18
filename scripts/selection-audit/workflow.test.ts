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
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import {
  AUDIT_RESULTS_ENV,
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
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  steps?: Step[];
};

const readWorkflow = (file: string) =>
  loadYaml(readFileSync(join(ROOT, ".github/workflows", file), "utf8")) as {
    jobs: Record<string, Job>;
  };

test("gates.yml wires main-only failure capture and a lightweight selection-audit job outside gates.needs", () => {
  const wf = readWorkflow("gates.yml");
  const auditJob = wf.jobs["selection-audit"];
  expect(auditJob).toBeDefined();
  expect(auditJob?.if).toBe(
    `\${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}`,
  );
  expect(auditJob?.permissions).toEqual({
    contents: "read",
    issues: "write",
  });
  // `gates` (the required branch-protection check) must not depend on `selection-audit`.
  expect(wf.jobs.gates?.needs).not.toContain("selection-audit");

  const steps = (auditJob?.steps ?? []).filter(isRecord);
  expect(
    steps.some(
      (s) =>
        typeof s.run === "string" &&
        s.run.includes("scripts/selection-audit/audit.ts --mode main"),
    ),
  ).toBe(true);
  // The audit step learns which upstream jobs failed, so lost failure
  // records read as unverified instead of a clean run.
  const auditStep = steps.find(
    (s) =>
      typeof s.run === "string" &&
      s.run.includes("scripts/selection-audit/audit.ts --mode main"),
  );
  const auditEnv = isRecord(auditStep?.env) ? auditStep.env : {};
  for (const job of ["areas", "gate-set", "drive-pr-suite", "formal-proofs"])
    expect(String(auditEnv.JIG_SELECTION_AUDIT_FAILED_JOBS)).toContain(
      `needs.${job}.result == 'failure'`,
    );
  // Runs with Bun built-ins only — no `bun install` overhead on push to main.
  expect(
    steps.some(
      (s) => typeof s.run === "string" && s.run.includes("bun install"),
    ),
  ).toBe(false);

  // Every full-run suite job records failures on push to main and uploads only on failure.
  for (const id of ["gate-set", "drive-pr-suite", "formal-proofs"]) {
    const jobSteps = (wf.jobs[id]?.steps ?? []).filter(isRecord);
    const hasEnv = jobSteps.some(
      (s) => isRecord(s.env) && typeof s.env[AUDIT_RESULTS_ENV] === "string",
    );
    expect({ id, hasEnv }).toEqual({ id, hasEnv: true });
    const upload = jobSteps.find(
      (s) =>
        typeof s.uses === "string" &&
        s.uses.startsWith("actions/upload-artifact@"),
    );
    expect(upload?.if).toBe(
      `\${{ failure() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}`,
    );
  }
});

test("nightly.yml wires package failure capture and nightly/weekly selection audit in the report job", () => {
  const wf = readWorkflow("nightly.yml");
  const platformSteps = (wf.jobs["platform-gates"]?.steps ?? []).filter(
    isRecord,
  );
  const gatesStep = platformSteps.find((s) => s.run === "bun run gates");
  expect(
    isRecord(gatesStep?.env) ? gatesStep.env[AUDIT_RESULTS_ENV] : undefined,
  ).toBe(`\${{ runner.temp }}/nightly-results/selection-audit`);

  const reportSteps = (wf.jobs.report?.steps ?? []).filter(isRecord);
  const checkout = reportSteps.find(
    (s) => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"),
  );
  expect(
    isRecord(checkout?.with) ? Number(checkout.with["fetch-depth"]) : 0,
  ).toBeGreaterThanOrEqual(20);
  const auditStep = reportSteps.find(
    (s) =>
      typeof s.run === "string" &&
      s.run.includes("scripts/selection-audit/audit.ts --mode nightly"),
  );
  expect(auditStep).toBeDefined();
  // The audit runs even when the report step failed on incomplete results.
  expect(auditStep?.if).toBe(`\${{ !cancelled() }}`);
  const auditEnv = isRecord(auditStep?.env) ? auditStep.env : {};
  for (const job of [
    "platform-gates",
    "drive-pr-suite",
    "drive-pr-suite-windows",
    "website",
  ])
    expect(String(auditEnv.JIG_SELECTION_AUDIT_FAILED_JOBS)).toContain(
      `needs.${job}.result == 'failure'`,
    );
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
      },
    },
  );
  expectSpawnExit({ ...failRun, exitCode: failRun.status }, 1);
  const recorded = readAuditFailures({ auditDir: failOut });
  expect(recorded.unreadable).toEqual([]);
  expect(recorded.tests).toHaveLength(1);
  expect(recorded.tests[0]?.name).toBe("intentional failure");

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
    [FAILED_JOBS_ENV]: "gate-set",
    KEEP: "1",
  };
  expect(withoutSelectionAuditEnv(envInput)).toEqual({ KEEP: "1" });
});
