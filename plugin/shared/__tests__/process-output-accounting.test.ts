import { expect, it } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

it.each(["overflow", "timeout"])(
  "relays split accounting diagnostics after %s stops capture",
  async (stop) => {
    const script = `
      import { PassThrough } from "node:stream";
      import { captureRun } from ${JSON.stringify(join(import.meta.dir, "../process-output.ts"))};
      import { FORGE_ACCOUNTING_UNAVAILABLE as marker } from ${JSON.stringify(join(import.meta.dir, "../trace.ts"))};
      const child = { stdout: new PassThrough(), stderr: new PassThrough() };
      let timedOut = false;
      const { timers, output } = captureRun(child, {maxBufferBytes: ${stop === "overflow" ? 2 : 1024}}, {
        timedOut: () => timedOut, signalTree: () => {}, settle: () => {},
      });
      child.stderr.emit("data", "éb");
      if (${JSON.stringify(stop)} === "timeout") timedOut = true;
      child.stderr.emit("data", marker.slice(0, 10));
      child.stderr.emit("data", marker.slice(10));
      child.stderr.emit("data", "z".repeat(8192));
      clearTimeout(timers.escalate);
      console.log(JSON.stringify({stderr:output.stderr, tail:output.tail, overflow:output.bufferExceeded}));
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, JIG_FORGE_CALL_COUNT_FILE: "unused-counter" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ stdout, stderr, exitCode }, 0);
    expect(stderr).toContain("jig-forge-accounting-unavailable");
    expect(JSON.parse(stdout)).toEqual({
      // The byte bound is enforced before appending: two bytes of room keep the whole two-byte character, not two UTF-16 units.
      stderr: stop === "overflow" ? "é" : "éb",
      tail: "z".repeat(4096),
      overflow: stop === "overflow",
    });
  },
);

it("keeps a held stdout line received before the deadline and nothing after it", async () => {
  const script = `
    import { PassThrough } from "node:stream";
    import { captureRun } from ${JSON.stringify(join(import.meta.dir, "../process-output.ts"))};
    const child = { stdout: new PassThrough(), stderr: new PassThrough() };
    let timedOut = false;
    const { output } = captureRun(child, {keepStdoutLine: () => true}, {
      timedOut: () => timedOut, signalTree: () => {}, settle: () => {},
    });
    child.stdout.emit("data", "first\\nheld");
    timedOut = true;
    child.stdout.emit("data", " late\\nlater");
    output.finish();
    console.log(JSON.stringify(output.stdout));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expectSpawnExit({ stdout, stderr, exitCode }, 0);
  expect(JSON.parse(stdout)).toBe("first\nheld");
});
