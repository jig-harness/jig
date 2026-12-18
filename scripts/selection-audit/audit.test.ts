import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import {
  FAILED_JOBS_ENV,
  isWeeklyReplayDay,
  previousNightlyHead,
  runSelectionAudit,
} from "./audit.ts";
import {
  commitsInWindow,
  compareSelection,
  type ComputedSelection,
  isPackageTaskCovered,
  isTestCovered,
  selectionForCommit,
} from "./compare.ts";
import {
  extractPackageFailures,
  readAuditFailures,
  recordPackageFailures,
} from "./records.ts";
import { replayCommits, selectReplayCommits } from "./replay.ts";
import { buildAuditReport } from "./report.ts";
import {
  githubSelectionTracking,
  reconcileSelectionMissIssue,
  SELECTION_AUDIT_LABELS,
  SELECTION_AUDIT_MARKER,
  SELECTION_AUDIT_TITLE,
  type SelectionIssueContent,
  type SelectionTrackingPort,
} from "./tracking.ts";

const temporary: string[] = [];
function tempDir(prefix = "jig-selection-audit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

function gitRun(cwd: string, args: string[]): string {
  const res = spawnSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, env: withoutLeakyGitEnv(process.env) },
  );
  expectSpawnExit({ ...res, exitCode: res.status }, 0);
  return res.stdout.toString().trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
}

/**
 * Create a self-contained git repository fixture with a change-area catalog
 * (two narrowed areas, one separateSuite area, one docs area) and two
 * workspace packages so the real `planChange` and `selectEvidence` code run
 * end to end.
 */
function createFixtureRepo(): string {
  const repo = tempDir("jig-selection-repo-");
  gitRun(repo, ["init", "-q", "-b", "main"]);
  writeFiles(repo, {
    "bunfig.toml": "[test]\npreload = []\n",
    ".config/change-areas.yaml": [
      "vocabularies:",
      "  category: [library, tooling, docs]",
      "  deployTier: [none]",
      "profiles:",
      "  docs:",
      '    localChecks: ["bun run gates --fast"]',
      '    verificationChecks: ["bun run gates --fast"]',
      "  area:",
      '    localChecks: ["bun run gates --fast"]',
      '    verificationChecks: ["bun run gates --fast"]',
      "  deep:",
      '    localChecks: ["bun run gates"]',
      '    verificationChecks: ["bun run gates"]',
      "areas:",
      "  alpha:",
      '    title: "alpha"',
      "    category: library",
      '    paths: ["src/alpha/**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./src/alpha/"',
      "  beta:",
      '    title: "beta"',
      "    category: library",
      '    paths: ["src/beta/**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./src/beta/"',
      "  separate:",
      '    title: "separate suite"',
      "    category: tooling",
      '    paths: ["src/separate/**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./src/separate/"',
      "      separateSuite: true",
      "  pkg-a:",
      '    title: "pkg-a"',
      "    category: library",
      '    paths: ["packages/pkg-a/**"]',
      '    workspace: ["packages/pkg-a"]',
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./packages/pkg-a/"',
      "  pkg-b:",
      '    title: "pkg-b"',
      "    category: library",
      '    paths: ["packages/pkg-b/**"]',
      '    workspace: ["packages/pkg-b"]',
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: area",
      '      ownTests: "bun run test ./packages/pkg-b/"',
      "  docs:",
      '    title: "docs"',
      "    category: docs",
      '    paths: ["**"]',
      "    workspace: []",
      "    impliedBy: []",
      "    deployTier: none",
      "    validation:",
      "      profile: docs",
      "",
    ].join("\n"),
    "packages/boundaries.json": JSON.stringify(
      {
        schema: 1,
        lines: {
          internal: {
            tagPrefix: null,
            packages: ["@fixture/pkg-a", "@fixture/pkg-b"],
          },
        },
        obligations: [],
        retirements: [],
        taskRetirements: [],
      },
      null,
      2,
    ),
    "packages/pkg-a/package.json": JSON.stringify({
      name: "@fixture/pkg-a",
      version: "0.1.0",
      scripts: { typecheck: "true", test: "true" },
    }),
    "packages/pkg-a/src/a.ts": "export const a = 1;\n",
    "packages/pkg-a/src/a.test.ts":
      'import { expect, test } from "bun:test";\ntest("a", () => expect(1).toBe(1));\n',
    "packages/pkg-b/package.json": JSON.stringify({
      name: "@fixture/pkg-b",
      version: "0.1.0",
      scripts: { typecheck: "true", test: "true" },
    }),
    "packages/pkg-b/src/b.ts": "export const b = 1;\n",
    "packages/pkg-b/src/b.test.ts":
      'import { expect, test } from "bun:test";\ntest("b", () => expect(1).toBe(1));\n',
    "src/alpha/a.ts": "export const alpha = 1;\n",
    "src/alpha/a.test.ts":
      'import { expect, test } from "bun:test";\nimport { alpha } from "./a.ts";\ntest("alpha", () => expect(alpha).toBe(1));\n',
    "src/beta/b.ts": "export const beta = 1;\n",
    "src/beta/b.test.ts":
      'import { expect, test } from "bun:test";\nimport { beta } from "./b.ts";\ntest("beta", () => expect(beta).toBe(1));\n',
    "src/separate/s.ts": "export const sep = 1;\n",
    "src/separate/s.test.ts":
      'import { expect, test } from "bun:test";\nimport { sep } from "./s.ts";\ntest("sep", () => expect(sep).toBe(1));\n',
  });
  gitRun(repo, ["add", "-A"]);
  gitRun(repo, ["commit", "-qm", "chore: initial fixture"]);
  return repo;
}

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

    // The same failed job with a recorded failure inside selection is verified.
    const inside = tempDir("jig-verified-");
    writeFileSync(
      join(inside, "test-failures-1.json"),
      JSON.stringify({
        kind: "test-failures",
        job: "gate-set",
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
  });

  test("previousNightlyHead returns the last completed nightly run head", () => {
    const calls: string[][] = [];
    const api: GhTransport = (args) => {
      calls.push(args);
      return {
        ok: true,
        stdout: JSON.stringify({
          workflow_runs: [
            { id: 9, status: "completed", head_sha: "current" },
            { id: 8, status: "completed", head_sha: "older" },
            { id: 7, status: "completed", head_sha: "even-older" },
          ],
        }),
        stderr: "",
      };
    };
    expect(previousNightlyHead("example/repo", "9", api)).toBe("older");
    expect(calls[0]?.[0]).toContain("nightly.yml/runs");
    expect(previousNightlyHead("example/repo", undefined, api)).toBe("current");
    expect(
      previousNightlyHead("example/repo", "9", () => ({
        ok: false,
        stdout: "",
        stderr: "unavailable",
      })),
    ).toBeUndefined();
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
  });
});
