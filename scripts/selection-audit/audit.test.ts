import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import { CATALOG } from "../change-areas.ts";
import { runSelectionAudit } from "./audit.ts";
import {
  compareSelection,
  type ComputedSelection,
  isPackageTaskCovered,
  isTestCovered,
  REPO_ROOT,
  selectionForCommit,
} from "./compare.ts";
import { readAuditFailures } from "./records.ts";
import { replayCommits, selectReplayCommits } from "./replay.ts";
import {
  SELECTION_AUDIT_LABELS,
  SELECTION_AUDIT_MARKER,
  SELECTION_AUDIT_TITLE,
  type SelectionIssueContent,
  type SelectionTrackingPort,
} from "./tracking.ts";
import {
  cleanupTemporary,
  createFixtureRepo,
  gitRun,
  tempDir,
  writeFiles,
} from "./audit-fixtures.ts";

afterAll(cleanupTemporary);

describe("pure coverage and comparison", () => {
  const narrowed: ComputedSelection = {
    changedFiles: ["src/alpha/a.ts"],
    areas: ["alpha"],
    wholeTestSuite: false,
    testDirs: ["src/alpha/"],
    testFiles: ["src/other/reached.test.ts"],
    separateSuiteDirs: ["src/separate/"],
    selectedSeparateSuiteDirs: [],
    allPackages: false,
    packages: ["@fixture/pkg-a"],
    packageTasks: ["@fixture/pkg-a#typecheck", "@fixture/pkg-a#test"],
  };

  test("identifies tests inside and outside narrowed selection, including separate suites", () => {
    expect(isTestCovered("src/alpha/a.test.ts", narrowed)).toBe(true);
    expect(isTestCovered("./src/alpha/a.test.ts", narrowed)).toBe(true);
    expect(isTestCovered("src/other/reached.test.ts", narrowed)).toBe(true);
    expect(isTestCovered("src/beta/b.test.ts", narrowed)).toBe(false);
    expect(isTestCovered("src/separate/s.test.ts", narrowed)).toBe(false);

    // Separate suite directory is covered only when selectedSeparateSuiteDirs includes it,
    // even if a parent directory appeared in testDirs.
    const parentDirWithUnselectedSeparate: ComputedSelection = {
      ...narrowed,
      testDirs: ["src/"],
      selectedSeparateSuiteDirs: [],
    };
    expect(
      isTestCovered("src/separate/s.test.ts", parentDirWithUnselectedSeparate),
    ).toBe(false);
    expect(
      isTestCovered("src/separate/s.test.ts", {
        ...narrowed,
        selectedSeparateSuiteDirs: ["src/separate/"],
      }),
    ).toBe(true);
  });

  test.each([
    [
      "formal proofs (linux, faults)",
      "tools/formal/hub-models/run.test.ts",
      [{ areas: ["formal-proofs"] }, { changedFiles: [CATALOG] }],
    ],
    [
      "packages (linux, hub-postgres)",
      "tools/packages/hub-postgres-store.test.ts",
      [{ areas: ["packages"] }],
    ],
  ])("a failure of %s is covered only where that job ran", (job, file, ran) => {
    const failures = { tests: [{ file, name: "f", job }], packages: [] };
    // The gate set lists the file and skips its real runs, narrowed or whole.
    for (const gateSet of [
      { testDirs: ["tools/"] },
      { wholeTestSuite: true },
    ]) {
      const without: ComputedSelection = { ...narrowed, ...gateSet };
      expect(compareSelection([without], failures).missedTests).toHaveLength(1);
      for (const selected of ran)
        expect(
          compareSelection([without, { ...narrowed, ...selected }], failures)
            .missedTests,
        ).toEqual([]);
      // The same file failing in the gate set itself is that plan's to cover.
      expect(isTestCovered(file, without, "gates (linux, tests 1/8)")).toBe(
        true,
      );
    }
  });

  test("the jobs that run what the gate set skips have the names and conditions the audit judges them by", () => {
    const { jobs } = loadYaml(
      readFileSync(join(REPO_ROOT, ".github/workflows/gates.yml"), "utf8"),
    ) as { jobs: Record<string, { name: string; if: string }> };
    expect(jobs["formal-proofs"]?.name).toStartWith("formal proofs (");
    expect(jobs["formal-proofs"]?.if).toContain(
      "needs.areas.outputs.formal_selected == 'true'",
    );
    expect(jobs.packages?.name).toStartWith("packages (");
    expect(jobs.packages?.if).toContain(
      `contains(needs.areas.outputs.areas, '"packages"')`,
    );
  });

  test("a failure that the gate set saw too is judged by its plan, in whichever order they are read", () => {
    const test = { file: "tools/packages/a.test.ts", name: "a" };
    for (const jobs of [
      ["gates (linux, tests 1/8)", "packages (linux, program)"],
      ["packages (linux, program)", "gates (linux, tests 1/8)"],
    ]) {
      const dir = tempDir("jig-both-");
      for (const [index, job] of jobs.entries())
        writeFileSync(
          join(dir, `test-failures-${index}.json`),
          JSON.stringify({ kind: "test-failures", job, tests: [test] }),
        );
      expect(readAuditFailures({ auditDir: dir }).tests).toEqual([
        { ...test, job: "gates (linux, tests 1/8)" },
      ]);
    }
  });

  test("identifies package tasks inside and outside selection", () => {
    expect(
      isPackageTaskCovered(
        { package: "@fixture/pkg-a", task: "typecheck" },
        narrowed,
      ),
    ).toBe(true);
    expect(
      isPackageTaskCovered(
        { package: "@fixture/pkg-b", task: "typecheck" },
        narrowed,
      ),
    ).toBe(false);
    expect(
      isPackageTaskCovered(
        { package: "@fixture/pkg-b", task: "typecheck" },
        { ...narrowed, allPackages: true },
      ),
    ).toBe(true);
  });

  test("compares failures across a union of selections", () => {
    const second: ComputedSelection = {
      ...narrowed,
      testDirs: ["src/beta/"],
      testFiles: [],
    };
    const cmp = compareSelection([narrowed, second], {
      tests: [
        { file: "src/alpha/a.test.ts", name: "a" },
        { file: "src/beta/b.test.ts", name: "b" },
        { file: "src/separate/s.test.ts", name: "s" },
      ],
      packages: [
        {
          package: "@fixture/pkg-a",
          task: "typecheck",
          rule: "evidence-failed",
          problem: "failed",
        },
        {
          package: "@fixture/pkg-b",
          task: "typecheck",
          rule: "evidence-failed",
          problem: "failed",
        },
      ],
    });
    expect(cmp.hasMiss).toBe(true);
    expect(cmp.coveredTests.map((t) => t.file)).toEqual([
      "src/alpha/a.test.ts",
      "src/beta/b.test.ts",
    ]);
    expect(cmp.missedTests.map((t) => t.file)).toEqual([
      "src/separate/s.test.ts",
    ]);
    expect(cmp.coveredPackages.map((p) => p.package)).toEqual([
      "@fixture/pkg-a",
    ]);
    expect(cmp.missedPackages.map((p) => p.package)).toEqual([
      "@fixture/pkg-b",
    ]);
  });
});

