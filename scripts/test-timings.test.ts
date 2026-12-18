import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../lib/test-helpers/fake-program.ts";
import {
  nightlyEnvAllowed,
  PIN_DECISION_STEP,
  PIN_DOWNLOAD_IF,
  PIN_JOB,
  PIN_READY,
  PIN_DOWNLOAD_OPTIONAL,
  PIN_RERUN_IF,
  PIN_RERUN_STEP,
  PIN_RETENTION_DAYS,
  TIMINGS_PIN_ARTIFACT,
  TIMINGS_PIN_KEY,
  TIMINGS_REFRESH_KEY,
  TIMINGS_REFRESH_LOOKUP_KEY,
  TIMINGS_RESTORE_PREFIX,
  TIMINGS_STEP_ENV,
  TIMINGS_UPLOAD_STEP,
} from "./gates-workflow-contract.ts";
import { isTimingsEnv } from "./test.ts";
import {
  filterReadableTimings,
  inspectTimingsFile,
  mergeTimings,
  parseTimings,
  writeTimingsAtomic,
} from "./test-timings.ts";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(import.meta.dir, "test-timings.ts");
const temporary: string[] = [];

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-test-timings-"));
  temporary.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

test("parseTimings accepts valid v1 maps, keeps zero durations, drops negative or non-numeric entries, and rejects malformed inputs", () => {
  expect(
    parseTimings(
      JSON.stringify({
        version: 1,
        files: {
          "a.test.ts": 120.4,
          "b.test.ts": 0.6,
          "zero.test.ts": 0,
          "neg.test.ts": -5,
          "str.test.ts": "100",
          "nil.test.ts": null,
        },
      }),
    ),
  ).toEqual({
    version: 1,
    files: { "a.test.ts": 120, "b.test.ts": 1, "zero.test.ts": 0 },
  });

  for (const bad of [
    "",
    "{not json",
    "[]",
    "null",
    JSON.stringify({ version: 2, files: {} }),
    JSON.stringify({ version: 1, files: [] }),
    JSON.stringify({ version: 1 }),
  ]) {
    expect(parseTimings(bad)).toBeNull();
  }
});

const unixPermissions =
  process.platform !== "win32" && process.getuid?.() !== 0;

test("filterReadableTimings keeps valid maps, drops missing ones, and warns on corrupt or unreadable inputs", () => {
  const dir = temp();
  const valid = join(dir, "valid.json");
  const corrupt = join(dir, "corrupt.json");
  const wrongSchema = join(dir, "schema.json");
  const missing = join(dir, "missing.json");
  const folder = join(dir, "folder");
  mkdirSync(folder);
  writeFileSync(
    valid,
    JSON.stringify({ version: 1, files: { "a.test.ts": 50 } }),
  );
  writeFileSync(corrupt, "{broken");
  writeFileSync(wrongSchema, JSON.stringify({ version: 2, files: {} }));

  const warnings: string[] = [];
  const kept = filterReadableTimings(
    [valid, missing, corrupt, wrongSchema, folder],
    { warn: (msg) => warnings.push(msg) },
  );
  expect(kept).toEqual([valid]);
  expect(warnings.length).toBe(3);
  expect(warnings.join("\n")).toContain(corrupt);
  expect(warnings.join("\n")).toContain(wrongSchema);
  expect(warnings.join("\n")).toContain(folder);

  // When creating an in-place map (`keepMissing`), missing paths are kept while corrupt ones are still dropped.
  const updateWarnings: string[] = [];
  const keptForUpdate = filterReadableTimings([missing, corrupt], {
    keepMissing: true,
    warn: (msg) => updateWarnings.push(msg),
  });
  expect(keptForUpdate).toEqual([missing]);
  expect(updateWarnings.length).toBe(1);

  if (unixPermissions) {
    const locked = join(dir, "locked.json");
    writeFileSync(
      locked,
      JSON.stringify({ version: 1, files: { "a.test.ts": 10 } }),
    );
    chmodSync(locked, 0);
    try {
      const inspected = inspectTimingsFile(locked);
      expect(inspected.ok).toBe(false);
      if (!inspected.ok) expect(inspected.missing).toBe(false);
    } finally {
      chmodSync(locked, 0o644);
    }
  }
});

