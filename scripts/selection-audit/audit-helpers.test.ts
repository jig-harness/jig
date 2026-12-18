import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import {
  FAILED_JOBS_ENV,
  isWeeklyReplayDay,
  previousNightlyHead,
  runSelectionAudit,
} from "./audit.ts";
import { commitsInWindow, windowCommits } from "./compare.ts";
import {
  extractPackageFailures,
  failedProducersFromRun,
  readAuditFailures,
  recordPackageFailures,
} from "./records.ts";
import { replayCommits, selectReplayCommits } from "./replay.ts";
import { buildAuditReport } from "./report.ts";
import {
  githubSelectionTracking,
  reconcileSelectionMissIssue,
} from "./tracking.ts";
import {
  cleanupTemporary,
  createFixtureRepo,
  gitRun,
  tempDir,
  writeFiles,
} from "./audit-fixtures.ts";

afterAll(cleanupTemporary);

describe("GitHub tracking transport & helpers", () => {
  test("githubSelectionTracking creates with labels and patches issue type, then comments on subsequent miss", async () => {
    const calls: string[][] = [];
    let openList: unknown[] = [];
    const api: GhTransport = (args) => {
      calls.push(args);
      const endpoint = args[0] ?? "";
      if (endpoint.startsWith("repos/example/repo/issues?")) {
        return { ok: true, stdout: JSON.stringify(openList), stderr: "" };
      }
      if (endpoint === "repos/example/repo/issues" && args.includes("POST")) {
        const bodyArg = args.find((a) => a.startsWith("body="))?.slice(5) ?? "";
        const titleArg =
          args.find((a) => a.startsWith("title="))?.slice(6) ?? "";
        const created = {
          number: 42,
          title: titleArg,
          body: bodyArg,
          user: { login: "github-actions[bot]" },
        };
        openList = [created];
        return { ok: true, stdout: JSON.stringify(created), stderr: "" };
      }
      if (
        endpoint === "repos/example/repo/issues/42" &&
        args.includes("PATCH")
      ) {
        return { ok: true, stdout: JSON.stringify({ number: 42 }), stderr: "" };
      }
      if (
        endpoint === "repos/example/repo/issues/42/comments" &&
        args.includes("POST")
      ) {
        return { ok: true, stdout: JSON.stringify({ id: 999 }), stderr: "" };
      }
      return {
        ok: false,
        stdout: "",
        stderr: `unexpected call: ${args.join(" ")}`,
      };
    };

    const port = githubSelectionTracking(
      "example/repo",
      "github-actions[bot]",
      api,
    );
    const first = await reconcileSelectionMissIssue(port, {
      hasMiss: true,
      report: "miss report 1",
    });
    expect(first.action).toBe("created");
    expect(first.issue?.id).toBe("42");
    expect(calls.some((c) => c.includes("labels[]=area:gates"))).toBe(true);
    expect(calls.some((c) => c.includes("type=Bug"))).toBe(true);

    const second = await reconcileSelectionMissIssue(port, {
      hasMiss: true,
      report: "miss report 2",
    });
    expect(second.action).toBe("commented");
    expect(second.issue?.id).toBe("42");

    // Passing run makes zero additional API calls.
    const beforeCount = calls.length;
    const third = await reconcileSelectionMissIssue(port, {
      hasMiss: false,
      report: "no miss",
    });
    expect(third.action).toBe("unchanged");
    expect(calls.length).toBe(beforeCount);
  });

  test("extractPackageFailures and recordPackageFailures capture task failures cleanly", () => {
    const extracted = extractPackageFailures({
      findings: [
        {
          rule: "evidence-missing",
          problem: "@jig/hub#build left no evidence",
          remedy: "rerun",
        },
        {
          rule: "obligation-handler-not-reached",
          problem:
            "the replay suite of obligation ob-1 in @jig/dispatcher does not import handler.ts",
          remedy: "import it",
        },
      ],
      evidence: [
        {
          package: "@jig/protocol",
          task: "typecheck",
          inputDigest: "abc",
          status: "failed",
          cases: 1,
          skipped: 0,
        },
      ],
      required: [
        { package: "@jig/hub", task: "build" },
        { package: "@jig/dispatcher", task: "replay" },
        { package: "@jig/protocol", task: "typecheck" },
      ],
      ranStatus: 1,
    });
    expect(extracted.map((e) => `${e.package}#${e.task}`)).toEqual([
      "@jig/dispatcher#replay",
      "@jig/hub#build",
      "@jig/protocol#typecheck",
    ]);

    const dir = tempDir("jig-pkg-records-");
    recordPackageFailures(
      {
        findings: [],
        evidence: [
          {
            package: "@jig/protocol",
            task: "typecheck",
            inputDigest: "abc",
            status: "failed",
            cases: 1,
            skipped: 0,
          },
        ],
        required: [{ package: "@jig/protocol", task: "typecheck" }],
        ranStatus: 1,
      },
      { JIG_SELECTION_AUDIT_RESULTS: dir },
    );
    const readBack = readAuditFailures({ auditDir: dir });
    expect(readBack.unreadable).toEqual([]);
    expect(readBack.packages).toHaveLength(1);
    expect(readBack.packages[0]?.package).toBe("@jig/protocol");
    expect(readBack.packages[0]?.task).toBe("typecheck");
  });

  test("isWeeklyReplayDay triggers only on UTC Sunday", () => {
    // 2026-12-20 is Sunday UTC; 2026-12-18 is Friday UTC.
    expect(
      isWeeklyReplayDay(
        Temporal.Instant.from("2026-12-20T03:17:00Z").epochMilliseconds,
      ),
    ).toBe(true);
    expect(
      isWeeklyReplayDay(
        Temporal.Instant.from("2026-12-18T03:17:00Z").epochMilliseconds,
      ),
    ).toBe(false);
  });

  test("buildAuditReport escapes backticks and pipes safely", () => {
    const report = buildAuditReport({
      mode: "main",
      sha: "abcdef1234567890",
      elapsedMs: 412,
      commits: [],
      comparison: {
        hasMiss: true,
        missedTests: [{ file: "a/b.test.ts", name: "handles `ticks` | pipes" }],
        missedPackages: [],
        coveredTests: [],
        coveredPackages: [],
      },
      unreadable: [],
    });
    expect(report.hasMiss).toBe(true);
    expect(report.text).toContain("``handles `ticks` | pipes``");
    // Ensure report stays readable and well-formed when written to a summary file.
    const summaryPath = join(tempDir("jig-summary-"), "summary.md");
    writeFileSync(summaryPath, report.text);
    expect(readFileSync(summaryPath, "utf8")).toContain(
      "SELECTION MISS DETECTED",
    );
  });

  test("buildAuditReport emits package problems as code spans, not mentions", () => {
    const report = buildAuditReport({
      mode: "main",
      sha: "abcdef1234567890",
      elapsedMs: 10,
      commits: [],
      comparison: {
        hasMiss: true,
        missedTests: [],
        missedPackages: [
          {
            package: "@jig/hub",
            task: "build",
            rule: "evidence-missing",
            problem: "@jig/hub built <script>failed</script>",
          },
        ],
        coveredTests: [],
        coveredPackages: [],
      },
      unreadable: [],
    });
    expect(report.text).toContain(
      "`@jig/hub#build` [evidence-missing]: `@jig/hub built <script>failed</script>`",
    );
  });

  test("a failed upstream job with zero failure records is unverified, not clean", async () => {
    const repo = createFixtureRepo();
    writeFiles(repo, { "src/alpha/a.ts": "export const alpha = 2;\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-qm", "feat(alpha): change alpha (#101)"]);
    const empty = tempDir("jig-empty-");
    const result = await runSelectionAudit({
      root: repo,
      mode: "main",
      resultsDir: empty,
      noIssue: true,
      failedJobs: ["gate-set"],
    });
    expect(result.hasMiss).toBe(false);
    expect(result.unverified).toBe(true);
    expect(result.status).toBe(1);
    expect(result.reportText).toContain("**UNVERIFIED**");
    expect(result.reportText).toContain("gate-set produced no failure records");

    // Only one of two failed jobs producing records is still unverified: a
    // missing formal-proofs artifact would otherwise look verified.
    const inside = tempDir("jig-partial-");
    writeFileSync(
      join(inside, "test-failures-1.json"),
      JSON.stringify({
        kind: "test-failures",
        job: "gate-set",
        tests: [{ file: "src/alpha/a.test.ts", name: "alpha" }],
      }),
    );
    const partial = await runSelectionAudit({
      root: repo,
      mode: "main",
      resultsDir: inside,
      noIssue: true,
      env: { [FAILED_JOBS_ENV]: "gate-set formal-proofs" },
    });
    expect(partial.hasMiss).toBe(false);
    expect(partial.unverified).toBe(true);
    expect(partial.status).toBe(1);
    expect(partial.reportText).toContain(
      "formal-proofs produced no failure records",
    );

    // A package record from the other failed job counts as its evidence too,
    // so both failed producers are covered and the audit is verified.
    writeFileSync(
      join(inside, "test-failures-2.json"),
      JSON.stringify({
        kind: "test-failures",
        job: "formal-proofs",
        tests: [{ file: "src/alpha/a.test.ts", name: "alpha" }],
      }),
    );
    const verified = await runSelectionAudit({
      root: repo,
      mode: "main",
      resultsDir: inside,
      noIssue: true,
      env: { [FAILED_JOBS_ENV]: "gate-set formal-proofs" },
    });
    expect(verified.hasMiss).toBe(false);
    expect(verified.unverified).toBeUndefined();
    expect(verified.status).toBe(0);
    expect(verified.reportText).not.toContain("UNVERIFIED");
  });

  test("commitsInWindow pages through every window commit and honours sinceCommit", () => {
    const repo = createFixtureRepo();
    const shas: string[] = [];
    for (let i = 1; i <= 5; i++) {
      writeFiles(repo, { [`src/alpha/a${i}.ts`]: `export const a = ${i};\n` });
      gitRun(repo, ["add", "-A"]);
      gitRun(repo, ["commit", "-qm", `feat(alpha): commit ${i}`]);
      shas.push(gitRun(repo, ["rev-parse", "HEAD"]));
    }
    const [, , third, fourth, fifth] = shas;
    if (!third || !fourth || !fifth) throw new Error("fixture commits missing");
    // A page size of 2 must not drop the other commits inside the window.
    const paged = commitsInWindow(repo, "HEAD", {
      pageSize: 2,
      nowMs: Date.now() + 60_000,
    });
    expect(paged.map((c) => c.sha)).toEqual([...shas].reverse());

    // sinceCommit takes only the commits after it, even when the time window
    // is empty (far-future nowMs).
    const since = commitsInWindow(repo, "HEAD", {
      sinceCommit: third,
      nowMs: Date.now() + 30 * 86_400_000,
    });
    expect(since.map((c) => c.sha)).toEqual([fifth, fourth]);

    // A sinceCommit identical to head yields no commits.
    expect(
      commitsInWindow(repo, "HEAD", {
        sinceCommit: fifth,
        nowMs: Date.now(),
      }),
    ).toEqual([]);

    // A checkpoint given as a ref resolves before the ancestry test and the
    // walk, rather than being compared verbatim against full SHAs.
    const byRef = windowCommits(repo, "HEAD", {
      sinceCommit: "HEAD~2",
      nowMs: Date.now() + 30 * 86_400_000,
    });
    expect(byRef.commits.map((c) => c.sha)).toEqual([fifth, fourth]);
    expect(byRef.gaps).toEqual([]);

    // An unresolvable or unrelated checkpoint is reported as a gap, not clean.
    const missing = windowCommits(repo, "HEAD", {
      sinceCommit: "no-such-ref",
      nowMs: Date.now() + 30 * 86_400_000,
    });
    expect(missing.gaps[0]).toContain("does not resolve");
    gitRun(repo, ["checkout", "-q", "-b", "other", "HEAD~5"]);
    writeFiles(repo, { "other.txt": "other\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-qm", "feat(alpha): other branch"]);
    const unrelated = gitRun(repo, ["rev-parse", "HEAD"]);
    gitRun(repo, ["checkout", "-q", "main"]);
    const foreign = windowCommits(repo, "HEAD", {
      sinceCommit: unrelated,
      nowMs: Date.now() + 30 * 86_400_000,
    });
    expect(foreign.gaps[0]).toContain("not an ancestor");
  });

  test("previousNightlyHead returns only a checkpoint whose audit completed with complete evidence", () => {
    const calls: string[][] = [];
    const auditStep = (conclusion: string) => ({
      jobs: [
        {
          name: "report",
          status: "completed",
          conclusion,
          steps: [
            {
              name: "Audit narrowed selection and replay recent PRs weekly",
              conclusion,
            },
          ],
        },
      ],
      total_count: 1,
    });
    const api: GhTransport = (args) => {
      calls.push(args);
      const url = args[0] ?? "";
      if (url.includes("nightly.yml/runs"))
        return {
          ok: true,
          stdout: JSON.stringify({
            workflow_runs: [
              { id: 9, status: "completed", head_sha: "current" },
              { id: 8, status: "completed", head_sha: "cancelled-head" },
              { id: 7, status: "completed", head_sha: "older" },
              { id: 6, status: "completed", head_sha: "even-older" },
            ],
          }),
          stderr: "",
        };
      // Run 8's report job never ran its audit (cancelled); run 7's audit
      // failed as unverified; only run 6 recorded a completed audit.
      if (url.includes("/runs/8/"))
        return {
          ok: true,
          stdout: JSON.stringify({ jobs: [], total_count: 0 }),
          stderr: "",
        };
      if (url.includes("/runs/7/"))
        return {
          ok: true,
          stdout: JSON.stringify(auditStep("failure")),
          stderr: "",
        };
      return {
        ok: true,
        stdout: JSON.stringify(auditStep("success")),
        stderr: "",
      };
    };
    expect(previousNightlyHead("example/repo", "9", api)).toEqual({
      head: "even-older",
      complete: true,
    });
    expect(calls[0]?.[0]).toContain("nightly.yml/runs");
    expect(previousNightlyHead("example/repo", undefined, api)).toEqual({
      head: "current",
      complete: true,
    });
    expect(
      previousNightlyHead("example/repo", "9", () => ({
        ok: false,
        stdout: "",
        stderr: "unavailable",
      })),
    ).toEqual({
      complete: false,
      reason: "the previous nightly runs could not be read: unavailable",
    });
    // An audit outcome that cannot be read is not treated as verified.
    const failingJobs: GhTransport = (args) =>
      (args[0] ?? "").includes("nightly.yml/runs")
        ? {
            ok: true,
            stdout: JSON.stringify({
              workflow_runs: [
                { id: 8, status: "completed", head_sha: "older" },
              ],
            }),
            stderr: "",
          }
        : { ok: false, stdout: "", stderr: "boom" };
    expect(previousNightlyHead("example/repo", "9", failingJobs)).toEqual({
      complete: false,
      reason: "the audit outcome of nightly run 8 could not be read",
    });
  });

  test("failedProducersFromRun names every failed matrix leg", () => {
    const api: GhTransport = () => ({
      ok: true,
      stdout: JSON.stringify({
        total_count: 4,
        jobs: [
          {
            name: "gates (linux, checks)",
            status: "completed",
            conclusion: "success",
          },
          {
            name: "gates (linux, tests 1)",
            status: "completed",
            conclusion: "failure",
          },
          {
            name: "gates (linux, tests 2)",
            status: "completed",
            conclusion: "failure",
          },
          { name: "selection audit", status: "in_progress", conclusion: null },
        ],
      }),
      stderr: "",
    });
    expect(failedProducersFromRun("example/repo", "9", "1", api)).toEqual({
      names: ["gates (linux, tests 1)", "gates (linux, tests 2)"],
      complete: true,
    });
  });

  test("weekly replay reports commits whose full-run evidence is missing or expired", () => {
    const repo = createFixtureRepo();
    writeFiles(repo, { "src/alpha/a.ts": "export const alpha = 2;\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-qm", "feat(alpha): change alpha (#101)"]);
    const candidates = selectReplayCommits(repo, "HEAD", { limit: 1 });
    expect(candidates).toHaveLength(1);
    const replay = replayCommits(repo, candidates, (sha) =>
      sha === candidates[0]?.sha
        ? { status: "failed", noArtifacts: true }
        : { status: "missing" },
    );
    expect(replay.hasMiss).toBe(false);
    expect(replay.unverified).toHaveLength(1);
    expect(replay.unverified[0]?.reason).toContain("expired after 7 days");
    const report = buildAuditReport({
      mode: "nightly",
      sha: "abcdef1234567890",
      elapsedMs: 10,
      commits: [],
      comparison: {
        hasMiss: false,
        missedTests: [],
        missedPackages: [],
        coveredTests: [],
        coveredPackages: [],
      },
      unreadable: [],
      weeklyReplay: replay,
    });
    expect(report.text).toContain("Weekly replay could not be verified");
    expect(report.text).toContain("expired after 7 days");
    // An unverifiable replay keeps the whole audit from claiming clean.
    expect(report.unverified).toBe(true);
  });
});
