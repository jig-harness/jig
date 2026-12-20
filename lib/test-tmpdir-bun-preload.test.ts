/**
 * Watch-mode containment for the preload adapter.
 *
 * `bun test --watch` reuses one process across file-change cycles, so a
 * module-level scope released by `afterAll` could stay exhausted for every
 * cycle after the first: unscoped, leaking into the real system tmpdir. It
 * does not: Bun re-evaluates the ENTIRE preload module, top-level code
 * included, on every watch cycle, so a fresh scope is created before each
 * cycle's tests run. This pins that measured behavior so a future Bun upgrade
 * that changes reload semantics is caught rather than silently reintroducing
 * the leak.
 *
 * Synchronizes on the child's own stdout rather than fixed sleeps:
 * a loaded host can make either watch cycle take longer than a guessed
 * delay, which would either read cycle 1's output before it's flushed or
 * read into cycle 2 before triggering it — neither failure means bun's
 * reload semantics regressed.
 */

import { afterAll, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import type { ReadableStreamReadResult } from "node:stream/web";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";
import { scopeTestTmpdir } from "./test-tmpdir.ts";

const PRELOAD_PATH = join(import.meta.dir, "test-tmpdir-bun-preload.ts");
const CYCLE_MARKER = "CYCLE_ROOT=";
// `[^\r\n]+`, not `\S+`: a real temp path can contain whitespace (a macOS
// user directory, a Windows profile path), which `\S+` would truncate,
// making `isContainedIn` below report a false containment break. The line
// terminator is required: a read can end mid-line, and a partial path must not
// count as a marker until the rest of it arrives.
const CYCLE_MARKER_RE = new RegExp(`${CYCLE_MARKER}([^\\r\\n]+)\\r?\\n`, "g");

const PROBE_SOURCE = `import { test, expect } from 'bun:test';
import { tmpdir } from 'node:os';
test('probe', () => {
  console.log('${CYCLE_MARKER}' + tmpdir());
  expect(1).toBe(1);
});
`;

/**
 * True when `child` is genuinely inside `parent` — unlike a raw
 * `startsWith`, which a sibling directory sharing a name prefix (e.g.
 * `${parent}-escaped/...`) would satisfy without being contained at all
 */
function isContainedIn(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Reads `stream` until at least `count` `CYCLE_MARKER` lines have appeared in
 * the accumulated output (across however many calls share `state`), or
 * `deadlineMs` elapses. Returns every root seen so far — the caller decides
 * whether that count is enough.
 */
async function readMarkersUntil(
  reader: { read(): Promise<ReadableStreamReadResult<Uint8Array>> },
  decoder: TextDecoder,
  state: { output: string },
  count: number,
  deadlineMs: number,
): Promise<string[]> {
  const deadline = Date.now() + deadlineMs;
  while (true) {
    const roots = [...state.output.matchAll(CYCLE_MARKER_RE)].map(
      (m) => m[1] ?? "",
    );
    if (roots.length >= count) return roots;

    const remaining = deadline - Date.now();
    if (remaining <= 0) return roots;

    const result = await Promise.race([
      reader.read(),
      Bun.sleep(remaining).then(() => null),
    ]);
    if (result === null) {
      return [...state.output.matchAll(CYCLE_MARKER_RE)].map((m) => m[1] ?? "");
    }
    const { value, done } = result;
    if (done)
      return [...state.output.matchAll(CYCLE_MARKER_RE)].map((m) => m[1] ?? "");
    state.output += decoder.decode(value, { stream: true });
  }
}

const outerScope = scopeTestTmpdir();
afterAll(() => outerScope.release());

// Each watch cycle gets its own deadline so a slow one doesn't starve the
// other; the enclosing test timeout must comfortably exceed BOTH of those
// plus setup/teardown, or a host slow enough to need every second of both
// per-cycle deadlines still times out the whole test even though neither
// cycle itself was late.
const PER_CYCLE_DEADLINE_MS = 15_000;
const TEST_TIMEOUT_MS = 2 * PER_CYCLE_DEADLINE_MS + 15_000;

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
      // Yield between attempts instead of relying on synchronous retry options.
      await Bun.sleep(100);
    }
  }
}

