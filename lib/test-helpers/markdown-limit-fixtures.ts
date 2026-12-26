// Shared fixtures and process-lifecycle helpers for bounded Markdown tests.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { expect } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit, expectSpawnExitNot } from "./expect-spawn-exit.ts";
import { pathToFileURL } from "node:url";
import { blankCode } from "../markdown-code.ts";
import { markdownLinks } from "../markdown-links.ts";
import { captureDescendants } from "../test-reap-children.ts";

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

export interface CalibratedBatch {
  content: string;
  singleMs: number;
  limitMs: number;
  count: number;
}

/**
 * Pick a small crafted file size whose single run stays well under `limitMs`
 * on this host while `count` copies together reliably pass `limitMs`.
 */
export function calibrateSmallSlowBatch(
  kind: "code" | "links",
  targetMs = 120,
): CalibratedBatch {
  const trigger = kind === "code" ? "`x`\n" : "[a](b)\n";
  const runOnce = kind === "code" ? blankCode : markdownLinks;
  let repeats = 2_048;
  let content = `${"- ".repeat(repeats)}${trigger}`;
  let singleMs = 0;
  for (let step = 0; step < 4; step++) {
    content = `${"- ".repeat(repeats)}${trigger}`;
    const start = performance.now();
    runOnce(content);
    singleMs = performance.now() - start;
    if (singleMs >= targetMs) break;
    repeats *= 2;
  }
  const limitMs = Math.max(900, Math.round(singleMs * 5));
  const count = Math.max(10, Math.ceil((limitMs * 3) / Math.max(singleMs, 1)));
  return { content, singleMs, limitMs, count };
}

export interface FaultWorkers {
  throwUrl: string;
  silentUrl: string;
  exitZeroUrl: string;
  malformedUrl: string;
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
  return { throwUrl, silentUrl, exitZeroUrl, malformedUrl, stallReadyUrl };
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
}

/** Spawn a Bun process invoking an exported async entrypoint through `lib/cli.ts`. */
export function spawnScriptCall(call: ScriptCall) {
  const code = `
import { cli } from ${JSON.stringify(pathToFileURL(call.cliPath).href)};
import { ${call.exportName} } from ${JSON.stringify(pathToFileURL(call.scriptPath).href)};
cli(() => ${call.exportName}(...${JSON.stringify(call.callArgs)}));
`;
  return Bun.spawn([process.execPath, "-e", code], {
    cwd: call.cwd,
    env: call.env ? { ...process.env, ...call.env } : process.env,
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
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return {
    exitCode,
    stdout,
    stderr,
    elapsedMs: performance.now() - start,
    pid: proc.pid,
  };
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
export async function waitForFile(path: string, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    if (existsSync(path)) return true;
    await Bun.sleep(25);
  }
  return false;
}

/** Readable surviving descendants of `pid` (empty array when none remain). */
export async function survivingDescendants(pid: number): Promise<number[]> {
  const rows = await captureDescendants(pid);
  return rows === null ? [] : rows.map((row) => row.pid);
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
export function copyRecordDependencies(
  repoRoot: string,
  destRoot: string,
): void {
  const sharedDir = join(destRoot, "plugin/shared");
  mkdirSync(sharedDir, { recursive: true });
  for (const name of ["guards.ts", "outcome.ts"]) {
    cpSync(join(repoRoot, "plugin/shared", name), join(sharedDir, name));
  }
}

/** Verify every fault worker mode exits 2, never 0, and names the file. */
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
    ["malformed", workers.malformedUrl, "unexpected reply"],
  ] as const) {
    const result = await runWithWorker(workerUrl);
    expectSpawnExit(result, 2, label);
    expect(result.stderr, label).toContain(
      `${rule}: could not check: reading ${expectedFile} failed:`,
    );
    expect(result.stderr, label).toContain(detail);
  }
}

/** Verify SIGTERM and SIGKILL stop a stalled worker cleanly with no surviving process. */
export async function assertSignalsLeaveNoProcess(
  spawnWithReady: (readyFile: string) => ReturnType<typeof Bun.spawn>,
  dir: string,
): Promise<void> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const ready = join(dir, `ready-${signal}.flag`);
    const proc = spawnWithReady(ready);
    expect(await waitForFile(ready, 10_000), `${signal} ready`).toBe(true);
    expect(await survivingDescendants(proc.pid), `${signal} no child`).toEqual(
      [],
    );
    const start = performance.now();
    proc.kill(signal);
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
    ]);
    expect(performance.now() - start).toBeLessThan(5_000);
    expectSpawnExitNot({ exitCode: code, stdout, stderr }, 0, signal);
    expect(await goneWithin(proc.pid, 5_000), `${signal} pid gone`).toBe(true);
    expect(
      await survivingDescendants(proc.pid),
      `${signal} descendants`,
    ).toEqual([]);
  }
}
