// Contracts for the dedicated workspace packages CI job and single-run replay tests:
// - root test discovery skips packages/*/replay/** so CI executes each replay test once;
// - change-area planning selects `packages` for package and package-toolchain edits,
//   not for docs-only or unrelated skill edits;
// - gates.yml runs `packages` in its own job with a Turborepo cache and skips
//   `bun run packages` inside `gate-set`, while `gates` requires `packages`;
// - local `bun run gates` and nightly runs still run `bun run packages` when
//   JIG_GATES_SKIP_PACKAGES is unset.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { repoFiles } from "../lib/files.ts";
import { isRecord } from "../lib/record.ts";
import { load } from "../lib/vendor/js-yaml.mjs";
import { planChange, validDocument } from "./change-areas.ts";
import { gateRun, SKIP_PACKAGES_ENV } from "./gates.ts";
import { fileReader, runnableTests } from "./test-reach.ts";

const ROOT = join(import.meta.dir, "..");

type Step = Record<string, unknown>;
type Job = {
  if?: string;
  needs?: string | string[];
  "timeout-minutes"?: number;
  steps?: unknown[];
};

const stepsOf = (job: Job | undefined): Step[] =>
  (job?.steps ?? []).filter(isRecord);

test("root test discovery leaves package replay tests to the package gate", () => {
  const tests = runnableTests(repoFiles(ROOT), fileReader(ROOT));
  expect(
    tests.filter((path) => /^packages\/[^/]+\/replay\//.test(path)),
  ).toEqual([]);
});

test("change-area planning selects packages for package and toolchain edits, not docs", () => {
  const doc = validDocument(ROOT);
  const tracked = repoFiles(ROOT);
  const read = fileReader(ROOT);
  for (const file of [
    "packages/app/src/display.ts",
    "packages/protocol/src/index.ts",
    "packages/boundaries.json",
    "tools/packages/check.ts",
    "package.json",
    "bun.lock",
    "lib/cli.ts",
  ]) {
    const planned = planChange([file], doc, tracked, read);
    expect(planned.areas).toContain("packages");
  }
  for (const file of [
    "design/plan.md",
    "README.md",
    "plugin/skills/audit/SKILL.md",
  ]) {
    const planned = planChange([file], doc, tracked, read);
    expect(planned.areas).not.toContain("packages");
  }
  expect(Object.keys(doc.areas)).toContain("packages");
});

test("change-areas --all selects every area, the workspace packages included", () => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => value !== undefined && key !== "GITHUB_OUTPUT",
    ),
  ) as Record<string, string>;
  const run = Bun.spawnSync(
    [process.execPath, join(ROOT, "scripts", "change-areas.ts"), "--all"],
    { cwd: ROOT, env, stdout: "pipe", stderr: "pipe", timeout: 120_000 },
  );
  expectSpawnExit(run, 0, "change-areas --all");
  const resolved = JSON.parse(run.stdout.toString()) as { areas: string[] };
  expect(resolved.areas).toContain("packages");
});

test("gates.yml runs the workspace packages in their own cached job and skips them in gate-set", () => {
  const wf = load(
    readFileSync(join(ROOT, ".github/workflows/gates.yml"), "utf8"),
  ) as { jobs: Record<string, Job> };
  const gateSetRun = stepsOf(wf.jobs["gate-set"]).find(
    (step) => step.run === "bun run gates",
  );
  const gateSetEnv = isRecord(gateSetRun?.env) ? gateSetRun.env : {};
  expect(gateSetEnv[SKIP_PACKAGES_ENV]).toBe("1");

  const pkgJob = wf.jobs.packages;
  expect(pkgJob).toBeDefined();
  expect(pkgJob?.needs).toBe("areas");
  expect(pkgJob?.if).toContain('"packages"');
  expect(pkgJob?.if).toContain("ci:hold");
  expect(pkgJob?.if).toContain("github.event.label.name != 'ci:hold'");
  expect(pkgJob?.["timeout-minutes"]).toBeGreaterThan(0);

  const steps = stepsOf(pkgJob);
  const bunCacheIndex = steps.findIndex(
    (step) =>
      /^actions\/cache@[0-9a-f]{40}$/.test(String(step.uses ?? "")) &&
      isRecord(step.with) &&
      String(step.with.path ?? "").includes(".bun/install/cache"),
  );
  const installIndex = steps.findIndex(
    (step) => typeof step.run === "string" && step.run.includes("bun install"),
  );
  expect(bunCacheIndex).toBeGreaterThanOrEqual(0);
  expect(installIndex).toBeGreaterThan(bunCacheIndex);

  const turboCache = steps.find(
    (step) =>
      /^actions\/cache@[0-9a-f]{40}$/.test(String(step.uses ?? "")) &&
      isRecord(step.with) &&
      step.with.path === "node_modules/.cache/turbo",
  );
  expect(turboCache).toBeDefined();
  const key = String((turboCache?.with as Record<string, unknown>)?.key ?? "");
  for (const part of [
    "runner.os",
    "runner.arch",
    "packages/turbo.json",
    "bun.lock",
    "mise.toml",
  ])
    expect(key).toContain(part);

  const packagesRun = steps
    .map((step) => String(step.run ?? ""))
    .find((run) => run.includes("bun run packages"));
  expect(packagesRun).toBeDefined();
  // A pull request compares with its own base branch, a push with the tip the
  // branch had before the push (failing when that tip cannot be loaded or is
  // not an ancestor), and a new branch with main's.
  expect(packagesRun).toContain('bun run packages --base "origin/$BASE_REF"');
  expect(packagesRun).toContain('bun run packages --all --base "$BEFORE_SHA"');
  expect(packagesRun).toContain("git merge-base --is-ancestor");
  expect(packagesRun).toContain("git fetch --no-tags origin");
  expect(packagesRun).toMatch(/bun run packages --all\n/);

  const gatesJob = wf.jobs.gates;
  expect(gatesJob?.needs).toContain("packages");
  const requireStep = stepsOf(gatesJob).find(
    (step) => step.name === "Require every selected job",
  );
  const requireEnv = isRecord(requireStep?.env) ? requireStep.env : {};
  expect(requireEnv.PACKAGES).toBe("$" + "{{ needs.packages.result }}");
  expect(requireEnv.PACKAGES_SELECTED).toBe(
    "$" + "{{ contains(needs.areas.outputs.areas, '\"packages\"') }}",
  );
});

test("JIG_GATES_SKIP_PACKAGES omits only the packages stage when set to 1", () => {
  const skipped = gateRun(false, "checks", ROOT, {
    CI: "true",
    [SKIP_PACKAGES_ENV]: "1",
  });
  expect(skipped.stages.map((s) => s.name)).not.toContain("bun run packages");
  expect(skipped.notes.some((n) => n.includes(SKIP_PACKAGES_ENV))).toBe(true);

  const kept = gateRun(false, "checks", ROOT, { CI: "true" });
  expect(kept.stages.map((s) => s.name)).toContain("bun run packages");
});
