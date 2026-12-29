// Scope: which files a shard takes when the time of each is known
// (scripts/test.ts). The list of all test files is held against what Bun finds
// in this repository, since a file missing from it would run in no shard. The
// shards themselves, with real Bun, are in scripts/test-timings.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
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

/** How Bun says that it found no file: to an agent, to a person, and under a filter. */
const NOTHING =
  /0 test files matching|No tests found!|did not match any test files/;
/** A pattern that matches this path alone. */
const literal = (file: string) => file.replaceAll(/[\\*?[\]{}!]/g, "\\$&");

// Windows allows no command line as long as the first check needs.
describe.skipIf(process.platform === "win32")("the list of test files", () => {
  for (const [name, folders, named, ignore] of [
    ["the whole suite", [], [], []],
    ["the gate set", [], [], gateSet],
    ["the drive-pr suite", ["./tools/drive-pr/"], [], []],
    ["a folder and a file", ["./scripts/"], ["./lib/cli.test.ts"], gateSet],
  ] as const)
    test(`holds what Bun finds for ${name}, and nothing else`, () => {
      const filters = [...folders, ...named];
      const files = testFiles(ROOT, filters, ignore) ?? [];
      expect(files.length).toBeGreaterThan(50);
      if (filters.length)
        expect(
          files.filter(
            (file) => !folders.some((f) => `./${file}`.startsWith(f)),
          ),
        ).toEqual(named.map((file) => file.slice("./".length)));
      const patterns = [...(ignore.length ? ignore : configured)];
      // With every listed file ignored there must be none left to find.
      const { exitCode, stderr } = Bun.spawnSync(
        [
          process.execPath,
          "test",
          ...ignoring([...patterns, ...files.map(literal)]),
          ...folders,
        ],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(stderr.toString()).toMatch(NOTHING);
      expect(exitCode).toBe(1);
      expect(foundByBun([...ignoring([...ignore]), ...filters])).toBe(
        files.length,
      );
    });
});

const root = mkdtempSync(join(tmpdir(), "jig-test-split-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
/** A folder below `root` with these files, each one passing test that prints its path. */
function tree(name: string, files: string[]): string {
  const at = join(root, name);
  for (const file of files) {
    mkdirSync(dirname(join(at, file)), { recursive: true });
    writeFileSync(
      join(at, file),
      `import { test } from "bun:test";\ntest("runs", () => console.log(${JSON.stringify(`ran ${file}`)}));\n`,
    );
  }
  return at;
}

/** The files Bun itself runs in a `tree`, sorted. */
function ranByBun(cwd: string, pattern: string[], filters: readonly string[]) {
  const ran = Bun.spawnSync(
    [process.execPath, "test", ...ignoring(pattern), ...filters],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(ran, 0, [...pattern, ...filters].join(" "));
  const said = ran.stdout.toString().matchAll(/^ran (.+)$/gm);
  return Array.from(said, ([, file = ""]) => file).sort((a, b) =>
    a < b ? -1 : 1,
  );
}
const suite = tree("suite", [
  "a.test.ts",
  "sub/a.test.ts",
  "sub/b_spec.tsx",
  "sub/deep/c.spec.mjs",
  "sub/helper.ts",
  "subway/d.test.ts",
  "kept/fixtures/e.test.ts",
  ".hidden/f.test.ts",
  "sub/node_modules/g/g.test.ts",
]);

test("a filter names one directory or one file, and patterns replace the configured ones", () => {
  const all = ["a.test.ts", "kept/fixtures/e.test.ts", "sub/a.test.ts"];
  const sub = ["sub/a.test.ts", "sub/b_spec.tsx", "sub/deep/c.spec.mjs"];
  expect(testFiles(suite, [], [])).toEqual([
    ...all,
    ...sub.slice(1),
    "subway/d.test.ts",
  ]);
  expect(testFiles(suite, ["./sub/"], [])).toEqual(sub);
  expect(testFiles(suite, ["./a.test.ts", "./sub/deep/"], [])).toEqual([
    "a.test.ts",
    "sub/deep/c.spec.mjs",
  ]);
  expect(testFiles(suite, ["./sub/", "./sub/deep/"], [])).toEqual(sub);
  expect(testFiles(suite, ["./gone/", "./gone.test.ts"], [])).toEqual([]);
  expect(testFiles(suite, [], ["sub/**", "subway/**"])).toEqual(
    all.slice(0, 2),
  );
  writeFileSync(
    join(suite, "bunfig.toml"),
    '[test]\npathIgnorePatterns = ["**/fixtures/**"]\n',
  );
  expect(testFiles(suite, ["./kept/"], [])).toEqual([]);
  expect(testFiles(suite, ["./kept/"], ["sub/**"])).toHaveLength(1);
});

test("an ignored folder leaves out its whole tree, as in Bun", () => {
  const at = tree("ignoring", [
    "a.test.ts",
    "vendor/b.test.ts",
    "vendor/deep/c.test.ts",
    "other/vendor/d.test.ts",
  ]);
  for (const [pattern, left] of [
    ["vendor", ["a.test.ts", "other/vendor/d.test.ts"]],
    ["vendor/**", ["a.test.ts", "other/vendor/d.test.ts"]],
    ["vendor/*", ["a.test.ts", "other/vendor/d.test.ts"]],
    [
      "vendor/",
      [
        "a.test.ts",
        "other/vendor/d.test.ts",
        "vendor/b.test.ts",
        "vendor/deep/c.test.ts",
      ],
    ],
    ["**/vendor/**", ["a.test.ts"]],
    [
      "vendor/*.ts",
      ["a.test.ts", "other/vendor/d.test.ts", "vendor/deep/c.test.ts"],
    ],
  ] as const) {
    expect(testFiles(at, [], [pattern]), pattern).toEqual([...left]);
    expect(ranByBun(at, [pattern], []), pattern).toEqual([...left]);
  }
});

test("a filter reaches into an ignored folder, not to an ignored file, as in Bun", () => {
  const at = tree("asked", [
    "vendor/b.test.ts",
    "vendor/deep/c.test.ts",
    "src/d.test.ts",
  ]);
  for (const [filters, pattern, left] of [
    [
      ["./vendor/", "./src/"],
      "vendor",
      ["src/d.test.ts", "vendor/b.test.ts", "vendor/deep/c.test.ts"],
    ],
    [
      ["./vendor/deep/", "./src/"],
      "vendor",
      ["src/d.test.ts", "vendor/deep/c.test.ts"],
    ],
    [
      ["./vendor/", "./vendor/deep/"],
      "vendor/deep",
      ["vendor/b.test.ts", "vendor/deep/c.test.ts"],
    ],
    [["./vendor/", "./src/"], "vendor/**", ["src/d.test.ts"]],
    [["./vendor/b.test.ts", "./src/"], "vendor/b.test.ts", ["src/d.test.ts"]],
  ] as const) {
    const said = `${filters.join(" ")} without ${pattern}`;
    expect(testFiles(at, filters, [pattern]), said).toEqual([...left]);
    expect(ranByBun(at, [pattern], filters), said).toEqual([...left]);
  }
});

test("a filter names one path, not those that begin like it", () => {
  const at = tree("alike", [
    "a.test.ts",
    "a.test.tsx",
    "sub/b.test.ts",
    "subway/c.test.ts",
  ]);
  for (const [filters, left] of [
    [
      ["./a.test.tsx", "./sub/"],
      ["a.test.tsx", "sub/b.test.ts"],
    ],
    [
      ["./a.test.ts", "./subway/"],
      ["a.test.ts", "subway/c.test.ts"],
    ],
  ] as const) {
    expect(testFiles(at, filters, [])).toEqual([...left]);
    expect(ranByBun(at, [], filters)).toEqual([...left]);
  }
});

test("where Bun follows a link or a configured root there is no list", () => {
  const linked = tree("linked", ["a.test.ts"]);
  expect(testFiles(linked, [], [])).toEqual(["a.test.ts"]);
  // A junction needs no rights on Windows; elsewhere it is an ordinary link.
  symlinkSync(suite, join(linked, "more"), "junction");
  expect(testFiles(linked, [], [])).toBeNull();
  expect(testFiles(linked, [], ["more"])).toEqual(["a.test.ts"]);

  const below = tree("below", ["a.test.ts", "src/b.test.ts"]);
  writeFileSync(join(below, "bunfig.toml"), '[test]\nroot = "src"\n');
  expect(testFiles(below, [], [])).toBeNull();
});

test.skipIf(process.platform === "win32")(
  "a name that a list of files cannot hold makes no list",
  () => {
    for (const name of [" a.test.ts", "a\nb.test.ts"])
      expect(
        testFiles(tree(`named ${name.length}`, [name]), [], []),
      ).toBeNull();
  },
);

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
    "./sub/node_modules/g/",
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
    expect(share).toEqual(
      share.toSorted(
        (a, b) => (timings[b] ?? 0) - (timings[a] ?? 0) || (a < b ? -1 : 1),
      ),
    );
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
    filesByTime(args, { [TIMINGS_ENV]: timings }, suite);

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
    ["--shard=1/2", "--aot"],
    ["--shard=1/2", "--cwd=sub"],
    ["--shard=1/2", "--require", "./a.test.ts", "./sub/"],
    ["--shard=1/2", "-t", "runs"],
  ])
    expect(cut(args), args.join(" ")).toEqual({ files: null });
  expect(cut(["--shard=1/2"], empty)).toEqual({ files: null });
  expect(cut(["--shard=1/2"], "")).toEqual({ files: null });
  expect(cut(["--shard=1/2"], join(root, "gone.json"))).toHaveProperty(
    "problem",
  );
});
