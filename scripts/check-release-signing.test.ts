/**
 * The release signing's gate, on the workflow as it stands and on a copy for
 * each thing it forbids.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import {
  checkReleaseSigning,
  signingFindings,
  WORKFLOW,
} from "./check-release-signing.ts";

const root = resolve(import.meta.dirname, "..");
const text = readFileSync(join(root, WORKFLOW), "utf8");

/** `name` as a workflow's expression. */
const value = (name: string): string => `\${{ ${name} }}`;

type Map = Record<string, unknown>;
type Step = Map & { with: Map; env?: Map; run: string };
interface Workflow extends Map {
  on: Map;
  jobs: Record<
    "inputs" | "build" | "compare" | "sign",
    Map & { steps: Step[] }
  >;
}

const NOT_REVIEWED = "the workflow is not the one that was reviewed";

/** The problems of the workflow after `edit`. */
function problemsAfter(edit: (workflow: Workflow) => void): string[] {
  const workflow = load(text) as Workflow;
  edit(workflow);
  return signingFindings(workflow).map(({ problem }) => problem);
}

const inSign = (edit: (job: Workflow["jobs"]["sign"]) => void) =>
  problemsAfter(({ jobs }) => edit(jobs.sign));
/** The signing step, the one with a script. */
const scriptStep = (job: { steps: Step[] }): Step =>
  job.steps.find(({ run }) => run !== undefined) as Step;
const withLine = (line: string) =>
  inSign((job) => {
    scriptStep(job).run += `${line}\n`;
  });

test("the workflow as it stands passes, and a finding names the job's line", () => {
  expect(signingFindings(load(text), text)).toEqual([]);
  expect(checkReleaseSigning(root, {})).toBe(0);
  const workflow = load(text) as Workflow;
  workflow.jobs.sign.environment = "release";
  const lines = signingFindings(workflow, text).map(({ line }) => line);
  const at = text.split("\n").indexOf("  sign:") + 1;
  expect(at).toBeGreaterThan(0);
  expect(lines).toContain(at);
});

const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";

test.each<[string, (job: Workflow["jobs"]["sign"]) => void, string]>([
  [
    "a checkout",
    (job) => job.steps.unshift({ uses: `actions/checkout@${SHA}` } as never),
    "uses actions/checkout@",
  ],
  [
    "another action, though pinned",
    (job) => job.steps.unshift({ uses: `a/b@${SHA}` } as never),
    "uses a/b@",
  ],
  [
    "an action of the repository",
    (job) => job.steps.unshift({ uses: "./.github/actions/sign" } as never),
    "uses ./.github/actions/sign",
  ],
  [
    "an artifact action by its tag",
    (job) => {
      (job.steps[0] as Map).uses = "actions/download-artifact@v8";
    },
    "uses actions/download-artifact@v8",
  ],
  [
    "the workflow's own permissions",
    (job) => delete job.permissions,
    "does not say `permissions: {}`",
  ],
  [
    "a permission to read",
    (job) => {
      job.permissions = { contents: "read" };
    },
    "does not say `permissions: {}`",
  ],
  [
    "a permission to write",
    (job) => {
      job.permissions = { contents: "write" };
    },
    "does not say `permissions: {}`",
  ],
  [
    "an identity token",
    (job) => {
      job.permissions = { "id-token": "write" };
    },
    "does not say `permissions: {}`",
  ],
  [
    "an environment",
    (job) => {
      job.environment = "release";
    },
    "has `environment:`",
  ],
  [
    "a condition, which could skip the wait",
    (job) => {
      job.if = value("always()");
    },
    "has `if:`",
  ],
  [
    "a container",
    (job) => {
      job.container = "ubuntu:24.04";
    },
    "has `container:`",
  ],
  [
    "a service",
    (job) => {
      job.services = {};
    },
    "has `services:`",
  ],
  [
    "variables of the job",
    (job) => {
      job.env = { PATH: "files" };
    },
    "has `env:`",
  ],
  [
    "another workflow",
    (job) => {
      job.uses = "./.github/workflows/gates.yml";
    },
    "has `uses:`",
  ],
  [
    "a machine of another owner",
    (job) => {
      job["runs-on"] = "self-hosted";
    },
    "runs on another machine",
  ],
  [
    "no wait for the comparison",
    (job) => {
      job.needs = "build";
    },
    "does not wait for `compare`",
  ],
  [
    "an output, which could carry the key",
    (job) => {
      job.outputs = { key: "x" };
    },
    "has `outputs:`",
  ],
  [
    "a step that goes on after a failure",
    (job) => {
      (job.steps[1] as Map)["continue-on-error"] = true;
    },
    "has a step with `continue-on-error:`",
  ],
  [
    "another shell",
    (job) => {
      (job.steps[1] as Map).shell = "bash files/run {0}";
    },
    "has a step with `shell:`",
  ],
  [
    "a second variable for the script",
    (job) => {
      scriptStep(job).env = {
        LIST: value("needs.compare.outputs.list"),
        TOKEN: value("github.token"),
      };
    },
    "gives a step other variables than it needs",
  ],
  [
    "variables for an artifact action",
    (job) => {
      (job.steps[0] as Step).env = { NODE_OPTIONS: "--require=x" };
    },
    "gives a step other variables than it needs",
  ],
  [
    "a folder where the runner keeps its scripts",
    (job) => {
      (job.steps[0] as Step).with.path = value("runner.temp");
    },
    "moves an artifact to or from another place",
  ],
  [
    "files of another run",
    (job) => {
      (job.steps[0] as Step).with["run-id"] = "1";
    },
    "gives an artifact action `run-id:`",
  ],
  [
    "every artifact at once",
    (job) => delete (job.steps[0] as Step).with.name,
    "does not name the one artifact",
  ],
])("the signing job may not have %s", (_, edit, problem) => {
  expect(inSign(edit).join("\n")).toContain(problem);
});

