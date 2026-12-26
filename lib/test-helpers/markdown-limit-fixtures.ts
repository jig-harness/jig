// Shared fixtures and process-lifecycle helpers for bounded Markdown tests.
import { expect } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { blankCode } from "../markdown-code.ts";
import { markdownLinks } from "../markdown-links.ts";
import {
  captureDescendants,
  type Identity,
  recordDescendants,
} from "../test-reap-children.ts";
import { expectSpawnExit, expectSpawnExitNot } from "./expect-spawn-exit.ts";

/** One-MiB Markdown document that stalls the code-blanking parser pass. */
export function slowParserCodeMarkdown(): string {
  return `${"- ".repeat(512 * 1024)}\`x\`\n`;
}

/** One-MiB Markdown document that stalls the link-extraction parser pass. */
export function slowParserLinksMarkdown(): string {
  return `${"- ".repeat(512 * 1024)}[a](b)\n`;
}

/** One-MiB Markdown document whose stall occurs after blankCode in registered-facts search. */
export function slowPostParserFactsMarkdown(): string {
  return "7 guides total\n".repeat(70_000);
}

/** Single-line Markdown document whose stall occurs after blankCode in derivable-counts search. */
export function slowPostParserLintMarkdown(): string {
  return `${"7 guides total ".repeat(25_000)}\n`;
}

interface CalibratedBatch {
  content: string;
  singleMs: number;
  limitMs: number;
  count: number;
}

/**
 * Pick a small crafted file size whose warmed-up median run stays well under
 * `limitMs` while `count` copies together reliably pass `limitMs` after at
 * least the first file completes.
 */
function calibrateSmallSlowBatch(
  kind: "code" | "links",
  targetMs = 120,
): CalibratedBatch {
  const trigger = kind === "code" ? "`x`\n" : "[a](b)\n";
  const runOnce = kind === "code" ? blankCode : markdownLinks;
  // Warm up the parser before measuring so JIT overhead does not inflate the baseline.
  runOnce(`${"- ".repeat(256)}${trigger}`);
  let repeats = 2_048;
  let content = `${"- ".repeat(repeats)}${trigger}`;
  let singleMs = 0;
  for (let step = 0; step < 4; step++) {
    content = `${"- ".repeat(repeats)}${trigger}`;
    const samples: number[] = [];
    for (let trial = 0; trial < 3; trial++) {
      const start = performance.now();
      runOnce(content);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    singleMs = samples[1] ?? samples[0] ?? 0;
    if (singleMs >= targetMs) break;
    repeats *= 2;
  }
  const limitMs = Math.max(1_000, Math.round(singleMs * 4));
  const count = Math.max(12, Math.ceil((limitMs * 3) / Math.max(singleMs, 1)));
  return { content, singleMs, limitMs, count };
}

export interface FaultWorkers {
  throwUrl: string;
  silentUrl: string;
  exitZeroUrl: string;
  malformedUrl: string;
  malformedOkUrl: string;
  missingValueOkUrl: string;
  stallReadyUrl: string;
}

/** Write standalone worker modules exercising every Worker failure mode. */
export function writeFaultWorkers(dir: string): FaultWorkers {
  mkdirSync(dir, { recursive: true });
  const write = (name: string, body: string): string => {
    const file = join(dir, name);
    writeFileSync(file, body);
    return pathToFileURL(file).href;
  };
  const header = `import { parentPort, workerData } from "node:worker_threads";
const progress = (workerData as { progress?: Int32Array })?.progress;
if (progress instanceof Int32Array && progress.length > 0) Atomics.store(progress, 0, 0);
`;
  const throwUrl = write(
    "throw-worker.ts",
    `${header}class SyntheticWorkerFailure extends Error {}
throw new SyntheticWorkerFailure("synthetic worker failure");
`,
  );
  const silentUrl = write(
    "silent-worker.ts",
    `${header}parentPort?.close();
`,
  );
  const exitZeroUrl = write(
    "exit-zero-worker.ts",
    `${header}process.exit(0);
`,
  );
  const malformedUrl = write(
    "malformed-worker.ts",
    `${header}parentPort?.postMessage({ kind: "unexpected" });
parentPort?.close();
`,
  );
  const malformedOkUrl = write(
    "malformed-ok-worker.ts",
    `${header}parentPort?.postMessage({ kind: "ok", value: { findings: null } });
parentPort?.close();
`,
  );
  const missingValueOkUrl = write(
    "missing-value-ok-worker.ts",
    `${header}parentPort?.postMessage({ kind: "ok" });
parentPort?.close();
`,
  );
  const stallReadyUrl = write(
    "stall-ready-worker.ts",
    `import { writeFileSync } from "node:fs";
${header}const ready = process.env.JIG_TEST_READY_FILE;
if (ready) writeFileSync(ready, "ready");
while (true) {
  Atomics.load(progress as Int32Array, 0);
}
`,
  );
  return {
    throwUrl,
    silentUrl,
    exitZeroUrl,
    malformedUrl,
    malformedOkUrl,
    missingValueOkUrl,
    stallReadyUrl,
  };
}

export interface ScriptCall {
  scriptPath: string;
  exportName: string;
  cliPath: string;
  callArgs: unknown[];
  cwd: string;
  env?: Record<string, string | undefined> | undefined;
}

export interface ScriptRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  pid: number;
  captured?: Map<string, Identity> | undefined;
}

