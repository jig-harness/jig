import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  junitCounts,
  junitReport,
  listedInputs,
  ownFiles,
  posixPath,
  samePath,
} from "./task.ts";
import { digestFiles, inputDigest } from "./evidence.ts";
import { runArguments, turboEnv } from "./turbo.ts";

const REPORT = `<?xml version="1.0"?>
<testsuites>
  <testsuite name="a.test.ts">
    <testsuite name="dispatcher.route-work-order">
      <testcase name="one" classname="dispatcher.route-work-order" />
      <testcase name="two" classname="dispatcher.route-work-order"><skipped /></testcase>
      <testcase name="three" classname="other.suite"><failure message="no" /></testcase>
    </testsuite>
  </testsuite>
</testsuites>`;

test("a test suite names the test file it ran from", () => {
  const report = `<testsuites><testsuite name="replay/a.test.ts" file="replay/a.test.ts">
    <testsuite name="id.one" file="replay/a.test.ts"><testcase name="a" classname="id.one" /></testsuite>
  </testsuite></testsuites>`;
  expect(junitReport(report).suiteFiles).toEqual({
    "replay/a.test.ts": "replay/a.test.ts",
    "id.one": "replay/a.test.ts",
  });
});

test("the junit counts read tests, skips, failures and suites", () => {
  expect(junitCounts(REPORT)).toEqual({
    tests: 3,
    skipped: 1,
    failed: 1,
    suites: ["dispatcher.route-work-order", "other.suite"],
  });
  expect(junitCounts("<testsuites />").tests).toBe(0);
});

test("turbo's environment drops remote-cache variables and keeps it local and quiet", () => {
  const env = turboEnv({
    PATH: "/bin",
    TURBO_TOKEN: "secret",
    TURBO_TEAM: "team",
    VERCEL_ARTIFACTS_TOKEN: "secret",
    TURBO_TELEMETRY_DISABLED: "0",
  });
  expect(env.TURBO_TOKEN).toBeUndefined();
  expect(env.TURBO_TEAM).toBeUndefined();
  expect(env.VERCEL_ARTIFACTS_TOKEN).toBeUndefined();
  expect(env.TURBO_TELEMETRY_DISABLED).toBe("1");
  expect(env.TURBO_NO_UPDATE_NOTIFIER).toBe("1");
  expect(env.PATH).toBe("/bin");
  expect(env.JIG_PACKAGES_PLATFORM).toBe(
    `${process.platform}-${process.arch}-bun${Bun.version}`,
  );
});

test("an input digest ignores outputs and follows inputs, dependencies and global files", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-digest-"));
  try {
    const write = (path: string, text: string) => {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    write(
      "packages/turbo.json",
      JSON.stringify({ globalDependencies: ["bun.lock"] }),
    );
    write("bun.lock", "1");
    const manifest = (name: string, deps: object = {}) =>
      JSON.stringify({ name, dependencies: deps });
    write("packages/a/package.json", manifest("a", { b: "workspace:*" }));
    write("packages/a/src/x.ts", "x");
    write("packages/b/package.json", manifest("b"));
    write("packages/b/src/y.ts", "y");
    const before = { a: inputDigest(dir, "a"), b: inputDigest(dir, "b") };
    write("packages/a/dist/main.js", "built");
    write("packages/a/.evidence/build.record", "{}");
    write("packages/a/generated/g.ts", "g");
    expect(inputDigest(dir, "a")).toBe(before.a);
    write("packages/b/src/y.ts", "changed");
    expect(inputDigest(dir, "b")).not.toBe(before.b);
    expect(inputDigest(dir, "a")).not.toBe(before.a);
    write("packages/b/src/y.ts", "y");
    write("bun.lock", "2");
    expect(inputDigest(dir, "a")).not.toBe(before.a);
    expect(digestFiles(dir, ["bun.lock"])).toHaveLength(64);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tsc's file listing is filtered by directory on POSIX and Windows paths", () => {
  const posix = [
    "/work/packages/hub/src/main.ts",
    "/work/packages/hub/node_modules/x/index.d.ts",
    "/work/packages/hubby/src/main.ts",
    "/work/node_modules/typescript/lib/lib.d.ts",
  ].join("\n");
  expect(ownFiles(posix, "/work/packages/hub")).toEqual([
    "/work/packages/hub/src/main.ts",
  ]);
  // tsc prints forward slashes; the working directory has backslashes.
  const windows = [
    "C:/work/packages/hub/src/main.ts",
    "C:/work/packages/hub/node_modules/x/index.d.ts",
    "C:/work/packages/hubby/src/main.ts",
    "",
  ].join("\r\n");
  expect(ownFiles(windows, "C:\\work\\packages\\hub", true)).toEqual([
    "C:/work/packages/hub/src/main.ts",
  ]);
  expect(ownFiles(windows, "c:\\Work\\packages\\hub\\", true)).toEqual([
    "C:/work/packages/hub/src/main.ts",
  ]);
  expect(ownFiles(windows, "c:\\Work\\packages\\hub", false)).toEqual([]);
});

test("paths are compared in one form", () => {
  expect(posixPath("a\\b\\c")).toBe("a/b/c");
  expect(samePath("C:\\a\\b", "c:/A/b", true)).toBe(true);
  expect(samePath("C:\\a\\b", "c:/A/b")).toBe(false);
  expect(samePath("/a/b", "/a/c")).toBe(false);
});

test("tsc's listing is reduced to repository files relative to the root, on either path form", () => {
  const listing = [
    "/work/node_modules/typescript/lib/lib.d.ts",
    "/work/packages/app/src/main.ts",
    "/work/shared/zz.ts",
    "/elsewhere/q.ts",
    "not a path",
  ].join("\n");
  expect(listedInputs(listing, "/work")).toEqual([
    "node_modules/typescript/lib/lib.d.ts",
    "packages/app/src/main.ts",
    "shared/zz.ts",
    "/elsewhere/q.ts",
  ]);
  expect(
    listedInputs("C:/Work/packages/app/src/main.ts\r\n", "c:\\work", true),
  ).toEqual(["packages/app/src/main.ts"]);
});

test("a nested describe reports its outermost suite", () => {
  const nested = `<testsuites><testsuite name="f"><testsuite name="id.one">
    <testcase name="a" classname="id.one" />
    <testsuite name="inner"><testcase name="b" classname="inner &gt; id.one" />
      <testsuite name="deep"><testcase name="c" classname="deep &gt; inner &gt; id.one" /></testsuite>
    </testsuite></testsuite></testsuite></testsuites>`;
  expect(junitCounts(nested).suites).toEqual(["id.one"]);
});

test("the run continues past a failing task and filters by package", () => {
  expect(runArguments(undefined)).toContain("--continue");
  expect(runArguments(["@jig/app"])).toEqual(
    expect.arrayContaining(["--continue", "--filter=@jig/app"]),
  );
});
