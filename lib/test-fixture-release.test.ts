/** A finished run leaves no registration, and a full or busy registry never stops one. */
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { encodeIdentity, ownIdentity } from "../plugin/shared/liveness.ts";
import { exclusiveGcLock } from "../packages/harness/src/shared/gc-lock.ts";
import { SCRATCH_OWNER_FILE } from "../packages/harness/src/shared/scratch-owner.ts";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "./test-helpers/fake-program.ts";
import { skipsOnWindows } from "./test-helpers/windows-skip.ts";

const TMPDIR_MODULE = resolve(import.meta.dir, "test-tmpdir.ts");
const PRELOAD = resolve(import.meta.dir, "test-tmpdir-bun-preload.ts");
const bases: string[] = [];
afterEach(() => {
  for (const base of bases.splice(0))
    rmSync(base, { recursive: true, force: true });
  // A full registry is tens of thousands of folders on a shared host's disk.
}, 60_000);

/** Beside this run's own scope, not in it: a live scope around a run rightly keeps what it left. */
function machine(limit?: number) {
  const base = mkdtempSync(
    join(process.env.JIG_TEST_TMPDIR_SYSTEM ?? tmpdir(), "fixture-release-"),
  );
  bases.push(base);
  const scratch = join(base, "tmp");
  const home = join(base, "home");
  const state = join(home, ".local/state/jig");
  mkdirSync(scratch);
  mkdirSync(state, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
    JIG_TEST_FIXTURE_REGISTRY_LIMIT: limit?.toString(),
  };
  const store = join(state, "test-fixtures-v1");
  return { base, scratch, state, store, env };
}
/** This test process hands every child its own membership; the runs under test start without one. */
const FRESH = `delete process.env.JIG_TEST_FIXTURE_REGISTRY;
delete process.env.JIG_TEST_FIXTURE_NODE;
`;
type Machine = ReturnType<typeof machine>;

