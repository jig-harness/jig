// Scope: which files a shard takes when the time of each is known
// (scripts/test.ts). The list of
// all test files is held against what Bun finds in this repository, since a
// file missing from it would run in no shard. The shards themselves, with real
// Bun, are in scripts/test-timings.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { separateSuitesOf, testArgs } from "./gates.ts";
import {
  filesByTime,
  plainPath,
  shareOf,
  TIMINGS_ENV,
  testFiles,
} from "./test.ts";

const ROOT = resolve(import.meta.dir, "..");

/** The number of test files Bun finds with `args`: a last shard this small runs none of them. */
function foundByBun(args: string[]): number {
  const shard = "--shard=100000/100000";
  const { stdout, stderr } = Bun.spawnSync(
    [process.execPath, "test", shard, ...args],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  const said = `${stdout.toString()}${stderr.toString()}`;
  const [, count] = /running 0\/(\d+) test files/.exec(said) ?? [];
  if (count === undefined) throw new Error(`Bun counted no files: ${said}`);
  return Number(count);
}

const ignoring = (patterns: string[]) =>
  patterns.map((pattern) => `--path-ignore-patterns=${pattern}`);
const configured = (
  Bun.TOML.parse(await Bun.file(join(ROOT, "bunfig.toml")).text()) as {
    test: { pathIgnorePatterns: string[] };
  }
).test.pathIgnorePatterns;
const gateSet = [...configured, ...separateSuitesOf(ROOT)];

test("the patterns a leg of the gate set hands over are the ones checked here", () => {
  expect(testArgs(separateSuitesOf(ROOT), configured)).toEqual([
    "run",
    "test",
    ...ignoring(gateSet),
  ]);
});

// Windows allows no command line as long as the first check needs.
describe.skipIf(process.platform === "win32")("the list of test files", () => {
  for (const [name, filters, ignore] of [
    ["the whole suite", [], []],
    ["the gate set", [], gateSet],
    ["the drive-pr suite", ["./tools/drive-pr/"], []],
    ["a directory and a file", ["./scripts/", "./lib/cli.test.ts"], gateSet],
  ] as const)
    test(`holds what Bun finds for ${name}, and nothing else`, () => {
      const files = testFiles(ROOT, filters, ignore);
      expect(files.length).toBeGreaterThan(50);
      const patterns = [...(ignore.length ? ignore : configured)];
      // With every listed file ignored there must be none left to find.
      const { exitCode, stderr } = Bun.spawnSync(
        [
          process.execPath,
          "test",
          ...ignoring([...patterns, ...files.map(literal)]),
          ...filters.filter((filter) => filter.endsWith("/")),
        ],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(stderr.toString()).toMatch(
        /0 test files matching|did not match any test files/,
      );
      expect(exitCode).toBe(1);
      expect(foundByBun([...ignoring([...ignore]), ...filters])).toBe(
        files.length,
      );
    });
});

/** A pattern that matches this path alone. */
const literal = (file: string) => file.replaceAll(/[\\*?[\]{}!]/g, "\\$&");

const root = mkdtempSync(join(tmpdir(), "jig-test-split-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
for (const file of [
  "a.test.ts",
  "sub/a.test.ts",
  "sub/b_spec.tsx",
  "sub/deep/c.spec.mjs",
  "sub/helper.ts",
  "subway/d.test.ts",
  "kept/fixtures/e.test.ts",
  ".hidden/f.test.ts",
  "sub/node_modules/g/g.test.ts",
]) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), "");
}

test("a filter names one directory or one file, and patterns replace the configured ones", () => {
  const all = ["a.test.ts", "kept/fixtures/e.test.ts", "sub/a.test.ts"];
  const sub = ["sub/a.test.ts", "sub/b_spec.tsx", "sub/deep/c.spec.mjs"];
  expect(testFiles(root, [], [])).toEqual([
    ...all,
    ...sub.slice(1),
    "subway/d.test.ts",
  ]);
  expect(testFiles(root, ["./sub/"], [])).toEqual(sub);
  expect(testFiles(root, ["./a.test.ts", "./sub/deep/"], [])).toEqual([
    "a.test.ts",
    "sub/deep/c.spec.mjs",
  ]);
  expect(testFiles(root, [], ["sub/**", "subway/**"])).toEqual(all.slice(0, 2));
  writeFileSync(
    join(root, "bunfig.toml"),
    '[test]\npathIgnorePatterns = ["**/fixtures/**"]\n',
  );
  expect(testFiles(root, ["./kept/"], [])).toEqual([]);
  expect(testFiles(root, ["./kept/"], ["sub/**"])).toHaveLength(1);
});

test("only a plain path is read as a filter", () => {
  for (const filter of ["./sub/", "./sub/deep/", "./a.test.ts"])
    expect(plainPath(filter), filter).toBe(true);
  for (const filter of [
    "sub",
    "sub/",
    "a.test.ts",
    "./",
    "./sub",
    "./helper.ts",
    "./../sub/",
    "../sub/",
    "./sub/../sub/",
    "./.hidden/",
    "./sub//deep/",
    "././sub/",
    "/sub/",
  ])
    expect(plainPath(filter), filter).toBe(false);
});

const COUNT = 4;
const shares = (files: string[], timings: Record<string, number>) =>
  Array.from({ length: COUNT }, (_, i) =>
    shareOf(files, new Map(Object.entries(timings)), {
      index: i + 1,
      count: COUNT,
    }),
  );

test("the slowest files run in shards of their own, every file in one, and the shards take equally long", () => {
  // Eight slow neighbours in the middle of 200 files.
  const timings = Object.fromEntries(
    Array.from({ length: 200 }, (_, i) => [
      `f${String(i).padStart(3, "0")}.test.ts`,
      i >= 90 && i < 98 ? 20_000 + i : 400 + ((i * 37) % 300),
    ]),
  );
  const files = Object.keys(timings);
  const split = shares(files, timings);
  expect(split.flat().sort()).toEqual(files);
  const slow = (share: string[]) =>
    share.filter((file) => (timings[file] ?? 0) >= 20_000);
  expect(split.map((share) => slow(share).length)).toEqual([2, 2, 2, 2]);
  const totals = split.map((share) =>
    share.reduce((sum, file) => sum + (timings[file] ?? 0), 0),
  );
  expect(Math.max(...totals) - Math.min(...totals)).toBeLessThan(700);
  // Bun starts them in this order.
  for (const share of split)
    expect(share.slice(0, 2)).toEqual(slow(share).slice(0, 2));
  // Another order of the same files is the same split.
  expect(shares(files.toReversed(), timings)).toEqual(split);
});

test("a file without a time counts as an ordinary one, and files without any are spread", () => {
  const timings = { slow: 900, usual: 300, quick: 100 };
  const split = shares(["slow", "usual", "quick", "new"], timings);
  expect(split).toEqual([["slow"], ["new"], ["usual"], ["quick"]]);
  const none = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const zero = Object.fromEntries(none.map((file) => [file, 0]));
  expect(shares(none, zero).map((share) => share.length)).toEqual([2, 2, 2, 2]);
});

test("Bun cuts wherever the list or the times would not hold for every shard", () => {
  const map = join(root, "map.json");
  const files = { "sub/a.test.ts": 900, "a.test.ts": 100, "gone.test.ts": 90 };
  writeFileSync(map, JSON.stringify({ version: 1, files }));
  const empty = join(root, "empty.json");
  writeFileSync(empty, '{ "version": 1, "files": {} }');
  const cut = (args: string[], timings = map) =>
    filesByTime(args, { [TIMINGS_ENV]: timings }, root);

  expect(cut(["--shard=1/2", "./sub/"])).toEqual({ files: ["sub/a.test.ts"] });
  expect(cut(["--shard", "2/2", "./sub/"])).toEqual({
    files: ["sub/b_spec.tsx", "sub/deep/c.spec.mjs"],
  });
  expect(cut(["--shard=2/2", "--path-ignore-patterns=sub/**"])).toEqual({
    files: ["kept/fixtures/e.test.ts"],
  });
  for (const args of [
    ["./sub/"],
    ["--shard=1/4", "./sub/"],
    ["--shard=0/2"],
    ["--shard=3/2"],
    ["--shard=1"],
    ["--shard=1/2", "./sub/", "subway"],
    ["--shard=1/2", "--files-from=list.txt"],
    ["--shard=1/2", "--changed"],
  ])
    expect(cut(args), args.join(" ")).toEqual({ files: null });
  expect(cut(["--shard=1/2"], empty)).toEqual({ files: null });
  expect(cut(["--shard=1/2"], "")).toEqual({ files: null });
  expect(cut(["--shard=1/2"], join(root, "gone.json"))).toHaveProperty(
    "problem",
  );
});
