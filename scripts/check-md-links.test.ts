import { afterAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import {
  assertCiTimeoutAnnotation,
  assertExactLongFindings,
  assertFaultWorkersExitTwo,
  assertSignalsLeaveNoProcess,
  assertTimeoutResult,
  calibrateSmallSlowBatch,
  copyShippedLib,
  runScriptCall,
  slowParserLinksMarkdown,
  spawnScriptCall,
  writeFaultWorkers,
} from "../lib/test-helpers/markdown-limit-fixtures.ts";
import { skipsOnWindows } from "../lib/test-helpers/windows-skip.ts";

const scriptPath = join(import.meta.dir, "check-md-links.ts");
const cliPath = join(import.meta.dir, "../lib/cli.ts");
const tempRoot = mkdtempSync(join(tmpdir(), "jig-md-links-limit-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const workers = writeFaultWorkers(join(tempRoot, "fault-workers"));

function runLinks(
  rootDir: string,
  options?: { limitMs?: number; workerUrl?: string },
  env?: Record<string, string | undefined>,
) {
  return runScriptCall({
    scriptPath,
    exportName: "checkLinks",
    cliPath,
    callArgs: options ? [rootDir, options] : [rootDir],
    cwd: rootDir,
    env,
  });
}

test("1 MiB stalled Markdown exits 2 within limit + 5 s, names the file, and hides partial findings", async () => {
  const dir = mkdtempSync(join(tempRoot, "slow-"));
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "a-bad.md"), "[broken](missing.md)\n");
  writeFileSync(join(dir, "docs/slow.md"), slowParserLinksMarkdown());
  const limitMs = 1_000;
  await assertTimeoutResult(await runLinks(dir, { limitMs }), {
    rule: "md-links",
    limitMs,
    stoppedFile: "docs/slow.md",
    earlierText: "a-bad.md",
  });

  const ciResult = await runLinks(dir, { limitMs }, { GITHUB_ACTIONS: "true" });
  assertCiTimeoutAnnotation(ciResult, "md-links", "docs/slow.md", "a-bad.md");
}, 20_000);

test("many small crafted files pass alone and exceed the shared limit together", async () => {
  const batch = calibrateSmallSlowBatch("links");
  const singleDir = mkdtempSync(join(tempRoot, "single-"));
  writeFileSync(join(singleDir, "b"), "target\n");
  writeFileSync(join(singleDir, "small-0.md"), batch.content);
  expectSpawnExit(await runLinks(singleDir, { limitMs: batch.limitMs }), 0);

  const manyDir = mkdtempSync(join(tempRoot, "many-"));
  mkdirSync(join(manyDir, "many"), { recursive: true });
  writeFileSync(join(manyDir, "many/b"), "target\n");
  for (let i = 0; i < batch.count; i++) {
    writeFileSync(join(manyDir, `many/small-${i}.md`), batch.content);
  }
  const combined = await runLinks(manyDir, { limitMs: batch.limitMs });
  expectSpawnExit(combined, 2);
  expect(combined.elapsedMs).toBeLessThan(batch.limitMs + 5_000);
  expect(combined.stderr).toMatch(
    /md-links: could not check: reading the Markdown files took longer than .+ s; stopped in many\/small-[1-9]\d*\.md; give the check fewer files per run/,
  );
}, 30_000);

test("worker throw or exit without an answer gives exit 2, never 0", async () => {
  const dir = mkdtempSync(join(tempRoot, "fault-"));
  writeFileSync(join(dir, "doc.md"), "# ok\n");
  await assertFaultWorkersExitTwo(
    (workerUrl) => runLinks(dir, { limitMs: 5_000, workerUrl }),
    workers,
    "md-links",
    "doc.md",
  );
}, 20_000);

test("ordinary long output past 100 KiB preserves every finding in exact order", async () => {
  const dir = mkdtempSync(join(tempRoot, "long-"));
  const lines = Array.from(
    { length: 1_200 },
    (_, i) => `[missing ${i}](missing-${i}.md)`,
  );
  writeFileSync(join(dir, "many-broken.md"), `${lines.join("\n")}\n`);
  const result = await runLinks(dir);
  expectSpawnExit(result, 1);
  assertExactLongFindings(
    result.stderr,
    "md-links",
    Array.from(
      { length: 1_200 },
      (_, i) =>
        `many-broken.md:${i + 1}: [md-links] broken link to missing-${i}.md`,
    ),
  );
}, 20_000);

test.skipIf(skipsOnWindows("file-system", "uses mkfifo for a named pipe"))(
  "a tracked Markdown path resolving to a named pipe fails closed instead of hanging",
  async () => {
    const dir = mkdtempSync(join(tempRoot, "fifo-"));
    const pipe = join(tempRoot, "tracked-fifo.pipe");
    expectSpawnExit(
      Bun.spawnSync(["mkfifo", pipe], { stdout: "pipe", stderr: "pipe" }),
      0,
    );
    expectSpawnExit(
      Bun.spawnSync(["git", "init", "-q", dir], {
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
    );
    symlinkSync(pipe, join(dir, "pipe.md"));
    expectSpawnExit(
      Bun.spawnSync(["git", "-C", dir, "add", "pipe.md"], {
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
    );
    const result = await runLinks(dir, { limitMs: 5_000 });
    expectSpawnExit(result, 2);
    expect(result.elapsedMs).toBeLessThan(5_000);
    expect(result.stderr).toContain(
      "md-links: could not check: reading pipe.md failed: not a regular file",
    );
  },
  15_000,
);

test("no process is left after SIGTERM or SIGKILL while reading Markdown", async () => {
  const dir = mkdtempSync(join(tempRoot, "kill-"));
  writeFileSync(join(dir, "doc.md"), "# ok\n");
  await assertSignalsLeaveNoProcess(
    (ready) =>
      spawnScriptCall({
        scriptPath,
        exportName: "checkLinks",
        cliPath,
        callArgs: [dir, { limitMs: 30_000, workerUrl: workers.stallReadyUrl }],
        cwd: dir,
        env: { JIG_TEST_READY_FILE: ready },
      }),
    dir,
  );
}, 30_000);

test("standalone copy with only lib/ and check-md-links.ts (no plugin/, no node_modules) finds the Worker and enforces the limit", async () => {
  const repoRoot = join(import.meta.dir, "..");
  const adopter = mkdtempSync(join(tmpdir(), "jig adopter links "));
  try {
    copyShippedLib(repoRoot, join(adopter, "lib"));
    const scriptsDir = join(adopter, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    const copiedGate = join(scriptsDir, "check-md-links.ts");
    cpSync(scriptPath, copiedGate);
    const docsRoot = join(adopter, "docs-site");
    mkdirSync(join(docsRoot, "docs"), { recursive: true });
    writeFileSync(join(docsRoot, "docs/ok.md"), "[self](ok.md)\n");

    expect(existsSync(join(adopter, "node_modules"))).toBe(false);
    expect(existsSync(join(adopter, "package.json"))).toBe(false);
    expect(existsSync(join(adopter, "plugin"))).toBe(false);

    const pass = Bun.spawnSync([process.execPath, copiedGate, docsRoot], {
      cwd: adopter,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(pass, 0, "adopter links pass");

    writeFileSync(join(docsRoot, "docs/slow.md"), slowParserLinksMarkdown());
    const timedOut = await runScriptCall({
      scriptPath: copiedGate,
      exportName: "checkLinks",
      cliPath: join(adopter, "lib/cli.ts"),
      callArgs: [docsRoot, { limitMs: 1_000 }],
      cwd: adopter,
    });
    expectSpawnExit(timedOut, 2, "adopter links timeout");
    expect(timedOut.elapsedMs).toBeLessThan(6_000);
    expect(timedOut.stderr).toContain("stopped in docs/slow.md");
  } finally {
    rmSync(adopter, { recursive: true, force: true });
  }
}, 30_000);
