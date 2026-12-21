// Scope: unit tests and architectural invariants for targeted PostgreSQL
// walkthrough selection integrated with PACKAGE_SHARDS.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, test } from "bun:test";
import { PACKAGE_SHARDS } from "./ci-shards-manifest.ts";
import { listPackages } from "./evidence.ts";
import {
  FILE_PACKAGES,
  KNOWN_PACKAGES,
  narrowPhaseForSelection,
  selectWalkthroughs,
} from "./select-walkthroughs.ts";
import type { Selection } from "./select.ts";

const ROOT = join(import.meta.dir, "..", "..");

const narrowed = (...packages: string[]): Selection => ({
  all: false,
  reasons: [],
  packages,
  required: [],
});

const allSelected = (...reasons: string[]): Selection => ({
  all: true,
  reasons,
  packages: [...KNOWN_PACKAGES],
  required: [],
});

const allShardFiles = PACKAGE_SHARDS.flatMap((s) =>
  s.phases.flatMap((p) => [...p.files]),
);

test("uncertain or all-package scope fails closed to every PostgreSQL shard file", () => {
  const plan = selectWalkthroughs(allSelected("root toolchain changed"));
  expect(plan.all).toBe(true);
  expect(plan.files).toEqual(allShardFiles);
});

test("unknown workspace package fails closed to every PostgreSQL shard file", () => {
  const plan = selectWalkthroughs(narrowed("@jig/future-service"));
  expect(plan.all).toBe(true);
  expect(plan.files).toEqual(allShardFiles);
});

test("narrowed leaf package changes select only the shard files exercising them", () => {
  expect(selectWalkthroughs(narrowed("@jig/front")).files).toEqual([]);
  expect(selectWalkthroughs(narrowed("@jig/app")).files).toEqual([
    "tools/packages/hub-program.test.ts",
  ]);
  expect(selectWalkthroughs(narrowed("@jig/integration")).files).toEqual([
    "tools/packages/hub-connector-program.test.ts",
  ]);
  expect(selectWalkthroughs(narrowed("@jig/harness")).files).toEqual([
    "tools/packages/first-run.test.ts",
    "tools/packages/repair-rounds.test.ts",
    "tools/packages/first-run-owners.test.ts",
    "tools/packages/repair-base.test.ts",
    "tools/packages/hub-sources-program.test.ts",
    "tools/packages/after-merge.test.ts",
  ]);
  expect(selectWalkthroughs(narrowed("@jig/dispatcher")).files).toEqual([
    "tools/packages/first-run.test.ts",
    "tools/packages/repair-rounds.test.ts",
    "tools/packages/first-run-owners.test.ts",
    "tools/packages/repair-base.test.ts",
    "tools/packages/hub-program.test.ts",
    "tools/packages/hub-sources-program.test.ts",
    "tools/packages/hub-connector-program.test.ts",
    "tools/packages/hub-dispatch-program.test.ts",
    "tools/packages/after-merge.test.ts",
    "tools/packages/hub-merge-readiness.test.ts",
    "tools/packages/hub-retry.test.ts",
  ]);
  expect(selectWalkthroughs(narrowed("@jig/hub")).files).toEqual(allShardFiles);
});

test("narrowPhaseForSelection trims files and requiredCases and skips unaffected phases", () => {
  const program = PACKAGE_SHARDS.find((s) => s.name === "program");
  expect(program).toBeDefined();
  const [walkthrough, retry, checkpoint] = program?.phases ?? [];
  expect(walkthrough).toBeDefined();
  expect(retry).toBeDefined();
  expect(checkpoint).toBeDefined();

  const appPlan = selectWalkthroughs(narrowed("@jig/app"));
  const narrowedWalk =
    walkthrough && narrowPhaseForSelection(walkthrough, appPlan);
  expect(narrowedWalk?.files).toEqual(["tools/packages/hub-program.test.ts"]);
  expect(Object.keys(narrowedWalk?.requiredCases ?? {})).toEqual([
    "tools/packages/hub-program.test.ts",
  ]);
  expect(retry && narrowPhaseForSelection(retry, appPlan)).toBeUndefined();
  expect(
    checkpoint && narrowPhaseForSelection(checkpoint, appPlan),
  ).toBeUndefined();

  const fullPlan = selectWalkthroughs(allSelected("push"));
  expect(walkthrough && narrowPhaseForSelection(walkthrough, fullPlan)).toBe(
    walkthrough,
  );
  expect(retry && narrowPhaseForSelection(retry, fullPlan)).toBe(retry);
});

test("KNOWN_PACKAGES matches the repository's workspace packages", () => {
  const actual = listPackages(ROOT)
    .map((p) => p.name)
    .sort();
  expect([...KNOWN_PACKAGES].sort()).toEqual(actual);
});

const TS_TRANSPILER = new Bun.Transpiler({ loader: "ts" });

function resolveLocalImport(
  fromFile: string,
  specifier: string,
): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}/index.ts`])
    if (existsSync(candidate)) return candidate;
  return undefined;
}

function transitiveWorkspacePackages(entry: string): Set<string> {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const stack = [resolve(ROOT, entry)];
  while (stack.length > 0) {
    const file = stack.pop();
    if (!file || seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    const match = rel.match(/^packages\/([a-z-]+)\//);
    if (match) {
      packages.add(`@jig/${match[1]}`);
      continue;
    }
    if (!rel.endsWith(".ts") && !rel.endsWith(".tsx")) continue;
    const source = readFileSync(file, "utf8").replace(/^#![^\n]*\n/, "");
    for (const imp of TS_TRANSPILER.scanImports(source)) {
      if (!imp.path.startsWith(".")) continue;
      const target = resolveLocalImport(file, imp.path);
      if (target) stack.push(target);
    }
  }
  return packages;
}

test("FILE_PACKAGES covers every PACKAGE_SHARDS file and every transitively imported package", () => {
  expect(Object.keys(FILE_PACKAGES).sort()).toEqual([...allShardFiles].sort());
  for (const file of allShardFiles) {
    const packages = FILE_PACKAGES[file] ?? [];
    for (const pkg of transitiveWorkspacePackages(file))
      expect(packages).toContain(pkg);
  }
});
