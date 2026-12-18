import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

type WorkflowStep = {
  env?: Record<string, string>;
  run?: string;
  name?: string;
  with?: Record<string, unknown>;
};

// The formal proof job and the gate job that waits for it: the workflow's
// formal area, its CI hold, and the Lean toolchain it must not skip.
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

test("the formal proof job runs only for the formal area, under the CI hold's exclusions", async () => {
  const formal = (await gatesJobs())["formal-proofs"];
  expect(formal?.needs).toBe("areas");
  expect(formal?.if).toContain('"formal"');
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
  expect(status?.env?.FORMAL_SELECTED).toContain('"formal"');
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
    step.run?.includes("bun run test tools/formal/hub-models/run.test.ts"),
  );
  expect(tests?.env?.JIG_REQUIRE_APALACHE).toBe("1");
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
