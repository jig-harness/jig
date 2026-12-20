// The mirror step of .github/workflows/gates.yml: on a label event other than
// the CI hold's, `gates` repeats the newest real run's result. The test runs the
// step's own script, read from the workflow, under bash with a fake `gh` that
// answers from canned API responses through the step's own `--jq` filters with
// `jq`, which mise.toml provides, and a `timeout` that only runs its command.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { load } from "../lib/vendor/js-yaml.mjs";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../lib/test-helpers/fake-program.ts";
import {
  bare,
  conjuncts,
} from "../modules/M13-pipeline-economy/reference/workflow-conventions/workflow-reading.ts";

const STEP = "Repeat the newest real run's result";
const workflow = load(
  readFileSync(join(import.meta.dir, "../.github/workflows/gates.yml"), "utf8"),
) as {
  concurrency: { group: string; "cancel-in-progress": string };
  jobs: Record<
    string,
    {
      if?: string;
      steps: {
        name?: string;
        if?: string;
        run?: string;
        env?: Record<string, string>;
      }[];
    }
  >;
};
const step = workflow.jobs.gates?.steps.find((s) => s.name === STEP);
const probeStep = workflow.jobs["mirror-runner"]?.steps.find(
  (s) => s.name === "Probe the newest real run",
);

const mirrorEvent =
  "github.event.label.name && github.event.label.name != 'ci:hold'";
const notClosed = "github.event.pull_request.state != 'closed'";
const held = "contains(github.event.pull_request.labels.*.name, 'ci:hold')";

test("closed mirrors skip every job while real runs keep the required check", () => {
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id === "gates") {
      expect(job.if).toBe(
        `\${{ !cancelled() && !(github.event.pull_request.state == 'closed' && ${mirrorEvent}) }}`,
      );
    } else if (id === "mirror-runner") {
      expect(job.if).toContain(`&& ${notClosed} &&`);
    } else if (id === "selection-audit") {
      expect(job.if).toBe(
        `\${{ !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}`,
      );
    } else {
      expect(conjuncts(bare(job.if ?? ""))).toContain(`!(${mirrorEvent})`);
    }
  }
});

test("the hold step requests self-cancellation and fails when the run continues", () => {
  const hold = workflow.jobs.gates?.steps[0];
  expect(hold?.if).toBe(`\${{ ${held} }}`);
  expect(hold?.env).toMatchObject({
    GH_TOKEN: `\${{ github.token }}`,
    RUN_URL: `\${{ github.api_url }}/repos/\${{ github.repository }}/actions/runs/\${{ github.run_id }}`,
  });
  if (!hold?.run) throw new Error("gates.yml has no hold step");
  const bin = join(scratch, "hold");
  mkdirSync(bin);
  const request = join(bin, "request");
  writeFakeProgram(
    join(bin, "curl"),
    `#!/usr/bin/env bash
printf '%s\\n' "$@" >> "$REQUEST_FILE"
exit "$CURL_STATUS"
`,
  );
  const url = "https://api.example.test/repos/owner/repo/actions/runs/99";
  for (const [status, accepted] of [
    ["0", true],
    ["1", false],
  ] as const) {
    writeFileSync(request, "");
    // Advance the clock when the step sleeps after an accepted request.
    const result = Bun.spawnSync(
      [
        "bash",
        "-e",
        "-c",
        `sleep() { echo 'fixture waited for cancellation'; SECONDS=$((SECONDS + 120)); }\n${hold.run}`,
      ],
      {
        env: {
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          REQUEST_FILE: request,
          CURL_STATUS: status,
          GH_TOKEN: "fixture-token",
          RUN_URL: url,
        },
      },
    );
    expectSpawnExit(result, 1, `hold cancellation endpoint status ${status}`);
    expect(readFileSync(request, "utf8").trimEnd().split("\n")).toEqual([
      "-fsS",
      "-X",
      "POST",
      "-H",
      "Authorization: Bearer fixture-token",
      "-H",
      "Accept: application/vnd.github+json",
      `${url}/cancel`,
    ]);
    const output = result.stdout.toString();
    expect(output.includes("fixture waited for cancellation")).toBe(accepted);
    expect(output.includes("cancellation did not arrive")).toBe(accepted);
  }
});

