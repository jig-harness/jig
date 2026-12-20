import { expect, test } from "bun:test";
import { join } from "node:path";
import { effectiveSkipped } from "./gates-narrow.ts";
import {
  heavyStages,
  POSIX_ONLY_SUITES,
  runStages,
  separateSuitesOf,
  shardArgs,
  shellWord,
  SKIP_SEPARATE_ENV,
  skipNotes,
  skippedSuites,
  TEST_PATHS_ENV,
  TEST_SHARD_ENV,
  testArgs,
  testPaths,
  testStage,
} from "./gates.ts";

const root = join(import.meta.dir, "..");

test("the paths the environment names confine the test stage, after its shard", () => {
  expect(testPaths({})).toEqual([]);
  expect(testPaths({ [TEST_PATHS_ENV]: " " })).toEqual([]);
  expect(
    testPaths({ [TEST_PATHS_ENV]: "./plugin/skills/explain/ ./scripts/" }),
  ).toEqual(["./plugin/skills/explain/", "./scripts/"]);
  // A dependent test file travels beside the directories.
  expect(
    testPaths({
      [TEST_PATHS_ENV]: "./scripts/ ./packages/harness/src/budget/a.test.ts",
    }),
  ).toEqual(["./scripts/", "./packages/harness/src/budget/a.test.ts"]);
  for (const bad of [
    "scripts/",
    "./scripts",
    "./../x/",
    "./a/ --bail",
    "./a/;b/",
    "./a.ts",
    "a.test.ts",
    "./../a.test.ts",
    "./a/../b.test.ts",
    "./a/./b.test.ts",
    "./a;b.test.ts",
    "./$(a).test.ts",
  ])
    expect(() => testPaths({ [TEST_PATHS_ENV]: bad })).toThrow(TEST_PATHS_ENV);
  expect(
    testStage(
      ["suite/**"],
      () => [],
      () => [
        ...shardArgs({ [TEST_SHARD_ENV]: "1/2" }),
        ...testPaths({ [TEST_PATHS_ENV]: "./scripts/" }),
      ],
    ),
  ).toMatchObject({
    command: [
      "run",
      "test",
      "--path-ignore-patterns=suite/**",
      "--shard=1/2",
      "./scripts/",
    ],
  });
  // Explicit test files inside a narrowable suite drop only that suite's
  // ignore pattern when no listed directory overlaps the suite, and never drop
  // another pattern (a separate suite without narrowReach, or POSIX_ONLY_SUITES).
  expect(
    effectiveSkipped(
      ["plugin/skills/drive-pr/**", "website/**", "tools/launcher/**"],
      ["plugin/skills/drive-pr/**", "website/**"],
      [
        "--shard=1/1",
        "./plugin/dispatch/",
        "./plugin/skills/drive-pr/__tests__/a.test.ts",
      ],
    ),
  ).toEqual(["website/**", "tools/launcher/**"]);
  expect(
    effectiveSkipped(
      ["plugin/skills/drive-pr/**"],
      ["plugin/skills/drive-pr/**"],
      ["./plugin/", "./plugin/skills/drive-pr/__tests__/a.test.ts"],
    ),
  ).toEqual(["plugin/skills/drive-pr/**"]);
  // A listed directory inside the suite would run every test below it.
  expect(
    effectiveSkipped(
      ["plugin/skills/drive-pr/**"],
      ["plugin/skills/drive-pr/**"],
      [
        "./plugin/skills/drive-pr/__tests__/",
        "./plugin/skills/drive-pr/scripts/a.test.ts",
      ],
    ),
  ).toEqual(["plugin/skills/drive-pr/**"]);
  // A suite that is not narrowable keeps its ignore even for a listed file:
  // the procedures suite needs its own job's confinement setup.
  expect(
    effectiveSkipped(
      ["plugin/skills/drive-pr/**", "tools/procedures/**"],
      ["plugin/skills/drive-pr/**"],
      ["./tools/procedures/canonical.test.ts"],
    ),
  ).toEqual(["plugin/skills/drive-pr/**", "tools/procedures/**"]);
  // The notice names what the command skips, and the suite whose listed
  // files run apart from the skipped ones.
  expect(
    skipNotes(
      ["plugin/skills/drive-pr/**", "website/**"],
      ["plugin/skills/drive-pr/**"],
      {
        [TEST_PATHS_ENV]:
          "./plugin/dispatch/ ./plugin/skills/drive-pr/__tests__/a.test.ts",
      },
    ),
  ).toEqual([
    "test step skips (see scripts/gates.ts): website/**",
    "test step runs only the listed test files of: plugin/skills/drive-pr/**",
  ]);
  expect(skipNotes(["website/**"], [], { [TEST_PATHS_ENV]: "./bad" })).toEqual([
    "test step skips (see scripts/gates.ts): website/**",
  ]);
  expect(
    testStage(
      ["plugin/skills/drive-pr/**", "website/**"],
      () => ["**/fixtures/**"],
      () => [
        ...shardArgs({ [TEST_SHARD_ENV]: "1/1" }),
        ...testPaths({
          [TEST_PATHS_ENV]:
            "./plugin/dispatch/ ./plugin/skills/drive-pr/__tests__/a.test.ts",
        }),
      ],
      ["plugin/skills/drive-pr/**", "website/**"],
    ),
  ).toMatchObject({
    command: [
      "run",
      "test",
      "--path-ignore-patterns=**/fixtures/**",
      "--path-ignore-patterns=website/**",
      "--shard=1/1",
      "./plugin/dispatch/",
      "./plugin/skills/drive-pr/__tests__/a.test.ts",
    ],
  });
});

