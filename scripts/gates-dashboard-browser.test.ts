import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { nightlyEnvAllowed } from "./gates-workflow-contract.ts";

const root = resolve(import.meta.dir, "..");

type WorkflowStep = {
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
  const status = (jobs.gates?.steps ?? []).find((step) =>
    (step.run ?? "").includes("required jobs did not pass"),
  );
  expect(status?.run).toContain("dashboard-browser-suite($DASHBOARD_BROWSER)");
  expect(status?.env?.DASHBOARD_BROWSER_SELECTED).toContain(
    '"dashboard-browser"',
  );
});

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
      required,
    ),
  ).toBe(true);
  expect(nightlyEnvAllowed(undefined, "step", false, required)).toBe(false);
  expect(
    nightlyEnvAllowed({ JIG_REQUIRE_BROWSER: "1" }, "step", false, required),
  ).toBe(false);
  expect(
    nightlyEnvAllowed(
      {
        JIG_REQUIRE_BROWSER: "0",
        JIG_TEST_CHROMIUM: "/opt/google/chrome/chrome",
      },
      "step",
      false,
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
      required,
    ),
  ).toBe(false);
});
