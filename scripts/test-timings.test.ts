// Scope: the recorded test times end to end. `scripts/test.ts` runs a fixture
// suite in shards, with real Bun, under a full, a partial, an empty and no
// map; it refuses a shard whose map cannot be read; and the maps are made
// readable before a run and refreshed after it.
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { readTimings, type Timings } from "./test-durations.ts";
import { blendTimings, measuredTimings } from "./test-timings.ts";

const RUNNER = join(import.meta.dir, "test.ts");
const TIMINGS = join(import.meta.dir, "test-timings.ts");
const SHARDS = 3;

const root = mkdtempSync(join(tmpdir(), "jig-test-timings-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Nine test files; each fails when it can see the map its run was cut by. */
const suite = join(root, "suite");
const FILES = [..."abcdefghi"].map((name) => `${name}.test.ts`);
for (const file of FILES) {
  mkdirSync(suite, { recursive: true });
  writeFileSync(
    join(suite, file),
    `import { expect, test } from "bun:test";
test("runs", () => {
  expect(process.env.JIG_TEST_TIMINGS).toBeUndefined();
  expect(process.env.JIG_TEST_JUNIT_COPY).toBeUndefined();
});
`,
  );
}

const mapOf = (files: Record<string, number>) =>
  JSON.stringify({ version: 1, files });
let written = 0;
function fileWith(text: string): string {
  const path = join(root, `map-${written++}.json`);
  writeFileSync(path, text);
  return path;
}

/** Run the suite through the repository's runner; `files` are those it ran. */
async function run(args: string[], map?: string) {
  const reports = mkdtempSync(join(root, "reports-"));
  const child = Bun.spawn([process.execPath, RUNNER, ...args], {
    cwd: suite,
    env: {
      ...process.env,
      RESOURCE_LOCK_BYPASS: "1",
      JIG_TEST_DURATION_CHECK: "0",
      JIG_TEST_TIMINGS: map ?? "",
      JIG_TEST_JUNIT_COPY: join(reports, "of-the-shard", "report.xml"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return {
    result: { exitCode, stdout, stderr },
    files: [...measuredTimings(reports).keys()].sort(),
  };
}

/** The files each shard ran, every one of which passed. */
async function shards(map?: string): Promise<string[][]> {
  const runs = await Promise.all(
    Array.from({ length: SHARDS }, (_, i) =>
      run([`--shard=${i + 1}/${SHARDS}`], map),
    ),
  );
  for (const { result } of runs) expectSpawnExit(result, 0);
  return runs.map(({ files }) => files);
}

const everyThird = (first: number) =>
  FILES.filter((_, i) => i % SHARDS === first);
const BY_COUNT = [0, 1, 2].map(everyThird);
// `a` takes as long as all others together, and `b` half of what they do.
const FULL = Object.fromEntries(
  FILES.map((file, i) => [file, [9000, 4000][i] ?? 700]),
);
const PARTIAL = { "a.test.ts": 9000, "e.test.ts": 700, "gone.test.ts": 700 };

describe("the shards of one run", () => {
  test("together run every file once, whatever the map", async () => {
    const whole = await run([]);
    expectSpawnExit(whole.result, 0);
    expect(whole.files).toEqual(FILES);
    for (const map of [mapOf(FULL), mapOf(PARTIAL), mapOf({}), undefined]) {
      const split = await shards(map === undefined ? map : fileWith(map));
      expect(split.flat().sort()).toEqual(whole.files);
    }
  });

  test("are cut by time under a map, one that leaves files out included, and by file count without", async () => {
    const byTime = await shards(fileWith(mapOf(FULL)));
    expect(byTime[0]).toEqual(["a.test.ts"]);
    const byPart = await shards(fileWith(mapOf(PARTIAL)));
    expect(byPart[0]).toEqual(["a.test.ts"]);
    expect(await shards(fileWith(mapOf({})))).toEqual(BY_COUNT);
    expect(await shards()).toEqual(BY_COUNT);
    // Why all of them must read one map: a shard that read none while the
    // others read this one would leave files that no shard runs.
    const mixed = [byTime[0], BY_COUNT[1], byTime[2]].flat();
    expect(FILES.filter((file) => !mixed.includes(file))).not.toEqual([]);
  });

  test("refuse to run by a map that cannot be read, and an unsharded run does without", async () => {
    const missing = join(root, "missing.json");
    for (const map of [
      missing,
      fileWith(""),
      fileWith('{ "version": 1, "files": {'),
      fileWith('{ "version": 2, "files": {} }'),
      fileWith('{ "version": 1, "files": { "a.test.ts": "slow" } }'),
    ]) {
      const { result, files } = await run([`--shard=2/${SHARDS}`], map);
      expectSpawnExit(result, 2, map);
      expect(result.stderr).toContain(`JIG_TEST_TIMINGS names ${map}`);
      expect(result.stderr).toContain("Re-run all jobs");
      expect(files).toEqual([]);
    }
    const unsharded = await run([], missing);
    expectSpawnExit(unsharded.result, 0);
    expect(unsharded.files).toEqual(FILES);
  });
});

const always = () => true;
const map = (files: Record<string, number>): Timings =>
  new Map(Object.entries(files));

test("one run moves a known file's time by a part, sets a new file's and drops a file that is gone", () => {
  const blended = blendTimings(
    map({ slow: 1000, unmeasured: 50, gone: 70 }),
    map({ slow: 2000, new: 400 }),
    (file) => file !== "gone",
  );
  expect(blended).toEqual(map({ slow: 1300, unmeasured: 50, new: 400 }));
  // A lasting change is within a tenth after seven runs.
  let times = map({ file: 1000 });
  for (let i = 0; i < 7; i++)
    times = blendTimings(times, map({ file: 100 }), always);
  expect(times.get("file")).toBeLessThan(190);
});

const report = (file: string, seconds: number) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<testsuites tests="1"><testsuite name="${file}" file="${file}" tests="1" time="${seconds}"><testcase name="runs" classname="" time="0.1" /></testsuite></testsuites>
`;

/** Run the script's command line, and return what it did with its exit status. */
function timings(...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, TIMINGS, ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode,
    stdout: stdout.toString(),
    stderr: stderr.toString(),
  };
}

const read = (path: string) => {
  const found = readTimings(path);
  if ("problem" in found) throw new Error(found.problem);
  return Object.fromEntries(found.timings);
};

test("pinning keeps the maps that can be read and empties the others, in a folder no cache restored too", () => {
  const folder = join(root, "pinned");
  mkdirSync(folder);
  const linux = mapOf({ "a.test.ts": 1 });
  writeFileSync(join(folder, "linux.json"), linux);
  writeFileSync(join(folder, "windows.json"), "{");
  expectSpawnExit(timings("pin", folder), 0);
  expect(readFileSync(join(folder, "linux.json"), "utf8")).toBe(linux);
  expect(read(join(folder, "macos.json"))).toEqual({});
  expect(read(join(folder, "windows.json"))).toEqual({});

  const absent = join(root, "never", "restored");
  expectSpawnExit(timings("pin", absent), 0);
  expect(read(join(absent, "linux.json"))).toEqual({});
});

test("a refresh blends every readable report into its platform's map alone", () => {
  const folder = join(root, "refreshed");
  const reports = join(root, "legs");
  const known = "scripts/test-timings.test.ts";
  const other = "scripts/test.test.ts";
  mkdirSync(folder);
  const linux = mapOf({ [known]: 5 });
  writeFileSync(join(folder, "linux.json"), linux);
  writeFileSync(
    join(folder, "windows.json"),
    mapOf({ [known]: 1000, "scripts/gone.test.ts": 9 }),
  );
  for (const [name, text] of [
    // Bun writes a Windows path with the separators of Windows.
    ["leg-1/report.xml", report(known.replaceAll("/", "\\"), 2)],
    ["leg-2/report.xml", report(other, 0.4)],
    ["leg-3/report.xml", "<testsuites"],
    ["leg-4/result.json", "{}"],
  ] as const) {
    mkdirSync(dirname(join(reports, name)), { recursive: true });
    writeFileSync(join(reports, name), text);
  }
  const refreshed = timings("refresh", folder, "windows", reports);
  expectSpawnExit(refreshed, 0);
  expect(refreshed.stderr).toContain(join("leg-3", "report.xml"));
  expect(read(join(folder, "windows.json"))).toEqual({
    [known]: 1300,
    [other]: 400,
  });
  expect(readFileSync(join(folder, "linux.json"), "utf8")).toBe(linux);

  // A run whose legs left no report changes no time, and the first run of a
  // platform starts its map.
  const absent = join(root, "no-legs");
  expectSpawnExit(timings("refresh", folder, "windows", absent), 0);
  expect(read(join(folder, "windows.json"))).toEqual({
    [known]: 1300,
    [other]: 400,
  });
  expectSpawnExit(timings("refresh", folder, "macos", reports), 0);
  expect(read(join(folder, "macos.json"))).toEqual({
    [known]: 2000,
    [other]: 400,
  });
});

test("a command line that names no known command or platform is refused and writes nothing", () => {
  const folder = join(root, "refused");
  for (const args of [
    [],
    ["pin"],
    ["pin", folder, "linux"],
    ["refresh", folder],
    ["refresh", folder, "beos", root],
    ["refresh", folder, "linux", root, "more"],
  ]) {
    const refused = timings(...args);
    expectSpawnExit(refused, 2, args.join(" "));
    expect(refused.stderr).toContain("usage:");
  }
  expect(existsSync(folder)).toBe(false);
});
