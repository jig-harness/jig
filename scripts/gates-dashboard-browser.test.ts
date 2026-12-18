import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../lib/test-helpers/expect-spawn-exit.ts";
import { nightlyEnvAllowed } from "./gates-workflow-contract.ts";

const root = resolve(import.meta.dir, "..");

type WorkflowStep = {
  name?: string;
  env?: Record<string, string>;
  run?: string;
};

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

test("the dashboard browser job runs for dashboard-browser under the CI hold and requires Chrome", async () => {
  const jobs = await gatesJobs();
  const browser = jobs["dashboard-browser-suite"];
  expect(browser?.needs).toBe("areas");
  expect(browser?.if).toContain('"dashboard-browser"');
  expect(browser?.if).toContain("ci:hold");
  const suite = (browser?.steps ?? []).find(
    (step) => step.run === "bun run test ./dashboard/browser/",
  );
  expect(suite?.env?.JIG_REQUIRE_BROWSER).toBe("1");
  expect(suite?.env?.JIG_TEST_CHROMIUM).toBe("/opt/google/chrome/chrome");
  const status = (jobs.gates?.steps ?? []).find(
    (step) => step.name === "Require every selected job",
  );
  // The result comes from the suite job, and the selection from the areas.
  expect(status?.env?.DASHBOARD_BROWSER).toBe(
    `\${{ needs.dashboard-browser-suite.result }}`,
  );
  expect(status?.env?.DASHBOARD_BROWSER_SELECTED).toBe(
    `\${{ contains(needs.areas.outputs.areas, '"dashboard-browser"') }}`,
  );
  expect(status?.run ?? "").not.toBe("");
});

// The status step is a POSIX shell script, so its execution is POSIX-only; the
// workflow assertions above still run on Windows.
test.skipIf(process.platform === "win32")(
  "the dashboard browser result fails a selected suite that failed or skipped, and an unselected one that did not skip",
  async () => {
    const jobs = await gatesJobs();
    const status = (jobs.gates?.steps ?? []).find(
      (step) => step.name === "Require every selected job",
    );
    const script = status?.run ?? "";
    if (script === "") throw new Error("no status step script");
    const run = (env: Record<string, string>) =>
      Bun.spawnSync(["bash", "-e", "-c", script], {
        env: {
          PATH: process.env.PATH ?? "",
          AREAS: "success",
          GATE_SET: "success",
          DRIVE_PR: "skipped",
          DRIVE_PR_SELECTED: "false",
          FORMAL: "skipped",
          FORMAL_SELECTED: "false",
          PACKAGES: "skipped",
          PACKAGES_SELECTED: "false",
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    // A selected suite that failed or skipped fails the check.
    for (const outcome of ["failure", "skipped"]) {
      const result = run({
        DASHBOARD_BROWSER: outcome,
        DASHBOARD_BROWSER_SELECTED: "true",
      });
      expectSpawnExitNot(result, 0, `dashboard-browser-suite(${outcome})`);
      expect(`${result.stdout}${result.stderr}`).toContain(
        `dashboard-browser-suite(${outcome})`,
      );
    }
    // A selected suite that passed passes it.
    expectSpawnExit(
      run({ DASHBOARD_BROWSER: "success", DASHBOARD_BROWSER_SELECTED: "true" }),
      0,
      "the selected dashboard browser suite passed",
    );
    // An unselected suite must have been skipped.
    expectSpawnExit(
      run({
        DASHBOARD_BROWSER: "skipped",
        DASHBOARD_BROWSER_SELECTED: "false",
      }),
      0,
      "the unselected dashboard browser suite skipped",
    );
    expectSpawnExitNot(
      run({
        DASHBOARD_BROWSER: "success",
        DASHBOARD_BROWSER_SELECTED: "false",
      }),
      0,
      "the unselected dashboard browser suite passed",
    );
  },
);

test("nightlyEnvAllowed enforces required stepEnv keys and rejects unexpected variables", () => {
  const required = {
    JIG_REQUIRE_BROWSER: /^1$/,
    JIG_TEST_CHROMIUM: /^\/opt\/google\/chrome\/chrome$/,
  };
  expect(
    nightlyEnvAllowed(
      {
        JIG_REQUIRE_BROWSER: "1",
        JIG_TEST_CHROMIUM: "/opt/google/chrome/chrome",
      },
      "step",
      false,
      undefined,
      required,
    ),
  ).toBe(true);
  expect(nightlyEnvAllowed(undefined, "step", false, undefined, required)).toBe(
    false,
  );
  expect(
    nightlyEnvAllowed(
      { JIG_REQUIRE_BROWSER: "1" },
      "step",
      false,
      undefined,
      required,
    ),
  ).toBe(false);
  expect(
    nightlyEnvAllowed(
      {
        JIG_REQUIRE_BROWSER: "0",
        JIG_TEST_CHROMIUM: "/opt/google/chrome/chrome",
      },
      "step",
      false,
      undefined,
      required,
    ),
  ).toBe(false);
  expect(
    nightlyEnvAllowed(
      {
        JIG_REQUIRE_BROWSER: "1",
        JIG_TEST_CHROMIUM: "/opt/google/chrome/chrome",
        BUN_OPTIONS: "--bail",
      },
      "step",
      false,
      undefined,
      required,
    ),
  ).toBe(false);
});
