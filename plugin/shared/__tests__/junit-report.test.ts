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
});
