import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import {
  DURATION_BASELINE_ENV,
  DURATION_CHECK_ENV,
  evaluateFileDurations,
  readSlowTestsBaseline,
  shouldCheckDurations,
  withoutDurationEnv,
} from "./test-durations.ts";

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

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  return Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    env: { ...process.env, GITHUB_ACTIONS: undefined, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("readSlowTestsBaseline", () => {
  test("parses valid entries and rejects unknown fields, bad paths, bad issues and duplicates", () => {
    const ok = readSlowTestsBaseline(`version: 1
files:
  - path: plugin/dispatch/__tests__/pickup.test.ts
    issue: "#1234"
    reason: "Slow dispatch integration suite."
`);
    expect(ok.problems).toEqual([]);
    expect(ok.entries).toEqual([
      {
        path: "plugin/dispatch/__tests__/pickup.test.ts",
        issue: "#1234",
        reason: "Slow dispatch integration suite.",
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
    expect(bad.problems.length).toBeGreaterThanOrEqual(4);
    expect(bad.problems.map((p) => p.problem).join("\n")).toContain(
      "unknown field",
    );
    expect(bad.problems.map((p) => p.problem).join("\n")).toContain(
      "listed twice",
    );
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
    // Every test file's duration is reported in the group.
    expect(warned.stdout.toString()).toContain("suite/fast.test.ts");
    expect(warned.stdout.toString()).toContain("suite/warn-46s.test.ts");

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
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="a.test.ts"><testcase name="x" /></testsuite></testsuites>\n`,
    );
    expectSpawnExit(runCli([noTime]), 2, "missing time");

    const goodReport = join(dir, "good.xml");
    writeFileSync(goodReport, junitXml([{ file: "a.test.ts", time: 1 }]));
    const badBaseline = join(dir, "bad.yaml");
    writeFileSync(badBaseline, "version: 2\nfiles: []\n");
    expectSpawnExit(runCli([goodReport, badBaseline]), 1, "malformed baseline");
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
