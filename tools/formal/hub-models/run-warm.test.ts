import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { failed, ok } from "../../../plugin/shared/outcome.ts";
import { planIndex } from "./checks.ts";
import { loadIndex } from "./index-file.ts";
import { runModels } from "./run.ts";
import { cleanup, fresh } from "./run.test-helper.ts";
import { warmRustEvaluator, warmupLockPath } from "./warm.ts";

afterEach(cleanup);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const tools = { quint: "0.35.0", apalache: "0.62.4", java: "21" };

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A fake `bunx` (or another tool) in its own directory. */
function fakeBin(name: string, script: string): string {
  const dir = tempDir("jig-warm-bin-");
  const path = join(dir, name);
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return dir;
}

function lockOf(quintHome: string): string {
  return warmupLockPath({ QUINT_HOME: quintHome });
}

test("concurrent warmups run one probe at a time and clean up the lock", async () => {
  const bin = tempDir("jig-warm-bin-");
  const calls = join(bin, "calls.log");
  const running = join(bin, "running");
  writeFileSync(
    join(bin, "bunx"),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
if [ -e '${running}' ]; then printf 'overlap\\n' >> '${calls}'; exit 1; fi
: > '${running}'
sleep 0.3
rm -f '${running}'
printf 'found a counterexample\n' >&2
printf '  ❌ violated\n' >&2
exit 1
`,
  );
  chmodSync(join(bin, "bunx"), 0o755);
  const quintHome = join(bin, "quint");
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    QUINT_HOME: quintHome,
  };
  const scratch = tempDir("jig-warm-scratch-");
  const probe = { tools, timeoutMs: 5000 };
  const warmed = await Promise.all([
    warmRustEvaluator(probe, env, scratch, "127.0.0.1:9999"),
    warmRustEvaluator(probe, env, scratch, "127.0.0.1:9999"),
  ]);
  expect(warmed.every((result) => result.ok)).toBe(true);
  const log = readFileSync(calls, "utf8").trim().split("\n");
  expect(log).not.toContain("overlap");
  expect(log).toHaveLength(2);
  for (const line of log) {
    expect(line).toContain("--invariant=violated");
    expect(line).toContain("--max-steps=1");
    expect(line).toContain("--backend=apalache");
    expect(line).toContain("--server-endpoint=127.0.0.1:9999");
  }
  expect(existsSync(lockOf(quintHome))).toBe(false);
});

test("a stale warmup lock is replaced", async () => {
  const calls = join(tempDir("jig-warm-calls-"), "calls.log");
  const bin = fakeBin(
    "bunx",
    `#!/bin/sh
echo called >> '${calls}'
printf 'found a counterexample\n  ❌ violated\n' >&2
exit 1
`,
  );
  const quintHome = join(bin, "quint");
  const lock = lockOf(quintHome);
  const dead = Bun.spawn([process.execPath, "--no-env-file", "-e", ""], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await dead.exited;
  writeFileSync(lock, `${dead.pid}\n`);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    QUINT_HOME: quintHome,
  };
  const scratch = tempDir("jig-warm-scratch-");
  const warmed = await warmRustEvaluator(
    { tools, timeoutMs: 5000 },
    env,
    scratch,
    undefined,
  );
  expect(warmed.ok).toBe(true);
  expect(readFileSync(calls, "utf8")).toContain("called");
  expect(existsSync(lock)).toBe(false);
});

test("simultaneous stale-lock recovery runs one probe at a time", async () => {
  const bin = tempDir("jig-warm-bin-");
  const calls = join(bin, "calls.log");
  const running = join(bin, "running");
  writeFileSync(
    join(bin, "bunx"),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
if [ -e '${running}' ]; then printf 'overlap\\n' >> '${calls}'; exit 1; fi
: > '${running}'
sleep 0.3
rm -f '${running}'
printf 'found a counterexample\n' >&2
printf '  ❌ violated\n' >&2
exit 1
`,
  );
  chmodSync(join(bin, "bunx"), 0o755);
  const quintHome = join(bin, "quint");
  const lock = lockOf(quintHome);
  const dead = Bun.spawn([process.execPath, "--no-env-file", "-e", ""], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await dead.exited;
  writeFileSync(lock, `${dead.pid}\n`);
  const module = fileURLToPath(new URL("./warm.ts", import.meta.url));
  const script = `
    import { warmRustEvaluator } from ${JSON.stringify(module)};
    const warmed = await warmRustEvaluator(
      { tools: ${JSON.stringify(tools)}, timeoutMs: 5000 },
      process.env,
      process.env.SCRATCH,
      "127.0.0.1:9999",
    );
    if (!warmed.ok) {
      console.error(warmed.failure.reason);
      process.exit(1);
    }
  `;
  const procs = [0, 1, 2].map((n) => {
    const scratch = tempDir(`jig-warm-scratch-${n}-`);
    return Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        QUINT_HOME: quintHome,
        SCRATCH: scratch,
      },
      stdout: "ignore",
      stderr: "pipe",
    });
  });
  const results = await Promise.all(
    procs.map(async (proc) => ({
      code: await proc.exited,
      stderr: await new Response(proc.stderr).text(),
    })),
  );
  for (const result of results) expect(result.code, result.stderr).toBe(0);
  const log = readFileSync(calls, "utf8").trim().split("\n");
  expect(log).not.toContain("overlap");
  expect(log).toHaveLength(3);
  expect(existsSync(lock)).toBe(false);
}, 30_000);

