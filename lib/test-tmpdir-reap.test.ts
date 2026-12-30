import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  fixtureScopeInventory,
  registerFixtureScope,
} from "../packages/harness/src/shared/test-fixture-registry.ts";
import { processRow } from "../plugin/shared/liveness.ts";
import {
  preciseLinuxIdentity,
  preciseLinuxSubtree,
  processTable,
} from "../plugin/shared/process-table.ts";
import { captureProcessTree } from "../plugin/shared/process-tree.ts";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "./test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "./test-helpers/windows-skip.ts";

const TMPDIR_MODULE = resolve(import.meta.dir, "test-tmpdir.ts");
const PRELOAD_PATH = resolve(import.meta.dir, "test-tmpdir-bun-preload.ts");
const OWNER_MODULE = resolve(
  import.meta.dir,
  "../packages/harness/src/shared/scratch-owner.ts",
);
const LIVENESS_MODULE = resolve(
  import.meta.dir,
  "../plugin/shared/liveness.ts",
);
const PROCESS_TABLE_MODULE = resolve(
  import.meta.dir,
  "../plugin/shared/process-table.ts",
);
const bases: string[] = [];
afterEach(() => {
  for (const base of bases.splice(0))
    rmSync(base, { recursive: true, force: true });
});

function sandbox(preloadSource?: string) {
  const base = mkdtempSync(join(tmpdir(), "tmpdir-reap-"));
  bases.push(base);
  const systemTmpdir = join(base, "tmp");
  const home = join(base, "home");
  mkdirSync(systemTmpdir);
  const jigState = join(home, ".local/state/jig");
  mkdirSync(jigState, { recursive: true });
  const store = join(jigState, "test-fixtures-v1");
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: systemTmpdir,
    TMP: systemTmpdir,
    TEMP: systemTmpdir,
  };
  delete env.JIG_TEST_FIXTURE_REGISTRY;
  delete env.JIG_TEST_FIXTURE_NODE;
  delete env.JIG_TEST_TMPDIR;
  delete env.JIG_TEST_TMPDIR_SYSTEM;
  const bunArgs: string[] = [];
  if (preloadSource) {
    const preload = join(base, "probe-preload.ts");
    writeFileSync(preload, preloadSource);
    bunArgs.push("--preload", preload);
  }
  return { base, systemTmpdir, home, store, env, bunArgs };
}

// Both the owner and the sweeper use the sandbox home, including on hosts
// where liveness has to initialize a host ID there.
function reapInSandbox(f: ReturnType<typeof sandbox>): string[] {
  const root = mkdtempSync(join(f.systemTmpdir, "sweeper-"));
  const result = Bun.spawnSync(
    [
      process.execPath,
      ...f.bunArgs,
      "--eval",
      `import { reapAbandonedTestTmpdirs } from ${JSON.stringify(TMPDIR_MODULE)};
       console.log(JSON.stringify(await reapAbandonedTestTmpdirs(
         ${JSON.stringify({ root, systemTmpdir: f.systemTmpdir })},
       )));`,
    ],
    { env: f.env, timeout: 15_000 },
  );
  expectSpawnExit(result, 0, "test scratch sweep");
  return JSON.parse(result.stdout.toString());
}

function inventory(store: string) {
  const result = fixtureScopeInventory(store);
  if (!result.ok) throw new Error(result.failure.reason);
  return result.value;
}

async function waitFor(path: string, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline)
      throw new Error(`Deadline waiting for ${label}`);
    await Bun.sleep(20);
  }
}

interface PidIdentity {
  pid: number;
  start: string;
}

const isSafeChildPid = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 1;

function parsePidIdentity(raw: string): PidIdentity | undefined {
  try {
    const p = JSON.parse(raw) as { pid?: unknown; start?: unknown };
    return p &&
      isSafeChildPid(p.pid) &&
      typeof p.start === "string" &&
      p.start.trim() !== ""
      ? { pid: p.pid, start: p.start }
      : undefined;
  } catch {
    return undefined;
  }
}

function readProcessStart(pid: number): string | null {
  if (!isSafeChildPid(pid)) return null;
  for (let i = 0; i < 2; i++) {
    const row = processRow(pid);
    if (row === null || row === "absent" || row.stat.startsWith("Z"))
      return null;
    const start = preciseLinuxIdentity(row).start;
    if (start !== "") return start;
  }
  return null;
}

