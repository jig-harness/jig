import { describe, expect, test } from "bun:test";
import { parseJunitReport } from "../junit-report.ts";

describe("a JUnit report's failure messages", () => {
  test("keeps a failed case's message from its first <failure> or <error>, and none for a case that passed", () => {
    const report = parseJunitReport(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="a.test.ts">
    <testcase name="(unnamed)">
      <failure type="Error" message="EBUSY: resource busy or locked, rm &apos;C:\\tmp&apos;">EBUSY</failure>
      <failure type="Error" message="a second failure">second</failure>
    </testcase>
    <testcase name="errs"><error message="it threw" /></testcase>
    <testcase name="no message"><failure>text only</failure></testcase>
    <testcase name="passes" />
  </testsuite>
</testsuites>
`);
    expect(
      report.cases.map(({ name, failed, message }) => ({
        name,
        failed,
        message,
      })),
    ).toEqual([
      {
        name: "(unnamed)",
        failed: true,
        message: "EBUSY: resource busy or locked, rm 'C:\\tmp'",
      },
      { name: "errs", failed: true, message: "it threw" },
      { name: "no message", failed: true, message: "" },
      { name: "passes", failed: false, message: undefined },
    ]);
  });

  test("records suite file paths and non-negative finite durations on suites and cases", () => {
    const report = parseJunitReport(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="a.test.ts" file="dir/a.test.ts" time="46.25">
    <testcase name="one" time="1.5" />
    <testcase name="bad" time="-1" />
    <testcase name="nan" time="abc" />
    <testcase name="hex" time="0x10" />
    <testcase name="binary" time="0b10" />
    <testcase name="octal" time="0o10" />
    <testcase name="blank" time="  " />
  </testsuite>
  <testsuite name="b.test.ts" time="Infinity">
    <testcase name="two" time="0" />
    <testcase name="exponent" time="1e1" />
  </testsuite>
</testsuites>
`);
    expect(
      report.suites.map(({ name, file, time }) => ({ name, file, time })),
    ).toEqual([
      { name: "a.test.ts", file: "dir/a.test.ts", time: 46.25 },
      { name: "b.test.ts", file: undefined, time: undefined },
    ]);
    expect(report.cases.map(({ name, time }) => ({ name, time }))).toEqual([
      { name: "one", time: 1.5 },
      { name: "bad", time: undefined },
      { name: "nan", time: undefined },
      { name: "hex", time: undefined },
      { name: "binary", time: undefined },
      { name: "octal", time: undefined },
      { name: "blank", time: undefined },
      { name: "two", time: 0 },
      { name: "exponent", time: 10 },
    ]);
  });
});
