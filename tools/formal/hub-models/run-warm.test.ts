import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "./catalog-ops.ts";
import { planIndex } from "./checks.ts";
import { loadIndex } from "./index-file.ts";
import { runModels } from "./run.ts";
import { cleanup, fresh } from "./run.test-helper.ts";
import { warmRustEvaluator } from "./warm.ts";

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
  return join(
    tmpdir(),
    `jig-hub-models-evaluator-${sha256(quintHome).slice(0, 16)}.lock`,
  );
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
  await Promise.all([
    warmRustEvaluator(probe, env, scratch, "127.0.0.1:9999"),
    warmRustEvaluator(probe, env, scratch, "127.0.0.1:9999"),
  ]);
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
exit 1
`,
  );
  const quintHome = join(bin, "quint");
  const lock = lockOf(quintHome);
  writeFileSync(lock, "999999\n");
  utimesSync(lock, 1, 1);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    QUINT_HOME: quintHome,
  };
  const scratch = tempDir("jig-warm-scratch-");
  await warmRustEvaluator({ tools, timeoutMs: 5000 }, env, scratch, undefined);
  expect(readFileSync(calls, "utf8")).toContain("called");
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