async function killVerifiedProcess(target: PidIdentity): Promise<void> {
  if (!isSafeChildPid(target.pid) || target.start === "") return;
  if (readProcessStart(target.pid) !== target.start) return;
  try {
    process.kill(target.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline && readProcessStart(target.pid) === target.start)
    await Bun.sleep(10);
}

function parseReadyRoot(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { root?: unknown };
    return typeof parsed.root === "string" ? parsed.root : undefined;
  } catch {
    return undefined;
  }
}

interface WaitProcess {
  exited(): boolean;
  status(): string;
  peekOutput(): string;
  flushOutput(): Promise<string>;
}

function captureBunProcess(proc: ReturnType<typeof Bun.spawn>): WaitProcess {
  let out = "";
  const drain = async (
    stream: ReadableStream<Uint8Array> | number | null | undefined,
  ) => {
    if (!stream || typeof stream === "number") return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out = (out + decoder.decode(value, { stream: true })).slice(-2000);
      }
      out = (out + decoder.decode()).slice(-2000);
    } catch {
      // Stream closed when process is killed.
    }
  };
  const done = Promise.all([drain(proc.stdout), drain(proc.stderr)]);
  return {
    exited: () => proc.exitCode !== null || proc.signalCode !== null,
    status: () => `code=${proc.exitCode}, signal=${proc.signalCode}`,
    peekOutput: () => out.trim().slice(-400),
    flushOutput: async () => {
      await Promise.race([done, Bun.sleep(200)]);
      return out.trim().slice(-400);
    },
  };
}

async function waitForValue<T>(
  path: string,
  label: string,
  parse: (raw: string) => T | undefined,
  proc?: WaitProcess,
  describePending?: () => string | undefined,
): Promise<T> {
  const read = () =>
    existsSync(path) ? parse(readFileSync(path, "utf8")) : undefined;
  const describeFile = () =>
    existsSync(path)
      ? `${path} held invalid content ${JSON.stringify(readFileSync(path, "utf8").trim())}`
      : `${path} was never created`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (proc?.exited()) {
      const finalValue = read();
      if (finalValue !== undefined) return finalValue;
      const out = await proc.flushOutput();
      const outNote = out ? `, output=${JSON.stringify(out)}` : "";
      const subject = out.startsWith("fixture child") ? "fixture child" : label;
      throw new Error(
        `${subject} failed: process exited early (${proc.status()}${outNote}; ${describeFile()})`,
      );
    }
    if (Date.now() >= deadline) {
      const pending = describePending?.();
      if (pending) throw new Error(`Deadline waiting for ${pending}`);
      const out = proc?.peekOutput() ?? "";
      const outNote = out ? ` (output=${JSON.stringify(out)})` : "";
      throw new Error(
        `Deadline waiting for ${label}: ${describeFile()}${outNote}`,
      );
    }
    await Bun.sleep(20);
  }
}

async function kill(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  try {
    proc.kill("SIGKILL");
  } catch {
    // Already exited.
  }
  await proc.exited;
}

