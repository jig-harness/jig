import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import {
  CAP_ACTION_FIELD,
  checkTestDurations,
  DURATION_BASELINE_ENV,
  DURATION_CHECK_ENV,
  evaluateFileDurations,
  extractFileDurations,
  normalizeTestPath,
  readSlowTestsBaseline,
  shouldCheckDurations,
  withoutDurationEnv,
} from "./test-durations.ts";
import { parseJunitReport } from "../plugin/shared/junit-report.ts";

const SCRIPT = join(import.meta.dir, "test-durations.ts");
const roots: string[] = [];

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-test-durations-"));
  roots.push(dir);
  return dir;
}

function junitXml(suites: { file: string; time: number }[]): string {
  const body = suites
    .map(
      ({ file, time }) =>
        `  <testsuite name="${file}" file="${file}" tests="1" failures="0" skipped="0" time="${time}">\n` +
        `    <testcase name="runs" classname="" time="${time}" file="${file}" />\n` +
        "  </testsuite>",
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test">\n${body}\n</testsuites>\n`;
}

// The repository's own `.config/jig.yaml` sets the cap per branch, so a run
// from inside it names the action it tests; a run from a scratch directory
// reads that directory's `.config/jig.yaml` instead.
const CAP_ENV = "JIG__GATES__SINGLE_FILE_TEST_CAP";

function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
  cwd?: string,
) {
  return Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    ...(cwd === undefined ? {} : { cwd }),
    env: {
      ...process.env,
      GITHUB_ACTIONS: undefined,
      [CAP_ENV]: "fail",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("readSlowTestsBaseline", () => {
  test("parses valid entries and rejects unknown fields, bad paths, bad issues and duplicates", () => {
    const ok = readSlowTestsBaseline(`version: 1
files:
  - path: plugin/example/__tests__/pickup.test.ts
    issue: "#1234"
    reason: "Slow integration suite."
`);
    expect(ok.problems).toEqual([]);
    expect(ok.entries).toEqual([
      {
        path: "plugin/example/__tests__/pickup.test.ts",
        issue: "#1234",
        reason: "Slow integration suite.",
      },
    ]);

    const bad = readSlowTestsBaseline(`version: 1
files:
  - path: ../escape.test.ts
    issue: "1234"
    reason: ""
    extra: true
  - path: ok/a.test.ts
    issue: "#10"
    reason: "first"
  - path: ok/a.test.ts
    issue: "#11"
    reason: "duplicate"
`);
    expect(bad.problems).toEqual([
      { where: "files[0]", problem: 'unknown field "extra"' },
      {
        where: "files[0]",
        problem: "path must be a repo-relative path with forward slashes",
      },
      {
        where: "files[0]",
        problem: 'issue must be the owning issue as "#<number>"',
      },
      { where: "files[0]", problem: "reason must say why the file is slow" },
      { where: "files[2]", problem: '"ok/a.test.ts" is listed twice' },
    ]);
    expect(bad.entries).toEqual([
      { path: "ok/a.test.ts", issue: "#10", reason: "first" },
    ]);
  });
});

describe("shouldCheckDurations and withoutDurationEnv", () => {
  test("enables automatically on Linux non-nightly CI and honors explicit overrides", () => {
    expect(shouldCheckDurations({ CI: "true" }, "linux", false)).toBe(true);
    expect(shouldCheckDurations({ CI: "true" }, "linux", true)).toBe(false);
    expect(shouldCheckDurations({ CI: "true" }, "darwin", false)).toBe(false);
    expect(shouldCheckDurations({ CI: "true" }, "win32", false)).toBe(false);
    expect(shouldCheckDurations({}, "linux", false)).toBe(false);
    expect(
      shouldCheckDurations({ [DURATION_CHECK_ENV]: "1" }, "darwin", true),
    ).toBe(true);
    expect(
      shouldCheckDurations(
        { CI: "true", [DURATION_CHECK_ENV]: "0" },
        "linux",
        false,
      ),
    ).toBe(false);

    const scrubbed: Record<string, string | undefined> = withoutDurationEnv({
      PATH: "/usr/bin",
      [DURATION_CHECK_ENV]: "1",
      [DURATION_BASELINE_ENV]: "/tmp/b.yaml",
    });
    expect(scrubbed).toEqual({ PATH: "/usr/bin" });
  });
});

describe("duration check thresholds and baseline", () => {
  test("a report already parsed is checked without reading its path", () => {
    const dir = scratch();
    const baseline = join(dir, "baseline.yaml");
    writeFileSync(baseline, "version: 1\nfiles: []\n");
    const report = parseJunitReport(
      junitXml([{ file: "suite/too-slow-91s.test.ts", time: 91 }]),
    );
    expect(
      checkTestDurations({
        reportPath: join(dir, "never-written.xml"),
        report,
        baselinePath: baseline,
        cwd: dir,
        env: { GITHUB_ACTIONS: "false" },
        onCap: "fail",
      }),
    ).toBe(1);
  });

  test("warns on a seeded 46 s file, fails on a seeded 91 s file, and passes a baselined one", () => {
    const dir = scratch();
    const baseline = join(dir, "baseline.yaml");
    writeFileSync(
      baseline,
      `version: 1
files:
  - path: suite/baselined.test.ts
    issue: "#999"
    reason: "Pre-existing slow suite tracked for splitting."
`,
    );

    // 1. Seeded 46 s file: warns and exits 0.
    const warnReport = join(dir, "warn.xml");
    writeFileSync(
      warnReport,
      junitXml([
        { file: "suite/fast.test.ts", time: 2.5 },
        { file: "suite/warn-46s.test.ts", time: 46 },
      ]),
    );
    const warned = runCli([warnReport, baseline], { GITHUB_ACTIONS: "true" });
    expectSpawnExit(warned, 0, "46s warning");
    expect(warned.stderr.toString()).toContain("suite/warn-46s.test.ts");
    expect(warned.stderr.toString()).toContain("46.0s");
    expect(warned.stdout.toString()).toContain(
      "::warning file=suite/warn-46s.test.ts,title=slow test file::",
    );
    // Every test file's duration is reported in the group, slowest first.
    expect(warned.stdout.toString()).toMatch(
      /::group::test file durations \(2 files\)\n\s+46\.00s {2}suite\/warn-46s\.test\.ts\n\s+2\.50s {2}suite\/fast\.test\.ts\n::endgroup::/,
    );

    // 2. Seeded 91 s unbaselined file: fails with exit 1 and reports finding.
    const failReport = join(dir, "fail.xml");
    writeFileSync(
      failReport,
      junitXml([{ file: "suite/too-slow-91s.test.ts", time: 91 }]),
    );
    const failed = runCli([failReport, baseline], { GITHUB_ACTIONS: "true" });
    expectSpawnExit(failed, 1, "91s failure");
    expect(failed.stderr.toString()).toContain("suite/too-slow-91s.test.ts");
    expect(failed.stderr.toString()).toContain("91.0s");
    expect(failed.stdout.toString()).toContain(
      "::error file=suite/too-slow-91s.test.ts",
    );

    // 3. Seeded 91 s baselined file: passes with exit 0 and notes the issue.
    const baselinedReport = join(dir, "baselined.xml");
    writeFileSync(
      baselinedReport,
      junitXml([{ file: "suite/baselined.test.ts", time: 91 }]),
    );
    const passed = runCli([baselinedReport, baseline]);
    expectSpawnExit(passed, 0, "baselined 91s pass");
    expect(passed.stdout.toString()).toContain("baselined:");
    expect(passed.stdout.toString()).toContain("suite/baselined.test.ts");
    expect(passed.stdout.toString()).toContain("#999");
  });

  test("fails closed on missing or unreadable reports and malformed baselines", () => {
    const dir = scratch();
    expectSpawnExit(runCli([join(dir, "missing.xml")]), 2, "missing report");

    const noTime = join(dir, "no-time.xml");
    writeFileSync(
      noTime,
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="a.test.ts" file="a.test.ts"><testcase name="x" /></testsuite></testsuites>\n`,
    );
    expectSpawnExit(runCli([noTime]), 2, "missing suite time");

    const caseTimes = join(dir, "case-times.xml");
    writeFileSync(
      caseTimes,
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="a.test.ts" file="a.test.ts"><testcase name="x" time="91" /></testsuite></testsuites>\n`,
    );
    expectSpawnExit(
      runCli([caseTimes]),
      2,
      "case times do not replace file time",
    );

    const empty = join(dir, "empty.xml");
    writeFileSync(empty, `<?xml version="1.0"?><testsuites/>`);
    expectSpawnExit(runCli([empty]), 2, "empty report");

    const noFile = join(dir, "no-file.xml");
    writeFileSync(
      noFile,
      `<?xml version="1.0"?><testsuites><testsuite name="a.test.ts" time="1"><testsuite name="slow" file="slow.test.ts" time="91"/></testsuite></testsuites>`,
    );
    expectSpawnExit(runCli([noFile]), 2, "suite without a file attribute");

    const nested = join(dir, "nested.xml");
    writeFileSync(
      nested,
      `<?xml version="1.0"?><testsuites><testsuite name="a.test.ts" file="a.test.ts" time="1"><testsuite name="slow" file="slow.test.ts" time="91"/></testsuite></testsuites>`,
    );
    expectSpawnExit(runCli([nested]), 2, "nested suite naming another file");

    const duplicate = join(dir, "duplicate.xml");
    writeFileSync(
      duplicate,
      junitXml([
        { file: "suite/same.test.ts", time: 50 },
        { file: "suite/same.test.ts", time: 50 },
      ]),
    );
    expectSpawnExit(runCli([duplicate]), 2, "duplicate file suites");

    const goodReport = join(dir, "good.xml");
    writeFileSync(goodReport, junitXml([{ file: "a.test.ts", time: 1 }]));
    const badBaseline = join(dir, "bad.yaml");
    writeFileSync(badBaseline, "version: 2\nfiles: []\n");
    expectSpawnExit(runCli([goodReport, badBaseline]), 1, "malformed baseline");
  });

  test("normalizes report paths against the same root as the baseline", () => {
    const root = resolve(import.meta.dir, "..");
    expect(normalizeTestPath(`${root}/suite/a.test.ts`, root)).toBe(
      "suite/a.test.ts",
    );
    expect(normalizeTestPath("a.test.ts", join(root, "scripts"))).toBe(
      "scripts/a.test.ts",
    );
    const report = parseJunitReport(
      junitXml([{ file: `${root}/suite/a.test.ts`, time: 2 }]),
    );
    expect(extractFileDurations(report, root)).toEqual({
      files: [{ file: "suite/a.test.ts", seconds: 2, executed: 1 }],
    });
  });

  test("boundary values: 45.0s is ok, 90.0s warns only, >90.0s fails", () => {
    const res = evaluateFileDurations(
      [
        { file: "a.test.ts", seconds: 45, executed: 1 },
        { file: "b.test.ts", seconds: 90, executed: 1 },
        { file: "c.test.ts", seconds: 90.1, executed: 1 },
      ],
      [],
    );
    expect(res.warned.map((f) => f.file)).toEqual(["b.test.ts"]);
    expect(res.failed.map((f) => f.file)).toEqual(["c.test.ts"]);
    expect(res.status).toBe(1);
  });
});

describe("the single-file cap's action", () => {
  const over = [{ file: "suite/too-slow-91s.test.ts", time: 91 }];

  test("a configured warn reports a file over the cap and passes; fail and the default fail it", () => {
    const dir = scratch();
    const report = join(dir, "over.xml");
    writeFileSync(report, junitXml(over));
    // The test run points JIG_OVERLAY at a fixture; this one reads the file.
    const env = {
      [CAP_ENV]: undefined,
      JIG_OVERLAY: undefined,
      GITHUB_ACTIONS: "true",
    };

    // No `gates.single_file_test_cap` in the directory's config: the default.
    expectSpawnExit(runCli([report], env, dir), 1, "no configuration");

    mkdirSync(join(dir, ".config"));
    writeFileSync(
      join(dir, ".config/jig.yaml"),
      "gates:\n  single_file_test_cap: warn\n",
    );
    const warned = runCli([report], env, dir);
    expectSpawnExit(warned, 0, "configured warn");
    expect(warned.stderr.toString()).toContain("suite/too-slow-91s.test.ts");
    expect(warned.stderr.toString()).toContain("91.0s");
    expect(warned.stderr.toString()).toContain("warning");
    expect(warned.stdout.toString()).toContain(
      "::warning file=suite/too-slow-91s.test.ts,title=slow test file::",
    );
    expect(warned.stdout.toString()).not.toContain("::error");

    writeFileSync(
      join(dir, ".config/jig.yaml"),
      "gates:\n  single_file_test_cap: fail\n",
    );
    expectSpawnExit(runCli([report], env, dir), 1, "configured fail");
  });

  test("the environment layer overrides the repository's action", () => {
    const dir = scratch();
    const report = join(dir, "over.xml");
    writeFileSync(report, junitXml(over));
    mkdirSync(join(dir, ".config"));
    const configure = (action: string): void =>
      writeFileSync(
        join(dir, ".config/jig.yaml"),
        `gates:\n  single_file_test_cap: ${action}\n`,
      );
    const base = { JIG_OVERLAY: undefined, GITHUB_ACTIONS: "true" };

    configure("fail");
    const warned = runCli([report], { ...base, [CAP_ENV]: "warn" }, dir);
    expectSpawnExit(warned, 0, "environment warn over repository fail");
    expect(warned.stdout.toString()).toContain(
      "::warning file=suite/too-slow-91s.test.ts,title=slow test file::",
    );
    expect(warned.stdout.toString()).not.toContain("::error");

    configure("warn");
    const failed = runCli([report], { ...base, [CAP_ENV]: "fail" }, dir);
    expectSpawnExit(failed, 1, "environment fail over repository warn");
    expect(failed.stdout.toString()).toContain("::error");
  });

  test("an unrecognized value cannot be checked", () => {
    const dir = scratch();
    const report = join(dir, "over.xml");
    writeFileSync(report, junitXml(over));
    const result = runCli([report], { [CAP_ENV]: "ignore" }, dir);
    expectSpawnExit(result, 2, "bad value");
    expect(result.stderr.toString()).toContain(CAP_ACTION_FIELD);
  });

  test("a gates section that is not a mapping cannot be checked; a null one takes the default", () => {
    const dir = scratch();
    const report = join(dir, "fast.xml");
    writeFileSync(report, junitXml([{ file: "suite/fast.test.ts", time: 1 }]));
    mkdirSync(join(dir, ".config"));
    const env = {
      [CAP_ENV]: undefined,
      JIG_OVERLAY: undefined,
      GITHUB_ACTIONS: "true",
    };

    writeFileSync(join(dir, ".config/jig.yaml"), "gates: [warn]\n");
    const listed = runCli([report], env, dir);
    expectSpawnExit(listed, 2, "gates as a list");
    expect(listed.stderr.toString()).toContain(CAP_ACTION_FIELD);

    writeFileSync(join(dir, ".config/jig.yaml"), "gates: warn\n");
    expectSpawnExit(runCli([report], env, dir), 2, "gates as a scalar");

    // An over-cap report makes the default action observable: a null section
    // that resolved to warn would exit 0 here instead of failing the run.
    const overReport = join(dir, "over.xml");
    writeFileSync(overReport, junitXml(over));
    writeFileSync(join(dir, ".config/jig.yaml"), "gates:\n");
    expectSpawnExit(runCli([report], env, dir), 0, "gates left null");
    const nullOver = runCli([overReport], env, dir);
    expectSpawnExit(nullOver, 1, "gates left null, over-cap file");
    expect(nullOver.stdout.toString()).toContain("::error");
  });

  test("evaluation keeps an over-cap file out of the failures only when the cap warns", () => {
    const files = [{ file: "c.test.ts", seconds: 90.1, executed: 1 }];
    const warned = evaluateFileDurations(files, [], { onCap: "warn" });
    expect(warned.failed).toEqual([]);
    expect(warned.overCap.map((f) => f.file)).toEqual(["c.test.ts"]);
    expect(warned.status).toBe(0);
    const failed = evaluateFileDurations(files, [], { onCap: "fail" });
    expect(failed.failed.map((f) => f.file)).toEqual(["c.test.ts"]);
    expect(failed.overCap).toEqual([]);
    expect(failed.status).toBe(1);
  });
});
