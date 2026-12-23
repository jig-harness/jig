import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { processTable } from "../process-table.ts";
import { run as driveRun } from "../drive/proc.ts";
import { run } from "../proc.ts";

const RUNNERS = [
  ["plugin", run],
  ["drive", driveRun],
] as const;

async function waitForPid(path: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const text = readFileSync(path, "utf8").trim();
      if (/^\d+$/.test(text)) return Number(text);
    } catch {
      // The child has not written its pid yet.
    }
    if (Date.now() >= deadline)
      throw new Error(`timed out waiting for the pid in ${path}`);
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
      // The process is already gone.
    }
  }
}

test.skipIf(process.platform !== "linux")(
  "an interruptible command inheriting terminal stdin keeps its controlling terminal",
  () => {
    const proc = JSON.stringify(new URL("../proc.ts", import.meta.url).href);
    const runner = `import { run } from ${proc};
      const done = await run(["sh", "-c", ": < /dev/tty"], {
        stdinInherit: true,
        signal: new AbortController().signal,
      });
      process.stderr.write(done.stderr);
      process.exitCode = done.code;`;
    const result = Bun.spawnSync(
      ["script", "-qec", 'exec "$TEST_BUN" -e "$TEST_RUNNER"', "/dev/null"],
      {
        env: {
          ...process.env,
          TEST_BUN: process.execPath,
          TEST_RUNNER: runner,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    expectSpawnExit(result, 0);
  },
);

test.skipIf(process.platform === "win32").each(RUNNERS)(
  "an abort of the %s runner ends a child that ignores SIGTERM, without waiting for its deadline",
  async (_, run) => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = run(
      ["sh", "-c", "trap '' TERM; while :; do sleep 1; done"],
      {
        timeoutSec: 60,
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 200);
    const done = await pending;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(done.timedOut).toBe(false);
    expect(done.code).not.toBe(0);
  },
);

test
  .skipIf(process.platform === "win32")
  .each(
    RUNNERS.flatMap(([name, run]) =>
      (["an abort", "an absolute deadline"] as const).map(
        (end) => [end, name, run] as const,
      ),
    ),
  )(
  "%s alone on the %s runner ends a descendant of the child too",
  async (end, _, run) => {
    const dir = mkdtempSync(join(tmpdir(), "jig-proc-abort-group-"));
    const pidFile = join(dir, "descendant.pid");
    const controller = new AbortController();
    const ownGroup = (await processTable())?.find(
      (row) => row.pid === process.pid,
    )?.pgid;
    expect(ownGroup).toBeDefined();
    let descendant: number | undefined;
    try {
      const pending = run(
        [
          "sh",
          "-c",
          'sleep 30 & echo $! > "$1"; trap "" TERM; wait',
          "sh",
          pidFile,
        ],
        end === "an abort"
          ? { signal: controller.signal }
          : { deadlineAt: Date.now() + 1_000 },
      );
      descendant = await waitForPid(pidFile, 10_000);
      const group = (await processTable())?.find(
        (row) => row.pid === descendant,
      )?.pgid;
      expect(group).not.toBe(ownGroup);
      controller.abort();
      const done = await pending;
      expect(done.timedOut).toBe(end !== "an abort");
      expect(await goneWithin(descendant, 1500)).toBe(true);
    } finally {
      if (descendant !== undefined) killLeftover(descendant);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
