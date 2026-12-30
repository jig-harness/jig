// The measured plan of the `packages` CI shards: how long each half takes and
// where the storage tests' second run is. Contracts: ci-shards.test.ts.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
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

test("after-merge and hub-storage shards are refused when their files or matrix leg are left out", () => {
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
  expect(
    matrixProblems(workflowWithShards(source, "inline", "after-merge")),
  ).toHaveLength(1);
  expect(
    matrixProblems(workflowWithShards(source, "inline", "hub-storage")),
  ).toHaveLength(1);

  // Removing a leg also works when the workflow writes `matrix.shard` as a
  // multiline YAML block sequence instead of an inline flow list.
  const multiline = workflowWithShards(source, "multiline");
  expect(multiline).not.toBe(source);
  expect(matrixProblems(multiline)).toEqual([]);
  expect(
    matrixProblems(workflowWithShards(multiline, "multiline", "after-merge")),
  ).toHaveLength(1);
  expect(
    matrixProblems(workflowWithShards(multiline, "multiline", "hub-storage")),
  ).toHaveLength(1);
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
  expect(PACKAGE_SHARDS.map((shard) => shard.name)).toEqual([
    "boundary",
    "first-run",
    "repair-rounds",
    "repair-base",
    "after-merge",
    "program",
    "hub-postgres",
    "hub-storage",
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

// The seconds are of earlier runs. `scripts/test-durations.ts` holds the files of
// a run itself to the same limit. The numbered multi-file storage-part runners
// (`hub-postgres-storage-<n>`) balance the storage files under #5251 and are
// checked by `hub-postgres-storage-parts.test.ts` and the half caps above.
test("the shard plan has no single test file whose known seconds reach the limit of one test file", () => {
  const slow = planned
    .flatMap(({ phases }) => phases.flatMap((phase) => phase.files))
    .filter((file) => !PART_FILE_RE.test(file))
    .filter((file) => packageTestSeconds([file]) >= 90);
  expect(slow).toEqual([]);
});

test("every discovered storage-test part is scheduled without two parts running in opposite halves, and the longest walkthrough shard has none", () => {
  const partNumberOf = (file: string) =>
    Number(file.match(PART_FILE_RE)?.[1] ?? 0);
  const parts = planned
    .flatMap(({ name, phases }) =>
      phases
        .flatMap((phase) => phase.files)
        .filter((file) => PART_FILE_RE.test(file))
        .map((file): [string, string] => [name, file]),
    )
    .sort(([, a], [, b]) => partNumberOf(a) - partNumberOf(b));
  const shardByPart = [
    "first-run",
    "repair-base",
    "after-merge",
    "program",
    "hub-postgres",
    "repair-base",
    "hub-storage",
    "hub-storage",
    "hub-storage",
    "hub-storage",
    "program",
    "repair-base",
    "after-merge",
  ];
  expect(parts).toEqual(
    storagePartFiles.map((file, index) => [
      shardByPart[index] ?? "hub-storage",
      file,
    ]),
  );

  // Two 3-worker storage-part files must never run concurrently in opposite
  // halves of the same shard.
  for (const { name, phases } of planned) {
    const halvesWithStorage = planPackageHalves(phases).filter((half) =>
      half.some((batch) => batch.files.some((file) => PART_FILE_RE.test(file))),
    );
    expect(
      halvesWithStorage.length,
      `${name} schedules storage parts in both halves`,
    ).toBeLessThanOrEqual(1);
  }
});