function start(m: Machine, source: string, membership = FRESH) {
  const file = join(m.base, `run-${randomUUID()}.ts`);
  writeFileSync(
    file,
    `import { existsSync, mkdirSync, writeFileSync } from "node:fs";
${membership}const { scopeTestTmpdir } = await import(${JSON.stringify(TMPDIR_MODULE)});
const scope = scopeTestTmpdir({ fixtureStartup: true });
${source}`,
  );
  return Bun.spawn([process.execPath, "--no-env-file", file], {
    env: m.env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 45_000,
  });
}
async function ended(child: ReturnType<typeof start>) {
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  return { exitCode, stdout, stderr };
}
async function until(path: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Deadline waiting for ${path}`);
    await Bun.sleep(20);
  }
}
const left = (m: Machine) => (existsSync(m.store) ? readdirSync(m.store) : []);

/** Registrations of processes that have ended, whose roots are gone unless one is named. */
function fill(
  m: Machine,
  count: number,
  opaque: (i: number) => boolean,
  only?: string,
): void {
  const identity = encodeIdentity({ ...ownIdentity(), pid: 2_147_483_647 });
  const [owner, launch] = [randomUUID(), randomUUID()];
  // One set of files for each family, linked into its registrations, stays
  // under a filesystem's limit of links and fills a large store in seconds.
  for (let family = 0; family * 10_000 < count; family++) {
    const root = only ?? join(m.scratch, `gone-${family}`);
    const source = (name: string, value: object): string => {
      const file = join(m.base, `${name}-${family}`);
      writeFileSync(file, JSON.stringify({ version: 1, ...value }));
      return file;
    };
    const registered = source("registered", {
      state: "registered",
      parent: null,
      identity,
    });
    const native = source("opaque", {
      state: "opaque",
      parent: owner,
      opaqueReason: "native",
    });
    const scope = source("scope", {
      root,
      createdAt: "2026-01-01T00:00:00Z",
      registeredBy: identity,
    });
    const name = `scope-${createHash("sha256").update(root).digest("hex")}.json`;
    for (
      let i = family * 10_000;
      i < Math.min(count, (family + 1) * 10_000);
      i++
    ) {
      const registry = join(m.store, randomUUID());
      mkdirSync(join(registry, "nodes"), { recursive: true });
      linkSync(registered, join(registry, "nodes", `${owner}.json`));
      if (opaque(i))
        linkSync(native, join(registry, "nodes", `${launch}.json`));
      linkSync(scope, join(registry, name));
    }
  }
}

test("a run that ends normally leaves no registration, whether or not it started native programs", async () => {
  const m = machine();
  const native = `Bun.spawnSync([process.execPath, "--version"]);`;
  for (const source of ["", native]) {
    const run = await ended(
      start(
        m,
        `${source}
writeFileSync(${JSON.stringify(join(m.base, "seen"))}, process.cwd());
scope.release();
console.log("ended");`,
      ),
    );
    expectSpawnExit(run, 0);
    expect(run.stdout).toContain("ended");
    expect(left(m)).toEqual([]);
  }
}, 60_000);

test("a finished bun test run leaves no registration, also when a test failed", async () => {
  const m = machine();
  const fresh = join(m.base, "fresh.ts");
  writeFileSync(fresh, FRESH);
  writeFileSync(
    join(m.base, "bunfig.toml"),
    `[test]\npreload = [${JSON.stringify(fresh)}, ${JSON.stringify(PRELOAD)}]\n`,
  );
  for (const expected of [1, 2]) {
    writeFileSync(
      join(m.base, "probe.test.ts"),
      `import { expect, test } from "bun:test";
test("probe", () => { Bun.spawnSync([process.execPath, "--version"]); expect(1).toBe(${expected}); });`,
    );
    const run = Bun.spawnSync([process.execPath, "test", "./probe.test.ts"], {
      cwd: m.base,
      env: m.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 45_000,
    });
    expectSpawnExit(run, expected - 1);
    expect(left(m)).toEqual([]);
  }
}, 100_000);

test("a run that leaves another scope's root behind keeps its registration", async () => {
  const m = machine();
  const run = await ended(
    start(
      m,
      `process.env.TMPDIR = process.env.TMP = process.env.TEMP = ${JSON.stringify(m.scratch)};
const beside = scopeTestTmpdir();
scope.release();
if (!existsSync(beside.root)) process.exit(3);`,
    ),
  );
  expectSpawnExit(run, 0);
  expect(left(m)).toHaveLength(1);
}, 60_000);

test.skipIf(
  skipsOnWindows("process-lifecycle", "Windows has no SIGSTOP to pause a run"),
)(
  "live and paused runs keep their scratch and registration while others end, and a killed one's goes",
  async () => {
    // The four held runs fill it, so each later run must make room.
    const m = machine(4);
    const hold = (name: string) => `
writeFileSync(scope.root + "/work", "work");
writeFileSync(${JSON.stringify(m.base)} + "/${name}.tmp", scope.root);
require("node:fs").renameSync(${JSON.stringify(m.base)} + "/${name}.tmp", ${JSON.stringify(m.base)} + "/${name}");
setInterval(() => {}, 1000);`;
    // "rootless" removed its scratch and still runs: only its process counts.
    const names = ["live", "paused", "killed", "rootless"];
    const held = names.map((name) => start(m, hold(name)));
    try {
      await Promise.all(names.map((name) => until(join(m.base, name))));
      const roots = await Promise.all(
        names.map((name) => Bun.file(join(m.base, name)).text()),
      );
      const [live = "", paused = "", killed = "", rootless = ""] = roots;
      held[1]?.kill("SIGSTOP");
      held[2]?.kill("SIGKILL");
      await held[2]?.exited;
      rmSync(killed, { recursive: true });
      rmSync(rootless, { recursive: true });
      expect(left(m)).toHaveLength(4);
      for (let i = 0; i < 3; i++) {
        const run = await ended(start(m, "scope.release();"));
        expectSpawnExit(run, 0);
        expect(run.stderr).not.toContain("report-only");
      }
      expect(left(m)).toHaveLength(3);
      for (const root of [live, paused])
        expect(existsSync(join(root, "work"))).toBe(true);
    } finally {
      for (const child of held) child.kill("SIGKILL");
      await Promise.all(held.map((child) => child.exited));
    }
  },
  90_000,
);

test("a run with native launches keeps its registration while another registration's root encloses it", async () => {
  const m = machine();
  fill(m, 1, () => false, m.scratch);
  const native = `Bun.spawnSync([process.execPath, "--version"]);`;
  for (const [source, count] of [
    ["", 1],
    [native, 2],
  ] as const) {
    const run = await ended(start(m, `${source} scope.release();`));
    expectSpawnExit(run, 0);
    expect(left(m)).toHaveLength(count);
  }
}, 60_000);

test("a run whose child still runs keeps its registration", async () => {
  const m = machine();
  const ready = join(m.base, "child");
  const config = join(m.base, "empty.toml");
  writeFileSync(config, "");
  const run = await ended(
    start(
      m,
      `const child = Bun.spawn([process.execPath, "--no-env-file", ${JSON.stringify(`--config=${config}`)}, "-e",
  ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(ready)}, "up"); setInterval(() => {}, 1000);`)}],
  { env: { ...process.env }, stdout: "ignore", stderr: "ignore" });
while (!existsSync(${JSON.stringify(ready)})) await Bun.sleep(20);
scope.release();
writeFileSync(${JSON.stringify(join(m.base, "left"))}, String(require("node:fs").readdirSync(${JSON.stringify(m.store)}).length));
child.kill("SIGKILL");
await child.exited;`,
    ),
  );
  expectSpawnExit(run, 0);
  expect(await Bun.file(join(m.base, "left")).text()).toBe("1");
}, 60_000);

