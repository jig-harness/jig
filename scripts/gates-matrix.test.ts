import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("the gate-set job's matrix is the one the areas resolve, and the full one runs every part of the gate set, every test shard once, with nothing to suppress a leg", async () => {
  const { PART_ENV, TEST_SHARD_ENV, TEST_PATHS_ENV, PARTS } = await import(
    "./gates.ts"
  );
  const { fullMatrix } = await import("./area-validation.ts");
  const { GATE_SET_MATRIX, TIMINGS_UPLOAD_STEP } = await import(
    "./gates-workflow-contract.ts"
  );
  const { load } = await import("js-yaml");
  type Step = {
    id?: string;
    name?: string;
    run?: string;
    uses?: string;
    if?: unknown;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
    "continue-on-error"?: unknown;
  };
  const { jobs } = load(
    readFileSync(join(root, ".github/workflows/gates.yml"), "utf8"),
  ) as {
    jobs: Record<
      string,
      {
        strategy?: Record<string, unknown> & { matrix?: unknown };
        outputs?: Record<string, string>;
        steps: Step[];
        "continue-on-error"?: unknown;
      }
    >;
  };
  const job = jobs["gate-set"];
  if (job === undefined) throw new Error("no gate-set job");
  // Every leg must report: one failing leg may not cancel the others, and no
  // leg may fail without failing the job. The best-effort timing artifact
  // upload after the gate stage alone may continue on error, since a failed
  // cache refresh must not turn the required check red; no other step may
  // suppress its own failure or report evidence on this job.
  expect(job.strategy?.["fail-fast"]).toBe(false);
  expect(job["continue-on-error"]).toBeUndefined();
  const gate = job.steps.findIndex((step) => step.run === "bun run gates");
  expect(gate).toBeGreaterThanOrEqual(0);
  const continued = job.steps.flatMap((step, index) =>
    "continue-on-error" in step ? [{ step, index }] : [],
  );
  expect(continued).toHaveLength(1);
  const upload = continued[0]?.step;
  expect(continued[0]?.index).toBeGreaterThan(gate);
  expect(upload?.name).toBe(TIMINGS_UPLOAD_STEP);
  expect(upload?.["continue-on-error"]).toBe(true);
  expect(String(upload?.uses ?? "")).toMatch(
    /^actions\/upload-artifact@[0-9a-f]{40}$/,
  );
  expect(upload?.with).toEqual({
    name: `test-timings-part-gate-set-\${{ github.sha }}-\${{ strategy.job-index }}-\${{ github.run_attempt }}`,
    path: `\${{ runner.temp }}/test-timings-out/gate-set-\${{ strategy.job-index }}-\${{ github.run_attempt }}.json`,
    "if-no-files-found": "ignore",
    "retention-days": 1,
  });
  // The legs come from the change's resolution, written by the areas job.
  expect(job.strategy?.matrix).toBe(GATE_SET_MATRIX);
  expect(jobs.areas?.outputs?.matrix).toBe(
    `\${{ steps.resolve.outputs.matrix }}`,
  );
  const resolve = jobs.areas?.steps.find((step) => step.id === "resolve");
  expect(resolve?.run).toContain("bun scripts/change-areas.ts --base HEAD^1");
  expect(resolve?.run).toContain("bun scripts/change-areas.ts --all");
  // The full matrix: one checks leg; the tests legs name every share of one total.
  const legs = fullMatrix().include;
  expect(legs.filter((leg) => leg.part === "checks")).toEqual([
    { part: "checks" },
  ]);
  const shards = legs.filter((leg) => leg.part === "tests");
  const total = Number(shards[0]?.shard?.split("/")[1]);
  expect(total).toBeGreaterThan(1);
  expect(shards.map((leg) => leg.shard)).toEqual(
    Array.from({ length: total }, (_, i) => `${i + 1}/${total}`),
  );
  expect(shards.every((leg) => leg.paths === undefined)).toBe(true);
  expect(legs.length).toBe(1 + total);
  expect(new Set(legs.map((leg) => leg.part))).toEqual(new Set(PARTS));
  // The leg's part, share and directories reach the gate script from its matrix row.
  const gates = job.steps.filter((step) => step.run === "bun run gates");
  expect(gates.length).toBe(1);
  // The gate stage must execute in every matrix leg. A condition here could
  // silently skip every tests leg while leaving the matrix itself intact.
  expect(gates[0]?.if).toBeUndefined();
  expect(gates[0]?.env?.[PART_ENV]).toBe(`\${{ matrix.part }}`);
  expect(gates[0]?.env?.[TEST_SHARD_ENV]).toBe(`\${{ matrix.shard }}`);
  expect(gates[0]?.env?.[TEST_PATHS_ENV]).toBe(`\${{ matrix.paths }}`);
});
