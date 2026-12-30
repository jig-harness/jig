// Scope: the recorded test times end to end. `scripts/test.ts` runs a fixture
// suite in shards, with real Bun, under a full, a partial, an empty and no
// map; it refuses a shard whose map cannot be read, and writes the times it
// measured; and the map is checked before a run and refreshed after it.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import {
  keepMeasuredTimings,
  readTimings,
  type Timings,
} from "./test-durations.ts";
import { blendTimings } from "./test-timings.ts";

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
  expect(process.env.JIG_TEST_MEASURED_TIMINGS).toBeUndefined();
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

const read = (path: string) => {
  const found = readTimings(path);
  if ("problem" in found) throw new Error(found.problem);
  return Object.fromEntries(found.timings);
};

/** Run the suite through the repository's runner; `files` are those it ran. */
async function run(args: string[], map?: string) {
  const measured = join(mkdtempSync(join(root, "run-")), "times.json");
  const child = Bun.spawn([process.execPath, RUNNER, ...args], {
    cwd: suite,
    env: {
      ...process.env,
      RESOURCE_LOCK_BYPASS: "1",
      JIG_TEST_DURATION_CHECK: "0",
      JIG_TEST_TIMINGS: map ?? "",
      JIG_TEST_MEASURED_TIMINGS: measured,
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
    files: existsSync(measured) ? Object.keys(read(measured)).sort() : [],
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
// Neighbours by path that would share a shard if it took a stretch of them.
const NEIGHBOURS = Object.fromEntries(
  FILES.map((file, i) => [file, i >= 3 && i < 6 ? 1000 : 500]),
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
    const apart = await shards(fileWith(mapOf(NEIGHBOURS)));
    expect(apart.flat().sort()).toEqual(FILES);
    const slow = ["d.test.ts", "e.test.ts", "f.test.ts"];
    expect(
      apart.map((files) => files.filter((file) => slow.includes(file))),
    ).toEqual(slow.map((file) => [file]));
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
      fileWith(mapOf({ "": 5 })),
      fileWith(mapOf({ "/suite/a.test.ts": 5 })),
      fileWith(mapOf({ "../a.test.ts": 5 })),
      fileWith(mapOf({ "suite\\a.test.ts": 5 })),
    ]) {
      const { result, files } = await run([`--shard=2/${SHARDS}`], map);
      expectSpawnExit(result, 2, map);
      expect(result.stderr).toContain(`the test timings at ${map}`);
      expect(result.stderr).toContain("Re-run all jobs");
      expect(files).toEqual([]);
    }
    // A map the command line names stands in for the environment's.
    const readable = fileWith(mapOf(FULL));
    for (const option of [[`--timings=${missing}`], ["--timings", missing]]) {
      const shard = ["--shard", `2/${SHARDS}`, ...option];
      const { result } = await run(shard, readable);
      expectSpawnExit(result, 2, option.join(" "));
      expect(result.stderr).toContain(`the test timings at ${missing}`);
    }
    const named = [`--shard=1/${SHARDS}`, `--timings=${readable}`];
    expect((await run(named, missing)).files).toEqual(["a.test.ts"]);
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

test("a run keeps the time of each file its report holds, and goes on when it cannot", () => {
  const dir = mkdtempSync(join(root, "kept-"));
  const report = join(dir, "junit.xml");
  const times = join(dir, "times.json");
  writeFileSync(
    report,
    `<?xml version="1.0" encoding="UTF-8"?>
<testsuites tests="2"><testsuite name="a/b.test.ts" file="a/b.test.ts" tests="1" time="1.2345"><testcase name="fails" classname="" time="1"><failure message="a secret"/></testcase></testsuite><testsuite name="c.test.ts" file="c.test.ts" tests="1" time="0.01"><testcase name="runs" classname="" time="0.01"/></testsuite></testsuites>
`,
  );
  keepMeasuredTimings(report, times);
  // Names and times only: nothing a test printed or failed with.
  expect(JSON.parse(readFileSync(times, "utf8"))).toEqual({
    version: 1,
    files: { "a/b.test.ts": 1235, "c.test.ts": 10 },
  });
  const said = spyOn(console, "error").mockReturnValue(undefined);
  try {
    const other = join(dir, "other.json");
    keepMeasuredTimings(join(dir, "absent.xml"), other);
    writeFileSync(join(dir, "cut.xml"), "<testsuites");
    keepMeasuredTimings(join(dir, "cut.xml"), other);
    keepMeasuredTimings(report, join(dir, "no", "such", "folder.json"));
    expect(existsSync(other)).toBe(false);
    expect(said).toHaveBeenCalledTimes(3);
  } finally {
    said.mockRestore();
  }
});

/** Run the script's command line. */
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

test("only a map that can be read and holds a file is one to cut by", () => {
  expectSpawnExit(timings("check", fileWith(mapOf({ "a.test.ts": 1 }))), 0);
  for (const unusable of [
    join(root, "no-cache.json"),
    fileWith("{"),
    fileWith(mapOf({})),
  ]) {
    const checked = timings("check", unusable);
    expectSpawnExit(checked, 1, unusable);
    expect(checked.stdout).toContain("split by file count");
  }
});

const KNOWN = "scripts/test-timings.test.ts";
const OTHER = "scripts/test.test.ts";
/** A folder with what each leg of a run wrote, as their artifacts arrive. */
function legs(...written: string[]): string {
  const folder = mkdtempSync(join(root, "legs-"));
  for (const [i, text] of written.entries()) {
    mkdirSync(join(folder, `test-times-${i}`));
    writeFileSync(join(folder, `test-times-${i}`, "test-times.json"), text);
  }
  return folder;
}

test("a refresh blends the times of every leg into the map, and starts one when there is none to go on from", () => {
  const measured = legs(mapOf({ [KNOWN]: 2000 }), mapOf({ [OTHER]: 400 }));
  const path = fileWith(mapOf({ [KNOWN]: 1000, "scripts/gone.test.ts": 9 }));
  expectSpawnExit(timings("refresh", path, measured), 0);
  expect(read(path)).toEqual({ [KNOWN]: 1300, [OTHER]: 400 });

  for (const start of [join(root, "cold.json"), fileWith("{")]) {
    expectSpawnExit(timings("refresh", start, measured), 0);
    expect(read(start)).toEqual({ [KNOWN]: 2000, [OTHER]: 400 });
  }
});

test("a refresh leaves the map alone when a leg's times cannot be read, a file ran in two legs or there are none", () => {
  const before = mapOf({ [KNOWN]: 1000 });
  for (const [measured, why] of [
    [legs(mapOf({ [KNOWN]: 5 }), "{"), "test-times-1"],
    [legs(mapOf({ "/etc/a.test.ts": 5 })), "no path in the repository"],
    [legs(mapOf({ [KNOWN]: 5 }), mapOf({ [KNOWN]: 5 })), "in another leg"],
    [legs(), "no times"],
    [join(root, "never-downloaded"), "no times"],
  ] as const) {
    const path = fileWith(before);
    const refreshed = timings("refresh", path, measured);
    expectSpawnExit(refreshed, 2, why);
    expect(refreshed.stderr).toContain(why);
    expect(readFileSync(path, "utf8")).toBe(before);
  }
});

test("a command line that names no known command is refused and writes nothing", () => {
  const path = join(root, "refused.json");
  for (const args of [
    [],
    ["check"],
    ["check", path, "more"],
    ["refresh", path],
    ["refresh", path, root, "more"],
    ["pin", path],
  ]) {
    const refused = timings(...args);
    expectSpawnExit(refused, 2, args.join(" "));
    expect(refused.stderr).toContain("usage:");
  }
  expect(existsSync(path)).toBe(false);
});
