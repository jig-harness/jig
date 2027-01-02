// Scope: running a job's script of .github/workflows/release-build.yml as a
// runner does, so a test holds to what the workflow itself says.
import { test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { load } from "js-yaml";
import { ReleaseError } from "../harness/compile.ts";

export const root = resolve(import.meta.dirname, "../../..");

const workflow = load(
  readFileSync(join(root, ".github/workflows/release-build.yml"), "utf8"),
) as {
  on: { pull_request: { paths: string[] } };
  jobs: Record<string, { steps: { run?: string }[] }>;
};

/** The paths whose change starts the workflow on a pull request. */
export const pullRequestPaths = (): readonly string[] =>
  workflow.on.pull_request.paths;

/** Whether this machine has the programs of the workflow's runners, such as `sha256sum` and `stat -c`. */
export const isRunner = process.platform === "linux";
/** A test that runs a script of the workflow, which only its runners' system can. */
export const testScript = test.skipIf(!isRunner);

/** The one script of `job`. */
function scriptOf(job: string): string {
  const scripts = (workflow.jobs[job]?.steps ?? []).flatMap(({ run }) =>
    run === undefined ? [] : [run],
  );
  const [script, ...more] = scripts;
  if (script === undefined || more.length > 0)
    throw new ReleaseError(`job ${job} does not have one script`);
  return script;
}

/** Runs the script of `job` as a runner does, with `temp` as its temporary folder. */
export function runJob(
  job: string,
  temp: string,
  env: Record<string, string> = {},
) {
  const output = join(temp, "github-output");
  writeFileSync(output, "");
  const run = Bun.spawnSync(
    ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", scriptOf(job)],
    {
      cwd: temp,
      env: {
        PATH: process.env.PATH ?? "",
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    run,
    said: `${run.stdout.toString()}${run.stderr.toString()}`,
    output: readFileSync(output, "utf8"),
  };
}