it(
  "the preload scopes every watch cycle, not just the first",
  async () => {
    // A dedicated fake "system" tmpdir for the CHILD process, so the
    // assertions below are about what this test controls rather than
    // whatever this outer process's own scope happens to be.
    const fakeSystemTmpdir = mkdtempSync(join(outerScope.root, "fake-system."));
    const fixtureDir = mkdtempSync(join(outerScope.root, "watch-fixture."));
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
      env: {
        ...process.env,
        TMPDIR: fakeSystemTmpdir,
        TMP: fakeSystemTmpdir,
        TEMP: fakeSystemTmpdir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    const state = { output: "" };

    try {
      // Cycle 1: wait for the initial run's marker rather than guessing how
      // long it takes.
      const afterCycle1 = await readMarkersUntil(
        reader,
        decoder,
        state,
        1,
        PER_CYCLE_DEADLINE_MS,
      );
      expect(afterCycle1.length).toBe(1);

      // Trigger cycle 2 the same way a developer editing the file would.
      writeFileSync(
        join(fixtureDir, "probe.test.ts"),
        `${PROBE_SOURCE}// touch\n`,
      );
      const roots = await readMarkersUntil(
        reader,
        decoder,
        state,
        2,
        PER_CYCLE_DEADLINE_MS,
      );

      expect(roots.length).toBe(2);
      const [cycle1 = "", cycle2 = ""] = roots;

      // Both cycles must be genuinely CONTAINED under the fake system tmpdir
      // the child was launched with — a raw `startsWith` would pass for a
      // sibling directory whose name happens to share the prefix (e.g.
      // `${fakeSystemTmpdir}-escaped/...`), which is not containment.
      expect(isContainedIn(fakeSystemTmpdir, cycle1)).toBe(true);
      expect(isContainedIn(fakeSystemTmpdir, cycle2)).toBe(true);

      // What a regression in this reload behavior would look like: cycle 2
      // falling back to the restored (unscoped) value instead of a fresh
      // root — caught by the two assertions above — and/or the two cycles
      // collapsing to the same root.
      expect(cycle1).not.toBe(cycle2);
    } finally {
      // A timed-out readMarkersUntil() call can leave a `reader.read()`
      // still pending — releaseLock() throws in that case. Process
      // termination and directory cleanup must happen regardless, so they
      // are never gated on it.
      try {
        reader.releaseLock();
      } catch {
        // Swallowed: proc.kill() below settles the pending read either way.
      }
      proc.kill();
      await proc.exited;
      await removeAfterExit(fixtureDir);
      await removeAfterExit(fakeSystemTmpdir);
    }
  },
  TEST_TIMEOUT_MS,
);

// Bun caches the transpiled output of a source file over 50 KB under the
// home directory. A child started with a fake home inside the scope, as many
// fixtures start one, would rebuild that cache there on every start.
it("a child with a fake home leaves no Bun transpiler cache in it", () => {
  const dir = mkdtempSync(join(tmpdir(), "transpiler-cache-"));
  try {
    const home = join(dir, "home");
    mkdirSync(home);
    const source = join(dir, "large.ts");
    const filler = `export const filler: string = ${JSON.stringify("x".repeat(60_000))};\n`;
    writeFileSync(source, `${filler}console.log(filler.length);\n`);
    const result = Bun.spawnSync([process.execPath, source], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 0, "bun large.ts");
    expect(readdirSync(home)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps default outbound accounting inside the test scope without writing the child's home", () => {
  const fixture = mkdtempSync(join(outerScope.root, "ledger-fixture."));
  const home = join(fixture, "home");
  const systemTmp = join(fixture, "tmp");
  mkdirSync(home);
  mkdirSync(systemTmp);
  const ledger = join(import.meta.dir, "../plugin/shared/outbound/ledger.ts");
  const budget = join(import.meta.dir, "../plugin/shared/outbound/budget.ts");
  const nested = `
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordCall, ledgerReport, setDefaultLedgerPath } from ${JSON.stringify(ledger)};
import { budgetPath } from ${JSON.stringify(budget)};
setDefaultLedgerPath(join(tmpdir(),"outbound-child.sqlite"));
recordCall({system:"github",credential:"test-key",operation:"ChildRead",cost:1,durationMs:1});
if(ledgerReport().rows.length!==1 || existsSync(budgetPath())) process.exit(1);
`;
  const closerLog = join(fixture, "closer.json");
  writeFileSync(
    join(fixture, "bunfig.toml"),
    `[test]\npreload = [${JSON.stringify(PRELOAD_PATH)}]\n`,
  );
  writeFileSync(
    join(fixture, "probe.test.ts"),
    `
import { test, expect } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordCall, ledgerReport } from ${JSON.stringify(ledger)};
import { budgetPath } from ${JSON.stringify(budget)};
import { expectSpawnExit } from ${JSON.stringify(join(import.meta.dir, "test-helpers/expect-spawn-exit.ts"))};
// Wrap the registered closers so the run records that teardown called one
// while the scoped scratch directory and its database file still existed.
const closerKey = Symbol.for("jig.records.close-database");
const closers = (globalThis as Record<symbol, Set<(path: string) => void> | undefined>)[closerKey];
let closeCalls = 0;
for (const close of [...(closers ?? [])]) {
  closers?.delete(close);
  closers?.add((path: string) => {
    const observed = {
      calls: ++closeCalls,
      rootPresent: existsSync(process.env.JIG_TEST_TMPDIR ?? ""),
      ledgerPresent: existsSync(path),
    };
    close(path);
    writeFileSync(${JSON.stringify(closerLog)}, JSON.stringify(observed));
  });
}
test("ledger isolation", () => {
  recordCall({system:"linear",credential:"test-key",operation:"Read",cost:1,durationMs:1});
  expect(ledgerReport().rows).toHaveLength(1);
  expect(existsSync(join(tmpdir(), "outbound-budget.sqlite"))).toBe(true);
  expect(existsSync(budgetPath())).toBe(false);
  const nested = Bun.spawnSync([process.execPath,"-e",${JSON.stringify(nested)}],{
    env:{...process.env},stdout:"pipe",stderr:"pipe"
  });
  expectSpawnExit(nested,0);
  expect(existsSync(budgetPath())).toBe(false);
});
`,
  );
  const child = Bun.spawnSync([process.execPath, "test", "probe.test.ts"], {
    cwd: fixture,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: systemTmp,
      TMP: systemTmp,
      TEMP: systemTmp,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(child, 0);
  expect(child.stderr.toString()).not.toContain(
    "[test-tmpdir] could not remove",
  );
  expect(readdirSync(systemTmp)).toEqual([]);
  expect(JSON.parse(readFileSync(closerLog, "utf8"))).toEqual({
    calls: 1,
    rootPresent: true,
    ledgerPresent: true,
  });
});
