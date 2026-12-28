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
import { run as driveRun, type RunHandle } from "../drive/proc.ts";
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

test.skipIf(process.platform === "win32")(
  "escalation ends a detached group started during the SIGTERM grace window",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-proc-late-"));
    const readyFile = join(dir, "ready");
    const latePidFile = join(dir, "late.pid");
    const marker = join(dir, "completed");
    const script = join(dir, "late-spawner.ts");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";
import { run } from ${JSON.stringify(join(shared, "proc.ts"))};
process.on("SIGTERM", () => {
  void run(
    ["sh", "-c", 'echo $$ > "$1"; trap "" TERM; sleep 30; echo completed > "$2"', "sh", ${JSON.stringify(latePidFile)}, ${JSON.stringify(marker)}],
    { timeoutSec: 60 },
  );
});
writeFileSync(${JSON.stringify(readyFile)}, "ready");
setInterval(() => {}, 1000);
`,
    );
    const controller = new AbortController();
    const pending = run([process.execPath, script], {
      timeoutSec: 60,
      signal: controller.signal,
      env: { ...hostEnv, RRC_DEADLINE_GRACE_MS: "500" },
    });
    let latePid: number | undefined;
    try {
      const deadline = Date.now() + 15_000;
      while (!existsSync(readyFile)) {
        if (Date.now() >= deadline)
          throw new Error("timed out waiting for late-spawner readiness");
        await Bun.sleep(25);
      }
      controller.abort();
      latePid = await waitForPid(latePidFile, 10_000);
      await pending;
      expect(await goneWithin(latePid, 1500)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      controller.abort();
      await pending;
      if (latePid !== undefined) killLeftover(latePid);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "cancelling after the group leader exits still ends nested detached groups of surviving members",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-proc-leader-exit-"));
    const memberPidFile = join(dir, "member.pid");
    const nestedPidFile = join(dir, "nested.pid");
    const leaderDoneFile = join(dir, "leader.done");
    const marker = join(dir, "completed");
    const memberScript = join(dir, "member.ts");
    const leaderScript = join(dir, "leader.ts");
    writeFileSync(
      memberScript,
      `import { writeFileSync } from "node:fs";
import { run } from ${JSON.stringify(join(shared, "proc.ts"))};
writeFileSync(${JSON.stringify(memberPidFile)}, String(process.pid));
process.on("SIGTERM", () => {});
const result = await run(
  ["sh", "-c", 'echo $$ > "$1"; trap "" TERM; sleep 30; echo completed > "$2"', "sh", ${JSON.stringify(nestedPidFile)}, ${JSON.stringify(marker)}],
  { timeoutSec: 60 },
);
process.exit(result.code);
`,
    );
    writeFileSync(
      leaderScript,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const member = spawn(process.execPath, [${JSON.stringify(memberScript)}], {
  stdio: ["ignore", "inherit", "inherit"],
});
member.unref();
writeFileSync(${JSON.stringify(leaderDoneFile)}, String(process.pid));
process.exit(0);
`,
    );
    const controller = new AbortController();
    const pending = run([process.execPath, leaderScript], {
      timeoutSec: 60,
      signal: controller.signal,
    });
    let leaderPid: number | undefined;
    let memberPid: number | undefined;
    let nestedPid: number | undefined;
    try {
      leaderPid = await waitForPid(leaderDoneFile, 15_000);
      memberPid = await waitForPid(memberPidFile, 15_000);
      nestedPid = await waitForPid(nestedPidFile, 15_000);
      expect(await goneWithin(leaderPid, 5_000)).toBe(true);
      controller.abort();
      await pending;
      expect(await goneWithin(memberPid, 1500)).toBe(true);
      expect(await goneWithin(nestedPid, 1500)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      controller.abort();
      await pending;
      if (memberPid !== undefined) killLeftover(memberPid);
      if (nestedPid !== undefined) killLeftover(nestedPid);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "drive stop() witnesses captured detached descendants before confirming and clearing SIGKILL escalation",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-drive-stop-nested-"));
    const nestedPidFile = join(dir, "nested.pid");
    const marker = join(dir, "completed");
    const leaderScript = join(dir, "leader.ts");
    // The detached grandchild inherits stdout/stderr so 'close' does not fire
    // when the leader exits promptly on SIGTERM, and traps SIGTERM so only the
    // scheduled SIGKILL escalation can end it.
    writeFileSync(
      leaderScript,
      `import { spawn } from "node:child_process";
const child = spawn(
  "sh",
  ["-c", 'echo $$ > "$1"; trap "" TERM; sleep 30; echo completed > "$2"', "sh", ${JSON.stringify(nestedPidFile)}, ${JSON.stringify(marker)}],
  { detached: true, stdio: ["ignore", "inherit", "inherit"] },
);
child.unref();
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );
    let handle: RunHandle | undefined;
    const pending = driveRun([process.execPath, leaderScript], {
      detached: true,
      env: hostEnv,
      onSpawn: (h) => {
        handle = h;
      },
    });
    let nestedPid: number | undefined;
    try {
      nestedPid = await waitForPid(nestedPidFile, 15_000);
      const confirmed = await (handle as RunHandle).stop();
      expect(confirmed).toBe(true);
      // Immediately upon stop() confirming true, the detached descendant must
      // already be gone (not left alive after cancelling the SIGKILL timer).
      const rows = await processTable();
      expect(rows).not.toBeNull();
      expect(
        rows?.some((r) => r.pid === nestedPid && !r.stat.startsWith("Z")),
      ).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (nestedPid !== undefined) killLeftover(nestedPid);
      await pending;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