test("mergeTimings combines shard parts onto base, skips bad files, prunes deleted tests, and sorts by duration", () => {
  const dir = temp();
  const repo = join(dir, "repo");
  const parts = join(dir, "parts");
  mkdirSync(join(repo, "sub"), { recursive: true });
  mkdirSync(join(parts, "nested"), { recursive: true });
  writeFileSync(join(repo, "a.test.ts"), "");
  writeFileSync(join(repo, "sub/b.test.ts"), "");
  writeFileSync(join(repo, "carried.test.ts"), "");

  const base = join(dir, "base.json");
  writeTimingsAtomic(base, {
    version: 1,
    files: {
      "a.test.ts": 100,
      "carried.test.ts": 250,
      "deleted.test.ts": 900,
    },
  });
  writeFileSync(
    join(parts, "shard1.json"),
    JSON.stringify({
      version: 1,
      files: { "a.test.ts": 420, "invalid.test.ts": -1 },
    }),
  );
  writeFileSync(
    join(parts, "nested/shard2.json"),
    JSON.stringify({ version: 1, files: { "sub/b.test.ts": 780 } }),
  );
  writeFileSync(join(parts, "broken.json"), "not json");

  const warnings: string[] = [];
  const merged = mergeTimings({
    base,
    inputs: [parts],
    repoRoot: repo,
    warn: (msg) => warnings.push(msg),
  });
  expect(merged.partsRead).toBe(2);
  expect(merged.updated).toBe(2);
  expect(merged.carriedOver).toBe(1);
  expect(merged.pruned).toBe(1);
  expect(warnings.length).toBe(1);
  expect(Object.entries(merged.map.files)).toEqual([
    ["sub/b.test.ts", 780],
    ["a.test.ts", 420],
    ["carried.test.ts", 250],
  ]);
});

