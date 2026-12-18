import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { mergeTimings } from "./test-timings.ts";
import {
  DEFAULT_LOCK_TIMEOUT,
  lockEnv,
  prepareTimingsEnv,
  TIMINGS_ENV,
  TIMINGS_OUT_ENV,
  testCommand,
  timingsArgs,
  UPDATE_TIMINGS_ENV,
  withoutTimingsEnv,
} from "./test.ts";

const SCRIPT = join(import.meta.dir, "test.ts");

/** This process's environment as a contended run sees it: no CI, no bypass, no lock settings. */
function contended(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(CI|RESOURCE_LOCK_BYPASS|LOCK_[A-Z_]+)$/.test(name)) continue;
    env[name] = value;
  }
  return { ...env, ...extra };
}

/** Publish `jig-lock.heavy` under `root` the way the reference script does, owned by this live process. */
function holdLock(root: string): void {
  const lock = join(root, "jig-lock.heavy");
  if (process.platform === "win32") writeFileSync(lock, String(process.pid));
  else symlinkSync(String(process.pid), lock);
}

test("the fixed bun test arguments come first and the caller's follow them", () => {
  expect(testCommand(["./website/"], "bun", "linux")).toEqual([
    "bun",
    "test",
    "--timeout",
    "30000",
    "--parallel=4",
    "./website/",
  ]);
  expect(testCommand([], "bun", "linux")).toEqual([
    "bun",
    "test",
    "--timeout",
    "30000",
    "--parallel=4",
  ]);
});

test("Windows runs one worker while preserving the timeout, shard and caller arguments", () => {
  expect(
    testCommand(["--shard=2/4", "./plugin/skills/drive-pr/"], "bun", "win32"),
  ).toEqual([
    "bun",
    "test",
    "--timeout",
    "30000",
    "--parallel=1",
    "--shard=2/4",
    "./plugin/skills/drive-pr/",
  ]);
});

test("the wait defaults to an hour and yields to the caller's LOCK_TIMEOUT", () => {
  expect(lockEnv({}).LOCK_TIMEOUT).toBe(DEFAULT_LOCK_TIMEOUT);
  expect(lockEnv({ LOCK_TIMEOUT: "5" }).LOCK_TIMEOUT).toBe("5");
  expect(lockEnv({ LOCK_TIMEOUT: "" }).LOCK_TIMEOUT).toBe(DEFAULT_LOCK_TIMEOUT);
});

test("one run's cost is the suite's worker count unless the caller sets it", () => {
  expect(lockEnv({}, "linux").LOCK_RUN_COST).toBe("4");
  expect(lockEnv({}, "win32").LOCK_RUN_COST).toBe("1");
  expect(lockEnv({ LOCK_RUN_COST: "2" }, "linux").LOCK_RUN_COST).toBe("2");
});

test("the run cost follows a caller's own --parallel", () => {
  expect(lockEnv({}, "linux", ["--parallel=16"]).LOCK_RUN_COST).toBe("16");
  expect(lockEnv({}, "linux", ["--parallel", "8"]).LOCK_RUN_COST).toBe("8");
  expect(lockEnv({}, "linux", ["--parallel"]).LOCK_RUN_COST).toBe(
    String(availableParallelism()),
  );
  expect(lockEnv({}, "linux", ["./website/"]).LOCK_RUN_COST).toBe("4");
});

test("the run cost ignores passthrough arguments and option values", () => {
  const cost = (extra: string[]) => lockEnv({}, "linux", extra).LOCK_RUN_COST;
  expect(cost(["--parallel=16", "--", "--parallel=1"])).toBe("16");
  expect(cost(["--", "--parallel=1"])).toBe("4");
  expect(cost(["-t", "--parallel=2"])).toBe("4");
  expect(cost(["--bail", "--parallel=16"])).toBe("16");
  expect(cost(["--bail=2", "--parallel=16"])).toBe("16");
  expect(cost(["--parallel=2", "-t", "x"])).toBe("2");
  expect(cost(["--timings", "--parallel=2"])).toBe("4");
});

