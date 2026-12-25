// Scope: how gates.yml and nightly.yml hand the test timings around. Which
// files a shard runs depends on the map it reads (scripts/test-timings.ts), so
// one job picks the maps before any leg starts, every sharded leg reads that
// job's, and only main's runs write the maps later runs start from.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../lib/record.ts";
import { load } from "../lib/vendor/js-yaml.mjs";

const WORKFLOWS = join(import.meta.dir, "../.github/workflows");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
}
interface Job {
  if?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  env?: Record<string, string>;
  steps: Step[];
  "continue-on-error"?: boolean;
}

const jobsOf = (file: string) =>
  (
    load(readFileSync(join(WORKFLOWS, file), "utf8")) as {
      jobs: Record<string, Job>;
    }
  ).jobs;
const expression = (text: string) => `\${{ ${text} }}`;
const FOLDER = `${expression("runner.temp")}/test-timings`;
const KEY = `test-timings-${expression("github.run_id")}-${expression("github.run_attempt")}`;
const usesAction = (step: Step, action: string) =>
  step.uses?.startsWith(`${action}@`) === true;

/** Whether a step runs one shard of the tests. */
const runsShard = (job: Job, step: Step) =>
  step.run?.includes("--shard") === true ||
  (step.run === "bun run gates" &&
    { ...job.env, ...step.env }.JIG_GATES_TEST_SHARD !== undefined);

/** For each workflow: the job that picks the maps, its output, and every job with a sharded leg with its platform and what tells its sharded legs from others. */
const RUNS = [
  {
    file: "gates.yml",
    picker: "areas",
    output: "test_timings",
    legs: { "gate-set": "'linux'", "drive-pr-suite": "'linux'" },
  },
  {
    file: "nightly.yml",
    picker: "test-timings",
    output: "artifact",
    legs: {
      "platform-gates": "matrix.os",
      "drive-pr-suite": "'macos'",
      "drive-pr-suite-windows": "'windows'",
    },
  },
] as const;
const MIXED_JOBS = ["gate-set", "platform-gates"];

/** The map a leg names: written out, or by the matrix's platform. */
const mapFile = (platform: string) =>
  platform.startsWith("'")
    ? `format('{0}/test-timings/${platform.slice(1, -1)}.json', runner.temp)`
    : `format('{0}/test-timings/{1}.json', runner.temp, ${platform})`;

for (const { file, picker, output, legs } of RUNS) {
  const jobs = jobsOf(file);
  const picked = `needs.${picker}.outputs.${output}`;

  test(`${file}: every sharded leg reads the timings one job picked, and fails without them`, () => {
    const sharded = Object.entries(jobs).filter(([, job]) =>
      job.steps.some((step) => runsShard(job, step)),
    );
    expect(sharded.map(([id]) => id).sort()).toEqual(Object.keys(legs).sort());
    for (const [id, job] of sharded) {
      // A job that also has legs without a shard gives those no map.
      const only = MIXED_JOBS.includes(id) ? "matrix.shard && " : "";
      const platform = legs[id as keyof typeof legs] as string;
      expect({ id, needs: job.needs }).toEqual({ id, needs: picker });
      const at = job.steps.findIndex((step) => runsShard(job, step));
      const { uses, name, ...fetch } = job.steps[at - 1] ?? {};
      expect(uses).toStartWith("actions/download-artifact@");
      expect(name).toContain("re-run all jobs");
      // Nothing else: a step that may fail would let the leg run without.
      expect(fetch).toEqual({
        if: expression(`${only}${picked}`),
        with: { "artifact-ids": expression(picked), path: FOLDER },
      });
      expect(job.steps[at]?.env?.JIG_TEST_TIMINGS).toBe(
        expression(`${only}${picked} && ${mapFile(platform)} || ''`),
      );
    }
  });

  test(`${file}: the job that picks them names the artifact it uploaded, and never fails for want of timings`, () => {
    const job = jobs[picker];
    const [restore, check, upload] = (job?.steps ?? []).slice(-3);
    expect(job?.outputs?.[output]).toBe(
      expression(`steps.${upload?.id}.outputs.artifact-id`),
    );
    expect(restore).toMatchObject({
      "continue-on-error": true,
      with: { path: FOLDER, key: KEY, "restore-keys": "test-timings-\n" },
    });
    expect(check).toMatchObject({
      "continue-on-error": true,
      run: 'bun scripts/test-timings.ts pin "$RUNNER_TEMP/test-timings"',
    });
    expect(upload).toMatchObject({
      if: `steps.${check?.id}.outcome == 'success'`,
      "continue-on-error": true,
      with: { path: FOLDER, "retention-days": 30 },
    });
    expect(usesAction(restore ?? {}, "actions/cache/restore")).toBe(true);
    expect(usesAction(upload ?? {}, "actions/upload-artifact")).toBe(true);
  });
}

