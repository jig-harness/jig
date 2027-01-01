// The measured plan of the `packages` CI shards: how long each half takes and
// where the storage tests' second run is. Contracts: ci-shards.test.ts.
import { afterAll, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import { FAIL_THRESHOLD_SECONDS } from "../../scripts/test-durations.ts";
import {
  packageTestSeconds,
  planPackageHalves,
  validatePackageHalves,
  withDiscoveredPackageTests,
} from "./ci-shard-halves.ts";
import {
  discoverPostgresPackageTests,
  PACKAGE_SHARDS,
  validateShardPartition,
  validateWorkflowShards,
} from "./ci-shards.ts";
import { PART_FILE_RE, storagePartFiles } from "./hub-postgres-storage-plan.ts";

const ROOT = resolve(import.meta.dir, "../..");
const dir = mkdtempSync(join(tmpdir(), "jig-ci-shard-plan-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Rewrites `jobs.packages.strategy.matrix.shard` in YAML as an inline flow
 * list or a multiline YAML block sequence, optionally omitting one shard, and
 * asserts the rewritten YAML parses cleanly to the expected shard list. */
function workflowWithShards(
  yamlText: string,
  format: "inline" | "multiline",
  omitted?: string,
): string {
  const doc = loadYaml(yamlText) as {
    jobs: { packages: { strategy: { matrix: { shard: string[] } } } };
  };
  const before = doc.jobs.packages.strategy.matrix.shard;
  if (omitted !== undefined) expect(before).toContain(omitted);
  const next =
    omitted === undefined ? before : before.filter((name) => name !== omitted);
  const inlineBefore = `shard: [${before.join(", ")}]`;
  const multilineBefore = `shard:\n${before.map((name) => `          - ${name}`).join("\n")}`;
  const current = yamlText.includes(inlineBefore)
    ? inlineBefore
    : multilineBefore;
  expect(yamlText).toContain(current);
  const rendered =
    format === "inline"
      ? `shard: [${next.join(", ")}]`
      : `shard:\n${next.map((name) => `          - ${name}`).join("\n")}`;
  const rewritten = yamlText.replace(current, rendered);
  expect(rewritten.trimStart().startsWith("{")).toBe(false);
  if (format === "multiline") {
    for (const name of next) expect(rewritten).toContain(`          - ${name}`);
    if (omitted !== undefined)
      expect(rewritten).not.toContain(`          - ${omitted}`);
  }
  const parsed = loadYaml(rewritten) as typeof doc;
  expect(parsed.jobs.packages.strategy.matrix.shard).toEqual(next);
  return rewritten;
}

test("the package shard check refuses missing files and missing matrix legs", () => {
  const unassigned =
    "PostgreSQL test file is not assigned to any shard: tools/packages/after-merge.test.ts";
  const emptied = PACKAGE_SHARDS.map((shard) =>
    shard.name === "after-merge" ? { ...shard, phases: [] } : shard,
  );
  expect(validateShardPartition(ROOT, emptied)).toContain(unassigned);

  const source = readFileSync(
    join(ROOT, ".github/workflows/gates.yml"),
    "utf8",
  );
  const workflow = join(dir, "gates.yml");
  const matrixProblems = (text: string) => {
    writeFileSync(workflow, text);
    return validateWorkflowShards(dir, undefined, "gates.yml").filter(
      (problem) => problem.startsWith("packages matrix"),
    );
  };
  expect(matrixProblems(source)).toEqual([]);
  const names = PACKAGE_SHARDS.map(({ name }) => name);
  for (const format of ["inline", "multiline"] as const) {
    expect(matrixProblems(workflowWithShards(source, format))).toEqual([]);
    for (const omitted of names) {
      const remaining = names.filter((name) => name !== omitted);
      expect(
        matrixProblems(workflowWithShards(source, format, omitted)),
        `${format} matrix without ${omitted}`,
      ).toEqual([
        `packages matrix must have only axis 'shard' matching ${JSON.stringify(names)} (got keys=["shard"], shard=${JSON.stringify(remaining)})`,
      ]);
    }
  }
});

/** Each PostgreSQL shard with the files that no shard names, as CI runs it. */
const planned = withDiscoveredPackageTests(
  PACKAGE_SHARDS,
  discoverPostgresPackageTests(ROOT),
).filter((shard) => shard.postgres);

// The runtime finds a shard for a file that none names, so taking a shard
// out of the manifest and the matrix together would pass their own checks and
// overload that leg again.
test("the manifest keeps the measured shards, and no half of one is overloaded", () => {
  expect(
    PACKAGE_SHARDS.map(({ name, phases }) => [
      name,
      phases.map(({ kind }) => kind),
    ]),
  ).toEqual([
    ["boundary", []],
    ["first-run", ["walkthrough"]],
    ["repair-rounds", ["walkthrough"]],
    ["repair-base", ["walkthrough"]],
    ["after-merge", ["walkthrough"]],
    ["program", ["walkthrough", "retry"]],
    ["hub-postgres", ["walkthrough", "checkpoint"]],
    ["hub-storage", ["walkthrough"]],
    ["hub-topics", ["walkthrough", "checkpoint"]],
    ["hub-recovery", ["walkthrough", "checkpoint"]],
    ["hub-outages", ["walkthrough"]],
  ]);
  for (const { name, phases } of planned) {
    const halves = planPackageHalves(phases);
    expect(validatePackageHalves(phases, halves)).toEqual([]);
    const seconds = halves.map((half) =>
      packageTestSeconds(half.flatMap((batch) => batch.files)),
    );
    // Room for some new files, 30 s each, before someone gives them a place.
    expect(Math.max(...seconds), `${name}: ${seconds}`).toBeLessThan(300);
    expect(
      Math.max(...seconds) - Math.min(...seconds),
      `${name}: ${seconds}`,
    ).toBeLessThan(40);
  }
});

// The plan uses earlier runs. `scripts/test-durations.ts` reports actual
// overruns, which this repository currently treats as warnings. The numbered
// multi-file storage runners balance their files separately, with the
// wrapper times included in the half caps above.
test("the shard plan has no single test file whose known seconds reach the limit of one test file", () => {
  const slow = planned
    .flatMap(({ phases }) => phases.flatMap((phase) => phase.files))
    .filter((file) => !PART_FILE_RE.test(file))
    .filter((file) => packageTestSeconds([file]) >= FAIL_THRESHOLD_SECONDS);
  expect(slow).toEqual([]);
});

test("every storage part is scheduled once, at most two per shard in one half", () => {
  const scheduled: string[] = [];
  for (const { name, phases } of planned) {
    const [first, second] = planPackageHalves(phases);
    const firstParts = first
      .flatMap(({ files }) => files)
      .filter((file) => PART_FILE_RE.test(file));
    const secondParts = second
      .flatMap(({ files }) => files)
      .filter((file) => PART_FILE_RE.test(file));
    expect(firstParts.length, name).toBeLessThanOrEqual(2);
    expect(secondParts, name).toEqual([]);
    scheduled.push(...firstParts);
  }
  expect(scheduled).toHaveLength(storagePartFiles.length);
  expect(new Set(scheduled)).toEqual(new Set(storagePartFiles));
});

test("an unmeasured storage file adds to its part's measured half charge", () => {
  const fixture = join(dir, "storage-growth");
  const packages = join(fixture, "tools/packages");
  mkdirSync(packages, { recursive: true });
  mkdirSync(join(fixture, "tools/design"), { recursive: true });
  for (const file of [
    "ci-shard-halves.ts",
    "ci-shards-manifest.ts",
    "hub-postgres-storage-plan.ts",
  ]) {
    copyFileSync(join(import.meta.dir, file), join(packages, file));
  }
  const part = "tools/packages/hub-postgres-storage-3.test.ts";
  writeFileSync(join(fixture, part), "");
  // One measured wrapper with nine synthetic files over its three worker lanes.
  for (let i = 0; i < 9; i++) {
    writeFileSync(
      join(fixture, `tools/design/hub-storage-fixture-${i}.test.ts`),
      "",
    );
  }

  function estimate(probe: string) {
    const run = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { packageTestSeconds } from "./tools/packages/ci-shard-halves.ts";
          import { storagePartEstimatedSeconds, storageParts } from "./tools/packages/hub-postgres-storage-plan.ts";
          console.log(JSON.stringify({
            live: storagePartEstimatedSeconds[${JSON.stringify(part)}],
            charged: packageTestSeconds([${JSON.stringify(part)}]),
            probeInPart: storageParts[0].includes(${JSON.stringify(probe)}),
          }));
        `,
      ],
      { cwd: fixture },
    );
    expectSpawnExit(run, 0);
    return JSON.parse(run.stdout.toString()) as {
      live: number;
      charged: number;
      probeInPart: boolean;
    };
  }

  for (const name of ["cold-probe", "added-file"]) {
    const probe = `tools/design/hub-storage-${name}.test.ts`;
    const before = estimate(probe);
    writeFileSync(join(fixture, probe), "");
    const after = estimate(probe);
    expect(after.probeInPart).toBe(true);
    expect(after.live).toBeGreaterThan(before.live);
    expect(after.charged).toBeCloseTo(
      before.charged + (after.live - before.live),
      8,
    );
  }
});

test("the topic-person and multi-evidence suites share one half", () => {
  const shard = planned.find(({ name }) => name === "hub-topics");
  if (!shard) throw new Error("hub-topics is missing from the package plan");
  const people = "tools/packages/hub-topic-people.test.ts";
  const topicHalf = planPackageHalves(shard.phases)
    .map((half) => half.flatMap(({ files }) => files))
    .find((files) => files.includes(people));
  expect(topicHalf).toEqual(
    expect.arrayContaining([
      people,
      "tools/packages/hub-topic-people-evidence.test.ts",
      "tools/packages/recovery-log/multi-evidence.test.ts",
    ]),
  );
});