/**
 * Spawn a Bun process invoking an exported async entrypoint through `lib/cli.ts`.
 * Strips `GITHUB_ACTIONS` by default so local-output assertions stay deterministic
 * inside GitHub Actions workflows unless `call.env` sets it explicitly.
 */
function spawnScriptCall(call: ScriptCall) {
  const code = `
import { cli } from ${JSON.stringify(pathToFileURL(call.cliPath).href)};
import { ${call.exportName} } from ${JSON.stringify(pathToFileURL(call.scriptPath).href)};
cli(() => ${call.exportName}(...${JSON.stringify(call.callArgs)}));
`;
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GITHUB_ACTIONS;
  if (call.env) {
    for (const [key, value] of Object.entries(call.env)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return Bun.spawn([process.execPath, "-e", code], {
    cwd: call.cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Run an exported entrypoint in a spawned Bun process and collect output and wall time. */
export async function runScriptCall(
  call: ScriptCall,
): Promise<ScriptRunResult> {
  const start = performance.now();
  const proc = spawnScriptCall(call);
  const captured = new Map<string, Identity>();
  let running = true;
  let sampler: Promise<void> | undefined;
  const sampleTimer = setTimeout(() => {
    if (!running) return;
    sampler = recordDescendants(proc.pid, captured).then(() => undefined);
  }, 200);
  sampleTimer.unref();
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    running = false;
    clearTimeout(sampleTimer);
    if (sampler !== undefined) await sampler;
    return {
      exitCode,
      stdout,
      stderr,
      elapsedMs: performance.now() - start,
      pid: proc.pid,
      captured,
    };
  } finally {
    running = false;
    clearTimeout(sampleTimer);
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }
}

/** Poll until `pid` is no longer live or `ms` elapses. */
export async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    await Bun.sleep(40);
  }
  return false;
}

/** Poll until `path` exists on disk or `ms` elapses. */
async function waitForFile(path: string, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    if (existsSync(path)) return true;
    await Bun.sleep(25);
  }
  return false;
}

/**
 * Assert the process table is readable and `pid` has zero live descendants
 * (including any previously captured identities that could have been reparented).
 */
export async function assertNoDescendants(
  pid: number,
  captured = new Map<string, Identity>(),
  label?: string,
): Promise<void> {
  const recorded = await recordDescendants(pid, captured);
  expect(recorded, `${label ?? "process table"} readable`).toBe(true);
  expect([...captured.values()], `${label ?? "descendants"} empty`).toEqual([]);
  const live = await captureDescendants(pid);
  expect(live, `${label ?? "capture"} readable`).not.toBeNull();
  expect(live, `${label ?? "capture"} empty`).toEqual([]);
}

/** Assert a timeout result exited 2 within `limitMs + 5 s`, named `stoppedFile`, and hid `earlierText`. */
export async function assertTimeoutResult(
  result: ScriptRunResult,
  {
    rule,
    limitMs,
    stoppedFile,
    earlierText,
  }: {
    rule: string;
    limitMs: number;
    stoppedFile: string;
    earlierText: string;
  },
): Promise<void> {
  expectSpawnExit(result, 2);
  expect(result.elapsedMs).toBeLessThan(limitMs + 5_000);
  const seconds = Number((limitMs / 1000).toFixed(3));
  expect(result.stderr).toContain(
    `${rule}: could not check: reading the Markdown files took longer than ${seconds} s; stopped in ${stoppedFile}; give the check fewer files per run`,
  );
  expect(result.stderr).not.toContain(earlierText);
  expect(result.stdout).toBe("");
  expect(await goneWithin(result.pid, 5_000)).toBe(true);
  await assertNoDescendants(result.pid, result.captured, `${rule} timeout`);
}

/** Assert timeout output under `GITHUB_ACTIONS=true` emits only the timeout annotation and no earlier findings. */
function assertCiTimeoutAnnotation(
  result: ScriptRunResult,
  rule: string,
  stoppedFile: string,
  earlierText: string,
): void {
  expectSpawnExit(result, 2, "GITHUB_ACTIONS timeout");
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(`::error title=${rule}%3A could not check::`);
  expect(lines[0]).toContain(`stopped in ${stoppedFile}`);
  expect(result.stdout).not.toContain(earlierText);
  expect(result.stderr).not.toContain(earlierText);
}

/** Assert that every fault worker mode exits 2, never 0, and names the file. */
export async function assertFaultWorkersExitTwo(
  runWithWorker: (workerUrl: string) => Promise<ScriptRunResult>,
  workers: FaultWorkers,
  rule: string,
  expectedFile: string,
): Promise<void> {
  for (const [label, workerUrl, detail] of [
    ["throw", workers.throwUrl, "synthetic worker failure"],
    ["silent close", workers.silentUrl, "ended without an answer"],
    ["exit 0", workers.exitZeroUrl, "ended without an answer"],
    ["malformed envelope", workers.malformedUrl, "unexpected reply"],
    ["malformed ok payload", workers.malformedOkUrl, "malformed reply payload"],
    ["missing ok value", workers.missingValueOkUrl, "unexpected reply"],
  ] as const) {
    const result = await runWithWorker(workerUrl);
    expectSpawnExit(result, 2, label);
    expect(result.stderr, label).toContain(
      `${rule}: could not check: reading ${expectedFile} failed:`,
    );
    expect(result.stderr, label).toContain(detail);
  }
}

/**
 * Verify SIGTERM and SIGKILL stop a stalled worker cleanly with no surviving
 * process or reparented descendant, cleaning up the subprocess even on failure.
 */
export async function assertSignalsLeaveNoProcess(
  spawnWithReady: (readyFile: string) => ReturnType<typeof Bun.spawn>,
  dir: string,
): Promise<void> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const ready = join(dir, `ready-${signal}.flag`);
    const proc = spawnWithReady(ready);
    const captured = new Map<string, Identity>();
    try {
      expect(await waitForFile(ready, 10_000), `${signal} ready`).toBe(true);
      await assertNoDescendants(proc.pid, captured, `${signal} while running`);
      const start = performance.now();
      proc.kill(signal);
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      ]);
      expect(performance.now() - start).toBeLessThan(5_000);
      expectSpawnExitNot({ exitCode: code, stdout, stderr }, 0, signal);
      expect(await goneWithin(proc.pid, 5_000), `${signal} pid gone`).toBe(
        true,
      );
      await assertNoDescendants(proc.pid, captured, `${signal} after exit`);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    }
  }
}