test("a held warmup lock that never clears fails the warmup", async () => {
  const calls = join(tempDir("jig-warm-calls-"), "calls.log");
  const bin = fakeBin(
    "bunx",
    `#!/bin/sh
echo called >> '${calls}'
exit 1
`,
  );
  const quintHome = join(bin, "quint");
  const lock = lockOf(quintHome);
  writeFileSync(lock, `${process.pid}\n`);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    QUINT_HOME: quintHome,
  };
  const scratch = tempDir("jig-warm-scratch-");
  try {
    const warmed = await warmRustEvaluator(
      { tools, timeoutMs: 100 },
      env,
      scratch,
      undefined,
    );
    expect(warmed.ok).toBe(false);
    if (!warmed.ok) expect(warmed.failure.reason).toContain("lock");
  } finally {
    rmSync(lock, { force: true });
  }
  expect(existsSync(calls)).toBe(false);
}, 15_000);

test("a lock path that is not a lock file fails the warmup without a probe", async () => {
  const calls = join(tempDir("jig-warm-calls-"), "calls.log");
  const bin = fakeBin(
    "bunx",
    `#!/bin/sh
echo called >> '${calls}'
printf 'found a counterexample\n  ❌ violated\n' >&2
exit 1
`,
  );
  const quintHome = join(bin, "quint");
  const lock = lockOf(quintHome);
  mkdirSync(lock);
  dirs.push(lock);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    QUINT_HOME: quintHome,
  };
  const scratch = tempDir("jig-warm-scratch-");
  const warmed = await warmRustEvaluator(
    { tools, timeoutMs: 100 },
    env,
    scratch,
    undefined,
  );
  expect(warmed.ok).toBe(false);
  if (!warmed.ok) expect(warmed.failure.reason).toContain("lock");
  expect(existsSync(calls)).toBe(false);
  expect(existsSync(lock)).toBe(true);
}, 15_000);

test("a warmup probe that finds no counterexample fails the warmup", async () => {
  const bin = fakeBin(
    "bunx",
    `#!/bin/sh
echo 'No violation found'
exit 0
`,
  );
  const quintHome = join(bin, "quint");
  const lock = lockOf(quintHome);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    QUINT_HOME: quintHome,
  };
  const scratch = tempDir("jig-warm-scratch-");
  const warmed = await warmRustEvaluator(
    { tools, timeoutMs: 5000 },
    env,
    scratch,
    undefined,
  );
  expect(warmed.ok).toBe(false);
  if (!warmed.ok) expect(warmed.failure.reason).toContain("counterexample");
  expect(existsSync(lock)).toBe(false);
});