test("each mirror has its own concurrency group", () => {
  expect(workflow.concurrency.group).toBe(
    `gates-\${{ ${mirrorEvent} && format('mirror-{0}', github.run_id) || github.event_name == 'pull_request' && github.ref || github.sha }}`,
  );
  expect(workflow.concurrency["cancel-in-progress"]).toBe(
    `\${{ github.event_name == 'pull_request' }}`,
  );
});

test("only unheld mirrors without a confirmed verdict need a full runner", () => {
  const probe = workflow.jobs["mirror-runner"] as {
    needs?: string;
    if?: string;
    "runs-on"?: string;
    "timeout-minutes"?: number;
    outputs?: Record<string, string>;
    permissions?: { actions?: string };
  };
  const gates = workflow.jobs.gates as {
    needs?: string[];
    "runs-on"?: string;
    "timeout-minutes"?: string;
  };
  expect(probe.needs).toBe("areas");
  expect(probe.if).toBe(
    `\${{ !cancelled() && ${notClosed} && needs.areas.result == 'skipped' && !${held} }}`,
  );
  expect(probe["runs-on"]).toBe("ubuntu-slim");
  expect(probe["timeout-minutes"]).toBe(5);
  expect(probe.permissions?.actions).toBe("read");
  expect(probe.outputs?.passed_run).toBe(
    `\${{ steps.probe.outputs.passed_run }}`,
  );
  expect(probeStep).toHaveProperty("id", "probe");
  expect(gates.needs).toContain("mirror-runner");
  const longWait = `github.event.label.name != '' && github.event.label.name != 'ci:hold' && !${held} && needs.mirror-runner.outputs.passed_run == ''`;
  expect(gates["runs-on"]).toBe(
    `\${{ ${longWait} && 'ubuntu-latest' || 'ubuntu-slim' }}`,
  );
  expect(gates["timeout-minutes"]).toBe(`\${{ ${longWait} && 50 || 5 }}`);
});

test("the probe confirms only a stable passing result for the newest eligible run", () => {
  const older = run(99, "completed");
  const completed = run(100, "completed");
  const pending = run(100, "queued");
  for (const [label, runs, verdict] of [
    [
      "newest eligible run pending on page two",
      [
        pages(
          [
            older,
            run(200, "completed", "gates mirror (docs label)"),
            run(201, "completed", "gates - Other PR", [436]),
            self,
          ],
          [pending],
        ),
      ],
      jobs("success"),
    ],
    ["missing real run", [listing(self)], jobs("success")],
    ["unreadable listing", [FAIL], jobs("success")],
    ["unreadable verdict", [listing(completed)], FAIL],
    ["failing verdict", [listing(completed)], jobs("failure")],
    [
      "newer run queued",
      [listing(completed), listing(run(101, "queued"))],
      jobs("success"),
    ],
    [
      "same run restarted",
      [listing(completed), listing({ ...completed, run_attempt: 2 })],
      jobs("success"),
    ],
  ] as const) {
    const result = probe([...runs], verdict);
    expectSpawnExit(result.result, 0, label);
    expect(result.output).toBe("");
  }
  const confirmed = probe([listing(older, completed, self)], jobs("success"));
  expectSpawnExit(confirmed.result, 0, "stable passing run");
  expect(confirmed.output).toBe("passed_run=100 1 completed\n");
});