/** Assert a long stderr output (> 100 KiB) matches every expected finding line in exact order. */
export function assertExactLongFindings(
  stderr: string,
  rule: string,
  expectedLines: readonly string[],
): void {
  expect(stderr.length).toBeGreaterThan(100_000);
  const actual = stderr
    .trim()
    .split("\n")
    .filter((line) => line.includes(`[${rule}]`));
  expect(actual).toEqual([...expectedLines]);
}

/**
 * Copy only the shipped runtime files from `lib/` into `destLibDir`, omitting
 * test files, test preloads and `test-helpers/`.
 */
export function copyShippedLib(repoRoot: string, destLibDir: string): void {
  const srcLib = join(repoRoot, "lib");
  mkdirSync(destLibDir, { recursive: true });
  for (const entry of readdirSync(srcLib)) {
    if (
      entry === "test-helpers" ||
      entry.startsWith("test-") ||
      entry.endsWith(".test.ts")
    )
      continue;
    const from = join(srcLib, entry);
    const to = join(destLibDir, entry);
    if (statSync(from).isDirectory()) {
      cpSync(from, to, {
        recursive: true,
        filter: (path) => !path.endsWith(".test.ts"),
      });
    } else {
      cpSync(from, to);
    }
  }
}

/**
 * Copy the two plugin/shared files that pre-existing `lib/record.ts` re-exports
 * (used by `check-registered-facts.ts` and `lib/tree-root.ts`), keeping no
 * `node_modules` or `package.json`. `lib/bounded-markdown.ts` itself needs neither.
 */