test("a short run takes a smaller lock share that grows with its file count, while a full suite keeps its full share", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-lock-cost-"));
  try {
    const files: string[] = [];
    for (let i = 0; i < 20; i++) {
      const file = join(root, `suite-${i}.test.ts`);
      writeFileSync(file, "");
      files.push(file);
    }
    writeFileSync(join(root, "setup.ts"), "");
    const cost = (extra: string[], env: Record<string, string> = {}) =>
      Number(lockEnv(env, "linux", extra, root).LOCK_RUN_COST);
    expect(cost([])).toBe(4);
    expect(Number(lockEnv({}, "win32", [], root).LOCK_RUN_COST)).toBe(1);

    // The share is pinned to its file count: 4 * files / 16, at most 4 workers.
    expect(cost(files.slice(0, 1))).toBe(0.25);
    expect(cost(files.slice(0, 5))).toBe(1.25);
    expect(cost(files.slice(0, 8))).toBe(2);
    expect(cost(files.slice(0, 16))).toBe(4);
    expect(
      Number(lockEnv({}, "win32", files.slice(0, 5), root).LOCK_RUN_COST),
    ).toBe(0.3125);

    // Sharding divides the 20 root test files across the four shards.
    expect(cost(["--shard=1/4", root])).toBe(1.25);
    expect(cost(["--shard=1/4"])).toBe(4);
    // Duration-balanced sharding can put more files on one shard: keep full cost.
    expect(cost(["--shard=1/4", "--timings=a.json", root])).toBe(4);
    expect(cost(["--shard=1/4", root], { [TIMINGS_ENV]: "a.json" })).toBe(4);
    expect(cost(["--timings=a.json", "./suite-0.test.ts"])).toBe(0.25);

    // The share reaches the worker count at max(16, workers) files.
    expect(cost(["--parallel=32", ...files.slice(0, 16)])).toBe(16);
    const bigDir = join(root, "big");
    mkdirSync(bigDir);
    for (let i = 0; i < 32; i++)
      writeFileSync(join(bigDir, `b-${i}.test.ts`), "");
    expect(cost(["--parallel=32", bigDir])).toBe(32);

    // A scoped directory scales the same way, and a test-shaped file in a
    // directory Bun ignores still counts, so the estimate stays conservative.
    const smallDir = join(root, "small");
    mkdirSync(smallDir);
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(smallDir, `t-${i}.test.ts`), "");
    }
    expect(cost([smallDir])).toBe(1.25);
    mkdirSync(join(smallDir, "fixtures"));
    writeFileSync(join(smallDir, "fixtures", "ignored.test.ts"), "");
    expect(cost([smallDir])).toBe(1.5);

    // Only a path-like filter narrows the selection: a bare word matches
    // test names or paths anywhere, even when a directory has that name.
    expect(cost(["small"])).toBe(4);
    expect(cost(["nonexistent-filter"])).toBe(4);
    // A preload option is a value, not a positional path.
    expect(cost(["-r", "./setup.ts"])).toBe(4);
    // `-t` takes the next token as its value; the path after it is a path.
    expect(cost(["-t", "--timeout", "./suite-0.test.ts"])).toBe(0.25);

    // A bypassed run takes no slot: its cost skips the file walk.
    expect(cost([smallDir], { CI: "1" })).toBe(4);
    expect(cost([smallDir], { CI: "true" })).toBe(4);
    expect(cost([smallDir], { RESOURCE_LOCK_BYPASS: "1" })).toBe(4);
    expect(
      lockEnv({ LOCK_RUN_COST: "2" }, "linux", files.slice(0, 5), root)
        .LOCK_RUN_COST,
    ).toBe("2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("JIG_TEST_TIMINGS and JIG_TEST_UPDATE_TIMINGS add --timings flags unless caller already set them", () => {
  expect(timingsArgs([], {})).toEqual([]);
  expect(timingsArgs([], { [TIMINGS_ENV]: "a.json, b.json" })).toEqual([
    "--timings=a.json",
    "--timings=b.json",
  ]);
  expect(
    timingsArgs([], {
      [TIMINGS_ENV]: "a.json",
      [UPDATE_TIMINGS_ENV]: "1",
    }),
  ).toEqual(["--timings=a.json", "--update-timings"]);
  expect(
    timingsArgs(["--timings=caller.json"], {
      [TIMINGS_ENV]: "a.json",
      [UPDATE_TIMINGS_ENV]: "1",
    }),
  ).toEqual(["--update-timings"]);
  expect(timingsArgs([], { [UPDATE_TIMINGS_ENV]: "1" })).toEqual([]);
  // A flag-shaped option value (a test name pattern) is its value, not a flag.
  expect(
    timingsArgs(["-t", "--timings=pattern"], {
      [TIMINGS_ENV]: "a.json",
    }),
  ).toEqual(["--timings=a.json"]);
  expect(
    timingsArgs(["--test-name-pattern", "--update-timings"], {
      [TIMINGS_ENV]: "a.json",
      [UPDATE_TIMINGS_ENV]: "1",
    }),
  ).toEqual(["--timings=a.json", "--update-timings"]);
  // A sharded run refuses the shared in-place update of its timing input,
  // and so does an explicit combination on the command line.
  expect(
    timingsArgs(["--shard=2/4"], {
      [TIMINGS_ENV]: "a.json",
      [UPDATE_TIMINGS_ENV]: "1",
    }),
  ).toEqual(["--timings=a.json"]);
  expect(() =>
    timingsArgs(["--shard=1/4", "--timings=a.json", "--update-timings"], {}),
  ).toThrow(/refuses --update-timings with --shard/);
  expect(
    testCommand(["./website/"], "bun", "linux", {
      [TIMINGS_ENV]: "timings.json",
    }),
  ).toEqual([
    "bun",
    "test",
    "--timeout",
    "30000",
    "--parallel=4",
    "--timings=timings.json",
    "./website/",
  ]);
});

