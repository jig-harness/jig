import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

type WorkflowStep = {
  env?: Record<string, string>;
  run?: string;
  name?: string;
  with?: Record<string, unknown>;
};

// The formal proof job and the gate job that waits for it: the workflow's
// formal-proofs area, its CI hold, and the Lean toolchain it must not skip.
async function gatesJobs(): Promise<
  Record<
    string,
    { if?: string; needs?: string | string[]; steps?: WorkflowStep[] }
  >
> {
  const { load } = await import("js-yaml");
  const workflow = readFileSync(
    join(root, ".github/workflows/gates.yml"),
    "utf8",
  );
  return (load(workflow) as { jobs: Record<string, never> }).jobs;
}

test("the formal proof job runs only for the formal-proofs area, under the CI hold's exclusions", async () => {
  const formal = (await gatesJobs())["formal-proofs"];
  expect(formal?.needs).toBe("areas");
  expect(formal?.if).toContain('"formal-proofs"');
  expect(formal?.if).toContain("ci:hold");
});

test("a selected formal proof job must pass, and cannot skip its Lean requirement", async () => {
  const jobs = await gatesJobs();
  const formal = jobs["formal-proofs"];
  const proof = (formal?.steps ?? []).find(
    (step) => step.run === "bun tools/formal/check-formal.ts --check",
  );
  expect(proof?.env?.JIG_REQUIRE_LEAN).toBe("1");
  // The proof-dependency checks compile Lean projects, so the Lean-equipped
  // job runs them and requires the toolchain; the gate set's test legs skip
  // them, where a toolchain that failed to install would otherwise hide.
  const tests = (formal?.steps ?? []).find(
    (step) => step.run === "bun run test tools/formal/check-formal.test.ts",
  );
  expect(tests?.env?.JIG_REQUIRE_LEAN).toBe("1");
  const status = (jobs.gates?.steps ?? []).find((step) =>
    (step.run ?? "").includes("required jobs did not pass"),
  );
  expect(status?.run).toContain("formal-proofs($FORMAL)");
  expect(status?.env?.FORMAL_SELECTED).toContain('"formal-proofs"');
});

test("a selected formal proof job runs the bounded Hub models and cannot skip their Java requirement", async () => {
  const formal = (await gatesJobs())["formal-proofs"];
  const steps = formal?.steps ?? [];
  const models = steps.find((step) =>
    step.run?.includes("bun tools/formal/check-hub-models.ts"),
  );
  expect(models?.env?.JIG_REQUIRE_APALACHE).toBe("1");
  expect(models?.run).toContain("JAVA_HOME_21_X64");
  const tests = steps.find((step) =>
    step.run?.includes("bun run test --parallel=2 tools/formal/hub-models/run"),
  );
  expect(tests?.env?.JIG_REQUIRE_APALACHE).toBe("1");
  // The filter is a path prefix, so it must be that command's own line and
  // must select every real-run suite in the directory: a narrower filter
  // would skip suites while the job stays green.
  const filter = "tools/formal/hub-models/run";
  const commands = (tests?.run ?? "").split("\n").map((line) => line.trim());
  expect(commands).toContain(`bun run test --parallel=2 ${filter}`);
  const suites = readdirSync(join(root, "tools/formal/hub-models")).filter(
    (name) => /^run.*\.test\.ts$/.test(name),
  );
  expect(suites.length).toBeGreaterThan(1);
  for (const suite of suites)
    expect(`tools/formal/hub-models/${suite}`.startsWith(filter)).toBe(true);
});

test("the model run record is uploaded from its hidden directory", async () => {
  const upload = ((await gatesJobs())["formal-proofs"]?.steps ?? []).find(
    (step) => step.with?.name === "hub-model-run-record",
  );
  expect(upload?.with?.path).toBe(".context/hub-models");
  // The uploader skips a dot-prefixed directory unless told to include it.
  expect(upload?.with?.["include-hidden-files"]).toBe(true);
});

test("the formal area covers every document the Hub model checker reads", async () => {
  const { load } = await import("js-yaml");
  const catalog = load(
    readFileSync(join(root, ".config/change-areas.yaml"), "utf8"),
  ) as { areas: Record<string, { paths: string[] }> };
  const paths = catalog.areas.formal?.paths ?? [];
  // A change to only the chapter, the catalogs or the matrix must still run
  // the static check that compares the index against them.
  expect(paths).toContain("design/hub-verification.md");
  expect(paths).toContain("design/hub-protocol/**");
});

