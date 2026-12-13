/**
 * Watch-mode containment for the reap preload.
 *
 * `bun test --watch` reuses one process across file-change cycles, and Bun
 * re-evaluates the ENTIRE preload module, top-level code included, on every
 * cycle (test-tmpdir-bun-preload.test.ts pins that). What must survive that
 * re-evaluation is the capture: a launch on a later cycle has to reach the
 * record and the telemetry the cycle a test runs in reads, or the teardown
 * of the run's last cycle would reap only the record it created and a
 * process a test left running could survive. This pins it with a
 * synchronous launch that no other call in the cycle observes: a change
 * that kept the first cycle's install marker, so its wrappers and its
 * record outlived that cycle, would fail the assertions below.
 *
 * Synchronizes on the child's own stdout rather than fixed sleeps, as
 * test-tmpdir-bun-preload.test.ts does: a loaded host can make either
 * cycle take longer than a guessed delay, and neither failure means the
 * record stopped reaching the cycle.
 */

import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadableStreamReadResult } from "node:stream/web";

const PRELOAD_PATH = join(import.meta.dir, "test-reap-children-bun-preload.ts");
const CYCLE_1 = "CYCLE_1";
const CYCLE_2 = "CYCLE_2";
// The cycle-2 line carries the telemetry this cycle's module reads: a capture
// count above zero proves the sampler the first cycle's wrapper started is
// the one that ran, since nothing in this cycle's module started a sampler.
const CYCLE_2_RE = /CYCLE_2 calls=(\d+) hasSpawned=(\w+)/g;

// The probe runs twice. On the first cycle it only marks the file that the
// second cycle detects; on the second it launches a process synchronously
// through the wrappers the first cycle installed, then reports the telemetry
// this cycle's module reads.
const PROBE_SOURCE = `import { test, expect } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
test('probe', async () => {
  if (!existsSync('cycle.marker')) {
    writeFileSync('cycle.marker', '');
    console.log('${CYCLE_1}');
    expect(1).toBe(1);
    return;
  }
  const stats = globalThis[Symbol.for('jig.test-reap.stats')];
  Bun.spawnSync([process.execPath, '-e', '']);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && stats().captureCalls === 0) await Bun.sleep(100);
  console.log('${CYCLE_2} calls=' + stats().captureCalls + ' hasSpawned=' + stats().hasSpawned);
  expect(1).toBe(1);
});
`;

/** Reads `stream` until `count` lines matching `pattern` appear, or `deadlineMs` elapses. */
async function readLinesUntil(
  reader: { read(): Promise<ReadableStreamReadResult<Uint8Array>> },
  decoder: TextDecoder,
  state: { output: string },
  pattern: RegExp,
  count: number,
  deadlineMs: number,
): Promise<RegExpMatchArray[]> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const found = [...state.output.matchAll(pattern)];
    if (found.length >= count) return found;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return found;
    const result = await Promise.race([
      reader.read(),
      Bun.sleep(remaining).then(() => null),
    ]);
    if (result === null) return [...state.output.matchAll(pattern)];
    const { value, done } = result;
    if (done) return [...state.output.matchAll(pattern)];
    state.output += decoder.decode(value, { stream: true });
  }
}

async function removeAfterExit(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== "win32" ||
        !["EBUSY", "EPERM", "ENOTEMPTY"].includes(code ?? "") ||
        Date.now() >= deadline
      )
        throw error;
      // Windows can retain directory handles briefly after the child exits.
      await Bun.sleep(100);
    }
  }
}

it("a launch on a later watch cycle reaches the capture record the run ends in", async () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), "reap-watch-"));
  // A JSON string literal is a valid TOML basic string (backslash, quote and
  // control-character escapes are shared), so a checkout path containing any
  // of them cannot end the value early or corrupt the fixture.
  writeFileSync(
    join(fixtureDir, "bunfig.toml"),
    `[test]\npreload = [${JSON.stringify(PRELOAD_PATH)}]\n`,
  );
  writeFileSync(join(fixtureDir, "probe.test.ts"), PROBE_SOURCE);

  const proc = Bun.spawn(["bun", "test", "--watch", "probe.test.ts"], {
    cwd: fixtureDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  const state = { output: "" };

  try {
    // Cycle 1 marks the fixture; wait for its line rather than guessing
    // how long the initial run takes.
    const first = await readLinesUntil(
      reader,
      decoder,
      state,
      new RegExp(CYCLE_1, "g"),
      1,
      20_000,
    );
    expect(first.length).toBe(1);

    // Trigger cycle 2 the same way a developer editing the file would.
    writeFileSync(
      join(fixtureDir, "probe.test.ts"),
      `${PROBE_SOURCE}// touch\n`,
    );
    const second = await readLinesUntil(
      reader,
      decoder,
      state,
      CYCLE_2_RE,
      1,
      40_000,
    );
    expect(second.length).toBe(1);
    const [, calls = "0", hasSpawned = "false"] = second[0] ?? [];
    // The first cycle's wrapper noted the launch, and this cycle's module
    // read the shared telemetry: the capture ran, and this cycle's own
    // sampler is not what ran it.
    expect(hasSpawned).toBe("true");
    expect(Number(calls)).toBeGreaterThan(0);
  } finally {
    // A timed-out read can leave a `reader.read()` still pending, which
    // releaseLock() refuses. Process termination and directory cleanup
    // must happen regardless, so they are never gated on it.
    try {
      reader.releaseLock();
    } catch {
      // Swallowed: proc.kill() below settles the pending read either way.
    }
    proc.kill();
    await proc.exited;
    await removeAfterExit(fixtureDir);
  }
}, 120_000);