function spawnScope(f: ReturnType<typeof sandbox>, afterScope: string) {
  const ready = join(f.base, `ready-${Math.random().toString(16).slice(2)}`);
  const script = join(
    f.base,
    `runner-${Math.random().toString(16).slice(2)}.ts`,
  );
  writeFileSync(
    script,
    `const fs = require('node:fs');
delete process.env.JIG_TEST_FIXTURE_REGISTRY;
delete process.env.JIG_TEST_FIXTURE_NODE;
const { scopeTestTmpdir } = await import(${JSON.stringify(TMPDIR_MODULE)});
const scope = scopeTestTmpdir({ fixtureStartup: true });
${afterScope}
const ready = ${JSON.stringify(ready)};
fs.writeFileSync(ready + '.tmp', JSON.stringify({ root: scope.root }));
fs.renameSync(ready + '.tmp', ready);
setInterval(() => {}, 1000);
`,
  );
  const proc = Bun.spawn([process.execPath, ...f.bunArgs, script], {
    env: f.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { proc, ready, script, handle: captureBunProcess(proc) };
}

async function abandoned(f: ReturnType<typeof sandbox>) {
  const { proc, ready, handle } = spawnScope(f, "");
  try {
    return await waitForValue(
      ready,
      "scope publication",
      parseReadyRoot,
      handle,
    );
  } finally {
    await kill(proc);
  }
}

test("the next run removes an abandoned scope and retires its registration", async () => {
  const f = sandbox();
  const root = await abandoned(f);
  expect(existsSync(root)).toBe(true);
  expect(inventory(f.store)).toHaveLength(1);
  const reaped = reapInSandbox(f);
  expect(reaped).toEqual([root]);
  expect(existsSync(root)).toBe(false);
  expect(inventory(f.store)).toEqual([]);
}, 30_000);

test("the sweeper shares the owner's fallback host ID", async () => {
  const f = sandbox(`
import { mock } from "bun:test";
import * as fs from "node:fs";
const { readFileSync } = fs;
mock.module("node:fs", () => ({
  ...fs,
  readFileSync(path, options) {
    if (path === "/etc/machine-id" || path === "/var/lib/dbus/machine-id")
      return "";
    return readFileSync(path, options);
  },
}));
const spawnSync = Bun.spawnSync.bind(Bun);
Bun.spawnSync = (command, ...args) =>
  command[0] === "/usr/sbin/ioreg"
    ? { stdout: Buffer.from(""), exitCode: 1 }
    : spawnSync(command, ...args);
`);
  const root = await abandoned(f);
  expect(existsSync(join(f.home, ".local/state/jig/host-id"))).toBe(true);
  expect(reapInSandbox(f)).toEqual([root]);
}, 30_000);

test("the startup sweep shares a deadline across abandoned scopes", async () => {
  const clock = resolve(import.meta.dir, "../plugin/shared/time.ts");
  const table = resolve(import.meta.dir, "../plugin/shared/process-table.ts");
  const f = sandbox(`
import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as clock from ${JSON.stringify(clock)};
import * as table from ${JSON.stringify(table)};
const { currentMs } = clock;
const { processTable } = table;
let elapsed = 0;
mock.module(${JSON.stringify(clock)}, () => ({
  ...clock,
  currentMs: () => currentMs() + elapsed,
}));
mock.module(${JSON.stringify(table)}, () => ({
  ...table,
  async processTable(timeout) {
    appendFileSync(join(homedir(), "probe-timeouts"), String(timeout) + "\\n");
    const rows = await processTable(timeout);
    elapsed += 3000;
    return rows;
  },
}));
`);
  const roots = [await abandoned(f), await abandoned(f)];
  expect(reapInSandbox(f)).toEqual([]);
  expect(roots.every((root) => existsSync(root))).toBe(true);
  expect(inventory(f.store)).toHaveLength(2);
  const timeouts = readFileSync(join(f.home, "probe-timeouts"), "utf8")
    .trim()
    .split("\n")
    .map(Number);
  expect(timeouts).toHaveLength(1);
  expect(timeouts[0]).toBeGreaterThan(0);
  expect(timeouts[0]).toBeLessThanOrEqual(3);
}, 30_000);

test("a concurrent live scope remains in place", async () => {
  const f = sandbox();
  const { proc, ready, handle } = spawnScope(f, "");
  try {
    const root = await waitForValue(
      ready,
      "scope publication",
      parseReadyRoot,
      handle,
    );
    const reaped = reapInSandbox(f);
    expect(reaped).toEqual([]);
    expect(existsSync(root)).toBe(true);
    expect(inventory(f.store)).toHaveLength(1);
  } finally {
    await kill(proc);
  }
}, 30_000);

test("missing or inconclusive ownership evidence keeps the root", async () => {
  const f = sandbox();
  const missing = join(f.systemTmpdir, "jig-test-tmp.missing-owner");
  mkdirSync(missing);
  const inconclusiveRoot = await abandoned(f);
  writeFileSync(
    join(inconclusiveRoot, ".jig-scratch-owner.json"),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      start: null,
      createdAt: new Date().toISOString(),
    }),
  );
  const reaped = reapInSandbox(f);
  expect(reaped).toEqual([]);
  expect(existsSync(missing)).toBe(true);
  expect(existsSync(inconclusiveRoot)).toBe(true);
  expect(inventory(f.store)).toHaveLength(1);
}, 30_000);

test("an inconclusive nested scope owner keeps the whole tree", async () => {
  const f = sandbox();
  const root = await abandoned(f);
  const nested = join(root, "jig-test-tmp.nested");
  mkdirSync(nested);
  writeFileSync(
    join(nested, ".jig-scratch-owner.json"),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      start: null,
      createdAt: new Date().toISOString(),
    }),
  );
  const reaped = reapInSandbox(f);
  expect(reaped).toEqual([]);
  expect(existsSync(root)).toBe(true);
  expect(existsSync(nested)).toBe(true);
  expect(inventory(f.store)).toHaveLength(1);
}, 30_000);

