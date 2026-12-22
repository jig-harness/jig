import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "./test-helpers/windows-skip.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PRELOAD = join(ROOT, "lib/test-reap-children-bun-preload.ts");
const TARGETED_SUITES = [
  "plugin/shared/__tests__",
  "tools/drive-pr/__tests__",
] as const;

interface ReapStats {
  hasSpawned: boolean;
  shellApplied?: boolean;
  workerStarted?: boolean;
  liveAsyncChildren: number;
  captureCalls: number;
  reapCalls: number;
  reapSucceeded: boolean | null;
}

interface ProbeResult {
  stats: ReapStats;
  stderr: string;
}

function runProbe(
  name: string,
  body: (dir: string) => string,
  cwd = ROOT,
  envOverrides: Record<string, string> = {},
): ProbeResult {
  const dir = mkdtempSync(join(tmpdir(), `jig-test-reap-${name}-`));
  const statsFile = join(dir, "stats.json");
  const probe = join(dir, "probe.test.ts");
  writeFileSync(probe, body(dir));
  try {
    const run = Bun.spawnSync([process.execPath, "test", probe], {
      cwd,
      env: { ...process.env, ...envOverrides, JIG_TEST_REAP_STATS: statsFile },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expectSpawnExit(run, 0, name);
    if (!existsSync(statsFile))
      throw new Error(
        `test-reap preload did not write telemetry for ${name} in ${cwd}`,
      );
    return {
      stats: JSON.parse(readFileSync(statsFile, "utf8")) as ReapStats,
      stderr: run.stderr.toString(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs an idle probe under a fixture `bunfig.toml` naming `preloads`. */
function runPreloadProbe(
  name: string,
  preloads: (dir: string) => string[],
  setup: (dir: string) => void,
  bunArgs: (dir: string) => string[] = () => [],
): ReapStats {
  const dir = mkdtempSync(join(tmpdir(), `jig-test-reap-${name}-`));
  const statsFile = join(dir, "stats.json");
  try {
    setup(dir);
    writeFileSync(
      join(dir, "bunfig.toml"),
      `[test]\npreload = [${preloads(dir)
        .map((path) => JSON.stringify(path))
        .join(", ")}]\n`,
    );
    writeFileSync(
      join(dir, "probe.test.ts"),
      `import { expect, test } from "bun:test";
test("pure js", () => {
  expect(1 + 1).toBe(2);
});
`,
    );
    const run = Bun.spawnSync(
      [process.execPath, ...bunArgs(dir), "test", "probe.test.ts"],
      {
        cwd: dir,
        env: { ...process.env, JIG_TEST_REAP_STATS: statsFile },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    expectSpawnExit(run, 0, name);
    return JSON.parse(readFileSync(statsFile, "utf8")) as ReapStats;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("teardown read still runs when a preload ahead of the observer starts a child", () => {
  const stats = runPreloadProbe(
    "earlier-preload",
    (dir) => [join(dir, "spawn-child.ts"), PRELOAD],
    (dir) => {
      writeFileSync(
        join(dir, "spawn-child.ts"),
        `Bun.spawnSync([process.execPath, "-e", ""]);\n`,
      );
    },
  );
  // The child started before the observer ran: no launch was observed, but
  // the startup coverage is unknown, so the teardown read runs.
  expect(stats).toMatchObject({
    hasSpawned: false,
    reapCalls: 1,
    reapSucceeded: true,
  });
});

test("teardown read still runs when an explicit config loads a preload ahead of the observer", () => {
  const stats = runPreloadProbe(
    "explicit-config",
    () => [PRELOAD],
    (dir) => {
      writeFileSync(
        join(dir, "spawn-child.ts"),
        `Bun.spawnSync([process.execPath, "-e", ""]);\n`,
      );
      writeFileSync(
        join(dir, "explicit.toml"),
        `[test]\npreload = [${JSON.stringify(join(dir, "spawn-child.ts"))}, ${JSON.stringify(PRELOAD)}]\n`,
      );
    },
    (dir) => [`--config=${join(dir, "explicit.toml")}`],
  );
  // The working directory's config lists the observer first, but the run
  // loaded another: what ran first is read from the run, not from that file.
  expect(stats).toMatchObject({
    hasSpawned: false,
    reapCalls: 1,
    reapSucceeded: true,
  });
});

test("a wrapper that cannot be installed keeps observation incomplete and the teardown read", () => {
  const stats = runPreloadProbe(
    "unwritable-worker",
    (dir) => [join(dir, "freeze-worker.ts"), PRELOAD],
    (dir) => {
      writeFileSync(
        join(dir, "freeze-worker.ts"),
        `Object.defineProperty(globalThis, "Worker", { value: globalThis.Worker, writable: false, configurable: true });\n`,
      );
    },
  );
  expect(stats).toMatchObject({
    hasSpawned: false,
    reapCalls: 1,
    reapSucceeded: true,
  });
});

test("teardown read is skipped when a file runs no spawn, shell or worker", () => {
  const { stats } = runProbe(
    "idle",
    () => `import { expect, test } from "bun:test";
test("pure js", () => {
  expect(1 + 1).toBe(2);
});
`,
  );
  expect(stats).toMatchObject({
    hasSpawned: false,
    shellApplied: false,
    workerStarted: false,
    captureCalls: 0,
    reapCalls: 0,
    reapSucceeded: null,
  });
});

test("teardown read runs after a spawn", () => {
  const { stats, stderr } = runProbe(
    "spawn",
    () => `import { test } from "bun:test";
test("spawns a child", () => {
  Bun.spawnSync([process.execPath, "-e", ""]);
});
`,
  );
  expect(stderr).not.toContain(
    "test-reap: the process table could not be read",
  );
  expect(stats).toMatchObject({
    hasSpawned: true,
    reapCalls: 1,
    reapSucceeded: true,
  });
});

test("teardown read runs after a shell command", () => {
  const { stats } = runProbe(
    "shell",
    () => `import { test } from "bun:test";
test("uses Bun.$", async () => {
  await Bun.$\`${process.execPath} -e ""\`.quiet();
});
`,
  );
  expect(stats).toMatchObject({
    hasSpawned: true,
    shellApplied: true,
    reapCalls: 1,
    reapSucceeded: true,
  });
});

test("teardown read runs after a node:worker_threads worker even once it has exited", () => {
  const { stats } = runProbe("node-worker", (dir) => {
    const workerFile = join(dir, "worker.js");
    writeFileSync(workerFile, "process.exit(0);\n");
    return `import { test } from "bun:test";
import { Worker } from "node:worker_threads";
test("starts a node worker", async () => {
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(${JSON.stringify(workerFile)});
    worker.once("exit", () => resolve());
    worker.once("error", reject);
  });
});
`;
  });
  expect(stats).toMatchObject({
    hasSpawned: true,
    workerStarted: true,
    reapCalls: 1,
    reapSucceeded: true,
  });
});

test("teardown read runs after a global Worker even once it has exited", () => {
  const { stats } = runProbe("web-worker", (dir) => {
    const workerFile = join(dir, "worker.js");
    writeFileSync(workerFile, "self.postMessage('done');\n");
    return `import { test } from "bun:test";
test("starts a web worker", async () => {
  await new Promise<void>((resolve) => {
    const worker = new Worker(${JSON.stringify(workerFile)});
    worker.addEventListener("close", () => resolve(), { once: true });
    worker.addEventListener("message", () => {
      worker.terminate();
    }, { once: true });
  });
});
`;
  });
  expect(stats).toMatchObject({
    hasSpawned: true,
    workerStarted: true,
    reapCalls: 1,
    reapSucceeded: true,
  });
});

test.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "replaces ps on PATH to simulate an unreadable process table",
  ),
)("teardown telemetry records a failed process-table read", () => {
  const binDir = mkdtempSync(join(tmpdir(), "jig-test-reap-fail-ps-"));
  const fakePs = join(binDir, "ps");
  writeFileSync(fakePs, "#!/bin/sh\nexit 1\n");
  chmodSync(fakePs, 0o755);
  try {
    const { stats, stderr } = runProbe(
      "failed-ps",
      () => `import { test } from "bun:test";
test("spawns a child", () => {
  Bun.spawnSync([process.execPath, "-e", ""]);
});
`,
      ROOT,
      { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
    );
    expect(stderr).toContain(
      "test-reap: the process table could not be read; processes a test left running were not reaped",
    );
    expect(stats).toMatchObject({
      hasSpawned: true,
      reapCalls: 1,
      reapSucceeded: false,
    });
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});

for (const suite of TARGETED_SUITES) {
  test(`${suite} loads the reap preload first and skips idle teardown reads`, () => {
    const { stats } = runProbe(
      `idle-${suite.replaceAll("/", "-")}`,
      () => `import { expect, test } from "bun:test";
test("pure js", () => {
  expect(1 + 1).toBe(2);
});
`,
      join(ROOT, suite),
    );
    expect(stats).toMatchObject({
      hasSpawned: false,
      shellApplied: false,
      workerStarted: false,
      captureCalls: 0,
      reapCalls: 0,
      reapSucceeded: null,
    });
  });

  test(`${suite} runs the teardown reap read after a spawn`, () => {
    const { stats, stderr } = runProbe(
      `spawn-${suite.replaceAll("/", "-")}`,
      () => `import { test } from "bun:test";
test("spawns a child", () => {
  Bun.spawnSync([process.execPath, "-e", ""]);
});
`,
      join(ROOT, suite),
    );
    expect(stderr).not.toContain(
      "test-reap: the process table could not be read",
    );
    expect(stats).toMatchObject({
      hasSpawned: true,
      reapCalls: 1,
      reapSucceeded: true,
    });
  });
}