const scratch = mkdtempSync(join(tmpdir(), "gates-mirror-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let cases = 0;

const PR = 435;
/** A run in the listing `actions/workflows/gates.yml/runs` answers, linked to
 * the pull requests `prs`. */
const run = (
  id: number,
  status: string,
  title = "gates - Fix the widget",
  prs = [PR],
) => ({
  id,
  status,
  run_attempt: 1,
  display_title: title,
  pull_requests: prs.map((number) => ({ number })),
});
const SELF = 900;
const self = run(SELF, "in_progress", "gates mirror (docs label)");
const listing = (...runs: object[]) => ({ workflow_runs: runs });
/** A listing that comes in pages, as `gh api --paginate` reads it. */
const pages = (...list: object[][]) => ({
  pages: list.map((runs) => listing(...runs)),
});
const jobs = (gates: string | null) => ({
  jobs: [
    { name: "change areas", conclusion: "success" },
    ...(gates === null ? [] : [{ name: "gates", conclusion: gates }]),
  ],
});
/** A read the fake `gh` refuses, as a failed API call would. */
const FAIL = "FAIL";

function writeFakeGh(dir: string, answers: object) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(dir, "answers.json"), JSON.stringify(answers));
  writeFakeProgram(
    join(bin, "gh"),
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const paginate = args.includes("--paginate");
const filter = args[args.indexOf("--jq") + 1];
const endpoint = args.slice(1).find((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--jq") ?? "";
const dir = ${JSON.stringify(dir)};
const kind = /\\/jobs\\?/.test(endpoint) ? "jobs" : "runs";
appendFileSync(dir + "/calls.log", endpoint + "\\n");
const count = dir + "/" + kind + ".count";
const n = existsSync(count) ? Number(readFileSync(count, "utf8")) : 0;
writeFileSync(count, String(n + 1));
const list = JSON.parse(readFileSync(dir + "/answers.json", "utf8"))[kind];
const answer = list[Math.min(n, list.length - 1)];
if (answer === ${JSON.stringify(FAIL)} || !args.includes("--jq")) {
  console.error("gh: HTTP 502");
  process.exit(1);
}
for (const page of paginate && answer.pages ? answer.pages : [answer]) {
  const jq = Bun.spawnSync(["jq", "-r", filter], { stdin: new TextEncoder().encode(JSON.stringify(page)), env: process.env });
  process.stdout.write(jq.stdout);
  process.stderr.write(jq.stderr);
  if (jq.exitCode !== 0) process.exit(jq.exitCode ?? 1);
}
`,
  );
  writeFakeProgram(
    join(bin, "timeout"),
    `#!/usr/bin/env bash\nshift\nexec "$@"\n`,
  );
  return bin;
}

/**
 * Runs the step against `runs` (the listing's answers, one per read, the last
 * repeating) and `jobs` (likewise); returns the result and the endpoints read.
 */
function mirror(
  runs: (object | string)[],
  jobsAnswers: (object | string)[],
  env: Record<string, string> = {},
) {
  if (!step?.run || !step.env)
    throw new Error(`gates.yml has no step '${STEP}'`);
  const dir = join(scratch, String(cases++));
  const answers = { runs, jobs: jobsAnswers };
  const bin = writeFakeGh(dir, answers);
  const script = join(dir, "step.sh");
  writeFileSync(script, step.run);
  const result = Bun.spawnSync(["bash", "-e", script], {
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      MIRROR: step.env.MIRROR ?? "",
      RUNS_JQ: step.env.RUNS_JQ ?? "",
      DEADLINE_SECONDS: step.env.DEADLINE_SECONDS ?? "",
      GRACE_SECONDS: step.env.GRACE_SECONDS ?? "",
      POLL_SECONDS: "0",
      GH_TOKEN: "token",
      HEAD_SHA: "a".repeat(40),
      SELF: String(SELF),
      PR: String(PR),
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_SERVER_URL: "https://github.example",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const log = join(dir, "calls.log");
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {
    // No call reached the fake: calls stays empty.
  }
  return {
    result,
    out: result.stdout.toString(),
    calls,
  };
}

function probe(runs: (object | string)[], verdict: object | string) {
  if (!probeStep?.run || !probeStep.env)
    throw new Error("gates.yml has no mirror probe");
  const dir = join(scratch, String(cases++));
  const bin = writeFakeGh(dir, { runs, jobs: [verdict] });
  const output = join(dir, "github-output");
  const script = join(dir, "probe.sh");
  writeFileSync(script, probeStep.run);
  const result = Bun.spawnSync(["bash", "-e", script], {
    env: {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      ...probeStep.env,
      GH_TOKEN: "token",
      HEAD_SHA: "a".repeat(40),
      SELF: String(SELF),
      PR: String(PR),
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_OUTPUT: output,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    result,
    output: existsSync(output) ? readFileSync(output, "utf8") : "",
  };
}

test("jq is installed, as the fake gh needs it to apply the step's filters", () =>
  expect(Bun.which("jq")).not.toBeNull());

test("the step's marker is the start of the name run-name gives a mirror run", () => {
  const raw = readFileSync(
    join(import.meta.dir, "../.github/workflows/gates.yml"),
    "utf8",
  );
  const names = [
    ...(raw.match(/^run-name: .*$/m)?.[0] ?? "").matchAll(
      /format\('([^'{]*)\{0\}/g,
    ),
  ].map((m) => m[1] ?? "");
  const [mirrorName, realName] = names;
  expect(step?.env?.MIRROR).toBeTruthy();
  expect(mirrorName).toBe(step?.env?.MIRROR);
  // A real pull-request run's name starts otherwise, so no title can pass a
  // real run off as a mirror, or a mirror as a real run.
  expect(realName).toBeTruthy();
  expect(realName?.startsWith(mirrorName ?? "")).toBe(false);
  expect(mirrorName?.startsWith(realName ?? "")).toBe(false);
});

test("the short path checks the probe's attempt again on the required runner", () => {
  const completed = run(100, "completed");
  for (const [runs, verdict, exit] of [
    [[listing(completed)], "success", 0],
    [[listing(completed, run(101, "in_progress"))], "success", 1],
    [[listing({ ...completed, run_attempt: 2 })], "success", 1],
    [[listing(completed)], "failure", 1],
    [
      [listing(completed), listing(completed, run(101, "in_progress"))],
      "success",
      1,
    ],
  ] as const) {
    const { result } = mirror([...runs], [jobs(verdict)], {
      PASSED_RUN: "100 1 completed",
    });
    expectSpawnExit(
      result,
      exit,
      "the queued job revalidates the probe result",
    );
  }
});

test("the short path tolerates transient failures at every API read", () => {
  const completed = listing(run(100, "completed"));
  const { result } = mirror(
    [FAIL, FAIL, completed, FAIL, FAIL, completed],
    [FAIL, FAIL, jobs("success")],
    { PASSED_RUN: "100 1 completed" },
  );
  expectSpawnExit(result, 0, "each read recovers within its retry budget");
});

test("it reads every page of runs", () => {
  const { result, calls } = mirror(
    [
      pages(
        Array.from({ length: 3 }, (_, i) =>
          run(500 + i, "completed", "gates mirror (xs label)"),
        ),
        [run(100, "completed")],
      ),
    ],
    [jobs("failure")],
  );
  expectSpawnExit(result, 1, "the only real run is on the second page");
  expect(calls.find((call) => call.includes("/jobs?"))).toContain(
    "/actions/runs/100/jobs",
  );
});

test("it repeats only this pull request's runs", () => {
  const other = mirror(
    [
      listing(
        run(200, "completed", "gates - Other", [436]),
        run(100, "completed"),
      ),
    ],
    [jobs("failure")],
  );
  expectSpawnExit(other.result, 1, "another pull request's newer passing run");
  expect(other.calls.find((call) => call.includes("/jobs?"))).toContain(
    "/actions/runs/100/jobs",
  );
  for (const [what, prs] of [
    ["a run linked to no pull request, as a fork's is", []],
    ["a run linked to several, as on a commit that heads several", [PR, 436]],
  ] as const) {
    const { result, out } = mirror(
      [listing(run(100, "completed", "gates - Fix the widget", [...prs]))],
      [jobs("success")],
      { GRACE_SECONDS: "1", POLL_SECONDS: "1" },
    );
    expectSpawnExit(result, 1, what);
    expect(out).toContain(`no real gates run of pull request #${PR}`);
  }
});

test("it passes only when the newest real run's gates passed", () => {
  const passed = mirror(
    [listing(run(100, "completed"), self)],
    [jobs("success")],
  );
  expectSpawnExit(passed.result, 0, "a passing real gates");
  expect(passed.out).toContain("::notice::");
  expect(passed.out).toContain(
    "https://github.example/owner/repo/actions/runs/100",
  );
  for (const conclusion of ["failure", "cancelled", "skipped", "timed_out"]) {
    const failed = mirror(
      [listing(run(100, "completed"), self)],
      [jobs(conclusion)],
    );
    expectSpawnExit(failed.result, 1, conclusion);
    expect(failed.out).toContain(`its gates job: ${conclusion}`);
  }
  const missing = mirror([listing(run(100, "completed"), self)], [jobs(null)]);
  expectSpawnExit(missing.result, 1, "a real run without its gates job");
  expect(missing.out).toContain("its gates job: missing");
});

test("it repeats the newest real run, never a mirror run or itself", () => {
  const { result, calls } = mirror(
    [
      listing(
        self,
        run(300, "completed", "gates mirror (xs label)"),
        run(100, "completed"),
        run(50, "completed"),
      ),
    ],
    [jobs("failure")],
  );
  expectSpawnExit(
    result,
    1,
    "the newest real run failed, older and mirror runs passed",
  );
  expect(calls.find((call) => call.includes("/jobs?"))).toContain(
    "/actions/runs/100/jobs",
  );
});

test("it waits for a real run in flight", () => {
  const { result, calls } = mirror(
    [
      listing(run(100, "queued"), self),
      listing(run(100, "in_progress"), self),
      listing(run(100, "completed"), self),
    ],
    [jobs("success")],
  );
  expectSpawnExit(result, 0, "the run completed on the third read");
  expect(
    calls.filter((c) => c.includes("/workflows/gates.yml/runs")).length,
  ).toBe(4);
});

test("it fails when no real run appears within the grace period", () => {
  const { result, out } = mirror([listing(self)], [jobs("success")], {
    GRACE_SECONDS: "1",
    POLL_SECONDS: "1",
  });
  expectSpawnExit(result, 1, "only mirror runs on the head");
  expect(out).toContain(`no real gates run of pull request #${PR}`);
});

test("three failed reads in a row fail it; fewer do not", () => {
  const failing = mirror(
    [FAIL, FAIL, FAIL, listing(run(100, "completed"))],
    [jobs("success")],
  );
  expectSpawnExit(failing.result, 1, "three failed reads");
  expect(failing.out).toContain("three API reads in a row failed");
  // A read that answers starts the count again: two failures, an answer, a
  // failure, then answers.
  const recovering = mirror(
    [FAIL, FAIL, listing(run(100, "completed"))],
    [FAIL, jobs("success")],
  );
  expectSpawnExit(recovering.result, 0, "two failed reads, then answers");
});

test("three failed jobs reads fail it even when the listings succeed", () => {
  const result = mirror(
    [listing(run(100, "completed"))],
    [FAIL, FAIL, FAIL, jobs("success")],
  );
  expectSpawnExit(result.result, 1, "three failed jobs reads");
  expect(result.out).toContain("three API reads in a row failed");
  expect(result.calls.filter((call) => call.includes("/jobs?"))).toHaveLength(
    3,
  );
});

test("it fails at its deadline while the real run is still running", () => {
  const { result, out } = mirror(
    [listing(run(100, "in_progress"), self)],
    [jobs("success")],
    {
      DEADLINE_SECONDS: "1",
      POLL_SECONDS: "1",
    },
  );
  expectSpawnExit(result, 1, "a real run that outlasts the deadline");
  expect(out).toContain("before this run's deadline");
});