test("JIG_TEST_TIMINGS_OUT puts the write target first so sharded runs keep shared input read-only", () => {
  expect(
    timingsArgs(["--shard=2/4"], {
      [TIMINGS_ENV]: "shared.json",
      [TIMINGS_OUT_ENV]: "shard-2.json",
    }),
  ).toEqual([
    "--timings=shard-2.json",
    "--timings=shared.json",
    "--update-timings",
  ]);
  expect(
    timingsArgs(["--shard=1/4"], {
      [TIMINGS_OUT_ENV]: "shard-1.json",
    }),
  ).toEqual(["--timings=shard-1.json", "--update-timings"]);
  expect(
    timingsArgs(["--shard=1/4"], {
      [TIMINGS_ENV]: "same.json",
      [TIMINGS_OUT_ENV]: "same.json",
    }),
  ).toEqual(["--timings=same.json", "--update-timings"]);
  expect(
    lockEnv({
      [TIMINGS_ENV]: "in.json",
      [UPDATE_TIMINGS_ENV]: "1",
      [TIMINGS_OUT_ENV]: "out.json",
      KEEP_ME: "yes",
    }),
  ).toMatchObject({ KEEP_ME: "yes" });
  const scrubbed = withoutTimingsEnv<Record<string, string | undefined>>({
    [TIMINGS_ENV]: "in.json",
    [UPDATE_TIMINGS_ENV]: "1",
    [TIMINGS_OUT_ENV]: "out.json",
    KEEP_ME: "yes",
  });
  expect(scrubbed).toEqual({ KEEP_ME: "yes" });
});

