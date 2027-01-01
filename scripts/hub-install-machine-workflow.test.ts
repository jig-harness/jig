// Scope: what starts the weekly walk of the Hub installer on a fresh machine,
// and what it may reach. It runs the repository's code as root inside a
// virtual machine, so it never starts from a pull request, holds no secret,
// and shares nothing with the workflows that do. That its actions are pinned
// and its schedule is declared, the checks of every workflow show.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load as loadYaml } from "../lib/vendor/js-yaml.mjs";

const FILE = join(
  resolve(import.meta.dir, ".."),
  ".github/workflows/hub-install-machine.yml",
);

interface Step {
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  "runs-on": string;
  "timeout-minutes": number;
  steps: Step[];
}
interface Workflow {
  on: unknown;
  permissions: unknown;
  concurrency: unknown;
  env?: unknown;
  jobs: Record<string, Job>;
}

const text = readFileSync(FILE, "utf8");
const workflow = loadYaml(text) as Workflow;
const steps = workflow.jobs.walk?.steps ?? [];
const using = (action: string) =>
  steps.filter((step) => step.uses?.startsWith(`${action}@`));

test("it starts once a week and by hand, and from nothing else", () => {
  expect(workflow.on).toEqual({
    schedule: [{ cron: "43 4 * * 0" }],
    workflow_dispatch: null,
  });
});

test("it may read the repository and nothing more", () => {
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(Object.keys(workflow.jobs)).toEqual(["walk"]);
  // No permissions, environment, secrets or container of its own.
  expect(Object.keys(workflow.jobs.walk ?? {}).sort()).toEqual([
    "runs-on",
    "steps",
    "timeout-minutes",
  ]);
  expect(using("actions/checkout").map((step) => step.with)).toEqual([
    { "persist-credentials": false },
  ]);
});

test("it names no secret and no token", () => {
  // The whole file, comments too: a wrong alarm there costs one word.
  expect(text).not.toMatch(/secrets\s*[.[]|github\s*(\.\s*token|\[)|toJSON\(/i);
});

test("it shares no cache, and keeps only an unfinished walk's output, for a week", () => {
  expect(steps.flatMap((step) => step.uses?.split("@")[0] ?? [])).toEqual([
    "actions/checkout",
    "jdx/mise-action",
    "actions/upload-artifact",
  ]);
  expect(using("jdx/mise-action")[0]?.with?.cache).toBe(false);
  const [kept] = using("actions/upload-artifact");
  expect(kept?.if).toBe("failure() || cancelled()");
  expect(kept?.with?.["retention-days"]).toBe(7);
});

test("one run at a time walks, on the standard machine, for an hour at most", () => {
  expect(workflow.concurrency).toEqual({
    group: "hub-install-machine",
    "cancel-in-progress": false,
  });
  expect(workflow.jobs.walk?.["runs-on"]).toBe("ubuntu-24.04");
  expect(workflow.jobs.walk?.["timeout-minutes"]).toBe(60);
  const walks = steps.filter((step) => step.env?.JIG_HUB_INSTALL_MACHINE);
  expect(walks.map((step) => step.run)).toEqual([
    "bun run --no-orphans test ./tools/packages/hub-install-clean-machine.test.ts",
  ]);
  // The cap for one test file (scripts/test-durations.ts) is not for a walk.
  expect(walks[0]?.env?.JIG_TEST_DURATION_CHECK).toBe("0");
  // Nothing leaves it out or turns its failure green.
  expect(Object.keys(walks[0] ?? {}).sort()).toEqual(["env", "name", "run"]);
});