function writeExitedOwner(f: ReturnType<typeof sandbox>, directory: string) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      ...f.bunArgs,
      "--eval",
      `import { writeScratchOwner } from ${JSON.stringify(OWNER_MODULE)};
       writeScratchOwner(${JSON.stringify(directory)});`,
    ],
    { env: f.env, timeout: 15_000 },
  );
  expectSpawnExit(result, 0, "exited scratch owner");
}

test("an exited unregistered nested owner keeps the whole tree", async () => {
  const f = sandbox();
  const root = await abandoned(f);
  const nested = join(root, "nested");
  mkdirSync(nested);
  writeExitedOwner(f, nested);
  expect(reapInSandbox(f)).toEqual([]);
  expect(existsSync(root)).toBe(true);
  expect(existsSync(nested)).toBe(true);
  expect(inventory(f.store)).toHaveLength(1);
}, 30_000);

test("a replacement exited owner cannot claim an earlier root registration", async () => {
  const f = sandbox();
  const root = await abandoned(f);
  rmSync(join(root, ".jig-scratch-owner.json"));
  writeExitedOwner(f, root);
  expect(reapInSandbox(f)).toEqual([]);
  expect(existsSync(root)).toBe(true);
  expect(inventory(f.store)).toHaveLength(1);
}, 30_000);

test("a directory or malformed JSON named like an owner record keeps the tree", async () => {
  const f = sandbox();
  const dirRoot = await abandoned(f);
  const dirNested = join(dirRoot, "nested");
  mkdirSync(join(dirNested, ".jig-scratch-owner.json"), { recursive: true });
  const badRoot = await abandoned(f);
  const badNested = join(badRoot, "nested");
  mkdirSync(badNested);
  writeFileSync(join(badNested, ".jig-scratch-owner.json"), "{");
  expect(reapInSandbox(f)).toEqual([]);
  expect(existsSync(dirRoot)).toBe(true);
  expect(existsSync(badRoot)).toBe(true);
  expect(inventory(f.store)).toHaveLength(2);
}, 30_000);

test.skipIf(
  skipsOnWindows(
    "file-system",
    "symlink creation requires a privilege not held by Windows CI",
  ),
)(
  "a symlinked owner record keeps the tree",
  async () => {
    const f = sandbox();
    const root = await abandoned(f);
    const target = join(f.base, "real-owner.json");
    writeFileSync(target, readFileSync(join(root, ".jig-scratch-owner.json")));
    rmSync(join(root, ".jig-scratch-owner.json"));
    symlinkSync(target, join(root, ".jig-scratch-owner.json"));
    const nestedRoot = await abandoned(f);
    const nested = join(nestedRoot, "nested");
    mkdirSync(nested);
    symlinkSync(target, join(nested, ".jig-scratch-owner.json"));
    expect(reapInSandbox(f)).toEqual([]);
    expect(existsSync(root)).toBe(true);
    expect(existsSync(nestedRoot)).toBe(true);
    expect(inventory(f.store)).toHaveLength(2);
  },
  30_000,
);

test("a live independently registered nested scope keeps the whole tree", async () => {
  const f = sandbox();
  const root = await abandoned(f);
  const nested = join(root, "jig-test-tmp.nested");
  mkdirSync(nested);
  const registered = registerFixtureScope(nested, undefined, f.store);
  if (!registered.ok) throw new Error(registered.failure.reason);
  const reaped = reapInSandbox(f);
  expect(reaped).toEqual([]);
  expect(existsSync(root)).toBe(true);
  expect(existsSync(nested)).toBe(true);
  expect(inventory(f.store)).toHaveLength(2);
}, 30_000);

test("a registration beside the abandoned root is neither proof nor retired", async () => {
  const f = sandbox();
  const root = await abandoned(f);
  const sibling = join(f.systemTmpdir, "jig-test-tmp.sibling");
  mkdirSync(sibling);
  const registered = registerFixtureScope(sibling, undefined, f.store);
  if (!registered.ok) throw new Error(registered.failure.reason);
  const reaped = reapInSandbox(f);
  expect(reaped).toEqual([root]);
  expect(existsSync(root)).toBe(false);
  expect(existsSync(sibling)).toBe(true);
  expect(inventory(f.store).map((scope) => scope.root)).toEqual([sibling]);
}, 30_000);