test("a change to a helper the Hub model checker runs on selects the formal area", async () => {
  const { resolveAreas, readCatalog } = await import("./change-areas.ts");
  const doc = readCatalog(join(root, ".config/change-areas.yaml")) as {
    areas: Parameters<typeof resolveAreas>[1];
  };
  for (const path of [
    "tools/packages/child.ts",
    "lib/tree-root.ts",
    "lib/bounded-shell.ts",
    "lib/cli.ts",
    "plugin/shared/guards.ts",
    "plugin/shared/outcome.ts",
    "plugin/shared/errors.ts",
    "plugin/shared/log.ts",
    "plugin/shared/dropped.ts",
    "plugin/shared/time.ts",
    "design/hub-protocol/verification-matrix.md",
  ])
    expect(resolveAreas([path], doc.areas).areas, path).toContain("formal");
});

type Areas = Record<string, { paths: string[]; impliedBy: string[] }>;

async function catalogAreas(): Promise<Areas> {
  const { load } = await import("js-yaml");
  return (
    load(readFileSync(join(root, ".config/change-areas.yaml"), "utf8")) as {
      areas: Areas;
    }
  ).areas;
}

/** The repository files `entries` import, relative imports followed through. */
function importClosure(entries: string[]): string[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>();
  const stack = entries.map((entry) => join(root, entry));
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(?:[cm]?[jt]s|tsx)$/.test(file)) continue;
    for (const { path } of transpiler.scanImports(
      readFileSync(file, "utf8").replace(/^#!.*/, ""),
    )) {
      if (!path.startsWith(".")) continue;
      const target = resolve(dirname(file), path);
      const found = [target, `${target}.ts`].find((candidate) =>
        existsSync(candidate),
      );
      if (found) stack.push(found);
    }
  }
  return [...seen].map((file) => relative(root, file).replaceAll("\\", "/"));
}

test("the formal-proofs area holds every file the job's checks import, and nothing implies it", async () => {
  const { resolveAreas, readCatalog } = await import("./change-areas.ts");
  const areas = await catalogAreas();
  expect(areas["formal-proofs"]?.impliedBy).toEqual([]);
  for (const [id, area] of Object.entries(areas))
    expect(area.impliedBy, id).not.toContain("formal-proofs");
  const doc = readCatalog(join(root, ".config/change-areas.yaml")) as {
    areas: Parameters<typeof resolveAreas>[1];
  };
  const bunfig = readFileSync(join(root, "bunfig.toml"), "utf8");
  const preloads = [...bunfig.matchAll(/"\.\/([^"]+\.ts)"/g)].map(
    ([, path]) => path as string,
  );
  expect(preloads.length).toBeGreaterThan(0);
  const runs = readdirSync(join(root, "tools/formal/hub-models"))
    .filter((name) => /^run.*\.test\.ts$/.test(name))
    .map((name) => `tools/formal/hub-models/${name}`);
  const entries = [
    "tools/formal/check-formal.ts",
    "tools/formal/check-formal.test.ts",
    "tools/formal/check-hub-models.ts",
    "tools/formal/drive-pr-lease-conformance.test.ts",
    "scripts/test.ts",
    ...runs,
    ...preloads,
  ];
  const files = [
    ...importClosure(entries),
    "bunfig.toml",
    "package.json",
    "bun.lock",
    "mise.toml",
    "biome.json",
    ".github/workflows/gates.yml",
    "formal/hub/index.json",
    "formal/lean-toolchain",
    "design/hub-verification.md",
    "design/hub-protocol/verification-matrix.md",
  ];
  for (const file of files)
    expect(resolveAreas([file], doc.areas).seedAreas, file).toContain(
      "formal-proofs",
    );
});

test("a change only the formal area's own tests read leaves the formal proof job out", async () => {
  const { resolveAreas, readCatalog } = await import("./change-areas.ts");
  const doc = readCatalog(join(root, ".config/change-areas.yaml")) as {
    areas: Parameters<typeof resolveAreas>[1];
  };
  // A dispatcher change implies the formal area, whose own tests the gate set
  // runs, but the proofs read none of the dispatcher.
  const { areas } = resolveAreas(
    ["plugin/dispatch/lib/pickup-tier.ts"],
    doc.areas,
  );
  expect(areas).toContain("formal");
  expect(areas).not.toContain("formal-proofs");
  expect(resolveAreas(["formal/JigFormal.lean"], doc.areas).areas).toContain(
    "formal-proofs",
  );
});