describe("fixture repository selection audit (AC #1 & #3)", () => {
  test("reports a miss when a failing test or package task lies outside selection, and none when inside", async () => {
    const repo = createFixtureRepo();
    writeFiles(repo, {
      "src/alpha/a.ts": "export const alpha = 2;\n",
      "packages/pkg-a/src/a.ts": "export const a = 2;\n",
    });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, [
      "commit",
      "-qm",
      "feat(alpha): change alpha and pkg-a (#101)",
    ]);

    const sel = selectionForCommit(repo, "HEAD", "HEAD^1", {
      useWorktree: true,
    });
    expect(sel.wholeTestSuite).toBe(false);
    expect(sel.testDirs).toContain("src/alpha/");
    expect(sel.testDirs).not.toContain("src/beta/");
    expect(sel.selectedSeparateSuiteDirs).toEqual([]);
    expect(sel.allPackages).toBe(false);
    expect(sel.packages).toEqual(["@fixture/pkg-a"]);

    // Case 1: failures all lie inside selection -> no miss.
    const insideDir = tempDir("jig-inside-");
    writeFileSync(
      join(insideDir, "test-failures-1.json"),
      JSON.stringify({
        kind: "test-failures",
        job: "gate-set",
        tests: [{ file: "src/alpha/a.test.ts", name: "alpha" }],
      }),
    );
    writeFileSync(
      join(insideDir, "package-failures-1.json"),
      JSON.stringify({
        kind: "package-failures",
        packages: [
          {
            package: "@fixture/pkg-a",
            task: "typecheck",
            rule: "evidence-failed",
            problem: "@fixture/pkg-a#typecheck reported failed",
          },
        ],
      }),
    );
    const insideRes = await runSelectionAudit({
      root: repo,
      mode: "main",
      resultsDir: insideDir,
      noIssue: true,
    });
    expect(insideRes.hasMiss).toBe(false);
    expect(insideRes.status).toBe(0);
    expect(insideRes.reportText).toContain("no selection miss");
    expect(insideRes.reportText).toContain(
      "1 test(s) and 1 package task(s) inside selection; 0 test(s) and 0 package task(s) outside selection",
    );

    // Case 2: failing test and package task lie outside selection -> miss!
    const outsideDir = tempDir("jig-outside-");
    writeFileSync(
      join(outsideDir, "test-failures-1.json"),
      JSON.stringify({
        kind: "test-failures",
        job: "gate-set",
        tests: [
          { file: "src/beta/b.test.ts", name: "beta" },
          { file: "src/separate/s.test.ts", name: "sep" },
        ],
      }),
    );
    writeFileSync(
      join(outsideDir, "package-failures-1.json"),
      JSON.stringify({
        kind: "package-failures",
        packages: [
          {
            package: "@fixture/pkg-b",
            task: "typecheck",
            rule: "evidence-failed",
            problem: "@fixture/pkg-b#typecheck reported failed",
          },
        ],
      }),
    );

    const created: SelectionIssueContent[] = [];
    const comments: Array<{ id: string; body: string }> = [];
    const openIssues: Array<{ id: string; title: string; body: string }> = [];
    const port: SelectionTrackingPort = {
      async listOpen() {
        return [...openIssues];
      },
      async create(content) {
        created.push(content);
        const issue = {
          id: String(100 + created.length),
          title: content.title,
          body: content.body,
        };
        openIssues.push(issue);
        return issue;
      },
      async comment(id, body) {
        comments.push({ id, body });
      },
    };

    // First miss opens the tracking issue.
    const miss1 = await runSelectionAudit({
      root: repo,
      mode: "main",
      resultsDir: outsideDir,
      trackingPort: port,
    });
    expect(miss1.hasMiss).toBe(true);
    expect(miss1.status).toBe(0);
    expect(miss1.trackingAction).toBe("created");
    expect(miss1.trackingIssueId).toBe("101");
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toBe(SELECTION_AUDIT_TITLE);
    expect(created[0]?.labels).toEqual(SELECTION_AUDIT_LABELS);
    expect(created[0]?.type).toBe("Bug");
    expect(created[0]?.priority).toBe("High");
    expect(created[0]?.body).toContain(SELECTION_AUDIT_MARKER);
    expect(created[0]?.body).toContain("**Priority:** High");
    expect(created[0]?.body).toContain("src/beta/b.test.ts");
    expect(created[0]?.body).toContain("src/separate/s.test.ts");
    expect(created[0]?.body).toContain("@fixture/pkg-b#typecheck");

    // Second miss updates the same open tracking issue via comment.
    const miss2 = await runSelectionAudit({
      root: repo,
      mode: "main",
      resultsDir: outsideDir,
      trackingPort: port,
    });
    expect(miss2.hasMiss).toBe(true);
    expect(miss2.trackingAction).toBe("commented");
    expect(miss2.trackingIssueId).toBe("101");
    expect(created).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.id).toBe("101");
    expect(comments[0]?.body).toContain("src/beta/b.test.ts");

    // Subsequent clean run does not close or touch the open tracking issue.
    const clean = await runSelectionAudit({
      root: repo,
      mode: "main",
      resultsDir: insideDir,
      trackingPort: port,
    });
    expect(clean.hasMiss).toBe(false);
    expect(clean.trackingAction).toBeUndefined();
    expect(created).toHaveLength(1);
    expect(comments).toHaveLength(1);
  });

  test("nightly mode ignores baseline knownFailures, audits newFailures, and runs weekly replay", async () => {
    const repo = createFixtureRepo();
    writeFiles(repo, { "src/alpha/a.ts": "export const alpha = 2;\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-qm", "feat(alpha): step 1 (#201)"]);
    const commit1 = gitRun(repo, ["rev-parse", "HEAD"]);

    writeFiles(repo, { "README.md": "# release notes\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-qm", "chore(release): 0.99.0"]);

    writeFiles(repo, { "src/beta/b.ts": "export const beta = 2;\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-qm", "feat(beta): step 2 (#202)"]);
    const commit2 = gitRun(repo, ["rev-parse", "HEAD"]);

    // selectReplayCommits skips chore(release) commits.
    const candidates = selectReplayCommits(repo, "HEAD", { limit: 2 });
    expect(candidates.map((c) => c.sha)).toEqual([commit2, commit1]);

    // Nightly results with a known baseline failure in src/separate/ and no new failure -> no miss!
    const nightlyDir = tempDir("jig-nightly-");
    writeFileSync(
      join(nightlyDir, "result-win.json"),
      JSON.stringify({
        job: "gates (windows, tests, 1/7)",
        platform: "windows",
        status: 0,
        verdict: "known",
        newFailures: [],
        knownFailures: [{ file: "src/separate/s.test.ts", name: "sep" }],
        stale: [],
      }),
    );

    const noMissNightly = await runSelectionAudit({
      root: repo,
      mode: "nightly",
      nightlyResultsDir: nightlyDir,
      weeklyReplay: true,
      replayCount: 2,
      fullRunFetcher: () => ({
        status: "passed",
        runUrl: "https://example.test/run/1",
      }),
      noIssue: true,
    });
    expect(noMissNightly.hasMiss).toBe(false);
    expect(noMissNightly.reportText).toContain(
      "Weekly replay (2 recent merged pull request(s))",
    );

    // Weekly replay detects a failure in commit1's full run outside commit1's selection!
    const replayMiss = replayCommits(repo, candidates, (sha) => {
      if (sha === commit1) {
        return {
          status: "failed",
          runUrl: "https://example.test/run/2",
          failures: {
            tests: [{ file: "src/beta/b.test.ts", name: "beta" }],
            packages: [],
            unreadable: [],
            producers: ["gate-set"],
            recordedGaps: [],
          },
        };
      }
      return { status: "passed", runUrl: "https://example.test/run/3" };
    });
    expect(replayMiss.hasMiss).toBe(true);
    expect(replayMiss.missedTests).toHaveLength(1);
    expect(replayMiss.missedTests[0]?.commit).toBe(commit1);
    expect(replayMiss.missedTests[0]?.file).toBe("src/beta/b.test.ts");
  });
});
