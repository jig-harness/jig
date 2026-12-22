import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hostEnv } from "../../../lib/test-helpers/host-env.ts";
import { run } from "../proc.ts";
import { processTable } from "../process-table.ts";
import {
  createProcessRegistry,
  PROCESS_REGISTRY_ENV,
} from "../process-registry.ts";
import { windowsProcessLifecycle } from "../windows-process.ts";

const shared = resolve(import.meta.dir, "..");

interface NestedFixture {
  dir: string;
  middle: string;
  outer: string;
  pidFile: string;
  marker: string;
}

function nestedFixture(): NestedFixture {
  const dir = mkdtempSync(join(tmpdir(), "jig-proc-nested-"));
  const pidFile = join(dir, "grandchild.pid");
  const marker = join(dir, "completed");
  const middle = join(dir, "middle.ts");
  const outer = join(dir, "outer.ts");
  writeFileSync(
    middle,
    `import { registerSignalHandler } from ${JSON.stringify(join(shared, "cleanup.ts"))};
import { run } from ${JSON.stringify(join(shared, "proc.ts"))};
registerSignalHandler(() => {
  const until = Date.now() + 3000;
  while (Date.now() < until) {}
});
const result = await run(
  ["sh", "-c", 'echo $$ > "$1"; trap "" TERM; sleep 30; echo completed > "$2"', "sh", ${JSON.stringify(pidFile)}, ${JSON.stringify(marker)}],
  { timeoutSec: 60 },
);
process.exit(result.code);
`,
  );
  writeFileSync(
    outer,
    `import { run } from ${JSON.stringify(join(shared, "proc.ts"))};
const result = await run([process.execPath, ${JSON.stringify(middle)}], { timeoutSec: 60 });
process.exit(result.code);
`,
  );
  return { dir, middle, outer, pidFile, marker };
}

async function waitForPid(path: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const text = readFileSync(path, "utf8").trim();
      if (/^\d+$/.test(text)) return Number(text);
    } catch {
      // The nested command has not written its pid yet.
    }
    if (Date.now() >= deadline)
      throw new Error(`timed out waiting for the nested pid in ${path}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

async function goneWithin(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await processTable();
    if (rows === null) throw new Error("the process table could not be read");
    if (!rows.some((row) => row.pid === pid && !row.stat.startsWith("Z")))
      return true;
    if (Date.now() >= deadline) return false;
    await new Promise((done) => setTimeout(done, 50));
  }
}

function killLeftover(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The nested process is already gone.
    }
  }
}

test.skipIf(process.platform === "win32")(
  "aborting a deadlined run ends nested deadlined levels when the middle cannot relay",
  async () => {
    const fixture = nestedFixture();
    const controller = new AbortController();
    const pending = run([process.execPath, fixture.outer], {
      timeoutSec: 60,
      signal: controller.signal,
      reapGroup: true,
    });
    let grandchild: number | undefined;
    try {
      grandchild = await waitForPid(fixture.pidFile, 15_000);
      controller.abort();
      const done = await pending;
      expect(done.timedOut).toBe(false);
      expect(done.code).not.toBe(0);
      expect(await goneWithin(grandchild, 1500)).toBe(true);
      expect(existsSync(fixture.marker)).toBe(false);
    } finally {
      controller.abort();
      await pending;
      if (grandchild !== undefined) killLeftover(grandchild);
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "a signal to the outermost deadlined run ends nested deadlined levels when the middle cannot relay",
  async () => {
    const fixture = nestedFixture();
    const outer = Bun.spawn([process.execPath, fixture.outer], {
      env: hostEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    let grandchild: number | undefined;
    try {
      grandchild = await waitForPid(fixture.pidFile, 15_000);
      process.kill(outer.pid, "SIGTERM");
      await outer.exited;
      expect(await goneWithin(grandchild, 1500)).toBe(true);
      expect(existsSync(fixture.marker)).toBe(false);
    } finally {
      try {
        outer.kill("SIGKILL");
      } catch {
        // The outer command already exited.
      }
      if (grandchild !== undefined) killLeftover(grandchild);
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test("the Windows tree cancellation reaches a nested deadlined level before any middle relay", async () => {
  const fixture = nestedFixture();
  const lifecycle = resolve(shared, "windows-process.ts");
  const proc = resolve(shared, "proc.ts");
  writeFileSync(
    fixture.middle,
    `import { mock } from "bun:test";
const lifecyclePath = ${JSON.stringify(lifecycle)};
const original = (await import(lifecyclePath)).windowsProcessLifecycle;
mock.module(lifecyclePath, () => ({ windowsProcessLifecycle(env) {
  const platform = process.platform;
  try {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    return original(env);
  } finally {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  }
}}));
const { run } = await import(${JSON.stringify(proc)});
const grandchild = ${JSON.stringify(
      `const {writeFileSync}=require("node:fs");writeFileSync(${JSON.stringify(fixture.pidFile)},String(process.pid));process.on("SIGTERM",()=>{});setInterval(()=>{},1000);`,
    )};
const result = await run([process.execPath, "-e", grandchild], { timeoutSec: 60 });
process.exit(result.code);
`,
  );
  const parent = createProcessRegistry();
  const platform = process.platform;
  let scope: ReturnType<typeof windowsProcessLifecycle>;
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
  try {
    scope = windowsProcessLifecycle({
      ...hostEnv,
      [PROCESS_REGISTRY_ENV]: parent.dir,
    });
  } finally {
    Object.defineProperty(process, "platform", {
      value: platform,
      configurable: true,
    });
  }
  const middle = spawn(process.execPath, [fixture.middle], {
    env: { ...hostEnv, [PROCESS_REGISTRY_ENV]: scope.dir },
    stdio: "ignore",
    windowsHide: true,
  });
  scope.bind(middle);
  let grandchild: number | undefined;
  try {
    grandchild = await waitForPid(fixture.pidFile, 20_000);
    expect(
      await scope.stop(
        middle.pid,
        0,
        () => middle.exitCode === null && middle.signalCode === null,
      ),
    ).toBe(true);
    expect(await goneWithin(grandchild, 5000)).toBe(true);
  } finally {
    try {
      middle.kill("SIGKILL");
    } catch {
      // The middle command already exited.
    }
    if (grandchild !== undefined) killLeftover(grandchild);
    scope.dispose();
    parent.dispose();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}, 60_000);