test("a warmup probe whose evaluator did not run fails the warmup", async () => {
  const bin = fakeBin(
    "bunx",
    `#!/bin/sh
printf 'found a counterexample\n' >&2
printf 'Warning: could not determine violated invariants: download failed\n' >&2
exit 1
`,
  );
  const quintHome = join(bin, "quint");
  const lock = lockOf(quintHome);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    QUINT_HOME: quintHome,
  };
  const scratch = tempDir("jig-warm-scratch-");
  const warmed = await warmRustEvaluator(
    { tools, timeoutMs: 5000 },
    env,
    scratch,
    undefined,
  );
  expect(warmed.ok).toBe(false);
  if (!warmed.ok) expect(warmed.failure.reason).toContain("violated");
  expect(existsSync(lock)).toBe(false);
});

test("a warmup probe that times out fails the warmup", async () => {
  const bin = fakeBin(
    "bunx",
    `#!/bin/sh
sleep 5
exit 1
`,
  );
  const quintHome = join(bin, "quint");
  const lock = lockOf(quintHome);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    QUINT_HOME: quintHome,
  };
  const scratch = tempDir("jig-warm-scratch-");
  const warmed = await warmRustEvaluator(
    { tools, timeoutMs: 500 },
    env,
    scratch,
    undefined,
  );
  expect(warmed.ok).toBe(false);
  if (!warmed.ok) expect(warmed.failure.reason).toContain("timed out");
  expect(existsSync(lock)).toBe(false);
});

test("the runner warms the evaluator before it runs any check", async () => {
  const root = fresh();
  const index = loadIndex(root).index;
  if (index === undefined) throw new Error("index");
  const java = fakeBin(
    "java",
    "#!/bin/sh\necho 'openjdk version \"21.0.13\"' >&2\nexit 0\n",
  );
  const calls: string[] = [];
  const outcome = await runModels({
    root,
    index,
    env: { ...process.env, PATH: `${java}:${process.env.PATH ?? ""}` },
    outDir: ".context/hub-models",
    jobs: 4,
    selection: { mode: "all", rules: [], reason: "test" },
    useSharedServer: false,
    warm: async (_scratch, endpoint) => {
      calls.push(`warm:${endpoint === undefined ? "none" : endpoint}`);
      return ok(undefined);
    },
    run: async (spec) => {
      calls.push(`check:${spec.rule}/${spec.id}`);
      return {
        ...spec,
        outcome: "pass",
        reason: "stub",
        exitCode: 0,
        ms: 0,
        reproduce: "stub",
      };
    },
  });
  expect(outcome.couldNotRun).toBeUndefined();
  expect(outcome.record?.failed).toBe(0);
  expect(calls[0]).toBe("warm:none");
  expect(calls.filter((call) => call.startsWith("warm:"))).toHaveLength(1);
  expect(calls).toHaveLength(planIndex(index).length + 1);
});

test("the runner stops before any check when the warmup fails", async () => {
  const root = fresh();
  const index = loadIndex(root).index;
  if (index === undefined) throw new Error("index");
  const java = fakeBin(
    "java",
    "#!/bin/sh\necho 'openjdk version \"21.0.13\"' >&2\nexit 0\n",
  );
  const calls: string[] = [];
  const outcome = await runModels({
    root,
    index,
    env: { ...process.env, PATH: `${java}:${process.env.PATH ?? ""}` },
    outDir: ".context/hub-models",
    jobs: 4,
    selection: { mode: "all", rules: [], reason: "test" },
    useSharedServer: false,
    warm: async () => {
      calls.push("warm");
      return failed("evaluator-warmup", "the evaluator warmup lock timed out");
    },
    run: async (spec) => {
      calls.push(`check:${spec.rule}/${spec.id}`);
      return {
        ...spec,
        outcome: "pass",
        reason: "stub",
        exitCode: 0,
        ms: 0,
        reproduce: "stub",
      };
    },
  });
  expect(outcome.record).toBeUndefined();
  expect(outcome.couldNotRun).toContain("lock");
  expect(calls).toEqual(["warm"]);
});
