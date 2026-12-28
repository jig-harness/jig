// Scope: what the slow-runner classifier reads from GitHub and writes back:
// the note a red run keeps, and the one re-run with everything that refuses
// it. GitHub is a recorded transport; no request leaves the test.
import { afterAll, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubRuns } from "./github.ts";
import { note, readRecords, rerun } from "./run.ts";

const temporary: string[] = [];
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-slow-runner-"));
  temporary.push(dir);
  return dir;
}

const RUN = 500;
const SHARD = "gates (linux, tests 7/8)";

type Json = Record<string, unknown>;

const job = (id: number, name: string, seconds: number, conclusion: string) => {
  const end = new Date(Date.UTC(2026, 11, 24, 12) + seconds * 1000);
  return {
    id,
    name,
    status: "completed",
    conclusion,
    started_at: "2026-12-24T12:00:00Z",
    completed_at: end.toISOString(),
    steps: [{ name: "Run gate set", conclusion }],
  };
};

const gatesRun = (over: Json = {}): Json => ({
  id: RUN,
  path: ".github/workflows/gates.yml",
  event: "push",
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
  head_branch: "main",
  display_title: "a change",
  head_commit: { message: "fix: a change" },
  pull_requests: [],
  ...over,
});

const pullRun = (over: Json = {}) =>
  gatesRun({
    event: "pull_request",
    head_branch: "a/branch&x=1",
    display_title: "gates - a change",
    pull_requests: [{ number: 7 }],
    ...over,
  });

interface Github {
  run?: Json;
  jobs?: Json[];
  branch?: Json[] | "unreadable";
  greenRuns?: number;
  /** The green run whose job listing GitHub does not give. */
  lost?: number;
  refuses?: boolean;
}

/** A GitHub that answers from `state` and keeps every request made of it. */
function github(state: Github = {}) {
  const asked: string[] = [];
  const ok = (value: unknown) => ({
    ok: true,
    stdout: JSON.stringify(value),
    stderr: "",
  });
  const fail = { ok: false, stdout: "", stderr: "HTTP 404" };
  const listing = (jobs: unknown[]) => ok({ total_count: jobs.length, jobs });
  const runs = githubRuns("acme/app", (args) => {
    asked.push(args.join(" "));
    const path = (args.at(-1) ?? "").replace("repos/acme/app/actions/", "");
    if (args.includes("POST")) return state.refuses ? fail : ok({});
    if (path === `runs/${RUN}`) return ok(state.run ?? gatesRun());
    if (path.startsWith(`runs/${RUN}/attempts/1/jobs`))
      return listing(
        state.jobs ?? [
          job(1, SHARD, 540, "failure"),
          job(2, "gates", 5, "failure"),
        ],
      );
    if (path.startsWith("workflows/gates.yml/runs?branch=main&event=push"))
      return ok({
        workflow_runs: [
          // Later runs, whose shards may hold other tests.
          ...Array.from({ length: 9 }, (_, i) =>
            gatesRun({ id: RUN + 1 + i, conclusion: "success" }),
          ),
          ...Array.from({ length: state.greenRuns ?? 6 }, (_, i) =>
            gatesRun({ id: 100 + i, conclusion: "success" }),
          ),
        ],
      });
    if (path.startsWith("workflows/gates.yml/runs?"))
      return state.branch === "unreadable"
        ? fail
        : ok({ workflow_runs: state.branch ?? [pullRun()] });
    if (state.lost && path.startsWith(`runs/${state.lost}/jobs`)) return fail;
    if (/^runs\/50\d\/jobs/.test(path))
      return listing([job(1, SHARD, 60, "success")]);
    if (/^runs\/10\d\/jobs/.test(path))
      return listing([job(1, SHARD, 258, "success")]);
    return fail;
  });
  return { runs, asked, posts: () => asked.filter((a) => a.includes("POST")) };
}

