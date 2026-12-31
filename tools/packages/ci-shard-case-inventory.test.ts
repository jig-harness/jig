import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registeredCaseTitles } from "./ci-shard-case-inventory.ts";

const dirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "jig-inventory-fixture-"));
  dirs.push(root);
  for (const [file, source] of Object.entries(files))
    writeFileSync(join(root, file), source);
  return root;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("the Bun case inventory lists registered titles without running tests or hooks", () => {
  const root = fixture({
    ".env": "JIG_HUB_POSTGRES_TEST_URL=unexpected\n",
    "helper.ts": `
      import { test } from "bun:test";
      test("from a helper", () => { throw new Error("body ran"); });
    `,
    "bridge.ts": 'import "./helper.ts";',
    "forms.test.ts": `
      import { beforeAll, describe, it as alias, test } from "bun:test";
      import "./bridge.ts";
      if (process.env.JIG_HUB_POSTGRES_TEST_URL) {
        throw new Error("unexpected database address");
      }
      const fail = () => { throw new Error("body or hook ran"); };
      beforeAll(fail);
      test("direct", fail);
      test.skipIf(true)("conditional skip", fail);
      test.skip("explicit skip", fail);
      test.todo("todo");
      const unique = "from a constant";
      test(unique, fail);
      const title = "outer title";
      test(title, fail);
      describe("suite", () => {
        const title = "inner title";
        test(title, fail);
        describe("nested", () => alias("aliased it", fail));
        describe.skip("skipped group", () => test("in skipped group", fail));
      });
      test(["runtime", "title"].join(" & "), fail);
      test.each([1, 2])("generated %i", fail);
      test("direct", fail);
    `,
  });
  expect(registeredCaseTitles(root, "forms.test.ts").toSorted()).toEqual([
    "aliased it",
    "conditional skip",
    "direct",
    "direct",
    "explicit skip",
    "from a constant",
    "from a helper",
    "generated 1",
    "generated 2",
    "in skipped group",
    "inner title",
    "outer title",
    "runtime & title",
    "todo",
  ]);
});

test("the Bun case inventory refuses a report without cases", () => {
  const root = fixture({ "empty.test.ts": "export const empty = true;" });
  expect(() => registeredCaseTitles(root, "empty.test.ts")).toThrow(
    "empty.test.ts: JUnit report has no cases",
  );
});

test("the Bun case inventory refuses an import failure after a case registration", () => {
  const root = fixture({
    "broken.test.ts": `
      import { test } from "bun:test";
      test("before the import failure", () => {});
      await import("./missing.ts");
    `,
  });
  expect(() => registeredCaseTitles(root, "broken.test.ts")).toThrow(
    /broken\.test\.ts: [\s\S]*Cannot find module '\.\/missing\.ts'/,
  );
});

test("the Bun case inventory refuses a missing JUnit report", () => {
  const root = fixture({ "no-report.test.ts": "process.exit(0);" });
  expect(() => registeredCaseTitles(root, "no-report.test.ts")).toThrow(
    /no-report\.test\.ts:[\s\S]*ENOENT/,
  );
});

test("the Bun case inventory refuses focused registrations from an import", () => {
  const root = fixture({
    "helper.ts": `
      import { it as check } from "bun:test";
      check.only("focused helper case", () => {});
    `,
    "focus.test.ts": `
      import { test } from "bun:test";
      import "./helper.ts";
      test("ordinary case", () => {});
    `,
  });
  expect(() => registeredCaseTitles(root, "focus.test.ts")).toThrow(
    /focus\.test\.ts:[\s\S]*disabled in CI environments/i,
  );
});

test("the Bun case inventory sees registrations on both sides of the primary URL condition", () => {
  const root = fixture({
    "address.test.ts": `
      import { beforeAll, test } from "bun:test";
      const fail = () => { throw new Error("body or hook ran"); };
      beforeAll(fail);
      if (process.env.JIG_RECOVERY_POSTGRES_STANDBY_TEST_URL) {
        throw new Error("unexpected standby address");
      }
      test("common", fail);
      if (process.env.JIG_HUB_POSTGRES_TEST_URL) {
        const address = new URL(process.env.JIG_HUB_POSTGRES_TEST_URL);
        if (address.hostname !== "127.0.0.1" || address.port !== "1") {
          throw new Error("expected a local placeholder address");
        }
        test("with a primary URL", fail);
      } else {
        test("without a primary URL", fail);
      }
    `,
  });
  expect(registeredCaseTitles(root, "address.test.ts")).toEqual([
    "common",
    "without a primary URL",
  ]);
  expect(
    registeredCaseTitles(root, "address.test.ts", "with-postgres"),
  ).toEqual(["common", "with a primary URL"]);
});