test("a child that outlives its run's registration can still open a scope", async () => {
  const m = machine();
  const gone = join(m.store, randomUUID());
  const run = await ended(
    start(
      m,
      `console.log("open"); scope.release();`,
      `process.env.JIG_TEST_FIXTURE_REGISTRY = ${JSON.stringify(gone)};
process.env.JIG_TEST_FIXTURE_NODE = ${JSON.stringify(randomUUID())};
`,
    ),
  );
  expectSpawnExit(run, 0);
  expect(run.stdout).toContain("open");
  expect(run.stderr).not.toContain("report-only");
  expect(left(m)).toEqual([]);
}, 60_000);

test("a child whose run's registration goes while it starts can still open a scope", async () => {
  const m = machine();
  const registry = join(m.store, randomUUID());
  mkdirSync(join(registry, "nodes"), { recursive: true });
  const locks = join(m.state, "gc-locks");
  let child: ReturnType<typeof start> | undefined;
  await exclusiveGcLock(
    "scratch",
    async () => {
      child = start(
        m,
        `console.log("open"); scope.release();`,
        `process.env.JIG_TEST_FIXTURE_REGISTRY = ${JSON.stringify(registry)};
process.env.JIG_TEST_FIXTURE_NODE = ${JSON.stringify(randomUUID())};
`,
      );
      // Its first try for the lock comes after it saw the registration.
      const deadline = Date.now() + 5000;
      while (
        !readdirSync(join(locks, "scratch")).some((name) =>
          name.startsWith("reader-"),
        )
      ) {
        if (Date.now() >= deadline) throw new Error("The child did not start");
        await Bun.sleep(1);
      }
      rmSync(registry, { recursive: true });
    },
    locks,
  );
  if (!child) throw new Error("No child was started");
  const run = await ended(child);
  expectSpawnExit(run, 0);
  expect(run.stdout).toContain("open");
  expect(run.stderr).not.toContain("report-only");
  expect(left(m)).toEqual([]);
}, 60_000);

