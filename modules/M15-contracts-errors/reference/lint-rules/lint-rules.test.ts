// Each rule here runs alone against its fixtures: bad.ts must produce exactly
// the number of findings its first line states, good.ts none. The fixtures
// hold the look-alikes a rule must leave alone as well as the shapes it must
// match, so a widened pattern fails here before it floods a ratchet.
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  expectedFindings,
  FIXTURES,
  fixtureFiles,
  ruleDiagnosticsOf,
  ruleFindings,
  ruleNames,
} from "../../../../lib/test-helpers/grit-fixtures.ts";

const dir = import.meta.dir;
const rules = ruleNames(dir);

test("every rule has fixtures", () => {
  expect(rules).toEqual([
    "catch-return-default",
    "json-parse-cast",
    "no-bare-throw-error",
    "no-message-branch",
    "stderr-ignore",
  ]);
  for (const rule of rules)
    expect(fixtureFiles(dir, rule)).toEqual([...FIXTURES]);
});

for (const rule of rules)
  for (const fixture of FIXTURES)
    test(`${rule}: ${fixture}`, () => {
      const messages = ruleFindings(dir, rule, fixture);
      expect(messages.length).toBe(
        expectedFindings(join(dir, "fixtures", rule, fixture)),
      );
      // A ratchet counts plugin findings by this tag.
      for (const m of messages)
        expect(m.startsWith(`jig/${rule}: `)).toBe(true);
    });

const linesOf = (rule: string, source: string) =>
  ruleDiagnosticsOf(dir, rule, source)
    .map((d) => d.line)
    .sort((a, b) => a - b);

test("no-message-branch reports a test in a nested catch clause once, at the test", () => {
  const source = `export function nested(f: () => void): boolean {
  try {
    f();
  } catch (outer) {
    try {
      f();
    } catch (inner) {
      return (
        (inner as Error).message.includes("x")
      );
    }
    return (
      (outer as Error).message === "y"
    );
  }
  return false;
}
`;
  expect(linesOf("no-message-branch", source)).toEqual([9, 13]);
});

test("no-message-branch finds each test on each way to read the message", () => {
  const readings = ["e.message", "e?.message"].flatMap((message) => [
    message,
    ...["toLowerCase", "toUpperCase"].flatMap((fold) => [
      `${message}.${fold}()`,
      `${message}?.${fold}()`,
    ]),
  ]);
  const methods = "startsWith endsWith includes match indexOf search";
  const tests = readings.flatMap((text) => [
    ...methods
      .split(" ")
      .flatMap((method) => [
        `${text}.${method}(x)`,
        `${text}?.${method}(x)`,
        `${text}.${method}(x, 1)`,
      ]),
    `x.test(${text})`,
    `x.exec(${text})`,
    ...["===", "!==", "==", "!="].flatMap((equality) => [
      `${text} ${equality} x`,
      `x ${equality} ${text}`,
    ]),
  ]);
  const source = [
    "export function all(f: any, x: any): void { try { f(); } catch (e: any) {",
    ...tests.map((expression) => `f(${expression});`),
    "} }",
  ].join("\n");
  const found = linesOf("no-message-branch", source).map(
    (line) => tests[line - 2],
  );
  expect(found).toEqual(tests);
});
