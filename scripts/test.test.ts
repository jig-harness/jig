import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import {
  DEFAULT_LOCK_TIMEOUT,
  lockEnv,
  TIMINGS_ENV,
  testCommand,
  timingsArgs,
  UPDATE_TIMINGS_ENV,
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
    testCommand(["--shard=2/4", "./tools/drive-pr/"], "bun", "win32"),
  ).toEqual([
    "bun",
    "test",
    "--timeout",
    "30000",
    "--parallel=1",
    "--shard=2/4",
    "./tools/drive-pr/",
  ]);
});

test("a list of files stands in for the shard and the paths, and leaves every other argument", () => {
  const extra = [
    "--shard",
    "2/4",
    "--path-ignore-patterns=dist/**",
    "./tools/drive-pr/",
    "-t",
    "--shard=1/2",
    "--parallel",
    "2",
    "--",
    "--shard=3/4",
  ];
  const env = { [TIMINGS_ENV]: "map.json", [UPDATE_TIMINGS_ENV]: "1" };
  expect(testCommand(extra, "bun", "linux", env, "/tmp/files.txt")).toEqual([
    "bun",
    "test",
    "--timeout",
    "30000",
    "--parallel=4",
    "--timings=map.json",
    "--path-ignore-patterns=dist/**",
    "-t",
    "--shard=1/2",
    "--parallel",
    "2",
    "--files-from=/tmp/files.txt",
    "--",
    "--shard=3/4",
  ]);
});

test("the wait defaults to an hour and yields to the caller's LOCK_TIMEOUT", () => {
  expect(lockEnv({}).LOCK_TIMEOUT).toBe(DEFAULT_LOCK_TIMEOUT);
  expect(lockEnv({ LOCK_TIMEOUT: "5" }).LOCK_TIMEOUT).toBe("5");
  expect(lockEnv({ LOCK_TIMEOUT: "" }).LOCK_TIMEOUT).toBe(DEFAULT_LOCK_TIMEOUT);
});

test("lockEnv defaults NO_COLOR=1 so parallel workers stay plain on a TTY, while keeping caller values", () => {
  expect(lockEnv({}).NO_COLOR).toBe("1");
  expect(lockEnv({ NO_COLOR: "" }).NO_COLOR).toBe("");
  expect(lockEnv({ NO_COLOR: "0" }).NO_COLOR).toBe("0");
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
  expect(cost(["--files-from", "--parallel=2"])).toBe("4");
  expect(cost(["--environment", "--parallel=2"])).toBe("4");
  expect(cost(["--globals", "--parallel=2"])).toBe("4");
  expect(cost(["--parallel-delay", "--parallel=2"])).toBe("4");
  expect(cost(["--reporter-junit-suites", "--parallel=2"])).toBe("4");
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

test("the suite tripwire refuses an entirely skipped full suite and preserves test failures", () => {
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
      const result = Bun.spawnSync([process.execPath, SCRIPT, "--shard=1/1"], {
        cwd: root,
        env: { ...process.env, RESOURCE_LOCK_BYPASS: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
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

test("only a local targeted run can leave all its self-skipped tests to CI", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-targeted-"));
  try {
    writeFileSync(
      join(root, "suite.test.ts"),
      `import { test, expect } from "bun:test";
test.skip("skipped", () => {});
`,
    );
    writeFileSync(
      join(root, "nested.test.ts"),
      `import { describe, test } from "bun:test";\ndescribe("nested", () => {
  test.skip("nested skip", () => {});
});\n`,
    );
    const selected = ["./suite.test.ts", "./nested.test.ts"];
    for (const [label, args, ci, status] of [
      ["local targeted", selected, "", 0],
      ["CI targeted", selected, "true", 1],
      ["full suite", [], "", 1],
      ["explicit full suite", ["./"], "", 1],
      ["sharded suite", ["--shard=1/1", ...selected], "", 1],
      ["name-filtered suite", [...selected, "-t", "^skipped$"], "", 1],
      ["unmatched tests", [...selected, "-t", "missing name"], "", 1],
    ] as const) {
      const result = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
        cwd: root,
        env: {
          ...process.env,
          CI: ci,
          JIG_TEST_DURATION_CHECK: "0",
          RESOURCE_LOCK_BYPASS: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(result, status, label);
      const stdout = result.stdout.toString();
      if (status === 0) {
        expect(stdout).toMatch(
          /0 of 2 test case\(s\) executed \(2 skipped\); left to CI: (nested\.test\.ts suite\.test\.ts|suite\.test\.ts nested\.test\.ts)$/m,
        );
      } else {
        expect(stdout).not.toContain("left to CI:");
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a successful local targeted run reads and parses its report once", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-test-report-once-"));
  try {
    writeFileSync(
      join(root, "suite.test.ts"),
      'import { test, expect } from "bun:test";\ntest("runs", () => expect(true).toBe(true));\n',
    );
    const baseline = join(root, "baseline.yaml");
    writeFileSync(baseline, "version: 1\nfiles: []\n");
    const preload = join(root, "observe-report.ts");
    const parser = new URL("../plugin/shared/junit-report.ts", import.meta.url);
    writeFileSync(
      preload,
      `import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { basename } from "node:path";
import * as junit from ${JSON.stringify(parser.href)};
const read = spyOn(fs, "readFileSync");
const parse = spyOn(junit, "parseJunitReport");
process.on("exit", () => {
  const reads = read.mock.calls.filter(([path]) =>
    typeof path === "string" && basename(path) === "junit.xml"
  ).length;
  console.log("JUnit reads and parses:", reads, parse.mock.calls.length);
});
`,
    );
    const result = Bun.spawnSync(
      [process.execPath, "--preload", preload, SCRIPT, "./suite.test.ts"],
      {
        cwd: root,
        env: {
          ...contended({}),
          RESOURCE_LOCK_BYPASS: "1",
          JIG_TEST_DURATION_CHECK: "1",
          JIG_TEST_DURATION_BASELINE: baseline,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(result, 0, "local targeted suite with durations enabled");
    const output = result.stdout.toString();
    expect(output).toContain("1 of 1 test case(s) executed");
    expect(output).toContain("test-durations: 1 test file(s)");
    expect(output).toMatch(/^JUnit reads and parses: 1 1$/m);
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
