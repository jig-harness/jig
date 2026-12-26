import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  formatBoundedMarkdownFailure,
  MARKDOWN_READ_LIMIT_MS,
  runBoundedMarkdown,
} from "./bounded-markdown.ts";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "./test-helpers/expect-spawn-exit.ts";
import {
  goneWithin,
  survivingDescendants,
  waitForFile,
  writeFaultWorkers,
} from "./test-helpers/markdown-limit-fixtures.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "jig-bounded-md-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const workers = writeFaultWorkers(join(tempRoot, "fault-workers"));
const helperUrl = pathToFileURL(
  join(import.meta.dir, "bounded-markdown.ts"),
).href;
const cliUrl = pathToFileURL(join(import.meta.dir, "cli.ts")).href;

const echoWorkerPath = join(tempRoot, "echo-worker.ts");
writeFileSync(
  echoWorkerPath,
  `import { runMarkdownWorker } from ${JSON.stringify(helperUrl)};
interface Input {
  mode: "ok" | "input" | "stall-second";
  payload?: string;
}
runMarkdownWorker<Input, string>("test-echo", (input, onFile) => {
  onFile(0);
  if (input.mode === "input") return { kind: "input", message: "empty.md is empty: nothing to check" };
  if (input.mode === "stall-second") {
    onFile(1);
    while (true) {
      // Hold the worker until terminated by the main thread.
    }
  }
  return { kind: "ok", value: input.payload ?? "done" };
});
`,
);
const echoWorkerUrl = pathToFileURL(echoWorkerPath);

test("default reading limit constant is 60 seconds", () => {
  expect(MARKDOWN_READ_LIMIT_MS).toBe(60_000);
});

test("ordinary run returns worker output, including long payloads past 100 KiB", async () => {
  const payload = "line of output\n".repeat(10_000);
  expect(payload.length).toBeGreaterThan(100_000);
  const outcome = await runBoundedMarkdown<
    { mode: "ok"; payload: string },
    string
  >(echoWorkerUrl, "test-echo", { mode: "ok", payload }, ["docs/a.md"]);
  expect(outcome).toEqual({ ok: true, value: payload });
});

test("structured input errors preserve their exact message", async () => {
  const outcome = await runBoundedMarkdown<{ mode: "input" }, string>(
    echoWorkerUrl,
    "test-echo",
    { mode: "input" },
    ["empty.md"],
  );
  expect(outcome).toEqual({
    ok: false,
    kind: "input",
    message: "empty.md is empty: nothing to check",
  });
  if (!outcome.ok) {
    expect(formatBoundedMarkdownFailure(outcome)).toBe(
      "empty.md is empty: nothing to check",
    );
  }
});

test("timeout stops the worker, names the file it was reading, and formats the exact message", async () => {
  const started = performance.now();
  const limitMs = 400;
  const outcome = await runBoundedMarkdown<{ mode: "stall-second" }, string>(
    echoWorkerUrl,
    "test-echo",
    { mode: "stall-second" },
    ["docs/a.md", "docs/b.md"],
    { limitMs },
  );
  const elapsed = performance.now() - started;
  expect(elapsed).toBeLessThan(limitMs + 5_000);
  expect(outcome).toEqual({
    ok: false,
    kind: "timeout",
    file: "docs/b.md",
    limitMs,
  });
  if (!outcome.ok) {
    expect(formatBoundedMarkdownFailure(outcome)).toBe(
      "reading the Markdown files took longer than 0.4 s; stopped in docs/b.md; give the check fewer files per run",
    );
  }
  expect(
    formatBoundedMarkdownFailure({
      ok: false,
      kind: "timeout",
      file: "docs/a.md",
      limitMs: MARKDOWN_READ_LIMIT_MS,
    }),
  ).toBe(
    "reading the Markdown files took longer than 60 s; stopped in docs/a.md; give the check fewer files per run",
  );
});

test("worker throw, silent close, exit 0, malformed reply, missing file, and invalid limits all fail closed", async () => {
  const thrown = await runBoundedMarkdown(
    workers.throwUrl,
    "test-fault",
    {},
    ["docs/a.md"],
    { limitMs: 5_000 },
  );
  expect(thrown.ok).toBe(false);
  if (!thrown.ok) {
    expect(formatBoundedMarkdownFailure(thrown)).toContain(
      "reading docs/a.md failed: synthetic worker failure",
    );
  }

  for (const [label, url] of [
    ["silent close", workers.silentUrl],
    ["exit 0", workers.exitZeroUrl],
    ["malformed reply", workers.malformedUrl],
    ["missing file", pathToFileURL(join(tempRoot, "no-such-worker.ts")).href],
  ] as const) {
    const outcome = await runBoundedMarkdown(
      url,
      "test-fault",
      {},
      ["docs/a.md"],
      { limitMs: 5_000 },
    );
    expect(outcome.ok, label).toBe(false);
    if (!outcome.ok) {
      expect(formatBoundedMarkdownFailure(outcome), label).toMatch(
        /^reading (docs\/a\.md|the Markdown files) failed: /,
      );
    }
  }

  for (const badLimit of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const outcome = await runBoundedMarkdown(
      echoWorkerUrl,
      "test-echo",
      { mode: "ok" },
      ["docs/a.md"],
      { limitMs: badLimit },
    );
    expect(outcome.ok, `limit=${badLimit}`).toBe(false);
  }
});

test("no process is left after the limit, after SIGTERM, or after SIGKILL", async () => {
  const runner = (limitMs: number, readyFile?: string) => {
    const code = `
import { cli } from ${JSON.stringify(cliUrl)};
import { formatBoundedMarkdownFailure, runBoundedMarkdown } from ${JSON.stringify(helperUrl)};
cli(async () => {
  const res = await runBoundedMarkdown(${JSON.stringify(workers.stallReadyUrl)}, "stall", {}, ["docs/a.md"], { limitMs: ${limitMs} });
  if (res.ok) return 0;
  console.error(formatBoundedMarkdownFailure(res));
  return 2;
});
`;
    return Bun.spawn([process.execPath, "-e", code], {
      cwd: tempRoot,
      env: readyFile
        ? { ...process.env, JIG_TEST_READY_FILE: readyFile }
        : process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
  };

  // 1. After the limit passes
  const limited = runner(400);
  const [limitCode, limitOut, limitErr] = await Promise.all([
    limited.exited,
    new Response(limited.stdout).text(),
    new Response(limited.stderr).text(),
  ]);
  expectSpawnExit(
    { exitCode: limitCode, stdout: limitOut, stderr: limitErr },
    2,
  );
  expect(limitErr).toContain("stopped in docs/a.md");
  expect(await goneWithin(limited.pid, 5_000)).toBe(true);
  expect(await survivingDescendants(limited.pid)).toEqual([]);

  // 2. After SIGTERM and 3. After SIGKILL while the worker is stalled
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const ready = join(tempRoot, `ready-${signal}.flag`);
    const proc = runner(30_000, ready);
    expect(await waitForFile(ready, 10_000), `${signal} worker ready`).toBe(
      true,
    );
    expect(
      await survivingDescendants(proc.pid),
      `${signal} no child while running`,
    ).toEqual([]);
    const killStart = performance.now();
    proc.kill(signal);
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(performance.now() - killStart).toBeLessThan(5_000);
    expectSpawnExitNot({ exitCode: code, stdout, stderr }, 0, signal);
    expect(await goneWithin(proc.pid, 5_000), `${signal} pid gone`).toBe(true);
    expect(
      await survivingDescendants(proc.pid),
      `${signal} no descendants`,
    ).toEqual([]);
  }
}, 30_000);