test("prepareTimingsEnv drops unreadable maps and routes JIG_TEST_TIMINGS_OUT through a fresh temp file", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-prep-timings-"));
  try {
    const valid = join(root, "valid.json");
    const corrupt = join(root, "corrupt.json");
    const missing = join(root, "missing.json");
    writeFileSync(
      valid,
      JSON.stringify({ version: 1, files: { "a.test.ts": 10 } }),
    );
    writeFileSync(corrupt, "{broken");
    const warnings: string[] = [];
    const prepared = prepareTimingsEnv(
      {
        [TIMINGS_ENV]: `${valid}, ${missing}, ${corrupt}`,
        [TIMINGS_OUT_ENV]: join(root, "dest/out.json"),
      },
      root,
      ["--shard=1/4"],
      (m) => warnings.push(m),
    );
    expect(prepared.env[TIMINGS_ENV]).toBe(valid);
    expect(prepared.tempOut).toBe(join(root, "timings-out.json"));
    expect(prepared.destOut).toBe(join(root, "dest/out.json"));
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain(corrupt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sharding covers every file once with a full map, partial map, missing map, corrupt map, or none", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-shard-union-"));
  try {
    const files = [
      "a01.test.ts",
      "a02.test.ts",
      "a03.test.ts",
      "a04.test.ts",
      "sub/b01.test.ts",
      "sub/b02.test.ts",
      "sub/b03.test.ts",
      "sub/b04.test.ts",
      "sub/c01.test.ts",
      "sub/c02.test.ts",
      "sub/c03.test.ts",
      "sub/c04.test.ts",
    ];
    const logPath = join(root, "executed.log");
    for (const file of files) {
      const full = join(root, file);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(
        full,
        `import { test, expect } from "bun:test";\nimport { appendFileSync } from "node:fs";\ntest(${JSON.stringify(file)}, () => {\n  appendFileSync(${JSON.stringify(logPath)}, ${JSON.stringify(`${file}\n`)});\n  expect(true).toBe(true);\n});\n`,
      );
    }

    const runSuite = (
      args: string[],
      extraEnv: Record<string, string> = {},
    ) => {
      writeFileSync(logPath, "");
      const result = Bun.spawnSync(
        [process.execPath, SCRIPT, "--parallel=1", ...args],
        {
          cwd: root,
          env: { ...process.env, RESOURCE_LOCK_BYPASS: "1", ...extraEnv },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(result, 0, args.join(" "));
      const executed = readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean);
      return { executed, stderr: result.stderr.toString() };
    };

    const unsharded = runSuite([]).executed.sort();
    expect(unsharded).toEqual([...files].sort());

    const runShards = (extraEnv: Record<string, string> = {}) => {
      const perShard: string[][] = [];
      for (let i = 1; i <= 4; i++) {
        perShard.push(runSuite([`--shard=${i}/4`], extraEnv).executed.sort());
      }
      const combined = perShard.flat();
      // Every file runs at most once (no duplicates) and the union equals the unsharded list.
      expect(combined.length).toBe(unsharded.length);
      expect([...new Set(combined)].sort()).toEqual(unsharded);
      return perShard;
    };

    const baseline = runShards();

    const fullMapPath = join(root, "full-timings.json");
    writeFileSync(
      fullMapPath,
      JSON.stringify({
        version: 1,
        files: Object.fromEntries(
          files.map((file, index) => [
            file,
            index === 0 ? 10_000 : (index + 1) * 500,
          ]),
        ),
      }),
    );
    const fullShards = runShards({ [TIMINGS_ENV]: fullMapPath });
    // Skewed timings must actually move files compared to the unweighted split.
    expect(fullShards).not.toEqual(baseline);

    const partialMapPath = join(root, "partial-timings.json");
    writeFileSync(
      partialMapPath,
      JSON.stringify({
        version: 1,
        files: {
          "a01.test.ts": 10_000,
          "sub/c04.test.ts": 8_000,
          "sub/b02.test.ts": 200,
        },
      }),
    );
    runShards({ [TIMINGS_ENV]: partialMapPath });

    // Missing and corrupt maps must both pass and fall back to today's split.
    const missingShards = runShards({
      [TIMINGS_ENV]: join(root, "does-not-exist.json"),
    });
    expect(missingShards).toEqual(baseline);

    const corruptMapPath = join(root, "corrupt.json");
    writeFileSync(corruptMapPath, "{not valid json");
    const corruptShards = runShards({ [TIMINGS_ENV]: corruptMapPath });
    expect(corruptShards).toEqual(baseline);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sharded JIG_TEST_TIMINGS_OUT captures each shard without mutating shared input and skips failed shards", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-shard-out-"));
  try {
    const files = ["p1.test.ts", "p2.test.ts", "p3.test.ts", "p4.test.ts"];
    for (const file of files) {
      writeFileSync(
        join(root, file),
        `import { test, expect } from "bun:test";\ntest(${JSON.stringify(file)}, () => expect(true).toBe(true));\n`,
      );
    }
    const inputPath = join(root, "shared-in.json");
    const initialInput = JSON.stringify({
      version: 1,
      files: {
        "p1.test.ts": 500,
        "p2.test.ts": 500,
        "p3.test.ts": 500,
        "p4.test.ts": 500,
      },
    });
    writeFileSync(inputPath, initialInput);

    const partsDir = join(root, "parts");
    for (const shard of [1, 2]) {
      const outPath = join(partsDir, `shard-${shard}.json`);
      const res = Bun.spawnSync(
        [process.execPath, SCRIPT, "--parallel=1", `--shard=${shard}/2`],
        {
          cwd: root,
          env: {
            ...process.env,
            RESOURCE_LOCK_BYPASS: "1",
            [TIMINGS_ENV]: inputPath,
            [TIMINGS_OUT_ENV]: outPath,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(res, 0);
      expect(existsSync(outPath)).toBe(true);
    }
    // Shared input stays byte-for-byte unchanged across all shards.
    expect(readFileSync(inputPath, "utf8")).toBe(initialInput);

    const merged = mergeTimings({ inputs: [partsDir] });
    expect(merged.partsRead).toBe(2);
    expect(Object.keys(merged.map.files).sort()).toEqual(files);

    // A failing test run must not publish a timings output file.
    writeFileSync(
      join(root, "failing.test.ts"),
      `import { test, expect } from "bun:test";\ntest("boom", () => expect(1).toBe(2));\n`,
    );
    const failOut = join(root, "failed-out.json");
    const failed = Bun.spawnSync(
      [process.execPath, SCRIPT, "--parallel=1", "./failing.test.ts"],
      {
        cwd: root,
        env: {
          ...process.env,
          RESOURCE_LOCK_BYPASS: "1",
          [TIMINGS_OUT_ENV]: failOut,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(failed, 1);
    expect(existsSync(failOut)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a run says who holds the lock, waits LOCK_TIMEOUT for a live holder and gives up with the lock's status", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-lock-"));
  try {
    holdLock(root);
    const result = Bun.spawnSync([process.execPath, SCRIPT], {
      env: contended({ LOCK_ROOT: root, LOCK_TIMEOUT: "0", LOCK_SLOTS: "1" }),
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 3);
    const stderr = result.stderr.toString();
    expect(stderr).toContain(
      `resource lock: waiting for 'heavy' (held by pid ${process.pid}`,
    );
    expect(stderr).toContain("could not acquire lock 'heavy' within 0s");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the suite tripwire refuses an entirely skipped shard and preserves test failures", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-executed-"));
  try {
    for (const [body, status] of [
      ['test.skip("skipped", () => {});', 1],
      ['test("ran", () => expect(true).toBe(true));', 0],
      ['test("failed", () => expect(true).toBe(false));', 1],
    ] as const) {
      writeFileSync(
        join(root, "suite.test.ts"),
        `import { test, expect } from "bun:test";\n${body}\n`,
      );
      const result = Bun.spawnSync(
        [process.execPath, SCRIPT, "--shard=1/1", "./suite.test.ts"],
        {
          cwd: root,
          env: { ...process.env, RESOURCE_LOCK_BYPASS: "1" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(result, status, body);
      if (body.includes("test.skip"))
        expect(result.stderr.toString()).toContain(
          "0 of 1 test case(s) executed",
        );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("duration check reports file durations and scrubs its env vars from child tests", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-duration-runner-"));
  try {
    writeFileSync(
      join(root, "check-env.test.ts"),
      `import { expect, test } from "bun:test";
test("scrubbed", () => {
  expect(process.env.JIG_TEST_DURATION_CHECK).toBeUndefined();
  expect(process.env.JIG_TEST_DURATION_BASELINE).toBeUndefined();
});
`,
    );
    const baseline = join(root, "baseline.yaml");
    writeFileSync(baseline, "version: 1\nfiles: []\n");
    const result = Bun.spawnSync(
      [process.execPath, SCRIPT, "--shard=1/1", "./check-env.test.ts"],
      {
        cwd: root,
        env: {
          ...process.env,
          RESOURCE_LOCK_BYPASS: "1",
          JIG_TEST_DURATION_CHECK: "1",
          JIG_TEST_DURATION_BASELINE: baseline,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(result, 0, "duration check via scripts/test.ts");
    expect(result.stdout.toString()).toMatch(
      /test-durations: 1 test file\(s\)\n\s+\d+\.\d{2}s {2}check-env\.test\.ts/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