function copyRecordDependencies(repoRoot: string, destRoot: string): void {
  const sharedDir = join(destRoot, "plugin/shared");
  mkdirSync(sharedDir, { recursive: true });
  for (const name of ["guards.ts", "outcome.ts"]) {
    cpSync(join(repoRoot, "plugin/shared", name), join(sharedDir, name));
  }
}

/** Assert timeout output both locally and under `GITHUB_ACTIONS=true`. */
export async function assertTimeoutWithCi(
  run: (env?: Record<string, string | undefined>) => Promise<ScriptRunResult>,
  opts: {
    rule: string;
    limitMs: number;
    stoppedFile: string;
    earlierText: string;
  },
): Promise<void> {
  await assertTimeoutResult(await run(), opts);
  assertCiTimeoutAnnotation(
    await run({ GITHUB_ACTIONS: "true" }),
    opts.rule,
    opts.stoppedFile,
    opts.earlierText,
  );
}

/** Verify one calibrated small file passes while a batch exceeds the shared limit after file 0. */
export async function assertManySmallExceedsSharedLimit(opts: {
  kind: "code" | "links";
  rule: string;
  runSingle: (content: string, limitMs: number) => Promise<ScriptRunResult>;
  runMany: (
    count: number,
    content: string,
    limitMs: number,
  ) => Promise<ScriptRunResult>;
}): Promise<void> {
  const batch = calibrateSmallSlowBatch(opts.kind);
  expectSpawnExit(await opts.runSingle(batch.content, batch.limitMs), 0);
  const combined = await opts.runMany(
    batch.count,
    batch.content,
    batch.limitMs,
  );
  expectSpawnExit(combined, 2);
  expect(combined.elapsedMs).toBeLessThan(batch.limitMs + 5_000);
  expect(combined.stderr).toMatch(
    new RegExp(
      `${opts.rule}: could not check: reading the Markdown files took longer than .+ s; stopped in many/small-[1-9]\\d*\\.md; give the check fewer files per run`,
    ),
  );
}

/** Copy prose-facts scripts, lib/, and plugin/shared/deps into a standalone temp directory. */
export function prepareProseFactsAdopter(
  repoRoot: string,
  fixtureDir: string,
  prefix: string,
  scriptFiles: readonly string[],
): {
  adopter: string;
  scriptDir: string;
  copiedFixture: string;
  cliPath: string;
} {
  const adopter = mkdtempSync(join(tmpdir(), prefix));
  copyShippedLib(repoRoot, join(adopter, "lib"));
  copyRecordDependencies(repoRoot, adopter);
  const scriptDir = join(
    adopter,
    "modules/M2-generated-artifact-freshness/reference/prose-facts",
  );
  mkdirSync(scriptDir, { recursive: true });
  for (const name of scriptFiles) {
    cpSync(
      join(
        repoRoot,
        "modules/M2-generated-artifact-freshness/reference/prose-facts",
        name,
      ),
      join(scriptDir, name),
    );
  }
  const copiedFixture = join(adopter, "fixture");
  cpSync(fixtureDir, copiedFixture, { recursive: true });
  mkdirSync(join(copiedFixture, "docs"), { recursive: true });
  writeFileSync(join(copiedFixture, "docs/slow.md"), slowParserCodeMarkdown());
  expect(existsSync(join(adopter, "node_modules"))).toBe(false);
  expect(existsSync(join(adopter, "package.json"))).toBe(false);
  return {
    adopter,
    scriptDir,
    copiedFixture,
    cliPath: join(adopter, "lib/cli.ts"),
  };
}

