import { describe, expect, test } from "bun:test";
import { parseJunitReport } from "../../plugin/shared/junit-report.ts";
import type { BaselineEntry } from "./baseline.ts";
import {
  classify,
  outcomes,
  readSummary,
  type ClassifyInput,
  type NightlyResult,
} from "./classify.ts";

/** A report as bun 1.4 writes it: a suite per file, nested suites per block, classname innermost first. */
const REPORT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="6" failures="3" skipped="1">
  <testsuite name="lib\\a.test.ts" file="lib\\a.test.ts" tests="5" failures="3">
    <testsuite name="outer" file="lib\\a.test.ts" line="2">
      <testsuite name="inner" file="lib\\a.test.ts" line="3">
        <testcase name="recorded &amp; failing" classname="inner &gt; outer" file="lib\\a.test.ts">
          <failure type="AssertionError" message="no">no</failure>
        </testcase>
        <testcase name="recorded, now passing" classname="inner &gt; outer" file="lib\\a.test.ts" />
      </testsuite>
      <testcase name="(unnamed)" classname="outer" file="lib\\a.test.ts">
        <failure type="Error" message="EBUSY: resource busy or locked, rm &apos;C:\\tmp\\x&apos;">EBUSY</failure>
      </testcase>
    </testsuite>
    <testcase name="unrecorded" classname="" file="lib\\a.test.ts">
      <failure type="Error" message="new">new</failure>
    </testcase>
    <testcase name="skipped" classname="" file="lib\\a.test.ts"><skipped /></testcase>
  </testsuite>
  <testsuite name="lib/b.test.ts" file="lib/b.test.ts" tests="1">
    <testcase name="passes" classname="" file="lib/b.test.ts" />
  </testsuite>