test("a root without durable fixture membership remains", async () => {
  const f = sandbox();
  const root = await abandoned(f);
  rmSync(f.store, { recursive: true, force: true });
  const reaped = reapInSandbox(f);
  expect(reaped).toEqual([]);
  expect(existsSync(root)).toBe(true);
}, 30_000);

test("an unverified fixture child keeps the root", async () => {
  const f = sandbox();
  const { proc, ready, handle } = spawnScope(
    f,
    `Bun.spawnSync([process.execPath, '--version'], { stdout: 'ignore', stderr: 'ignore' });`,
  );
  const root = await waitForValue(
    ready,
    "opaque fixture publication",
    parseReadyRoot,
    handle,
  );
  await kill(proc);
  const reaped = reapInSandbox(f);
  expect(reaped).toEqual([]);
  expect(existsSync(root)).toBe(true);
  expect(inventory(f.store)).toHaveLength(1);
}, 30_000);

test.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "Bun's Windows job ends the registered grandchild when its parent exits",
  ),
)(
  "a live registered fixture child keeps the root",
  async () => {
    const f = sandbox();
    const childReady = join(f.base, "child-ready");
    const childLog = join(f.base, "child.log");
    const childExpected = join(f.base, "child-expected.pid");
    const childProgram = join(f.base, "child.ts");
    const config = join(f.base, "empty.toml");
    writeFileSync(
      childProgram,
      `const fs = require('node:fs');
const { processRow } = await import(${JSON.stringify(LIVENESS_MODULE)});
const { preciseLinuxIdentity } = await import(${JSON.stringify(PROCESS_TABLE_MODULE)});
const childReady = ${JSON.stringify(childReady)};
const row = processRow(process.pid);
const start = row && row !== 'absent' ? preciseLinuxIdentity(row).start : '';
fs.writeFileSync(childReady + '.tmp', JSON.stringify({ pid: process.pid, start }));
fs.renameSync(childReady + '.tmp', childReady);
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(config, "");
    const { proc, ready, handle } = spawnScope(
      f,
      `const { processRow } = await import(${JSON.stringify(LIVENESS_MODULE)});
const { preciseLinuxIdentity } = await import(${JSON.stringify(PROCESS_TABLE_MODULE)});
const childLog = ${JSON.stringify(childLog)};
const childExpected = ${JSON.stringify(childExpected)};
const childFd = fs.openSync(childLog, 'w');
const child = Bun.spawn([process.execPath, '--no-env-file', '--config=' + ${JSON.stringify(config)}, ${JSON.stringify(childProgram)}], { env: { ...process.env }, stdout: childFd, stderr: childFd });
fs.closeSync(childFd);
const childReady = ${JSON.stringify(childReady)};
const childPidText = String(child.pid);
const childRow = processRow(child.pid);
const childStart = childRow && childRow !== 'absent' ? preciseLinuxIdentity(childRow).start : '';
fs.writeFileSync(childExpected + '.tmp', JSON.stringify({ pid: child.pid, start: childStart }));
fs.renameSync(childExpected + '.tmp', childExpected);
const hasChildPid = () => {
  if (!fs.existsSync(childReady)) return false;
  try {
    const p = JSON.parse(fs.readFileSync(childReady, 'utf8'));
    return p?.pid === child.pid && typeof p.start === 'string' && p.start.trim() !== '' && (childStart === '' || p.start === childStart);
  } catch { return false; }
};
let childExited = false, childExitCode: number | null = null, childSignal: string | null = null;
void child.exited.then((code) => { childExitCode = code; childSignal = child.signalCode; childExited = true; });
const childDeadline = Date.now() + 15_000;
while (!hasChildPid() && !childExited && Date.now() < childDeadline) await Bun.sleep(20);
if (!hasChildPid()) {
  const got = fs.existsSync(childReady) ? JSON.stringify(fs.readFileSync(childReady, 'utf8').trim()) : 'missing';
  const out = fs.existsSync(childLog) ? fs.readFileSync(childLog, 'utf8').trim().slice(-400) : '';
  const outNote = out ? ', output=' + JSON.stringify(out) : '';
  console.error(childExited ? 'fixture child (pid=' + child.pid + ') exited early (code=' + childExitCode + ', signal=' + childSignal + outNote + '; childReady=' + got + ')' : fs.existsSync(childReady) ? 'fixture child (pid=' + child.pid + ') wrote wrong PID ' + got + ' to childReady (expected ' + childPidText + ')' + outNote : 'fixture child (pid=' + child.pid + ') never wrote childReady within 15000ms' + outNote);
  try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
  process.exit(1);
}
`,
    );
    const describeChildPending = () => {
      if (!existsSync(childExpected)) return undefined;
      const raw = readFileSync(childExpected, "utf8").trim();
      const label = String(parsePidIdentity(raw)?.pid ?? raw);
      const out = existsSync(childLog)
        ? readFileSync(childLog, "utf8").trim().slice(-400)
        : "";
      const outNote = out ? ` (child output=${JSON.stringify(out)})` : "";
      return existsSync(childReady)
        ? `fixture child (pid=${label}): ${childReady} held wrong PID ${JSON.stringify(readFileSync(childReady, "utf8").trim())} (expected ${label})${outNote}`
        : `fixture child (pid=${label}): ${childReady} was never created within 15000ms${outNote}`;
    };
    let childIdentity: PidIdentity | undefined;
    try {
      const root = await waitForValue(
        ready,
        "scope publication",
        parseReadyRoot,
        handle,
        describeChildPending,
      );
      childIdentity = await waitForValue(
        childReady,
        "fixture child",
        parsePidIdentity,
        handle,
      );
      expect(childIdentity.pid).toBeGreaterThan(1);
      await kill(proc);
      expect(reapInSandbox(f)).toEqual([]);
      expect(existsSync(root)).toBe(true);
      expect(inventory(f.store)).toHaveLength(1);
    } finally {
      const targets: PidIdentity[] = [];
      if (
        proc.exitCode === null &&
        proc.signalCode === null &&
        isSafeChildPid(proc.pid)
      ) {
        const tree = await captureProcessTree(proc.pid, async () => {
          const rows = await processTable();
          return rows === null ? null : preciseLinuxSubtree(rows, [proc.pid]);
        });
        for (const row of tree ?? [])
          if (
            row.pid !== proc.pid &&
            isSafeChildPid(row.pid) &&
            row.start !== ""
          )
            targets.push({ pid: row.pid, start: row.start });
      }
      await kill(proc);
      if (childIdentity) targets.push(childIdentity);
      for (const path of [childExpected, childReady])
        if (existsSync(path)) {
          const parsed = parsePidIdentity(readFileSync(path, "utf8"));
          if (parsed) targets.push(parsed);
        }
      const seen = new Set<string>();
      for (const target of targets) {
        const key = `${target.pid}\0${target.start}`;
        if (seen.has(key)) continue;
        seen.add(key);
        await killVerifiedProcess(target);
      }
    }
  },
  45_000,
);

async function killNode(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    await exited;
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

test("a nested scope with its own dead closed registration is reaped with its outer root", async () => {
  const f = sandbox();
  const root = await abandoned(f);
  const nested = join(root, "jig-test-tmp.nested");
  mkdirSync(nested);
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--eval",
      `import { writeScratchOwner } from ${JSON.stringify(OWNER_MODULE)};
       import { registerFixtureScope } from ${JSON.stringify(resolve(import.meta.dir, "../packages/harness/src/shared/test-fixture-registry.ts"))};
       writeScratchOwner(${JSON.stringify(nested)});
       const res = registerFixtureScope(${JSON.stringify(nested)}, undefined, ${JSON.stringify(f.store)});
       if (!res.ok) throw new Error(res.failure.reason);`,
    ],
    { env: f.env, timeout: 15_000 },
  );
  expectSpawnExit(child, 0, "registered nested scope");
  expect(inventory(f.store)).toHaveLength(2);
  expect(reapInSandbox(f)).toEqual([root]);
  expect(existsSync(root)).toBe(false);
  expect(inventory(f.store)).toEqual([]);
}, 30_000);

test("a later sweep recovers a detached tree and killed sweeper scope after interrupted removal", async () => {
  const f = sandbox();
  const oldRoot = await abandoned(f);
  expect(inventory(f.store)).toHaveLength(1);
  const crashState = join(f.base, "crash-state.json");
  const killPreload = join(f.base, "kill-before-remove.ts");
  writeFileSync(
    killPreload,
    `import { mock } from "bun:test";
import * as fs from "node:fs";
import { basename } from "node:path";
const { rmSync } = fs;
mock.module("node:fs", () => ({
  ...fs,
  rmSync(path, options) {
    if (typeof path === "string" && basename(path).startsWith("jig-test-tmp-detached.")) {
      fs.writeFileSync(${JSON.stringify(crashState)}, JSON.stringify({
        staging: path,
        sweeperRoot: process.env.JIG_TEST_TMPDIR ?? "",
      }));
      process.kill(process.pid, "SIGKILL");
    }
    return rmSync(path, options);
  },
}));
`,
  );
  const interrupted = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      killPreload,
      "--eval",
      `delete process.env.JIG_TEST_FIXTURE_REGISTRY;
       delete process.env.JIG_TEST_FIXTURE_NODE;
       const { scopeTestTmpdir, reapAbandonedTestTmpdirs } = await import(${JSON.stringify(TMPDIR_MODULE)});
       const scope = scopeTestTmpdir({ fixtureStartup: true });
       await reapAbandonedTestTmpdirs(scope);`,
    ],
    { env: f.env, timeout: 15_000 },
  );
  expectSpawnExitNot(interrupted, 0, "interrupted startup sweep");
  const { staging, sweeperRoot } = JSON.parse(
    readFileSync(crashState, "utf8"),
  ) as { staging: string; sweeperRoot: string };
  expect(existsSync(oldRoot)).toBe(false);
  expect(existsSync(join(staging, oldRoot.split(/[/\\]/).at(-1) ?? ""))).toBe(
    true,
  );
  expect(existsSync(sweeperRoot)).toBe(true);
  // The detached root's old registration is already retired; only the killed sweeper's remains.
  expect(inventory(f.store).map((scope) => scope.root)).toEqual([sweeperRoot]);
  expect(readdirSync(`${f.store}.detached`)).toHaveLength(1);

  expect(reapInSandbox(f)).toEqual([sweeperRoot]);
  expect(existsSync(staging)).toBe(false);
  expect(existsSync(sweeperRoot)).toBe(false);
  expect(inventory(f.store)).toEqual([]);
  expect(readdirSync(`${f.store}.detached`)).toEqual([]);
}, 30_000);

test("detached recovery runs even with no abandoned roots, and leaves a live sweeper's staging alone", async () => {
  const f = sandbox(`
import { mock } from "bun:test";
import * as fs from "node:fs";
const { readdirSync } = fs;
mock.module("node:fs", () => ({
  ...fs,
  readdirSync(path, options) {
    if (typeof path === "string" && path.endsWith("test-fixtures-v1.detached"))
      throw new Error("detached records must be read incrementally");
    return readdirSync(path, options);
  }
}));
`);
  const detachedDir = `${f.store}.detached`;
  mkdirSync(detachedDir, { recursive: true });
  const id = "11111111-2222-3333-4444-555555555555";
  const staging = join(resolve(f.systemTmpdir), `jig-test-tmp-detached.${id}`);
  mkdirSync(join(staging, "jig-test-tmp.detached-tree"), { recursive: true });
  const recordFile = join(detachedDir, `${id}.json`);
  const ready = join(f.base, "live-sweeper-ready");
  const liveness = LIVENESS_MODULE;
  const holder = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import { writeFileSync } from "node:fs";
       import { encodeIdentity, ownIdentity } from ${JSON.stringify(liveness)};
       writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
         version: 1,
         path: ${JSON.stringify(staging)},
         owner: encodeIdentity(ownIdentity()),
       }));
       writeFileSync(${JSON.stringify(ready)}, "ok");
       setInterval(() => {}, 1000);`,
    ],
    { env: f.env, stdout: "pipe", stderr: "pipe" },
  );
  try {
    await waitFor(ready, "live detached holder");
    expect(reapInSandbox(f)).toEqual([]);
    expect(existsSync(staging)).toBe(true);
    expect(existsSync(recordFile)).toBe(true);
  } finally {
    await kill(holder);
  }
  expect(reapInSandbox(f)).toEqual([]);
  expect(existsSync(staging)).toBe(false);
  expect(existsSync(recordFile)).toBe(false);
}, 30_000);

