import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NightlyResult } from "./classify.ts";
import {
  buildReport,
  type Job,
  LIST_LIMIT,
  listJobs,
  readResults,
} from "./report.ts";

const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

let nextJobId = 1;
const job = (
  name: string,
  conclusion: string,
  minutes = 10,
): Job & { id: number } => ({
  id: nextJobId++,
  name,
  status: "completed",
  conclusion,
  started_at: "2026-11-11T11:00:00Z",
  completed_at: new Date(
    Date.parse("2026-11-11T11:00:00Z") + minutes * 60_000,
  ).toISOString(),
  html_url: `https://github.com/team/project/actions/runs/1/job/${name.length}`,
});

const result = (overrides: Partial<NightlyResult>): NightlyResult => ({
  job: "gates (windows, 3/7)",
  platform: "windows",
  status: 0,
  verdict: "known",
  newFailures: [],
  knownFailures: [],
  stale: [],
  ...overrides,
});

const base = {
  runUrl: "https://github.com/team/project/actions/runs/1",
  sha: "0123456789abcdef",
  unreadable: [],
};

describe("the nightly run's report", () => {
  test("a new failure on Windows fails the run and is named under its job", () => {
    const { red, text } = buildReport({
      ...base,
      jobs: [
        job("gates (windows, 3/7)", "failure"),
        job("gates (macos)", "success"),
      ],
      results: [
        result({
          status: 1,
          verdict: "new",
          newFailures: [
            { file: "lib/a.test.ts", name: "outer > breaks on Windows" },
          ],
        }),
      ],
    });
    expect(red).toBe(true);
    expect(text).toContain(
      "[nightly run](https://github.com/team/project/actions/runs/1) on `main` at 0123456789ab failed.",
    );
    expect(text).toContain(
      "| [gates (windows, 3/7)](https://github.com/team/project/actions/runs/1/job/20) | failure: 1 new test failure(s) |",
    );
    expect(text).toContain(
      "#### gates (windows, 3/7)\n\n- `lib/a.test.ts`: `outer > breaks on Windows`",
    );
    expect(text).not.toContain("gates (macos)");
  });

  test("names how each job that did not pass ended, with or without its tests' results", () => {
    const { text } = buildReport({
      ...base,
      jobs: [
        job("drive-pr suite (windows, 1/4)", "cancelled", 35),
        job("gates (macos)", "failure"),
        job("website (windows)", "failure"),
        job("gates (windows, 1/7)", "failure"),
      ],
      results: [
        result({ job: "gates (macos)", platform: "macos" }),
        result({
          job: "gates (windows, 1/7)",
          status: 1,
          verdict: "unexplained",
          detail: "bun reported 1 error(s) outside any test",
        }),
      ],
    });
    expect(text).toContain(
      "cancelled after 35 min, by a person or at its time limit",
    );
    expect(text).toContain(
      "failure, with no new test failure: another step failed (see its log)",
    );
    expect(text).toContain("failure, before its tests reported (see its log)");
    expect(text).toContain("failure: bun reported 1 error(s) outside any test");
  });

  test("a job that timed out fails the run though no test failed", () => {
    const { red, text } = buildReport({
      ...base,
      jobs: [job("drive-pr suite (windows, 1/4)", "cancelled", 45)],
      results: [
        result({ job: "drive-pr suite (windows, 1/4)", verdict: "passed" }),
      ],
    });
    expect(red).toBe(true);
    expect(text).toContain("failed.");
  });

  test("a passing run lists the recorded failures that passed, for their entries to go", () => {
    const { red, text } = buildReport({
      ...base,
      jobs: [
        job("gates (macos)", "success"),
        job("website (macos)", "skipped"),
      ],
      results: [
        result({
          job: "gates (macos)",
          platform: "macos",
          verdict: "passed",
          stale: [
            {
              file: "plugin/example/__tests__/a.test.ts",
              name: "notifies `once`",
              issue: "#818",
            },
          ],
        }),
      ],
    });
    expect(red).toBe(false);
    expect(text).toContain("passed.");
    expect(text).toContain(
      "Remove these entries from `.config/nightly-baseline.yaml`:\n\n- `plugin/example/__tests__/a.test.ts`: `` notifies `once` `` on macos (#818)",
    );
    expect(text).not.toContain("| Job |");
  });

  test("a long list says how many more it holds", () => {
    const newFailures = Array.from({ length: LIST_LIMIT + 3 }, (_, i) => ({
      file: "a.test.ts",
      name: `case ${i}`,
    }));
    const { text } = buildReport({
      ...base,
      jobs: [job("gates (macos)", "failure")],
      results: [
        result({
          job: "gates (macos)",
          status: 1,
          verdict: "new",
          newFailures,
        }),
      ],
    });
    expect(text).toContain(`case ${LIST_LIMIT - 1}\`\n- and 3 more`);
    expect(text).not.toContain(`case ${LIST_LIMIT}\``);
    expect(text.match(/^- `a\.test\.ts`: `case \d+`$/gm)).toHaveLength(
      LIST_LIMIT,
    );
  });

  test("a test name is rendered as one code span, never as active Markdown", () => {
    const { text } = buildReport({
      ...base,
      jobs: [job("gates (macos)", "failure")],
      results: [
        result({
          platform: "macos",
          job: "gates (macos)",
          status: 1,
          verdict: "new",
          newFailures: [
            {
              file: "a.test.ts",
              name: "pings @someone, see #12\n[x](http://e)",
            },
          ],
        }),
      ],
    });
    expect(text).toContain(
      "- `a.test.ts`: `pings @someone, see #12 [x](http://e)`",
    );
  });

  test("a body cut to the limit keeps every code span whole", () => {
    const names = Array.from(
      { length: LIST_LIMIT },
      (_, i) => `@someone [x](https://example.com) ${i} ${"x".repeat(400)}`,
    );
    const jobNames = Array.from({ length: 40 }, (_, i) => `gates (job ${i})`);
    const { text } = buildReport({
      ...base,
      jobs: jobNames.map((name) => job(name, "failure")),
      results: jobNames.map((name) =>
        result({
          job: name,
          status: 1,
          verdict: "new",
          newFailures: names.map((n) => ({ file: "a.test.ts", name: n })),
        }),
      ),
    });
    expect(text).toContain("(cut short;");
    expect(text.length).toBeLessThan(60_200);
    const rows = text.split("\n").filter((l) => l.startsWith("- "));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.match(/`/g)?.length ?? 0).toBe(4);
  });

  test("a stale hook entry names its platform and failure text", () => {
    const { text } = buildReport({
      ...base,
      jobs: [job("gates (windows, 1/2)", "success")],
      results: [
        result({
          verdict: "passed",
          stale: [
            {
              file: "a.test.ts",
              name: "(unnamed)",
              issue: "#1",
              failure: "resource busy",
            },
          ],
        }),
      ],
    });
    expect(text).toContain(
      '`(unnamed)` with `"resource busy"` on windows (#1)',
    );
  });

  test("an unconfirmed hook entry is listed to verify, never to remove", () => {
    const { red, text } = buildReport({
      ...base,
      jobs: [job("gates (windows, 1/2)", "success")],
      results: [
        result({
          unconfirmed: [
            {
              file: "a.test.ts",
              name: "(unnamed)",
              issue: "#1",
              failure: "resource busy",
            },
          ],
        }),
      ],
    });
    expect(red).toBe(false);
    expect(text).toContain("### Recorded hook failures to verify");
    expect(text).toContain(
      '`(unnamed)` with `"resource busy"` on windows (#1)',
    );
    expect(text).not.toContain("Remove these entries");
  });

  test("stale hook entries that differ only in spacing or late in their text stay apart", () => {
    const long = "x".repeat(320);
    const stale = [
      "resource busy",
      "resource  busy",
      `${long} first`,
      `${long} second`,
    ].map((failure) => ({
      file: "a.test.ts",
      name: "(unnamed)",
      issue: "#1",
      failure,
    }));
    const { text } = buildReport({
      ...base,
      jobs: [job("gates (windows, 1/2)", "success")],
      results: [result({ verdict: "passed", stale })],
    });
    expect(text).toContain('`"resource busy"`');
    expect(text).toContain('`"resource\\u0020\\u0020busy"`');
    expect(text).toContain(`${long} first`);
    expect(text).toContain(`${long} second`);
  });

  test("an unreadable result or a failed download turns the run red and says so", () => {
    const quiet = {
      ...base,
      jobs: [job("gates (macos)", "success")],
      results: [],
    };
    expect(buildReport(quiet).red).toBe(false);
    expect(buildReport(quiet).incomplete).toBe(false);
    const unreadable = buildReport({ ...quiet, unreadable: ["x.json"] });
    expect(unreadable.red).toBe(true);
    expect(unreadable.incomplete).toBe(true);
    const failed = buildReport({ ...quiet, downloadFailed: true });
    expect(failed.red).toBe(true);
    expect(failed.incomplete).toBe(true);
    expect(failed.text).toContain("could not be downloaded");
  });

  test("reads every result file, and names one it cannot read", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-nightly-results-"));
    temporary.push(dir);
    const hookEntry = {
      file: "a.test.ts",
      name: "(unnamed)",
      issue: "#1",
      failure: "resource busy",
    };
    writeFileSync(
      join(dir, "result-a.json"),
      JSON.stringify(result({ stale: [hookEntry], unconfirmed: [hookEntry] })),
    );
    writeFileSync(join(dir, "result-b.json"), "{");
    writeFileSync(join(dir, "result-c.json"), JSON.stringify({ job: "x" }));
    writeFileSync(join(dir, "notes.txt"), "ignored");
    const { results, unreadable } = readResults(dir);
    expect(results).toHaveLength(1);
    expect(results[0]?.stale).toEqual([hookEntry]);
    expect(results[0]?.unconfirmed).toEqual([hookEntry]);
    expect(unreadable).toEqual(["result-b.json", "result-c.json"]);
    const whole = result({});
    for (const [name, broken] of [
      ["no-status", { ...whole, status: undefined }],
      ["bad-verdict", { ...whole, verdict: "fine" }],
      ["bad-platform", { ...whole, platform: "plan9" }],
      ["bad-failure", { ...whole, newFailures: [{}] }],
      ["bad-stale", { ...whole, stale: [{ file: "a", name: "b" }] }],
      [
        "bad-stale-failure",
        { ...whole, stale: [{ ...hookEntry, failure: 3 }] },
      ],
      ["bad-unconfirmed", { ...whole, unconfirmed: [{}] }],
    ] as const)
      writeFileSync(join(dir, `${name}.json`), JSON.stringify(broken));
    expect(readResults(dir).unreadable).toHaveLength(9);
    expect(readResults(join(dir, "missing"))).toEqual({
      results: [],
      unreadable: [],
    });
  });

  test("lists the run's finished jobs, and refuses a listing that is not complete", () => {
    const env = {
      GITHUB_REPOSITORY: "team/project",
      GITHUB_RUN_ID: "42",
      GITHUB_RUN_ATTEMPT: "2",
    };
    const calls: string[][] = [];
    const listing =
      (jobs: unknown[], total = jobs.length) =>
      (args: string[]) => {
        calls.push(args);
        return {
          ok: true,
          stdout: JSON.stringify({ total_count: total, jobs }),
          stderr: "",
        };
      };
    const running = {
      id: 999,
      name: "report",
      status: "in_progress",
      conclusion: null,
    };
    expect(
      listJobs(listing([job("gates (macos)", "failure"), running]), env).map(
        (j) => j.name,
      ),
    ).toEqual(["gates (macos)"]);
    expect(calls[0]).toEqual([
      "repos/team/project/actions/runs/42/attempts/2/jobs?per_page=100",
    ]);
    expect(() => listJobs(listing([running], 101), env)).toThrow("incomplete");
    expect(() =>
      listJobs(() => ({ ok: false, stdout: "", stderr: "HTTP 403" }), env),
    ).toThrow("HTTP 403");
    expect(() => listJobs(listing([]), {})).toThrow("GITHUB_RUN_ID");
  });
});