</testsuites>
`;

const entry = (
  file: string,
  name: string,
  platform: BaselineEntry["platform"] = "windows",
): BaselineEntry => ({
  platform,
  file,
  name,
  reason: "a reason",
  issue: "#9",
});

/** A recorded hook failure, with the text its message holds. */
const hook = (
  file: string,
  name: string,
  failure = "EBUSY: resource busy",
): BaselineEntry => ({ ...entry(file, name), failure });

const RECORDED = [
  entry("lib/a.test.ts", "outer > inner > recorded & failing"),
  entry("lib/a.test.ts", "outer > inner > recorded, now passing"),
  hook("lib/a.test.ts", "outer > (unnamed)"),
];

function input(overrides: Partial<ClassifyInput>): ClassifyInput {
  return {
    job: "gates (windows, 1/7)",
    platform: "windows",
    status: 1,
    report: parseJunitReport(REPORT),
    summary: { fail: 3, error: 0 },
    entries: [...RECORDED, entry("lib/a.test.ts", "unrecorded")],
    ...overrides,
  };
}

describe("a nightly invocation's failures against the baseline", () => {
  test("names every case as bun's console does: the file with forward slashes, then its blocks outermost first", () => {
    expect(outcomes(parseJunitReport(REPORT))).toEqual([
      {
        file: "lib/a.test.ts",
        name: "outer > inner > recorded & failing",
        blocks: ["outer", "inner"],
        result: "failed",
        message: "no",
      },
      {
        file: "lib/a.test.ts",
        name: "outer > inner > recorded, now passing",
        blocks: ["outer", "inner"],
        result: "passed",
        message: "",
      },
      {
        file: "lib/a.test.ts",
        name: "outer > (unnamed)",
        blocks: ["outer"],
        result: "failed",
        message: "EBUSY: resource busy or locked, rm 'C:\\tmp\\x'",
      },
      {
        file: "lib/a.test.ts",
        name: "unrecorded",
        blocks: [],
        result: "failed",
        message: "new",
      },
      {
        file: "lib/a.test.ts",
        name: "skipped",
        blocks: [],
        result: "skipped",
        message: "",
      },
      {
        file: "lib/b.test.ts",
        name: "passes",
        blocks: [],
        result: "passed",
        message: "",
      },
    ]);
  });

  test("reads the counts of bun's closing summary, and nothing without one", () => {
    const output =
      "(fail) x\n 1 fail\n\n 4 pass\n 1 skip\n 2 fail\n 1 error\n 5 expect() calls\nRan 8 tests across 2 files. [3.00ms]\n";
    expect(readSummary(output)).toEqual({ fail: 2, error: 1 });
    expect(
      readSummary(
        "\u001b[32m 3 pass\u001b[0m\r\nRan 3 tests across 1 file. [1ms]\r\n",
      ),
    ).toEqual({ fail: 0, error: 0 });
    expect(readSummary(" 2 fail\n")).toBeUndefined();
  });

  test("a run that failed only on recorded tests passes, and lists them", () => {
    const result = classify(input({}));
    expect(result).toMatchObject({
      status: 0,
      verdict: "known",
      newFailures: [],
    });
    expect(result.knownFailures.map((t) => t.name)).toEqual([
      "outer > inner > recorded & failing",
      "outer > (unnamed)",
      "unrecorded",
    ]);
  });

  test("a failure the baseline does not record keeps the run's status and is named", () => {
    const result = classify(input({ entries: RECORDED }));
    expect(result).toMatchObject({
      status: 1,
      verdict: "new",
      newFailures: [{ file: "lib/a.test.ts", name: "unrecorded" }],
    });
  });

  test("a recorded hook failure excuses only a hook failure whose message holds its text", () => {
    const other = [
      ...RECORDED.slice(0, 2),
      hook("lib/a.test.ts", "outer > (unnamed)", "ENOENT: no such file"),
      entry("lib/a.test.ts", "unrecorded"),
    ];
    const result = classify(input({ entries: other }));
    expect(result).toMatchObject({
      status: 1,
      verdict: "new",
      newFailures: [{ file: "lib/a.test.ts", name: "outer > (unnamed)" }],
    });
    // A hook entry recorded without its text, as an unchecked caller might pass it, excuses nothing.
    const bare = [
      ...RECORDED.slice(0, 2),
      entry("lib/a.test.ts", "outer > (unnamed)"),
      entry("lib/a.test.ts", "unrecorded"),
    ];
    expect(classify(input({ entries: bare })).verdict).toBe("new");
    const empty = bare.map((e) => ({ ...e, failure: "" }));
    expect(classify(input({ entries: empty })).verdict).toBe("new");
  });

  test("only the unreported failure text is unconfirmed in a scope with several entries", () => {
    const file = "lib/a.test.ts";
    const name = "outer > (unnamed)";
    const old = hook(file, name, "ENOENT: no such file");
    const result = classify(input({ entries: [hook(file, name), old] }));
    expect(result.stale).toEqual([]);
    expect(result.unconfirmed).toEqual([
      { file, name, issue: "#9", failure: "ENOENT: no such file" },
    ]);
  });

  test("an entry for another platform excuses nothing", () => {
    const macos = [...RECORDED, entry("lib/a.test.ts", "unrecorded", "macos")];
    expect(classify(input({ entries: macos })).verdict).toBe("new");
  });

  test("a recorded test that passed is stale, and a recorded hook is stale once its file ran without one failing", () => {
    expect(classify(input({})).stale).toEqual([
      {
        file: "lib/a.test.ts",
        name: "outer > inner > recorded, now passing",
        issue: "#9",
      },
    ]);
    const hooks = [
      hook("lib/b.test.ts", "(unnamed)"),
      hook("lib/c.test.ts", "(unnamed)"),
    ];
    expect(classify(input({ status: 0, entries: hooks })).stale).toEqual([
      {
        file: "lib/b.test.ts",
        name: "(unnamed)",
        issue: "#9",
        failure: "EBUSY: resource busy",
      },
    ]);
  });

  test("an entry its file's results no longer name is stale, unless the report may lack it", () => {
    const gone = [entry("lib/b.test.ts", "renamed since")];
    const names = (result: NightlyResult) => result.stale.map((s) => s.name);
    expect(names(classify(input({ status: 0, entries: gone })))).toEqual([
      "renamed since",
    ]);
    expect(
      names(classify(input({ summary: { fail: 3, error: 1 }, entries: gone }))),
    ).toEqual([]);
    // bun leaves the tests under a failed hook out of its report.
    const hidden = [entry("lib/a.test.ts", "left out by a hook")];
    expect(names(classify(input({ status: 0, entries: hidden })))).toEqual([]);
  });

  test("an entry for a test this invocation did not run is never stale", () => {
    const elsewhere = [
      entry("lib/c.test.ts", "runs in another shard"),
      entry("lib/a.test.ts", "skipped"),
    ];
    expect(classify(input({ status: 0, entries: elsewhere })).stale).toEqual(
      [],
    );
  });

  test.each([
    [
      "no report",
      { report: { error: "the report is empty" } },
      /no readable test report/,
    ],
    [
      "a report with no failing test",
      {
        report: parseJunitReport(
          '<testsuites><testsuite name="a.test.ts"><testcase name="x"/></testsuite></testsuites>',
        ),
      },
      /records no failing test/,
    ],
    ["no closing summary", { summary: undefined }, /summary is missing/],
    [
      "an error outside any test",
      { summary: { fail: 3, error: 1 } },
      /outside any test/,
    ],
    [
      "more failures counted than reported",
      { summary: { fail: 4, error: 0 } },
      /counted 4 failure\(s\) but its report lists 3/,
    ],
  ])("a failed run with %s keeps its status", (_what, overrides, detail) => {
    const result = classify(input({ status: 1, ...overrides }));
    expect(result.status).toBe(1);
    expect(result.verdict).toBe("unexplained");
    expect(result.detail).toMatch(detail);
  });

  test("an abnormal exit is never excused, even beside a complete report", () => {
    const result = classify(input({ status: 137 }));
    expect(result).toMatchObject({ status: 137, verdict: "unexplained" });
    expect(result.detail).toMatch(/exited 137/);
  });

  test("a hook entry needs a named result in its scope and matches failures only in that scope", () => {
    const nested = hook("lib/a.test.ts", "never ran > (unnamed)");
    const sibling = hook("lib/a.test.ts", "outer > inner > (unnamed)");
    const enclosing = hook("lib/a.test.ts", "outer > (unnamed)");
    const stale = (entries: BaselineEntry[]) =>
      classify(input({ status: 0, entries })).stale.map((s) => s.name);
    // The file ran, but nothing ran under "never ran".
    expect(stale([nested, enclosing])).toEqual([]);
    // The same failure text was reported for a hook in the enclosing scope.
    expect(stale([sibling, enclosing])).toEqual([sibling.name]);
    // A failed hook no entry records leaves every hook entry in its file alone.
    expect(stale([sibling])).toEqual([]);
    expect(stale([hook("lib/b.test.ts", "(unnamed)")])).toEqual(["(unnamed)"]);
  });

  test("a hook entry is not stale beside a report that may be incomplete", () => {
    const old = hook("lib/a.test.ts", "outer > (unnamed)", "ENOENT: no such");
    const entries = [...RECORDED, old, entry("lib/a.test.ts", "unrecorded")];
    const quiet = hook("lib/b.test.ts", "(unnamed)");
    entries.push(quiet);
    const whole = classify(input({ entries }));
    expect(whole.stale.map((s) => s.name)).toEqual([
      "outer > inner > recorded, now passing",
      quiet.name,
    ]);
    expect(whole.unconfirmed?.map((s) => s.name)).toEqual([old.name]);
    for (const overrides of [
      { status: 137 },
      { summary: undefined },
      { summary: { fail: 4, error: 0 } },
      { summary: { fail: 3, error: 1 } },
    ]) {
      const partial = classify(input({ entries, ...overrides }));
      expect(partial.stale.map((s) => s.name)).toEqual([
        "outer > inner > recorded, now passing",
      ]);
      expect(partial.unconfirmed).toBeUndefined();
    }
  });

  /** A report of one file, \`lib/h.test.ts\`, holding \`body\`. */
  const report = (body: string) =>
    parseJunitReport(
      `<testsuites><testsuite name="lib/h.test.ts">${body}</testsuite></testsuites>`,
    );
  const failedHook = (message: string) =>
    `<testcase name="(unnamed)"><failure message="${message}">x</failure></testcase>`;
  const judged = (body: string, entries: BaselineEntry[]) =>
    classify(input({ status: 0, report: report(body), entries }));
  const staleIn = (body: string, entries: BaselineEntry[]) =>
    judged(body, entries).stale.map((s) => s.name);

  test("a failed hook does not show that a later hook in its scope ran, with or without a named result", () => {
    const first = hook(
      "lib/h.test.ts",
      "scope > (unnamed)",
      "first hook threw",
    );
    const later = hook(
      "lib/h.test.ts",
      "scope > (unnamed)",
      "later hook threw",
    );
    const hookOnly = `<testsuite name="scope">${failedHook("first hook threw")}</testsuite>`;
    expect(judged(hookOnly, [first, later])).toMatchObject({ stale: [] });
    expect(judged(hookOnly, [first, later]).unconfirmed).toBeUndefined();
    // Beside a named result in the same scope, the unreported text is to verify.
    const withTest = `<testsuite name="scope">${failedHook("first hook threw")}<testcase name="runs"/></testsuite>`;
    const beside = judged(withTest, [first, later]);
    expect(beside.stale).toEqual([]);
    expect(beside.unconfirmed?.map((e) => e.failure)).toEqual([
      "later hook threw",
    ]);
    // A skipped test is no evidence either.
    const skipped = `<testsuite name="scope">${failedHook("first hook threw")}<testcase name="runs"><skipped/></testcase></testsuite>`;
    expect(judged(skipped, [first, later])).toMatchObject({ stale: [] });
    expect(judged(skipped, [first, later]).unconfirmed).toBeUndefined();
  });

  test("a failed hook in a nested, enclosing or sibling scope leaves a hook entry stale", () => {
    const recovered = hook("lib/h.test.ts", "scope > (unnamed)", "old failure");
    const runs = '<testcase name="runs"/>';
    const threw = failedHook("other hook threw");
    for (const [scope, body] of [
      [
        "scope > inner > ",
        `<testsuite name="scope"><testsuite name="inner">${runs}${threw}</testsuite>${runs}</testsuite>`,
      ],
      ["", `<testsuite name="scope">${runs}</testsuite>${threw}`],
      [
        "beside > ",
        `<testsuite name="scope">${runs}</testsuite><testsuite name="beside">${runs}${threw}</testsuite>`,
      ],
    ] as const) {
      const other = hook(
        "lib/h.test.ts",
        `${scope}(unnamed)`,
        "other hook threw",
      );
      const result = judged(body, [recovered, other]);
      expect(result.stale.map((e) => e.failure)).toEqual(["old failure"]);
      expect(result.unconfirmed).toBeUndefined();
    }
  });

  test("a hook entry's scope is read from the report's suites, and an ambiguous one is left alone", () => {
    const entry = hook("lib/h.test.ts", "scope > (unnamed)", "the hook threw");
    // A top-level test whose title holds the delimiter is not in the block.
    expect(
      staleIn('<testcase name="scope &gt; misleading"/>', [entry]),
    ).toEqual([]);
    expect(
      staleIn('<testsuite name="scope"><testcase name="runs"/></testsuite>', [
        entry,
      ]),
    ).toEqual(["scope > (unnamed)"]);
    // "outer > inner" as one title, and inner nested in outer, join alike.
    const deep = hook(
      "lib/h.test.ts",
      "outer > inner > (unnamed)",
      "the hook threw",
    );
    const literal =
      '<testsuite name="outer &gt; inner"><testcase name="runs"/></testsuite>';
    const nestedSuites =
      '<testsuite name="outer"><testsuite name="inner"><testcase name="runs"/></testsuite></testsuite>';
    expect(staleIn(literal, [deep])).toEqual([deep.name]);
    expect(staleIn(nestedSuites, [deep])).toEqual([deep.name]);
    expect(staleIn(literal + nestedSuites, [deep])).toEqual([]);
  });

  test("a run that passed stays passed, whatever its report", () => {
    expect(
      classify(input({ status: 0, report: { error: "missing" } })),
    ).toMatchObject({ status: 0, verdict: "passed" });
  });
});
