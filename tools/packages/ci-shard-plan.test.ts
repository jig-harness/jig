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

const ROOT = resolve(import.meta.dir, "../..");
const dir = mkdtempSync(join(tmpdir(), "jig-ci-shard-plan-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function workflowWithoutShard(yamlText: string, omitted: string): string {
  const doc = loadYaml(yamlText) as {
    jobs: { packages: { strategy: { matrix: { shard: string[] } } } };
  };
  const before = doc.jobs.packages.strategy.matrix.shard;
  expect(before).toContain(omitted);
  doc.jobs.packages.strategy.matrix.shard = before.filter(
    (name) => name !== omitted,
  );
  return `${JSON.stringify(doc, null, 2)}\n`;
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
    matrixProblems(workflowWithoutShard(source, "after-merge")),
  ).toHaveLength(1);
  expect(
    matrixProblems(workflowWithoutShard(source, "hub-storage")),
  ).toHaveLength(1);

  // Removing a leg also works when the workflow writes `matrix.shard` as a
  // multiline YAML sequence instead of an inline flow list.
  const multiline = source.replace(
    /shard: \[([^\]]+)\]/,
    (_, items: string) =>
      `shard:\n${items
        .split(",")
        .map((item) => `          - ${item.trim()}`)
        .join("\n")}`,
  );
  expect(multiline).not.toBe(source);
  expect(matrixProblems(multiline)).toEqual([]);
  expect(
    matrixProblems(workflowWithoutShard(multiline, "after-merge")),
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
// a run itself to the same limit. The six multi-file storage-part runners
// (`hub-postgres-storage-<n>`) balance the storage files under #5251 and are
// checked by `hub-postgres-storage-parts.test.ts` and the half caps above.
test("the shard plan has no single test file whose known seconds reach the limit of one test file", () => {
  const slow = planned
    .flatMap(({ phases }) => phases.flatMap((phase) => phase.files))
    .filter((file) => !/\/hub-postgres-storage-\d+\.test\.ts$/.test(file))
    .filter((file) => packageTestSeconds([file]) >= 90);
  expect(slow).toEqual([]);
});

test("each part of the storage tests has a shard to itself, and the longest shard has none", () => {
  const parts = withDiscoveredPackageTests(
    PACKAGE_SHARDS,
    discoverPostgresPackageTests(ROOT),
  ).flatMap(({ name, phases }) =>
    phases
      .flatMap((phase) => phase.files)
      .filter((file) => /\/hub-postgres-storage-\d+\.test\.ts$/.test(file))
      .map((file) => [name, file]),
  );
  expect(parts).toEqual(
    [
      "first-run",
      "repair-base",
      "after-merge",
      "program",
      "hub-postgres",
      "hub-storage",
    ].map((name, n) => [
      name,
      `tools/packages/hub-postgres-storage-${n + 1}.test.ts`,
    ]),
  );
});
