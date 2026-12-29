// Scope: what gates.yml does with the test timings (scripts/test-timings.ts).
// Every sharded leg splits its files by count and keeps the times they took,
// and only main's runs write the map those times go into. The steps are
// compared whole: a condition or a dependency added to one is a change to it.
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "../lib/vendor/js-yaml.mjs";

const WORKFLOWS = join(import.meta.dir, "../.github/workflows");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  name?: string;
  if?: string;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
  permissions?: Record<string, string>;
  needs?: string | string[];
  outputs?: Record<string, string>;
  env?: Record<string, string>;
  steps?: Step[];
}

const jobsOf = (file: string) =>
  (
    load(readFileSync(join(WORKFLOWS, file), "utf8")) as {
      jobs: Record<string, Job>;
    }
  ).jobs;
const jobs = jobsOf("gates.yml");
const expression = (text: string) => `\${{ ${text} }}`;
/** A step with its action's name for its pinned commit. */
const unpinned = (step: Step | undefined) =>
  step?.uses === undefined
    ? step
    : { ...step, uses: step.uses.split("@")[0] ?? "" };

const TEMP = expression("runner.temp");
const MAP = `${TEMP}/test-timings.json`;
const ON_MAIN =
  "github.event_name == 'push' && github.ref == 'refs/heads/main'";
const KEY = `test-timings-${expression("github.run_id")}-${expression("github.run_attempt")}`;
const RESTORE = {
  name: "Restore the newest test timings",
  uses: "actions/cache/restore",
  "timeout-minutes": 1,
  with: { path: MAP, key: KEY, "restore-keys": "test-timings-\n" },
};

/** Whether a step runs one shard of the tests. */
const runsShard = (job: Job, step: Step) =>
  step.run?.includes("--shard") === true ||
  (step.run === "bun run gates" &&
    { ...job.env, ...step.env }.JIG_GATES_TEST_SHARD !== undefined);

test("no workflow cuts a shard by recorded times", () => {
  // The parsed file, so that a comment may name them, without its quotes and
  // backslashes, which a shell takes out of a flag. A name put together from
  // variables is not seen.
  for (const file of readdirSync(WORKFLOWS))
    expect(
      JSON.stringify(load(readFileSync(join(WORKFLOWS, file), "utf8"))).replace(
        /['"\\]/g,
        "",
      ),
    ).not.toMatch(/--timings|JIG_TEST_TIMINGS/);
});

/** Each job with sharded legs: what tells them from its other legs, and the name its times go by. */
const LEGS = {
  "gate-set": {
    only: "matrix.shard && ",
    times: `gate-set-${expression("strategy.job-index")}`,
  },
  "drive-pr-suite": {
    only: "",
    times: `drive-pr-${expression("matrix.shard")}`,
  },
};

test("every sharded leg keeps its own times on main", () => {
  const sharded = Object.entries(jobs).filter(([, job]) =>
    job.steps?.some((step) => runsShard(job, step)),
  );
  expect(sharded.map(([id]) => id).sort()).toEqual(Object.keys(LEGS).sort());
  for (const [id, job] of sharded) {
    const { only, times } = LEGS[id as keyof typeof LEGS];
    const steps = job.steps ?? [];
    const shards = steps.filter((step) => runsShard(job, step));
    expect(shards).toHaveLength(1);
    expect(shards[0]?.env).toMatchObject({
      JIG_TEST_MEASURED_TIMINGS: only
        ? expression(`${only}format('{0}/test-times.json', runner.temp) || ''`)
        : `${TEMP}/test-times.json`,
    });
    expect(unpinned(steps.at(-1))).toEqual({
      name: "Keep the times of this shard's files",
      if: expression(`${only}${ON_MAIN}`),
      "continue-on-error": true,
      "timeout-minutes": 1,
      uses: "actions/upload-artifact",
      with: {
        name: `test-times-${times}`,
        path: `${TEMP}/test-times.json`,
        "retention-days": 7,
      },
    });
  }
});

const GUARD =
  'test -f "$RUNNER_TEMP/test-timings.json" || test "$(gh api "repos/$GITHUB_REPOSITORY/actions/caches?key=test-timings-" --jq .total_count)" = 0';

test("only a run on main whose test legs all passed refreshes the map, and it holds back no merge", () => {
  const { steps = [], ...refresh } = jobs["refresh-test-timings"] ?? {};
  expect(refresh).toEqual({
    name: "refresh test timings",
    needs: ["gate-set", "drive-pr-suite"],
    if: expression(ON_MAIN),
    "runs-on": "ubuntu-latest",
    "timeout-minutes": 5,
    "continue-on-error": true,
    permissions: { contents: "read", actions: "read" },
  });
  // None of them may continue on error: a step that fails, the restore above
  // all, ends the job before it saves.
  expect(steps.map(unpinned)).toEqual([
    { uses: "actions/checkout", with: { "persist-credentials": false } },
    { uses: "jdx/mise-action" },
    {
      name: "Download the times of every test leg",
      uses: "actions/download-artifact",
      with: { pattern: "test-times-*", path: `${TEMP}/test-times` },
    },
    RESTORE,
    {
      name: "Stop if the cache holds timings that were not restored",
      env: { GH_TOKEN: expression("github.token") },
      run: GUARD,
    },
    {
      name: "Blend in this run's times",
      run: 'bun scripts/test-timings.ts refresh "$RUNNER_TEMP/test-timings.json" "$RUNNER_TEMP/test-times"',
    },
    {
      name: "Keep the refreshed timings",
      uses: "actions/cache/save",
      with: { path: MAP, key: KEY },
    },
  ]);
  expect(jobs.gates?.needs).not.toContain("refresh-test-timings");
});

test("no other job of any workflow touches the cached map", () => {
  const handled = readdirSync(WORKFLOWS).flatMap((file) =>
    Object.entries(jobsOf(file)).flatMap(([id, { steps = [] }]) =>
      steps
        .filter(
          ({ uses, with: input }) =>
            uses?.startsWith("actions/cache") &&
            JSON.stringify(input).includes("test-timings"),
        )
        .map((step) => `${file} ${id} ${unpinned(step)?.uses}`),
    ),
  );
  expect(handled).toEqual([
    "gates.yml refresh-test-timings actions/cache/restore",
    "gates.yml refresh-test-timings actions/cache/save",
  ]);
});

const root = mkdtempSync(join(tmpdir(), "jig-timings-guard-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a refresh goes on with the restored map or from a cold start, not after a restore that failed", () => {
  const guard = (gh: string, restored: boolean) => {
    const dir = mkdtempSync(join(root, "run-"));
    writeFileSync(join(dir, "gh"), `#!/bin/sh\n${gh}\n`);
    chmodSync(join(dir, "gh"), 0o755);
    if (restored) writeFileSync(join(dir, "test-timings.json"), "{}");
    return Bun.spawnSync(["bash", "-e", "-c", GUARD], {
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        GITHUB_REPOSITORY: "example/repo",
      },
      stderr: "ignore",
    }).exitCode;
  };
  expect(guard("exit 1", true)).toBe(0);
  expect(guard("echo 0", false)).toBe(0);
  expect(guard("echo 3", false)).toBe(1);
  // GitHub did not answer, so whether this is a cold start is unknown.
  expect(guard("exit 1", false)).toBe(1);
});