test("a shard the environment names is the test stage's last argument", () => {
  expect(shardArgs({})).toEqual([]);
  expect(shardArgs({ [TEST_SHARD_ENV]: "" })).toEqual([]);
  expect(shardArgs({ [TEST_SHARD_ENV]: "2/4" })).toEqual(["--shard=2/4"]);
  expect(testArgs([], [], ["--shard=1/2"])).toEqual([
    "run",
    "test",
    "--shard=1/2",
  ]);
  expect(testArgs(["suite/**"], ["**/fixtures/**"], ["--shard=1/2"])).toEqual([
    "run",
    "test",
    "--path-ignore-patterns=**/fixtures/**",
    "--path-ignore-patterns=suite/**",
    "--shard=1/2",
  ]);
  expect(
    testStage(
      ["suite/**"],
      () => ["**/fixtures/**"],
      () => shardArgs({ [TEST_SHARD_ENV]: "3/4" }),
    ),
  ).toMatchObject({
    command: [
      "run",
      "test",
      "--path-ignore-patterns=**/fixtures/**",
      "--path-ignore-patterns=suite/**",
      "--shard=3/4",
    ],
  });
});

test("a malformed shard makes the test stage could not check", async () => {
  for (const bad of ["0/4", "5/4", "2", "2/4/1", "a/b", " 2/4"])
    expect(() => shardArgs({ [TEST_SHARD_ENV]: bad })).toThrow(TEST_SHARD_ENV);
  const malformed = testStage(
    [],
    () => [],
    () => shardArgs({ [TEST_SHARD_ENV]: "9/4" }),
  );
  expect(malformed).toMatchObject({ name: "bun run test" });
  const [outcome] = await runStages([malformed], root);
  expect(outcome?.status).toBe(2);
});

test("the test step leaves out POSIX-only suites on Windows and separate suites on request", () => {
  const SEPARATE_SUITES = separateSuitesOf(root);
  const separate = () => SEPARATE_SUITES;
  // The catalog is read only when the environment asks to skip its suites.
  expect(
    skippedSuites("linux", {}, () => {
      throw new Error("read");
    }),
  ).toEqual([]);
  expect(
    skippedSuites("darwin", { [SKIP_SEPARATE_ENV]: "1" }, separate),
  ).toEqual(SEPARATE_SUITES);
  const windows = skippedSuites(
    "win32",
    { [SKIP_SEPARATE_ENV]: "1" },
    separate,
  );
  for (const suite of [...POSIX_ONLY_SUITES, ...SEPARATE_SUITES])
    expect(windows).toContain(suite);
  expect(testArgs([], ["**/fixtures/**"])).toEqual(["run", "test"]);
  // Bun replaces the configured ignore list, so it must be passed along.
  expect(testArgs(["suite/**"], ["**/fixtures/**"])).toEqual([
    "run",
    "test",
    "--path-ignore-patterns=**/fixtures/**",
    "--path-ignore-patterns=suite/**",
  ]);
});

test.skipIf(process.platform === "win32")(
  "a stage's name is a command a shell runs as it is",
  () => {
    expect(shellWord("run")).toBe("run");
    expect(shellWord("--path-ignore-patterns=**/fixtures/**")).toBe(
      "'--path-ignore-patterns=**/fixtures/**'",
    );
    expect(shellWord("it's")).toBe(`'it'\\''s'`);
    // The test stage's name, pasted into a shell, hands bun the same arguments.
    const args = [
      "run",
      "test",
      "--path-ignore-patterns=**/fixtures/**",
      "--path-ignore-patterns=a b",
    ];
    const stage = heavyStages(
      testStage(["a b"], () => ["**/fixtures/**"]),
    ).find((s) => s.name.startsWith("bun run test "));
    if (stage === undefined) throw new Error("no test stage");
    const echoed = Bun.spawnSync(
      [
        "sh",
        "-c",
        `set -- ${stage.name.replace(/^bun /, "")}; printf '%s\\n' "$@"`,
      ],
      { cwd: root, stdout: "pipe" },
    );
    expect(echoed.stdout.toString().trimEnd().split("\n")).toEqual(args);
  },
);