test("the preload removes the scope of a killed run at the next run's start", async () => {
  const f = sandbox();
  const fixtureDir = join(f.base, "fixture");
  mkdirSync(fixtureDir);
  const clean = join(fixtureDir, "clean.ts");
  const admissionAtRemoval = join(f.base, "admission-at-removal");
  const scratchWriter = join(
    f.home,
    ".local/state/jig/gc-locks/scratch/writer",
  );
  writeFileSync(
    clean,
    `import { mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
delete process.env.JIG_TEST_FIXTURE_REGISTRY;
delete process.env.JIG_TEST_FIXTURE_NODE;
const { rmSync } = fs;
mock.module("node:fs", () => ({
  ...fs,
  rmSync(path, options) {
    if (typeof path === "string" && fs.lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      const hasMarker = (dir) => fs.existsSync(join(dir, "abandoned-marker"));
      const detached = fs.readdirSync(path, { withFileTypes: true })
        .some(entry => entry.isDirectory() && hasMarker(join(path, entry.name)));
      if (hasMarker(path) || detached)
        fs.writeFileSync(${JSON.stringify(admissionAtRemoval)}, String(fs.existsSync(${JSON.stringify(scratchWriter)})));
    }
    return rmSync(path, options);
  },
}));
`,
  );
  writeFileSync(
    join(fixtureDir, "bunfig.toml"),
    `[test]\npreload = [${JSON.stringify(clean)}, ${JSON.stringify(PRELOAD_PATH)}]\n`,
  );
  const ready = join(f.base, "killed-ready");
  writeFileSync(
    join(fixtureDir, "probe1.test.ts"),
    `import { test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
test("wait for kill", () => {
  const ready = ${JSON.stringify(ready)};
  writeFileSync(
    ready + ".tmp",
    JSON.stringify({ root: process.env.JIG_TEST_TMPDIR ?? "" }),
  );
  renameSync(ready + ".tmp", ready);
  return new Promise(() => {});
}, 60_000);
`,
  );
  writeFileSync(
    join(fixtureDir, "probe2.test.ts"),
    `import { test, expect } from "bun:test";
test("next run", () => expect(1).toBe(1));
`,
  );
  let firstOut = "";
  const first = spawn(process.execPath, ["test", "probe1.test.ts"], {
    cwd: fixtureDir,
    env: { ...f.env } as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const appendFirst = (chunk: Buffer) => {
    firstOut = (firstOut + chunk.toString("utf8")).slice(-2000);
  };
  first.stdout?.on("data", appendFirst);
  first.stderr?.on("data", appendFirst);
  const firstClosed = once(first, "close");
  const firstHandle: WaitProcess = {
    exited: () => first.exitCode !== null || first.signalCode !== null,
    status: () => `code=${first.exitCode}, signal=${first.signalCode}`,
    peekOutput: () => firstOut.trim().slice(-400),
    flushOutput: async () => {
      await Promise.race([firstClosed, Bun.sleep(200)]);
      return firstOut.trim().slice(-400);
    },
  };
  let oldRoot: string;
  try {
    oldRoot = await waitForValue(
      ready,
      "killed run scope",
      parseReadyRoot,
      firstHandle,
    );
  } finally {
    await killNode(first);
  }
  expect(oldRoot).not.toBe("");
  expect(existsSync(oldRoot)).toBe(true);
  expect(inventory(f.store)).toHaveLength(1);
  writeFileSync(join(oldRoot, "abandoned-marker"), "");

  const second = spawnSync(process.execPath, ["test", "probe2.test.ts"], {
    cwd: fixtureDir,
    env: { ...f.env } as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 30_000,
  });
  expectSpawnExit(
    { exitCode: second.status, stdout: second.stdout, stderr: second.stderr },
    0,
    "next test run",
  );
  expect(readFileSync(admissionAtRemoval, "utf8")).toBe("false");
  expect(existsSync(oldRoot)).toBe(false);
  expect(
    readdirSync(f.systemTmpdir).filter((name) =>
      name.startsWith("jig-test-tmp."),
    ),
  ).toEqual([]);
  expect(inventory(f.store).some((scope) => scope.root === oldRoot)).toBe(
    false,
  );
}, 45_000);

test("a detached cleanup stat failure keeps its record and allows startup", async () => {
  const f = sandbox(`
import { mock } from "bun:test";
import * as fs from "node:fs";
import { basename } from "node:path";
const { lstatSync } = fs;
mock.module("node:fs", () => ({
  ...fs,
  lstatSync(path, options) {
    if (typeof path === "string" && basename(path).startsWith("jig-test-tmp-detached."))
      throw Object.assign(new Error("detached scratch stat failed"), { code: "EIO" });
    return lstatSync(path, options);
  }
}));
`);
  const root = await abandoned(f);
  expect(reapInSandbox(f)).toEqual([root]);
  expect(existsSync(root)).toBe(false);
  expect(readdirSync(`${f.store}.detached`)).toHaveLength(1);
}, 30_000);