/** Assert an adopter copy enforces the Markdown limit and names the stalled file. */
export async function assertAdopterTimeout(
  call: ScriptCall,
  stoppedFile: string,
): Promise<void> {
  const timedOut = await runScriptCall(call);
  expectSpawnExit(timedOut, 2, "adopter timeout");
  expect(timedOut.elapsedMs).toBeLessThan(6_000);
  expect(timedOut.stderr).toContain(`stopped in ${stoppedFile}`);
}

/** Run SIGTERM and SIGKILL lifecycle checks on a script entrypoint with a stalling worker. */
export async function assertScriptSignalsLeaveNoProcess(
  call: Omit<ScriptCall, "env">,
  dir: string,
): Promise<void> {
  await assertSignalsLeaveNoProcess(
    (ready) =>
      spawnScriptCall({
        ...call,
        env: { JIG_TEST_READY_FILE: ready },
      }),
    dir,
  );
}

/** Create a temp directory, fault workers, and typed runner for a prose-facts script test suite. */
export function createProseFactsHarness(
  scriptPath: string,
  exportName: string,
  cliPath: string,
  tempPrefix: string,
) {
  const tempDir = mkdtempSync(join(tmpdir(), tempPrefix));
  const faultWorkers = writeFaultWorkers(join(tempDir, "fault-workers"));
  const runBounded = (
    args: string[],
    options: { limitMs?: number; workerUrl?: string },
    cwd: string,
    env?: Record<string, string | undefined>,
  ) =>
    runScriptCall({
      scriptPath,
      exportName,
      cliPath,
      callArgs: [args, options],
      cwd,
      env,
    });
  const copyFixtureWithDoc = (
    fixtureDir: string,
    prefix: string,
    docRelPath: string,
    content: string,
  ) => {
    const dir = mkdtempSync(join(tempDir, prefix));
    cpSync(fixtureDir, dir, { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, docRelPath), content);
    return dir;
  };
  const cleanup = () => rmSync(tempDir, { recursive: true, force: true });
  return { tempDir, faultWorkers, runBounded, copyFixtureWithDoc, cleanup };
}

/** Verify one calibrated small Markdown file passes while a batch exceeds the shared limit for prose-facts scripts. */
export async function assertProseFactsSmallBatch(opts: {
  tempDir: string;
  fixtureDir: string;
  rule: string;
  prefixArgs: readonly string[];
  runBounded: (
    args: string[],
    options: { limitMs?: number },
    cwd: string,
  ) => Promise<ScriptRunResult>;
}): Promise<void> {
  const dir = mkdtempSync(join(opts.tempDir, "many-"));
  cpSync(opts.fixtureDir, dir, { recursive: true });
  mkdirSync(join(dir, "many"), { recursive: true });
  await assertManySmallExceedsSharedLimit({
    kind: "code",
    rule: opts.rule,
    runSingle: (content, limitMs) => {
      writeFileSync(join(dir, "many/small-0.md"), content);
      return opts.runBounded(
        [...opts.prefixArgs, "many/small-0.md"],
        { limitMs },
        dir,
      );
    },
    runMany: (count, content, limitMs) => {
      const files = Array.from({ length: count }, (_, i) => {
        const rel = `many/small-${i}.md`;
        writeFileSync(join(dir, rel), content);
        return rel;
      });
      return opts.runBounded([...opts.prefixArgs, ...files], { limitMs }, dir);
    },
  });
}
