/**
 * CI workflow and git-hook efficiency contracts:
 * - gates.yml fetches Claude Code only on the checks leg and caches Bun's
 *   install directory across shards.
 * - nightly.yml runs Windows non-test checks once (not on every test shard),
 *   and caches Bun's install directory.
 * - website.yml and nightly.yml's website job install the root's packages too,
 *   because the site's live dashboard is built from packages/app.
 * - lefthook.yml formats staged .tsx files at pre-commit alongside .ts/.json.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../lib/record.ts";
import { load } from "../lib/vendor/js-yaml.mjs";

const ROOT = join(import.meta.dir, "..");
const readYaml = (rel: string) =>
  load(readFileSync(join(ROOT, rel), "utf8")) as Record<string, unknown>;

type Step = Record<string, unknown>;
type Job = {
  steps?: unknown[];
  env?: Record<string, unknown>;
  strategy?: { matrix?: { include?: Record<string, unknown>[] } };
};

const stepsOf = (job: Job | undefined): Step[] =>
  (job?.steps ?? []).filter(isRecord);

const bunCacheStepIndex = (job: Job | undefined): number =>
  stepsOf(job).findIndex((step) => {
    const uses = String(step.uses ?? "");
    const withBlock = isRecord(step.with) ? step.with : {};
    return (
      /^actions\/cache@[0-9a-f]{40}$/.test(uses) &&
      String(withBlock.path ?? "").includes(".bun/install/cache")
    );
  });

const bunInstallStepIndex = (job: Job | undefined): number =>
  stepsOf(job).findIndex(
    (step) => typeof step.run === "string" && step.run.includes("bun install"),
  );

const hasBunCacheStep = (job: Job | undefined): boolean =>
  bunCacheStepIndex(job) !== -1;

const expectBunCacheBeforeInstall = (job: Job | undefined): void => {
  const cache = bunCacheStepIndex(job);
  const install = bunInstallStepIndex(job);
  expect(cache).toBeGreaterThanOrEqual(0);
  expect(install).toBeGreaterThanOrEqual(0);
  expect(cache).toBeLessThan(install);
};

const isRootBunInstall = (step: Step): boolean =>
  typeof step.run === "string" &&
  step.run.includes("bun install") &&
  step["working-directory"] === undefined;

const hasRootBunInstall = (job: Job | undefined): boolean =>
  stepsOf(job).some(isRootBunInstall);

test("gates.yml fetches Claude Code only on checks and caches Bun packages", () => {
  const wf = readYaml(".github/workflows/gates.yml") as {
    jobs: Record<string, Job>;
  };
  const claudeStep = stepsOf(wf.jobs["gate-set"]).find((step) =>
    String(step.name ?? "").includes("Claude Code"),
  );
  expect(claudeStep).toBeDefined();
  expect(claudeStep?.if).toBe("matrix.part == 'checks'");
  expect(hasBunCacheStep(wf.jobs["gate-set"])).toBe(true);
  expect(hasBunCacheStep(wf.jobs["drive-pr-suite"])).toBe(true);
  expect(hasBunCacheStep(wf.jobs["procedures-suite"])).toBe(true);
  expectBunCacheBeforeInstall(wf.jobs["gate-set"]);
  expectBunCacheBeforeInstall(wf.jobs["drive-pr-suite"]);
  expectBunCacheBeforeInstall(wf.jobs["procedures-suite"]);
});

test("nightly.yml runs Windows non-test checks once and caches Bun packages", () => {
  const wf = readYaml(".github/workflows/nightly.yml") as {
    jobs: Record<string, Job>;
  };
  const platform = wf.jobs["platform-gates"];
  expect(platform?.env?.JIG_GATES_PART).toBe("$" + "{{ matrix.part }}");
  const rows = platform?.strategy?.matrix?.include ?? [];
  const winRows = rows.filter((row) => row.os === "windows");
  const winChecks = winRows.filter((row) => row.part === "checks");
  const winTests = winRows.filter((row) => row.part === "tests");
  expect(winChecks).toHaveLength(1);
  expect(winTests.length).toBeGreaterThanOrEqual(1);
  expect(winChecks.length + winTests.length).toBe(winRows.length);
  expect(hasBunCacheStep(platform)).toBe(true);
  expect(hasBunCacheStep(wf.jobs["drive-pr-suite"])).toBe(true);
  expect(hasBunCacheStep(wf.jobs["drive-pr-suite-windows"])).toBe(true);
  expect(hasBunCacheStep(wf.jobs["procedures-suite"])).toBe(true);
  expect(hasBunCacheStep(wf.jobs.website)).toBe(true);
  expectBunCacheBeforeInstall(platform);
  expectBunCacheBeforeInstall(wf.jobs["drive-pr-suite"]);
  expectBunCacheBeforeInstall(wf.jobs["drive-pr-suite-windows"]);
  expectBunCacheBeforeInstall(wf.jobs["procedures-suite"]);
  expectBunCacheBeforeInstall(wf.jobs.website);
});

test("nightly.yml's website job installs the root's packages and generates the protocol before its tests", () => {
  const wf = readYaml(".github/workflows/nightly.yml") as {
    jobs: Record<string, Job>;
  };
  expect(hasRootBunInstall(wf.jobs.website)).toBe(true);
  const runs = stepsOf(wf.jobs.website).map((step) => String(step.run ?? ""));
  const generated = runs.indexOf("bun run --cwd packages/protocol generate");
  const rootInstall = stepsOf(wf.jobs.website).findIndex(isRootBunInstall);
  expect(generated).toBeGreaterThan(rootInstall);
  expect(generated).toBeLessThan(runs.indexOf("bun run test ./website/"));
});

test("website.yml installs the root's packages, which the live dashboard is built from", () => {
  const wf = readYaml(".github/workflows/website.yml") as {
    jobs: Record<string, Job>;
  };
  expect(hasRootBunInstall(wf.jobs.deploy)).toBe(true);
});

test("lefthook.yml pre-commit biome hook formats .tsx files", () => {
  const cfg = readYaml("lefthook.yml") as {
    "pre-commit": { commands: { biome: { glob: string } } };
  };
  expect(cfg["pre-commit"].commands.biome.glob).toContain("tsx");
});