// The documented limit (gc README, fixture registry): a run inside another
// scope keeps its refusal under a held lock, since a collection may be moving
// the tree it would join.
test.each([
  [
    "a child that inherits a registration",
    (m: Machine, registry: string) => ({
      preamble: `process.env.JIG_TEST_FIXTURE_REGISTRY = ${JSON.stringify(registry)};
process.env.JIG_TEST_FIXTURE_NODE = ${JSON.stringify(randomUUID())};
`,
      parent: m.scratch,
      left: [] as string[],
    }),
  ],
  [
    "a scope under another scope's root",
    (m: Machine) => {
      const outer = join(m.scratch, "outer");
      mkdirSync(outer);
      writeFileSync(join(outer, SCRATCH_OWNER_FILE), "{}");
      return {
        preamble: `${FRESH}process.env.TMPDIR = process.env.TMP = process.env.TEMP = ${JSON.stringify(outer)};
`,
        parent: outer,
        left: [SCRATCH_OWNER_FILE],
      };
    },
  ],
] as const)(
  "a run inside another scope beside a collector that keeps the lock refuses rather than going on report-only: %s",
  async (_kind, membership) => {
    const m = machine();
    const registry = join(m.store, randomUUID());
    mkdirSync(join(registry, "nodes"), { recursive: true });
    const { preamble, parent, left } = membership(m, registry);
    const run = await exclusiveGcLock(
      "scratch",
      () => ended(start(m, `console.log("open"); scope.release();`, preamble)),
      join(m.state, "gc-locks"),
    );
    expectSpawnExit(run, 1);
    expect(run.stdout).not.toContain("open");
    expect(run.stderr).toContain("collection in progress");
    expect(run.stderr).toContain("retry creation");
    expect(run.stderr).not.toContain("report-only");
    expect(readdirSync(registry)).toEqual(["nodes"]);
    expect(readdirSync(parent)).toEqual(left);
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "a run releases a registration it made before its own start time could be read",
  async () => {
    const m = machine();
    const readable = join(m.base, "readable");
    writeFakeProgram(
      join(m.base, "ps"),
      `#!/bin/sh\n[ -e ${JSON.stringify(readable)} ] || exit 2\nexec ${JSON.stringify(Bun.which("ps") ?? "/bin/ps")} "$@"\n`,
    );
    m.env.PATH = `${m.base}${delimiter}${process.env.PATH ?? ""}`;
    const run = await ended(
      start(
        m,
        `const { ownIdentity } = await import(${JSON.stringify(resolve(import.meta.dir, "../plugin/shared/liveness.ts"))});
if (ownIdentity().start !== "") process.exit(3);
writeFileSync(${JSON.stringify(readable)}, "");
while (ownIdentity().start === "") await Bun.sleep(20);
scope.release();`,
      ),
    );
    expectSpawnExit(run, 0);
    expect(left(m)).toEqual([]);
  },
  60_000,
);

/** Large enough that reading it whole takes seconds, which a run must not do under the shared lock. */
const FULL = 30_000;
const RUNS = 32;
test.each([
  ["half of them with native launches", (i: number) => i % 2 === 0],
  ["all of them with native launches", () => true],
] as const)(
  "many runs start at once beside a registry full of ended registrations, %s",
  async (_name, opaque) => {
    const m = machine(FULL);
    fill(m, FULL, opaque);
    const runs = await Promise.all(
      Array.from({ length: RUNS }, () =>
        ended(start(m, `console.log("ran"); scope.release();`)),
      ),
    );
    for (const run of runs) {
      expectSpawnExit(run, 0);
      expect(run.stdout).toContain("ran");
      const refused = run.stderr.split("\n").filter(Boolean);
      expect(refused.length).toBeLessThanOrEqual(1);
      for (const line of refused) {
        expect(line).toContain(`bound of ${FULL}`);
        expect(line).toContain("jig gc --kind scratch --collect");
      }
    }
    if (!opaque(1)) {
      expect(left(m).length).toBeLessThan(FULL);
    }
  },
  120_000,
);

test("a run beside a collector that keeps the lock says so in one line and goes on", async () => {
  const m = machine();
  await exclusiveGcLock(
    "scratch",
    async () => {
      const run = await ended(start(m, `console.log("ran"); scope.release();`));
      expectSpawnExit(run, 0);
      expect(run.stdout).toContain("ran");
      const lines = run.stderr.split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("holds the lock");
      expect(lines[0]).toContain("holds 0 registrations against its bound of");
    },
    join(m.state, "gc-locks"),
  );
  expect(readdirSync(m.scratch)).toEqual([]);
}, 60_000);
