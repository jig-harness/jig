// The measured plan of the `packages` CI shards: which files the after-merge
// shard holds and which cases each half runs. Contracts: ci-shards.test.ts.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  planPackageHalves,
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

test("the after-merge shard is refused when its files or its matrix leg are left out", () => {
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
    return validateWorkflowShards(
      ROOT,
      undefined,
      relative(ROOT, workflow),
    ).filter((problem) => problem.startsWith("packages matrix"));
  };
  const cut = source.replace(
    "repair-base, after-merge, program, hub-postgres, hub-storage]",
    "repair-base, program, hub-postgres, hub-storage]",
  );
  expect(cut).not.toBe(source);
  expect(matrixProblems(cut)).toHaveLength(1);
});

// The runtime finds a shard for a file that none names, so taking a shard
// out of the manifest and the matrix together would pass their own checks and
// overload that leg again.
test("the manifest keeps the measured shards and the cases each half runs", () => {
  const files = Object.fromEntries(
    PACKAGE_SHARDS.map((shard) => [
      shard.name,
      shard.phases.flatMap((phase) => phase.files),
    ]),
  );
  expect(Object.keys(files)).toEqual([
    "boundary",
    "first-run",
    "repair-rounds",
    "repair-base",
    "after-merge",
    "program",
    "hub-postgres",
    "hub-storage",
  ]);
  expect(files["after-merge"]).toEqual([
    "tools/packages/after-merge.test.ts",
    "tools/packages/hub-postgres-store.test.ts",
    "tools/packages/hub-postgres-storage-3.test.ts",
  ]);
  const halves = (name: string) =>
    planPackageHalves(
      PACKAGE_SHARDS.find((shard) => shard.name === name)?.phases ?? [],
    ).map((half) =>
      half.map(({ files, selection }) =>
        selection
          ? { [selection.include ? "only" : "all but"]: selection.names }
          : files,
      ),
    );
  const afterMerge = [
    "settle five queued merges through one host slot",
    "write nothing twice when the host dies, and nothing after a stop or a revert",
    "a follow-up killed at every step after its agent files, comments and closes once (reserve)",
    "a follow-up killed at every step after its agent files, comments and closes once (consume)",
  ];
  expect(halves("after-merge")).toEqual([
    [{ only: afterMerge }, ["tools/packages/hub-postgres-storage-3.test.ts"]],
    [{ "all but": afterMerge }, ["tools/packages/hub-postgres-store.test.ts"]],
  ]);
  const repairRounds = [
    "Chromium approves installed repair rounds and refuses a moved head",
    "answer a review and repair the checks, one bounded round after the other",
    "a conflict merge against an older base starts another round when the base still conflicts",
    "repair the original base after changing the setting and refuse a retargeted pull",
  ];
  expect(halves("repair-rounds")).toEqual([
    [{ only: repairRounds }],
    [{ "all but": repairRounds }],
  ]);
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
