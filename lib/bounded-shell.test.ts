import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { runShell, timeoutSec } from "./bounded-shell.ts";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "./test-helpers/expect-spawn-exit.ts";
import { DRAIN_GRACE_MS } from "./tree-root.ts";

const cwd = tmpdir();

test("a command past its deadline is killed and reported as timed out", async () => {
  const started = Date.now();
  const result = await runShell("sleep 30", { cwd, timeoutSec: 0.5 });
  expect(result.timedOut).toBe(true);
  expect(result.exitCode).toBe(-1);
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("a command the shell cannot parse is reported, not thrown", async () => {
  const result = await runShell("echo (", { cwd });
  expect(result.cannotParse).toBe(true);
  expect(result.timedOut).toBe(false);
});

test("an ordinary command keeps its exit code and output", async () => {
  const result = await runShell("echo 7; exit 3", { cwd });
  expect(result).toMatchObject({
    exitCode: 3,
    stdout: "7\n",
    stdoutTruncated: false,
    timedOut: false,
    cannotParse: false,
  });
});

/** A Bun command line for the shell, its path in forward slashes on every platform. */
const bun = (script: string) =>
  `"${process.execPath.replaceAll("\\", "/")}" -e "${script}"`;

/** Whether a process is still alive, polled until it is gone or the deadline passes. */
async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(50);
  }
  return false;
}

// The command's end ends the descendant where the shell counts the command
// ended once its own process exits, and the deadline does elsewhere.
test("an external descendant holding the output is ended, by the command's end or the deadline", async () => {
  const started = Date.now();
  const result = await runShell(
    bun(
      "const c = Bun.spawn([process.execPath, '-e', 'console.log(process.pid); setTimeout(() => {}, 30000)'], { stdout: 'pipe', stderr: 'inherit' }); const { value } = await c.stdout.getReader().read(); process.stdout.write(value); process.exit(0)",
    ),
    { cwd, timeoutSec: 1 },
  );
  expect(Date.now() - started).toBeLessThan(10_000);
  const pid = Number(result.stdout.trim());
  expect(pid).toBeGreaterThan(0);
  expect(await goneWithin(pid, 5_000)).toBe(true);
}, 20_000);

// A descendant that detaches itself leaves the tree's group: it inherits the
// output and outlives the command, so the drain is bounded instead of
// pending.
test("a descendant that detached itself holds the output no longer than the drain's grace", async () => {
  const started = Date.now();
  const result = await runShell(
    bun(
      "console.log('kept'); const c = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 15000)'], { stdout: 'inherit', stderr: 'inherit', detached: true }); c.unref(); process.exit(0)",
    ),
    { cwd, timeoutSec: 30 },
  );
  expect(result).toMatchObject({
    exitCode: 0,
    stdout: "kept\n",
    timedOut: false,
  });
  expect(Date.now() - started).toBeLessThan(10_000);
}, 20_000);

test("output past what is kept is reported as truncated", async () => {
  const long = await runShell(bun("process.stdout.write('x'.repeat(70000))"), {
    cwd,
  });
  expect(long.stdoutTruncated).toBe(true);
  expect(long.stdout.length).toBe(64 * 1024);
  const short = await runShell("echo 7", { cwd });
  expect(short.stdoutTruncated).toBe(false);
  expect(short.stderrTruncated).toBe(false);
});

test("the child holds a command's output no longer than it takes to pass it on", async () => {
  const CHUNK = 65536;
  const CHUNKS = 3200;
  // The payload stream is counted at a draining sink, never kept, so a child
  // that drops output fails as surely as one that keeps it. Each probe has a
  // deadline of its own, enforced by this process on the child.
  const peak = async (
    command: string,
    stream: "stdout" | "stderr" = "stdout",
  ): Promise<{ maxRSS: number; bytes: number }> => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "bounded-shell.ts"), command],
      { cwd, stdout: "pipe", stderr: "pipe", timeout: 20_000 },
    );
    const count = async (readable: ReadableStream<Uint8Array>) => {
      let bytes = 0;
      for await (const chunk of readable) bytes += chunk.byteLength;
      return bytes;
    };
    const keep = (readable: ReadableStream<Uint8Array>) =>
      new Response(readable).text();
    const [payload, other, exitCode] = await Promise.all([
      count(stream === "stdout" ? child.stdout : child.stderr),
      keep(stream === "stdout" ? child.stderr : child.stdout),
      child.exited,
    ]);
    expectSpawnExit(
      {
        exitCode,
        stdout: stream === "stdout" ? null : other,
        stderr: stream === "stderr" ? null : other,
      },
      0,
    );
    // On Linux and macOS the figure also covers the `bun exec` child this
    // process waited for: `wait4` reports the largest resident set among a
    // child and its reaped descendants.
    return { maxRSS: child.resourceUsage()?.maxRSS ?? 0, bytes: payload };
  };
  const emit = (fd: 1 | 2) =>
    bun(
      `const fs = require('node:fs'); const chunk = Buffer.alloc(${CHUNK}, 120); for (let i = 0; i < ${CHUNKS}; i++) fs.writeSync(${fd}, chunk)`,
    );
  // Compared with a command that prints nothing, so the unit cancels out.
  const baseline = (await peak(bun(""))).maxRSS;
  expect(baseline).toBeGreaterThan(0);
  for (const [fd, stream] of [
    [1, "stdout"],
    [2, "stderr"],
  ] as const) {
    const { maxRSS, bytes } = await peak(emit(fd), stream);
    expect(bytes).toBe(CHUNK * CHUNKS);
    expect(maxRSS).toBeLessThan(3 * baseline);
  }
}, 60_000);

test("the deadline comes from the environment and refuses nonsense", () => {
  expect(timeoutSec({})).toBe(1800);
  expect(timeoutSec({ JIG_COMMAND_TIMEOUT_SEC: "5" })).toBe(5);
  expect(() => timeoutSec({ JIG_COMMAND_TIMEOUT_SEC: "0" })).toThrow(
    "positive number",
  );
  expect(() => timeoutSec({ JIG_COMMAND_TIMEOUT_SEC: "soon" })).toThrow(
    "positive number",
  );
});

test.skipIf(process.platform === "win32")(
  "a successful cleanup that outlasts the drain grace still returns complete output",
  async () => {
    const dir = mkdtempSync(join(cwd, "jig-slow-cleanup-"));
    try {
      const delayMs = DRAIN_GRACE_MS + 300;
      writeFileSync(
        join(dir, "taskkill"),
        `#!/bin/sh
exec "${process.execPath}" -e '
  const args = process.argv.slice(2);
  const pidIndex = args.indexOf("/PID");
  const pid = Number(args[pidIndex + 1]);
  await Bun.sleep(${delayMs});
  process.kill(pid, "SIGKILL");
' "$@"
`,
        { mode: 0o755 },
      );
      const boundedShellPath = join(import.meta.dir, "bounded-shell.ts");
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
          Object.defineProperty(process, "platform", { value: "win32" });
          const { runShell } = await import(${JSON.stringify(boundedShellPath)});
          const result = await runShell(
            [process.execPath, "-e", "process.stdout.write('123\\\\n')"],
            { cwd: ${JSON.stringify(dir)}, timeoutSec: 1 },
          );
          if (
            result.exitCode !== 0 ||
            result.stdout !== "123\\n" ||
            result.incomplete !== false ||
            result.timedOut !== false ||
            result.cleanupError !== undefined
          ) {
            console.error(JSON.stringify(result));
            process.exitCode = 1;
          }
        `,
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await expectSpawnExited(child, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20_000,
);