/** Ways past a list of forbidden words, each of which runs or leaks something. */
test.each<[string, string]>([
  ["a program it received", "files/jig-linux-x64 --version"],
  ["a file of commands", ". files/run"],
  ["the network", "curl https://example.test"],
  ["a quoted option that loads a library", "openssl pkey '-engine' files/x"],
  ["a function in the name of a shell", "(bash() { cat; }); bash files/x"],
  ["a number that is a command", '[[ "$(cat list)" -eq 1 ]]'],
  ["another path for programs", "printf -v PATH files"],
  ["the key in the log", 'echo "$key"'],
  ["the key among the files", "printf '%s' \"$key\" > files/release.pub"],
])("the signing script may not get %s", (_, line) => {
  expect(withLine(line)).toContain(NOT_REVIEWED);
});

const drop = (line: RegExp) => (step: Step) => {
  const without = step.run.replace(line, "");
  expect(without).not.toBe(step.run);
  step.run = without;
};

test.each<[string, (workflow: Workflow) => void]>([
  [
    "a list that is not the compared one",
    ({ jobs }) =>
      drop(/^.*not the one that was compared.*$/m)(scriptStep(jobs.sign)),
  ],
  [
    "files the list does not name",
    ({ jobs }) => drop(/^diff .*$/m)(scriptStep(jobs.sign)),
  ],
  [
    "the earlier release in place of the build",
    ({ jobs }) => {
      (jobs.sign.steps[0] as Step).with.name = "previous";
    },
  ],
  [
    "a comparison that compares nothing",
    ({ jobs }) => {
      scriptStep(jobs.compare).run = 'echo "list=" >> "$GITHUB_OUTPUT"';
    },
  ],
  [
    "one copy compared with itself",
    ({ jobs }) => {
      (jobs.compare.steps[1] as Step).with.name = "build-first";
    },
  ],
  [
    "two copies from one machine's cache",
    ({ jobs }) => {
      (jobs.build.steps[1] as Step).with.cache = true;
    },
  ],
  [
    "an earlier run of any branch",
    ({ jobs }) =>
      drop(/^.*another branch than main.*$/m)(scriptStep(jobs.inputs)),
  ],
  [
    "another commit of an action",
    ({ jobs }) => {
      (jobs.sign.steps[0] as Map).uses =
        `actions/download-artifact@${"a".repeat(40)}`;
    },
  ],
  [
    "one job more",
    ({ jobs }) => {
      (jobs as Map).more = { "runs-on": "ubuntu-latest", steps: [] };
    },
  ],
])("the gate notices %s", (_, edit) => {
  expect(problemsAfter(edit)).toContain(NOT_REVIEWED);
});

