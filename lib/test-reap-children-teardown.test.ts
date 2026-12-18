import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

interface ReapStats {
  hasSpawned: boolean;
  shellApplied?: boolean;
  workerStarted?: boolean;
  liveAsyncChildren: number;
  captureCalls: number;
  reapCalls: number;
}

function runProbe(name: string, body: (dir: string) => string): ReapStats {
  const dir = mkdtempSync(join(tmpdir(), `jig-test-reap-${name}-`));
  const statsFile = join(dir, "stats.json");
  const probe = join(dir, "probe.test.ts");
  writeFileSync(probe, body(dir));
  try {
    const run = Bun.spawnSync([process.execPath, "test", probe], {
      cwd: ROOT,
      env: { ...process.env, JIG_TEST_REAP_STATS: statsFile },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expectSpawnExit(run, 0, name);
    return JSON.parse(readFileSync(statsFile, "utf8")) as ReapStats;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("teardown read is skipped when a file runs no spawn, shell or worker", () => {
  const stats = runProbe(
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
  });
});

test("teardown read runs after a spawn", () => {
  const stats = runProbe(
    "spawn",
    () => `import { test } from "bun:test";
test("spawns a child", () => {
  Bun.spawnSync([process.execPath, "-e", ""]);
});
`,
  );
  expect(stats).toMatchObject({
    hasSpawned: true,
    reapCalls: 1,
  });
});

test("teardown read runs after a shell command", () => {
  const stats = runProbe(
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
  });
});

test("teardown read runs after a node:worker_threads worker even once it has exited", () => {
  const stats = runProbe("node-worker", (dir) => {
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
  });
});

test("teardown read runs after a global Worker even once it has exited", () => {
  const stats = runProbe("web-worker", (dir) => {
    const workerFile = join(dir, "worker.js");
    writeFileSync(workerFile, "self.postMessage('done'); self.close();\n");
    return `import { test } from "bun:test";
test("starts a web worker", async () => {
  await new Promise<void>((resolve) => {
    const worker = new Worker(${JSON.stringify(workerFile)});
    worker.addEventListener("close", () => resolve(), { once: true });
    worker.addEventListener("message", () => {
      worker.terminate();
      resolve();
    }, { once: true });
  });
});
`;
  });
  expect(stats).toMatchObject({
    hasSpawned: true,
    workerStarted: true,
    reapCalls: 1,
  });
});