test("only a finished run on main writes the timings", () => {
  const handled = readdirSync(WORKFLOWS).flatMap((file) =>
    Object.entries(jobsOf(file)).flatMap(([id, job]) =>
      // A job that calls another workflow has no steps.
      (job.steps ?? []).flatMap((step) =>
        isRecord(step.with) &&
        String(step.with.path).includes("test-timings") &&
        step.uses?.startsWith("actions/cache")
          ? [`${file} ${id} ${step.uses.split("@")[0]}`]
          : [],
      ),
    ),
  );
  expect(handled.sort()).toEqual([
    "gates.yml areas actions/cache/restore",
    "gates.yml refresh-test-timings actions/cache/restore",
    "gates.yml refresh-test-timings actions/cache/save",
    "nightly.yml refresh-test-timings actions/cache/restore",
    "nightly.yml refresh-test-timings actions/cache/save",
    "nightly.yml test-timings actions/cache/restore",
  ]);
  const gates = jobsOf("gates.yml");
  const refresh = gates["refresh-test-timings"];
  expect(refresh?.if).toBe(
    expression(
      "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    ),
  );
  expect(jobsOf("nightly.yml")["refresh-test-timings"]?.if).toBe(
    expression("!cancelled() && github.ref == 'refs/heads/main'"),
  );
  // It holds back no merge and turns no run red.
  expect(refresh?.["continue-on-error"]).toBe(true);
  expect(gates.gates?.needs).not.toContain("refresh-test-timings");
  for (const { file } of RUNS)
    expect(jobsOf(file)["refresh-test-timings"]?.steps.at(-1)?.with).toEqual({
      path: FOLDER,
      key: KEY,
    });
});

test("a refresh reads the report of every sharded leg, under its own platform", () => {
  const gates = jobsOf("gates.yml");
  const TEMP = expression("runner.temp");
  for (const id of ["gate-set", "drive-pr-suite"]) {
    const steps = gates[id]?.steps ?? [];
    const upload = steps.at(-1);
    expect(upload?.with?.path).toBe(`${TEMP}/test-report.xml`);
    expect(upload?.with?.name).toStartWith("test-report-");
    expect(upload?.if).toContain(
      "github.event_name == 'push' && github.ref == 'refs/heads/main'",
    );
  }
  const copies = (file: string) =>
    Object.values(jobsOf(file)).flatMap(({ steps }) =>
      steps.flatMap((step) => step.env?.JIG_TEST_JUNIT_COPY ?? []),
    );
  expect(copies("gates.yml")).toEqual([
    expression(
      "matrix.shard && format('{0}/test-report.xml', runner.temp) || ''",
    ),
    `${TEMP}/test-report.xml`,
  ]);
  expect(copies("nightly.yml")).toEqual([
    expression(
      "matrix.shard && format('{0}/nightly-results/timings/{1}/gates-{2}.xml', runner.temp, matrix.os, strategy.job-index) || ''",
    ),
    `${TEMP}/nightly-results/timings/macos/drive-pr-${expression("matrix.shard")}.xml`,
    `${TEMP}/nightly-results/timings/windows/drive-pr-${expression("matrix.shard")}.xml`,
  ]);
  const read = (file: string) => {
    const steps = jobsOf(file)["refresh-test-timings"]?.steps ?? [];
    return {
      reports: steps.find((step) =>
        usesAction(step, "actions/download-artifact"),
      )?.with,
      run: steps.flatMap((step) => step.run?.trim().split("\n") ?? []),
    };
  };
  const refresh =
    'bun scripts/test-timings.ts refresh "$RUNNER_TEMP/test-timings"';
  expect(read("gates.yml")).toEqual({
    reports: { pattern: "test-report-*", path: `${TEMP}/test-reports` },
    run: [`${refresh} linux "$RUNNER_TEMP/test-reports"`],
  });
  expect(read("nightly.yml")).toEqual({
    reports: {
      pattern: "nightly-results-*",
      "merge-multiple": true,
      path: `${TEMP}/nightly-results`,
    },
    run: ["macos", "windows"].map(
      (os) => `${refresh} ${os} "$RUNNER_TEMP/nightly-results/timings/${os}"`,
    ),
  });
});
