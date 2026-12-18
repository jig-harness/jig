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
import { join } from "node:path";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { nightlyEnvAllowed } from "./gates-workflow-contract.ts";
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

test("CI workflows restore and refresh per-file test timings on main without widening test step env", () => {
  type WorkflowDoc = {
    jobs: Record<
      string,
      {
        if?: string;
        needs?: string[];
        steps?: { uses?: string; run?: string; env?: Record<string, string> }[];
      }
    >;
  };
  const read = (name: string) =>
    loadYaml(
      readFileSync(join(ROOT, ".github/workflows", name), "utf8"),
    ) as WorkflowDoc;
  const gatesWf = read("gates.yml");
  const nightlyWf = read("nightly.yml");

  expect(gatesWf.jobs["refresh-timings"]?.if).toContain("refs/heads/main");
  expect(gatesWf.jobs.gates?.needs).not.toContain("refresh-timings");
  expect(nightlyWf.jobs["refresh-timings"]?.if).toContain("refs/heads/main");

  for (const [wf, jobId] of [
    [gatesWf, "gate-set"],
    [gatesWf, "drive-pr-suite"],
    [nightlyWf, "platform-gates"],
    [nightlyWf, "drive-pr-suite"],
    [nightlyWf, "drive-pr-suite-windows"],
  ] as const) {
    const steps = wf.jobs[jobId]?.steps ?? [];
    expect(
      steps.some((step) => step.uses?.startsWith("actions/cache/restore@")),
    ).toBe(true);
  }

  // Every timing variable in the workflows stays inside the contract's
  // shapes, so a widened expression in a real step fails here.
  const timingJobs: Record<string, string[]> = {};
  for (const [name, wf] of [
    ["gates.yml", gatesWf],
    ["nightly.yml", nightlyWf],
  ] as const) {
    for (const [jobId, job] of Object.entries(wf.jobs)) {
      for (const step of job.steps ?? []) {
        const env = step.env ?? {};
        const timings = Object.fromEntries(
          Object.entries(env).filter(
            ([key]) =>
              key === "JIG_TEST_TIMINGS" || key === "JIG_TEST_TIMINGS_OUT",
          ),
        );
        if (Object.keys(timings).length === 0) continue;
        timingJobs[name] = [...(timingJobs[name] ?? []), jobId];
        expect(
          nightlyEnvAllowed(timings, "step", false),
          `${name} ${jobId} ${step.run ?? step.uses ?? ""}`,
        ).toBe(true);
      }
    }
  }
  expect(timingJobs).toEqual({
    "gates.yml": ["gate-set", "drive-pr-suite"],
    "nightly.yml": [
      "platform-gates",
      "drive-pr-suite",
      "drive-pr-suite-windows",
    ],
  });

  expect(
    nightlyEnvAllowed(
      {
        JIG_TEST_TIMINGS: `\${{ runner.temp }}/test-timings/timings.json`,
        JIG_TEST_TIMINGS_OUT: `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('{0}/test-timings-out/drive-pr-{1}.json', runner.temp, matrix.shard) || '' }}`,
      },
      "step",
      false,
    ),
  ).toBe(true);
  for (const bad of [
    `\${{ runner.temp }}/test-timings-out/unconditional.json`,
    `\${{ github.ref == 'refs/heads/main' && format('{0}/test-timings-out/{1}.json', runner.temp, github.run_id) || '' }}`,
  ])
    expect(
      nightlyEnvAllowed({ JIG_TEST_TIMINGS_OUT: bad }, "step", false),
    ).toBe(false);
});
