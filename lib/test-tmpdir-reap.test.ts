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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  fixtureScopeInventory,
  registerFixtureScope,
} from "../packages/harness/src/shared/test-fixture-registry.ts";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "./test-helpers/windows-skip.ts";

const TMPDIR_MODULE = resolve(import.meta.dir, "test-tmpdir.ts");
const PRELOAD_PATH = resolve(import.meta.dir, "test-tmpdir-bun-preload.ts");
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
fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ root: scope.root }));
setInterval(() => {}, 1000);
`,
  );
  const proc = Bun.spawn([process.execPath, ...f.bunArgs, script], {
    env: f.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { proc, ready, script };
}

async function abandoned(f: ReturnType<typeof sandbox>) {
  const { proc, ready } = spawnScope(f, "");
  await waitFor(ready, "scope publication");
  const root = JSON.parse(readFileSync(ready, "utf8")).root as string;
  await kill(proc);
  return root;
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
  const { proc, ready } = spawnScope(f, "");
  try {
    await waitFor(ready, "scope publication");
    const root = JSON.parse(readFileSync(ready, "utf8")).root as string;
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
  const { proc, ready } = spawnScope(
    f,
    `Bun.spawnSync([process.execPath, '--version'], { stdout: 'ignore', stderr: 'ignore' });`,
  );
  await waitFor(ready, "opaque fixture publication");
  const root = JSON.parse(readFileSync(ready, "utf8")).root as string;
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
    const childProgram = join(f.base, "child.ts");
    const config = join(f.base, "empty.toml");
    writeFileSync(
      childProgram,
      `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(childReady)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(config, "");
    const { proc, ready } = spawnScope(
      f,
      `const child = Bun.spawn([process.execPath, '--no-env-file', '--config=' + ${JSON.stringify(config)}, ${JSON.stringify(childProgram)}], { env: { ...process.env }, stdout: 'ignore', stderr: 'ignore' });
while (!fs.existsSync(${JSON.stringify(childReady)})) await Bun.sleep(20);
`,
    );
    let childPid: number | undefined;
    try {
      await waitFor(ready, "scope publication");
      await waitFor(childReady, "fixture child");
      childPid = Number(readFileSync(childReady, "utf8"));
      const root = JSON.parse(readFileSync(ready, "utf8")).root as string;
      await kill(proc);
      const reaped = reapInSandbox(f);
      expect(reaped).toEqual([]);
      expect(existsSync(root)).toBe(true);
      expect(inventory(f.store)).toHaveLength(1);
    } finally {
      await kill(proc);
      if (childPid !== undefined)
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // Already exited.
        }
    }
  },
  45_000,
);

async function killNode(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
  await exited;
}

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
import { writeFileSync } from "node:fs";
test("wait for kill", () => {
  writeFileSync(${JSON.stringify(ready)}, process.env.JIG_TEST_TMPDIR ?? "");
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
  const first = spawn(process.execPath, ["test", "probe1.test.ts"], {
    cwd: fixtureDir,
    env: { ...f.env } as NodeJS.ProcessEnv,
    stdio: "ignore",
  });
  let oldRoot: string;
  try {
    await waitFor(ready, "killed run scope");
    oldRoot = readFileSync(ready, "utf8");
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