test("merge CLI writes merged map atomically (including in-place over --base) and emits GITHUB_OUTPUT readiness", () => {
  const dir = temp();
  const parts = join(dir, "parts");
  const out = join(dir, "out/timings.json");
  const ghOut = join(dir, "github-output.txt");
  mkdirSync(parts, { recursive: true });
  writeFileSync(ghOut, "");

  // Empty parts with no base skips write and marks ready=false.
  const emptyRun = Bun.spawnSync(
    [
      process.execPath,
      SCRIPT,
      "merge",
      "--out",
      out,
      "--base",
      out,
      "--github-output",
      parts,
    ],
    {
      env: { ...process.env, GITHUB_OUTPUT: ghOut },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(emptyRun, 0);
  expect(existsSync(out)).toBe(false);
  expect(readFileSync(ghOut, "utf8")).toContain("ready=false\n");

  writeFileSync(
    join(parts, "s1.json"),
    JSON.stringify({ version: 1, files: { "fast.test.ts": 20 } }),
  );
  writeFileSync(
    join(parts, "s2.json"),
    JSON.stringify({ version: 1, files: { "slow.test.ts": 500 } }),
  );
  writeFileSync(ghOut, "");
  const firstRun = Bun.spawnSync(
    [
      process.execPath,
      SCRIPT,
      "merge",
      "--out",
      out,
      "--base",
      out,
      "--github-output",
      parts,
    ],
    {
      env: { ...process.env, GITHUB_OUTPUT: ghOut },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(firstRun, 0);
  expect(readFileSync(ghOut, "utf8")).toContain("ready=true\n");
  expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
    version: 1,
    files: { "slow.test.ts": 500, "fast.test.ts": 20 },
  });

  // Merging a single updated part in-place over --base keeps the other file from base.
  const parts2 = join(dir, "parts2");
  mkdirSync(parts2, { recursive: true });
  writeFileSync(
    join(parts2, "s1.json"),
    JSON.stringify({ version: 1, files: { "fast.test.ts": 35 } }),
  );
  const secondRun = Bun.spawnSync(
    [process.execPath, SCRIPT, "merge", "--out", out, "--base", out, parts2],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(secondRun, 0);
  expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
    version: 1,
    files: { "slow.test.ts": 500, "fast.test.ts": 35 },
  });

  // Zero fresh parts with a non-empty base must emit ready=false instead of re-saving stale timings.
  const emptyParts = join(dir, "empty-parts");
  mkdirSync(emptyParts, { recursive: true });
  writeFileSync(ghOut, "");
  const staleRun = Bun.spawnSync(
    [
      process.execPath,
      SCRIPT,
      "merge",
      "--out",
      out,
      "--base",
      out,
      "--github-output",
      emptyParts,
    ],
    {
      env: { ...process.env, GITHUB_OUTPUT: ghOut },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(staleRun, 0);
  expect(readFileSync(ghOut, "utf8")).toContain("ready=false\n");
});

type WorkflowStep = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: unknown;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  "continue-on-error"?: unknown;
};
type WorkflowJob = {
  if?: string;
  needs?: string | string[];
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  permissions?: Record<string, unknown>;
  steps?: WorkflowStep[];
};
type WorkflowDoc = { jobs: Record<string, WorkflowJob> };

const workflowDoc = (name: string) =>
  loadYaml(
    readFileSync(join(ROOT, ".github/workflows", name), "utf8"),
  ) as WorkflowDoc;
const gatesWf = workflowDoc("gates.yml");
const nightlyWf = workflowDoc("nightly.yml");
const WORKFLOWS = [
  ["gates.yml", gatesWf],
  ["nightly.yml", nightlyWf],
] as const;
const SUITE_JOBS = [
  ["gates.yml", "gate-set"],
  ["gates.yml", "drive-pr-suite"],
  ["nightly.yml", "platform-gates"],
  ["nightly.yml", "drive-pr-suite"],
  ["nightly.yml", "drive-pr-suite-windows"],
] as const;
const cacheSteps = (job: WorkflowJob | undefined, action: string) =>
  (job?.steps ?? []).filter((step) =>
    String(step.uses ?? "").startsWith(action),
  );
const restoreSteps = (job: WorkflowJob | undefined) =>
  cacheSteps(job, "actions/cache/restore@");
const saveSteps = (job: WorkflowJob | undefined) =>
  cacheSteps(job, "actions/cache/save@");
const downloadSteps = (job: WorkflowJob | undefined) =>
  cacheSteps(job, "actions/download-artifact@");
const uploadSteps = (job: WorkflowJob | undefined) =>
  cacheSteps(job, "actions/upload-artifact@");
const jobOf = (name: string, jobId: string): WorkflowJob => {
  const job = WORKFLOWS.find(([w]) => w === name)?.[1].jobs[jobId];
  if (job === undefined) throw new Error(`${name} has no ${jobId} job`);
  return job;
};

test("CI workflows pin one timing snapshot per run and refresh it on main", () => {
  expect(gatesWf.jobs.gates?.needs).not.toContain("refresh-timings");
  const refreshPattern: Record<string, string> = {
    "gates.yml": "test-timings-part-*",
    "nightly.yml": `test-timings-part-\${{ matrix.os }}-*`,
  };
  // One timing snapshot is pinned for a whole workflow run before any suite
  // leg starts and published as a run-scoped artifact every suite leg
  // downloads once the pin job succeeded, so a rerun recovers the pinned
  // snapshot after a cache eviction. The pin upload is not best-effort: a
  // failed upload fails the pin job, so every leg reads the failed result and
  // falls back together while checks still run. Every retry keeps the first
  // attempt's decision: an earlier success keeps the published artifact and
  // uploads nothing, while an earlier failure fails the pin job again, so a
  // retry keeps the default split an already-passed leg ran instead of
  // changing shard assignments. The refresh job restores the latest shared
  // map at refresh time and publishes the refreshed map for later runs under
  // an attempt-specific key.
  for (const [name, wf] of WORKFLOWS) {
    const pin = wf.jobs[PIN_JOB];
    if (pin === undefined) throw new Error(`${name} has no ${PIN_JOB} job`);
    expect(pin.permissions, `${name} pin permissions`).toEqual({
      contents: "read",
      actions: "read",
    });
    // No leg reads a decision output: a pin job that times out or stops
    // before publishing one must fail a re-run too, so a re-run reads only
    // the job's result.
    expect(pin.outputs, `${name} pin outputs`).toBeUndefined();
    const steps = pin.steps ?? [];
    const decision = steps.find((step) => step.name === PIN_DECISION_STEP);
    if (decision === undefined)
      throw new Error(`${name} pin has no decision step`);
    expect(decision.id, `${name} pin decision`).toBe("decision");
    expect(decision.if, `${name} pin decision`).toBe(
      `\${{ github.run_attempt != 1 }}`,
    );
    expect(decision.env, `${name} pin decision`).toEqual({
      GH_TOKEN: `\${{ github.token }}`,
      RUN_ID: `\${{ github.run_id }}`,
      ATTEMPT: `\${{ github.run_attempt }}`,
      PIN_NAME:
        name === "gates.yml"
          ? "pin test timings (linux)"
          : `pin test timings (\${{ matrix.os }})`,
    });
    expect(decision.run, `${name} pin decision`).toContain("filter=all");
    expect(decision.run, `${name} pin decision`).toContain(".conclusion");
    expect(decision.run, `${name} pin decision`).toContain(
      'echo "published=true" >> "$GITHUB_OUTPUT"',
    );
    expect(restoreSteps(pin), `${name} pin restore`).toHaveLength(1);
    expect(restoreSteps(pin)[0]?.if, `${name} pin restore`).toBe(
      `\${{ steps.decision.outputs.published != 'true' }}`,
    );
    expect(restoreSteps(pin)[0]?.with, `${name} pin restore`).toEqual({
      path: `\${{ runner.temp }}/test-timings`,
      key: TIMINGS_PIN_KEY,
      "restore-keys": `${TIMINGS_RESTORE_PREFIX}\n`,
    });
    expect(
      restoreSteps(pin)[0]?.["continue-on-error"],
      `${name} pin restore`,
    ).toBe(true);
    expect(steps.indexOf(decision), `${name} pin decision order`).toBeLessThan(
      steps.indexOf(restoreSteps(pin)[0] as WorkflowStep),
    );
    const empty = steps.find(
      (step) => step.name === "Write an empty snapshot when none exists",
    );
    expect(empty?.if, `${name} pin empty`).toBe(
      `\${{ steps.decision.outputs.published != 'true' && steps.restore.outputs.cache-hit != 'true' }}`,
    );
    expect(saveSteps(pin), `${name} pin save`).toHaveLength(0);
    const pinUploads = uploadSteps(pin);
    expect(pinUploads, `${name} pin upload`).toHaveLength(1);
    expect(
      pinUploads[0]?.["continue-on-error"],
      `${name} pin upload must fail the job`,
    ).toBeUndefined();
    expect(pinUploads[0]?.if, `${name} pin upload`).toBe(
      `\${{ steps.decision.outputs.published != 'true' }}`,
    );
    expect(pinUploads[0]?.with, `${name} pin upload`).toEqual({
      name: TIMINGS_PIN_ARTIFACT,
      path: `\${{ runner.temp }}/test-timings/timings.json`,
      "if-no-files-found": "error",
      // GitHub allows a re-run of a failed job for 30 days, and a re-run
      // downloads this artifact, so it must outlive that window.
      "retention-days": PIN_RETENTION_DAYS,
    });

    const refresh = wf.jobs["refresh-timings"];
    // The whole condition: dropping `!cancelled()` would skip a refresh when
    // a leg failed and drop the shards that passed, while a different
    // comparison or an `|| true` would widen or invert where it publishes.
    expect(refresh?.if, `${name} refresh`).toBe(
      name === "gates.yml"
        ? `\${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}`
        : `\${{ !cancelled() && github.ref == 'refs/heads/main' }}`,
    );
    const refreshSave = saveSteps(refresh)[0];
    expect(refreshSave?.if, `${name} refresh save`).toBe(
      "steps.merge.outputs.ready == 'true'",
    );
    expect(
      refreshSave?.["continue-on-error"],
      `${name} refresh save`,
    ).toBeUndefined();
    expect(restoreSteps(refresh), `${name} refresh restore`).toHaveLength(1);
    expect(restoreSteps(refresh)[0]?.with, `${name} refresh restore`).toEqual({
      path: `\${{ runner.temp }}/test-timings`,
      key: TIMINGS_REFRESH_LOOKUP_KEY,
      "restore-keys": `${TIMINGS_RESTORE_PREFIX}\n`,
    });
    expect(saveSteps(refresh), `${name} refresh save`).toHaveLength(1);
    expect(saveSteps(refresh)[0]?.with, `${name} refresh save`).toEqual({
      path: `\${{ runner.temp }}/test-timings`,
      key: TIMINGS_REFRESH_KEY,
    });
    expect(downloadSteps(refresh), `${name} refresh download`).toHaveLength(1);
    expect(
      downloadSteps(refresh)[0]?.with,
      `${name} refresh download`,
    ).toMatchObject({
      pattern: refreshPattern[name] as string,
      "merge-multiple": true,
      path: `\${{ runner.temp }}/test-timings-parts`,
    });
  }

  // Every suite leg starts after the pin and downloads the pinned snapshot
  // only when the pin job succeeded: a leg of a failed pin falls back to the
  // default split together, preserving identical shard assignments and
  // leaving checks running, while a leg that cannot recover the snapshot a
  // successful pin published fails rather than running the default split
  // beside weighted peers.
  for (const [name, jobId] of SUITE_JOBS) {
    const job = jobOf(name, jobId);
    expect(job.needs, `${name} ${jobId} needs`).toContain(PIN_JOB);
    expect(job.if, `${name} ${jobId} if`).toContain("!cancelled()");
    const key = `${name} ${jobId}`;
    const downloads = downloadSteps(job);
    expect(downloads, `${key} download`).toHaveLength(1);
    const download = downloads[0];
    expect(download?.with, `${key} download`).toEqual({
      name: TIMINGS_PIN_ARTIFACT,
      path: `\${{ runner.temp }}/test-timings`,
    });
    expect(download?.if, `${key} download`).toBe(PIN_DOWNLOAD_IF[key]);
    expect(download?.if, `${key} download`).toContain(PIN_READY);
    expect(download?.["continue-on-error"], `${key} download`).toBe(
      PIN_DOWNLOAD_OPTIONAL[key],
    );
    const steps = job.steps ?? [];
    const guard = steps.find((step) => step.name === PIN_RERUN_STEP);
    if (guard === undefined) throw new Error(`${key} has no re-run guard step`);
    expect(guard.if, `${key} re-run guard`).toBe(PIN_RERUN_IF[key]);
    expect(guard.env, `${key} re-run guard`).toBeUndefined();
    // The guard fails the leg: it is not best-effort, it runs before the
    // suite step, and its script really exits nonzero (a script that only
    // echoes the words would pass a text match).
    expect(
      guard["continue-on-error"],
      `${key} re-run guard must fail the leg`,
    ).toBeUndefined();
    const suite = steps.find((step) =>
      Object.keys(step.env ?? {}).some((name) => isTimingsEnv(name)),
    );
    if (suite === undefined) throw new Error(`${key} has no suite step`);
    expect(steps.indexOf(guard), `${key} re-run guard order`).toBeLessThan(
      steps.indexOf(suite),
    );
    expect(guard.run, `${key} re-run guard`).toBeDefined();
    const guardDir = temp();
    const guardScript = join(guardDir, "guard.sh");
    writeFileSync(guardScript, guard.run ?? "");
    const guardRun = Bun.spawnSync(["bash", "-e", guardScript], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(guardRun, 1, `${key} re-run guard`);
    expect(guardRun.stdout.toString(), `${key} re-run guard`).toContain(
      "::error::",
    );
    expect(
      steps.indexOf(download as WorkflowStep),
      `${key} download order`,
    ).toBeGreaterThanOrEqual(0);
    expect(
      steps.indexOf(download as WorkflowStep),
      `${key} download order`,
    ).toBeLessThan(steps.indexOf(suite));
    expect(
      restoreSteps(job).length,
      `${key} restores no cache snapshot itself`,
    ).toBe(0);
  }
});

test("the pin decision step keeps the first attempt's split across retries", () => {
  const job = (
    pinName: string,
    attempt: number,
    conclusion: string | null,
  ) => ({ name: pinName, run_attempt: attempt, conclusion });
  const runStep = (
    workflow: string,
    pinName: string,
    answer: { pages: object[] } | "FAIL",
  ) => {
    const step = workflowDoc(workflow).jobs[PIN_JOB]?.steps?.find(
      (candidate) => candidate.name === PIN_DECISION_STEP,
    );
    if (!step?.run) throw new Error(`${workflow} has no pin decision step`);
    const dir = temp();
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const answers = join(dir, "answers.json");
    writeFileSync(answers, JSON.stringify(answer));
    writeFakeProgram(
      join(bin, "gh"),
      `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const answer = JSON.parse(readFileSync(${JSON.stringify(answers)}, "utf8"));
if (answer === "FAIL" || !args.includes("--paginate") || !args.includes("--jq")) {
  console.error("gh: HTTP 502");
  process.exit(1);
}
const filter = args[args.indexOf("--jq") + 1];
if (
  !filter.includes("select(.name == env.PIN_NAME") ||
  !filter.includes("(.run_attempt | tonumber) == 1") ||
  !filter.includes(".conclusion // \\"none\\"")
) {
  console.error("gh: fake does not understand filter " + filter);
  process.exit(1);
}
for (const page of answer.pages) {
  for (const job of page.jobs ?? []) {
    if (job.name === process.env.PIN_NAME && Number(job.run_attempt) === 1) {
      process.stdout.write(\`\${job.conclusion ?? "none"}\\n\`);
    }
  }
}
`,
    );
    const script = join(dir, "step.sh");
    writeFileSync(script, step.run);
    const output = join(dir, "output");
    writeFileSync(output, "");
    const result = Bun.spawnSync(["bash", "-e", script], {
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: "owner/repo",
        RUN_ID: "42",
        ATTEMPT: "3",
        PIN_NAME: pinName,
        GH_TOKEN: "token",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      result,
      output: readFileSync(output, "utf8"),
      published: readFileSync(output, "utf8").includes("published=true"),
    };
  };
  for (const [workflow, pinName] of [
    ["gates.yml", "pin test timings (linux)"],
    ["nightly.yml", "pin test timings (macos)"],
  ] as const) {
    // The first attempt's pin job decides every attempt, whatever a later
    // attempt's pin job ended with.
    const success = runStep(workflow, pinName, {
      pages: [
        {
          jobs: [
            job(pinName, 1, "success"),
            job(pinName, 2, "failure"),
            job(pinName, 3, null),
          ],
        },
      ],
    });
    expectSpawnExit(success.result, 0, `${workflow} first success`);
    expect(success.published, `${workflow} first success`).toBe(true);

    const paged = runStep(workflow, pinName, {
      pages: [
        { jobs: [job(pinName, 2, "failure")] },
        { jobs: [job(pinName, 1, "success")] },
      ],
    });
    expectSpawnExit(paged.result, 0, `${workflow} paged success`);
    expect(paged.published, `${workflow} paged success`).toBe(true);

    // Every way the first attempt's pin job did not succeed, and every way
    // the listing cannot say, fails the job without publishing anything: a
    // failed pin, a missing conclusion, an empty listing, a listing holding
    // only later attempts, a sibling platform's job, and an unreadable one.
    const failures: [string, { pages: object[] } | "FAIL", string][] = [
      [
        "first attempt failed",
        {
          pages: [
            { jobs: [job(pinName, 1, "failure"), job(pinName, 2, "success")] },
          ],
        },
        "default split",
      ],
      [
        "first attempt cancelled",
        { pages: [{ jobs: [job(pinName, 1, "cancelled")] }] },
        "default split",
      ],
      [
        "first attempt has no conclusion",
        { pages: [{ jobs: [job(pinName, 1, null)] }] },
        "default split",
      ],
      ["empty listing", { pages: [{ jobs: [] }] }, "cannot confirm"],
      ["no pages", { pages: [] }, "cannot confirm"],
      [
        "only later attempts",
        {
          pages: [
            { jobs: [job(pinName, 2, "success"), job(pinName, 3, "success")] },
          ],
        },
        "cannot confirm",
      ],
      [
        "another job's first attempt",
        { pages: [{ jobs: [job(`${pinName} other`, 1, "success")] }] },
        "cannot confirm",
      ],
      ["unreadable listing", "FAIL", "cannot confirm"],
    ];
    for (const [label, answer, message] of failures) {
      const run = runStep(workflow, pinName, answer);
      expectSpawnExit(run.result, 1, `${workflow} ${label}`);
      expect(run.published, `${workflow} ${label}`).toBe(false);
      expect(run.output, `${workflow} ${label}`).toBe("");
      expect(run.result.stdout.toString(), `${workflow} ${label}`).toContain(
        message,
      );
    }
  }
});

test("CI workflows set each suite step's timing env exactly as its job contracts", () => {
  // Every timing variable in the workflows is exactly the pair contracted for
  // its job, on the expected suite step alone: a step never hides an extra
  // timing control (JIG_TEST_UPDATE_TIMINGS included), one variable of the
  // pair, or the pair on a no-op step beside the command that runs the suite.
  const timingSteps: Record<string, { name: string; run: string }[]> = {};
  for (const [name, wf] of WORKFLOWS) {
    for (const [jobId, job] of Object.entries(wf.jobs)) {
      expect(
        Object.keys(job.env ?? {}).filter((key) => isTimingsEnv(key)),
        `${name} ${jobId} job env`,
      ).toEqual([]);
      for (const step of job.steps ?? []) {
        const env = step.env ?? {};
        const timings = Object.fromEntries(
          Object.entries(env).filter(([key]) => isTimingsEnv(key)),
        );
        if (Object.keys(timings).length === 0) continue;
        const key = `${name} ${jobId}`;
        timingSteps[key] = [
          ...(timingSteps[key] ?? []),
          { name: step.name ?? "", run: step.run ?? "" },
        ];
        expect(
          nightlyEnvAllowed(
            timings,
            "step",
            false,
            TIMINGS_STEP_ENV[name]?.[jobId],
          ),
          `${key} ${step.run ?? step.uses ?? ""}`,
        ).toBe(true);
      }
    }
  }
  const drivePrRun = `bun run test --shard=\${{ matrix.shard }}/4 ./plugin/skills/drive-pr/`;
  expect(timingSteps).toEqual({
    "gates.yml gate-set": [{ name: "Run gate set", run: "bun run gates" }],
    "gates.yml drive-pr-suite": [
      { name: "Run this shard of the drive-pr suite", run: drivePrRun },
    ],
    "nightly.yml platform-gates": [
      { name: "Run gate set", run: "bun run gates" },
    ],
    "nightly.yml drive-pr-suite": [
      { name: "Run this shard of the drive-pr suite", run: drivePrRun },
    ],
    "nightly.yml drive-pr-suite-windows": [
      { name: "Run this shard of the drive-pr suite", run: drivePrRun },
    ],
  });
});

test("CI workflows upload each shard's timing part as a best-effort artifact", () => {
  // Each suite leg uploads its timing part under an attempt-specific artifact
  // name and file, so multiple attempts of one shard coexist and a failed
  // upload of a retry cannot delete the earlier attempt's part; the refresh
  // merges every attempt's part in index order, and a failed cache refresh
  // never turns the required check red.
  const uploads = [
    {
      key: "gates.yml gate-set",
      when: `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && matrix.part == 'tests' }}`,
      name: `test-timings-part-gate-set-\${{ github.sha }}-\${{ strategy.job-index }}-\${{ github.run_attempt }}`,
      file: `gate-set-\${{ strategy.job-index }}-\${{ github.run_attempt }}.json`,
    },
    {
      key: "gates.yml drive-pr-suite",
      when: `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}`,
      name: `test-timings-part-drive-pr-\${{ github.sha }}-\${{ matrix.shard }}-\${{ github.run_attempt }}`,
      file: `drive-pr-\${{ matrix.shard }}-\${{ github.run_attempt }}.json`,
    },
    {
      key: "nightly.yml platform-gates",
      when: `\${{ github.ref == 'refs/heads/main' && matrix.part != 'checks' }}`,
      name: `test-timings-part-\${{ matrix.os }}-gate-set-\${{ github.sha }}-\${{ strategy.job-index }}-\${{ github.run_attempt }}`,
      file: `\${{ matrix.os }}-gate-set-\${{ strategy.job-index }}-\${{ github.run_attempt }}.json`,
    },
    {
      key: "nightly.yml drive-pr-suite",
      when: `\${{ github.ref == 'refs/heads/main' }}`,
      name: `test-timings-part-macos-drive-pr-\${{ github.sha }}-\${{ matrix.shard }}-\${{ github.run_attempt }}`,
      file: `macos-drive-pr-\${{ matrix.shard }}-\${{ github.run_attempt }}.json`,
    },
    {
      key: "nightly.yml drive-pr-suite-windows",
      when: `\${{ github.ref == 'refs/heads/main' }}`,
      name: `test-timings-part-windows-drive-pr-\${{ github.sha }}-\${{ matrix.shard }}-\${{ github.run_attempt }}`,
      file: `windows-drive-pr-\${{ matrix.shard }}-\${{ github.run_attempt }}.json`,
    },
  ];
  for (const expected of uploads) {
    const [name, jobId] = expected.key.split(" ") as [string, string];
    const steps = jobOf(name, jobId).steps ?? [];
    const upload = steps.find((step) => step.name === TIMINGS_UPLOAD_STEP);
    if (upload === undefined)
      throw new Error(`${expected.key} has no timing upload`);
    expect(upload.if, expected.key).toBe(expected.when);
    expect(upload["continue-on-error"], expected.key).toBe(true);
    expect(
      String(upload.uses ?? "").startsWith("actions/upload-artifact@"),
      expected.key,
    ).toBe(true);
    expect(upload.with, expected.key).toEqual({
      name: expected.name,
      path: `\${{ runner.temp }}/test-timings-out/${expected.file}`,
      "if-no-files-found": "ignore",
      "retention-days": 1,
    });
    const run = steps.findIndex((step) =>
      /^bun run (test|gates)\b/.test(step.run ?? ""),
    );
    expect(run, expected.key).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf(upload), expected.key).toBeGreaterThan(run);
  }
});