test("what comes after the signature may change, and a comment too", () => {
  const workflow = load(`# more\n${text}`) as Workflow;
  (workflow.jobs as Map).try = {
    needs: "sign",
    "runs-on": "ubuntu-latest",
    steps: [],
  };
  expect(signingFindings(workflow)).toEqual([]);
});

test.each<[string, (workflow: Workflow) => void, string]>([
  [
    "a secret in any job",
    ({ jobs }) => {
      (jobs.build.steps[0] as Step).env = { A: value("secrets.A") };
    },
    "names a secret",
  ],
  [
    "a secret by another spelling",
    ({ jobs }) => {
      (jobs.build.steps[0] as Step).env = { A: value("SECRETS['A']") };
    },
    "names a secret",
  ],
  [
    "a job that writes",
    ({ jobs }) => {
      jobs.build.permissions = { contents: "write" };
    },
    "lets job `build` write",
  ],
  [
    "a job with every permission",
    ({ jobs }) => {
      jobs.build.permissions = "write-all";
    },
    "lets job `build` write",
  ],
  [
    "more for every job",
    (workflow) => {
      workflow.permissions = { contents: "write" };
    },
    "`contents: read` alone",
  ],
  [
    "an environment in another job",
    ({ jobs }) => {
      jobs.build.environment = "release";
    },
    "gives job `build` an environment",
  ],
  [
    "variables for every job",
    (workflow) => {
      workflow.env = { BASH_ENV: "x" };
    },
    "has `env:`",
  ],
  [
    "a shell for every job",
    (workflow) => {
      workflow.defaults = { run: { shell: "sh" } };
    },
    "has `defaults:`",
  ],
  [
    "the trigger that runs with a fork's code and this repository's rights",
    (workflow) => {
      workflow.on.pull_request_target = {};
    },
    "runs on `pull_request_target`",
  ],
  [
    "a push",
    (workflow) => {
      workflow.on.push = {};
    },
    "runs on `push`",
  ],
  [
    "a comparison that is skipped",
    ({ jobs }) => {
      jobs.compare.if = "false";
    },
    "job `compare` has `if:`",
  ],
  [
    "a comparison that may fail",
    ({ jobs }) => {
      jobs.compare["continue-on-error"] = true;
    },
    "job `compare` has `continue-on-error:`",
  ],
  [
    "a comparison by the repository's code",
    ({ jobs }) =>
      jobs.compare.steps.unshift({ uses: `actions/checkout@${SHA}` } as never),
    "job `compare` uses actions/checkout@",
  ],
  [
    "a comparison of nothing",
    ({ jobs }) => delete jobs.compare.needs,
    "job `compare` does not wait for `build`",
  ],
  [
    "variables for the comparison",
    ({ jobs }) => {
      scriptStep(jobs.compare).env = { BASH_ENV: "first/files/x" };
    },
    "job `compare` gives a step other variables than it needs",
  ],
  [
    "a trial that runs before the signature",
    ({ jobs }) => {
      (jobs as Map).try = { needs: "build", steps: [] };
    },
    "job `try` does not wait for `sign`",
  ],
  [
    "a trial that waits for nothing",
    ({ jobs }) => {
      (jobs as Map).try = { steps: [] };
    },
    "job `try` does not wait for `sign`",
  ],
  [
    "another workflow as its trial",
    ({ jobs }) => {
      (jobs as Map).try = { needs: "sign", uses: "./.github/workflows/x.yml" };
    },
    "job `try` has `uses:`",
  ],
  [
    "no signing job",
    ({ jobs }) => delete (jobs as Map).sign,
    "has no job `compare` and `sign`",
  ],
])("the workflow may not have %s", (_, edit, problem) => {
  expect(problemsAfter(edit).join("\n")).toContain(problem);
});

test("a workflow that is missing or is no YAML could not be checked", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-release-signing-"));
  expect(checkReleaseSigning(dir, {})).toBe(2);
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, WORKFLOW), "a: b: c");
  expect(checkReleaseSigning(dir, {})).toBe(2);
  writeFileSync(join(dir, WORKFLOW), "jobs: {}\n");
  expect(checkReleaseSigning(dir, {})).toBe(1);
});