/** A results folder with one record of timeouts in `files` files. */
function results(files = 4): string {
  const dir = tempDir();
  const tests = Array.from({ length: files }, (_, i) => ({
    file: `${i}.test.ts`,
    name: "waits",
    job: SHARD,
    timedOut: true,
  }));
  writeFileSync(
    join(dir, "record.json"),
    JSON.stringify({ kind: "test-failures", job: SHARD, tests }),
  );
  return dir;
}

/** What `run` prints, with its exit status. */
function printed(run: () => number): { status: number; text: string } {
  const lines: string[] = [];
  const spies = [spyOn(console, "log"), spyOn(console, "error")];
  for (const spy of spies)
    spy.mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
  try {
    return { status: run(), text: lines.join("\n") };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const POST = `--method POST repos/acme/app/actions/runs/${RUN}/rerun-failed-jobs`;

test("a slow runner's run is re-run once, by its number alone", () => {
  const hub = github();
  const { status, text } = printed(() => rerun(hub.runs, RUN, results()));
  expect(status).toBe(0);
  expect(hub.posts()).toEqual([POST]);
  // The run is read again right before the write.
  expect(hub.asked.slice(-2)).toEqual([
    `repos/acme/app/actions/runs/${RUN}`,
    POST,
  ]);
  expect(text).toContain("2.09 times its median, 4 timeouts in 4 files");
});

test("a pull request's newest run is re-run, its branch name escaped", () => {
  const hub = github({
    run: pullRun(),
    branch: [
      pullRun({ id: RUN + 2, pull_requests: [{ number: 8 }] }),
      pullRun({ id: RUN + 1, display_title: "gates mirror (x label)" }),
      pullRun(),
    ],
  });
  expect(printed(() => rerun(hub.runs, RUN, results())).status).toBe(0);
  expect(hub.posts()).toEqual([POST]);
  expect(hub.asked.join("\n")).toContain("branch=a%2Fbranch%26x%3D1&event=");
  // A page of whole runs outgrows a child process's output, so each listing
  // names the fields it reads.
  const listings = hub.asked.filter((args) => args.includes("gates.yml/runs?"));
  expect(listings).toHaveLength(2);
  for (const args of listings)
    expect(args).toStartWith("--jq {workflow_runs: [");
});

test.each<[string, Github]>([
  ["a second attempt", { run: gatesRun({ run_attempt: 2 }) }],
  ["another workflow", { run: gatesRun({ path: ".github/workflows/x.yml" }) }],
  ["a run still going", { run: gatesRun({ status: "in_progress" }) }],
  ["a run that passed", { run: gatesRun({ conclusion: "success" }) }],
  ["another run's answer", { run: gatesRun({ id: 7 }) }],
  ["a run without its attempt", { run: gatesRun({ run_attempt: null }) }],
  [
    "a release",
    { run: gatesRun({ head_commit: { message: "chore(release): 1.0.0" } }) },
  ],
  ["a push elsewhere", { run: gatesRun({ head_branch: "hub-1.0" }) }],
  ["a run started by hand", { run: gatesRun({ event: "workflow_dispatch" }) }],
  [
    "a mirror run",
    { run: pullRun({ display_title: "gates mirror (x label)" }) },
  ],
  [
    "a run that a newer one replaced",
    { run: pullRun(), branch: [pullRun({ id: RUN + 1 }), pullRun()] },
  ],
  [
    "a run beside a newer one of no known pull request",
    {
      run: pullRun(),
      branch: [pullRun({ id: RUN + 1, pull_requests: [] }), pullRun()],
    },
  ],
  ["an unreadable branch", { run: pullRun(), branch: "unreadable" }],
  ["a branch listing without the run", { run: pullRun(), branch: [] }],
  ["a fork's run", { run: pullRun({ pull_requests: [] }) }],
  [
    "a run of two pull requests",
    { run: pullRun({ pull_requests: [{ number: 7 }, { number: 8 }] }) },
  ],
])("%s is refused although it fits a slow runner", (_, state) => {
  const hub = github(state);
  const { status, text } = printed(() => rerun(hub.runs, RUN, results()));
  expect(status).toBe(0);
  expect(hub.posts()).toEqual([]);
  expect(text).toContain("is not re-run: ");
});

test("nothing is re-run without a median, enough files or readable records", () => {
  const broken = results();
  writeFileSync(join(broken, "half.json"), '{"kind":');
  const odd = results();
  writeFileSync(join(odd, "odd.json"), '{"kind":"test-failures","tests":[1]}');
  for (const [state, dir] of [
    [{ greenRuns: 4 }, results()],
    [{ greenRuns: 0 }, results()],
    [{ greenRuns: 9, lost: 103 }, results()],
    [{}, results(2)],
    [{}, broken],
    [{}, odd],
    [{}, join(tempDir(), "absent")],
    [{ jobs: [{ name: SHARD }] }, results()],
  ] as const) {
    const hub = github(state as Github);
    expect(printed(() => rerun(hub.runs, RUN, dir)).status).toBe(0);
    expect(hub.posts()).toEqual([]);
  }
  expect(readRecords(broken)).toBeUndefined();
});

test("a step that was cancelled or has no outcome keeps the job red", () => {
  for (const conclusion of ["cancelled", "timed_out", null, undefined]) {
    const shard = job(1, SHARD, 540, "failure");
    const steps = [...shard.steps, { name: "Upload records", conclusion }];
    const hub = github({ jobs: [{ ...shard, steps }] });
    printed(() => rerun(hub.runs, RUN, results()));
    expect(hub.posts()).toEqual([]);
  }
});

test("records keep one spelling of a path and one job, or count for nothing", () => {
  const record = (over: Json, test: Json = {}) => {
    const dir = join(tempDir(), "artifact");
    mkdirSync(dir);
    const tests = [
      { file: "a/./b.test.ts", name: "t", timedOut: true, ...test },
    ];
    writeFileSync(
      join(dir, "r.json"),
      JSON.stringify({ kind: "test-failures", job: SHARD, tests, ...over }),
    );
    return readRecords(join(dir, ".."));
  };
  expect(record({})?.[0]?.tests?.[0]?.file).toBe("a/b.test.ts");
  for (const [over, test] of [
    [{ job: undefined }, {}],
    [{ job: "" }, {}],
    [{ job: 7 }, {}],
    [{}, { job: "another" }],
    [{}, { file: "" }],
    [{}, { file: "/etc/x" }],
    [{}, { file: "a/../../x" }],
  ] as [Json, Json][])
    expect(record(over, test)).toBeUndefined();
});

test("a dry run starts nothing, and a refused re-run fails the step", () => {
  const dry = github();
  const said = printed(() => rerun(dry.runs, RUN, results(), true));
  expect(dry.posts()).toEqual([]);
  expect(said.text).toContain("Dry run, nothing started");
  const refused = github({ refuses: true });
  expect(printed(() => rerun(refused.runs, RUN, results())).status).toBe(1);
});

test("the note keeps a verdict beside the notice, and a flake leaves none", () => {
  const out = join(tempDir(), "deep", "verdict.json");
  const hub = github();
  const { text } = printed(() => note(hub.runs, RUN, results(), out));
  expect(text).toContain(`::notice title=Slow runner::${SHARD} took 2.09`);
  expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
    run: RUN,
    rerun: true,
    jobs: [{ id: 1, name: SHARD, slowRunner: true, ratio: 2.09 }],
  });
  expect(hub.posts()).toEqual([]);

  const none = join(tempDir(), "verdict.json");
  const flake = printed(() => note(github().runs, RUN, results(1), none));
  expect(flake.status).toBe(0);
  expect(flake.text).not.toContain("::notice");
  expect(existsSync(none)).toBe(false);
});

test("a job name cannot start a workflow command or a table cell", () => {
  const hub = github({
    jobs: [
      job(1, SHARD, 540, "failure"),
      job(3, "x\n::error::forged | y", 5, "failure"),
    ],
  });
  const dir = results();
  const { text } = printed(() => note(hub.runs, RUN, dir));
  expect(text.split("\n").filter((l) => l.startsWith("::error"))).toEqual([]);
  expect(text).toContain("`x ::error::forged \\| y`");
});
