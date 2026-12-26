import { afterAll, expect, test } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  formatBoundedMarkdownFailure,
  MARKDOWN_READ_LIMIT_MS,
  runBoundedMarkdown,
  stopWorker,
} from "./bounded-markdown.ts";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";
import {
  assertNoDescendants,
  assertSignalsLeaveNoProcess,
  goneWithin,
  writeFaultWorkers,
} from "./test-helpers/markdown-limit-fixtures.ts";
import { skipsOnWindows } from "./test-helpers/windows-skip.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "jig-bounded-md-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const workers = writeFaultWorkers(join(tempRoot, "fault-workers"));
const helperUrl = pathToFileURL(
  join(import.meta.dir, "bounded-markdown.ts"),
).href;
const cliUrl = pathToFileURL(join(import.meta.dir, "cli.ts")).href;
const isString = (value: unknown): value is string => typeof value === "string";

const echoWorkerPath = join(tempRoot, "echo-worker.ts");
writeFileSync(
  echoWorkerPath,
  `import { readFileSync } from "node:fs";
import { runMarkdownWorker } from ${JSON.stringify(helperUrl)};
interface Input {
  mode: "ok" | "input" | "stall-second" | "step-delays" | "read-path";
  payload?: string;
  delaysMs?: number[];
  path?: string;
}
function busyWait(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // Hold the worker thread synchronously.
  }
}
runMarkdownWorker<Input, string>("test-echo", (input, onFile) => {
  onFile(0);
  if (input.mode === "input")
    return { kind: "input", message: "empty.md is empty: nothing to check" };
  if (input.mode === "stall-second") {
    onFile(1);
    while (true) {
      // Hold the worker until terminated by the main thread.
    }
  }
  if (input.mode === "step-delays") {
    for (let i = 0; i < (input.delaysMs?.length ?? 0); i++) {
      onFile(i);
      busyWait(input.delaysMs?.[i] ?? 0);
    }
    return { kind: "ok", value: "all-done" };
  }
  if (input.mode === "read-path") {
    const text = readFileSync(input.path ?? "", "utf8");
    return { kind: "ok", value: text };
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
  >(
    echoWorkerUrl,
    "test-echo",
    { mode: "ok", payload },
    ["docs/a.md"],
    isString,
  );
  expect(outcome).toEqual({ ok: true, value: payload });
});

test("structured input errors preserve their exact message", async () => {
  const outcome = await runBoundedMarkdown<{ mode: "input" }, string>(
    echoWorkerUrl,
    "test-echo",
    { mode: "input" },
    ["empty.md"],
    isString,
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
    isString,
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

test("controlled multi-file run shares one budget and stops after the first file completes", async () => {
  const single = await runBoundedMarkdown<
    { mode: "step-delays"; delaysMs: number[] },
    string
  >(
    echoWorkerUrl,
    "test-echo",
    { mode: "step-delays", delaysMs: [180] },
    ["docs/first.md"],
    isString,
    { limitMs: 500 },
  );
  expect(single).toEqual({ ok: true, value: "all-done" });

  const combined = await runBoundedMarkdown<
    { mode: "step-delays"; delaysMs: number[] },
    string
  >(
    echoWorkerUrl,
    "test-echo",
    { mode: "step-delays", delaysMs: [180, 180, 400] },
    ["docs/first.md", "docs/second.md", "docs/third.md"],
    isString,
    { limitMs: 500 },
  );
  expect(combined.ok).toBe(false);
  if (!combined.ok && combined.kind === "timeout") {
    expect(["docs/second.md", "docs/third.md"]).toContain(combined.file ?? "");
  } else {
    throw new Error(`expected timeout, got ${JSON.stringify(combined)}`);
  }
});

test("an over-deadline reply cannot pass when the main event loop is delayed", async () => {
  const outcomePromise = runBoundedMarkdown<
    { mode: "step-delays"; delaysMs: number[] },
    string
  >(
    echoWorkerUrl,
    "test-echo",
    { mode: "step-delays", delaysMs: [120] },
    ["docs/late.md"],
    isString,
    { limitMs: 100 },
  );
  // Block the main event loop past both the deadline and the worker reply so
  // both message and timer events are pending when the loop resumes.
  const holdUntil = performance.now() + 260;
  while (performance.now() < holdUntil) {
    // Intentional synchronous hold to delay main-thread callback dispatch.
  }
  const outcome = await outcomePromise;
  expect(outcome).toEqual({
    ok: false,
    kind: "timeout",
    file: "docs/late.md",
    limitMs: 100,
  });
});

test("abort signal stops the worker or prevents startup", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const skipped = await runBoundedMarkdown(
    workers.stallReadyUrl,
    "stall",
    {},
    ["docs/a.md"],
    isString,
    { limitMs: 30_000, signal: preAborted.signal },
  );
  expect(skipped).toEqual({
    ok: false,
    kind: "error",
    file: undefined,
    message: "aborted",
  });

  const controller = new AbortController();
  const started = performance.now();
  const running = runBoundedMarkdown<{ mode: "stall-second" }, string>(
    echoWorkerUrl,
    "test-echo",
    { mode: "stall-second" },
    ["docs/a.md", "docs/b.md"],
    isString,
    { limitMs: 30_000, signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 150);
  const aborted = await running;
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(aborted.ok).toBe(false);
  if (!aborted.ok) {
    expect(aborted.kind).toBe("error");
    if (aborted.kind === "error") expect(aborted.message).toBe("aborted");
  }
});

test("stopWorker detaches on unconfirmed rejection or grace expiry and turns ok outcomes into errors", async () => {
  const okOutcome = { ok: true as const, value: "clean" };
  let rejectOkUnref = false;
  const failing = await stopWorker(
    {
      terminate: () => Promise.reject(new Error("terminate failed")),
      unref: () => {
        rejectOkUnref = true;
      },
    },
    okOutcome,
    () => "docs/a.md",
    200,
    () => false,
  );
  expect(rejectOkUnref).toBe(true);
  expect(failing).toEqual({
    ok: false,
    kind: "error",
    file: "docs/a.md",
    message: "worker cleanup failed: terminate failed",
  });

  let rejectErrUnref = false;
  const timeoutOutcome = {
    ok: false as const,
    kind: "timeout" as const,
    file: "docs/a.md",
    limitMs: 1_000,
  };
  const failingTimeout = await stopWorker(
    {
      terminate: () => Promise.reject(new Error("terminate failed")),
      unref: () => {
        rejectErrUnref = true;
      },
    },
    timeoutOutcome,
    () => "docs/a.md",
    200,
    () => false,
  );
  expect(rejectErrUnref).toBe(true);
  expect(failingTimeout).toEqual(timeoutOutcome);

  let exitedUnref = false;
  let exitedNow = false;
  const exitedDuringReject = await stopWorker(
    {
      terminate: () => {
        exitedNow = true;
        return Promise.reject(new Error("already gone"));
      },
      unref: () => {
        exitedUnref = true;
      },
    },
    okOutcome,
    () => "docs/a.md",
    200,
    () => exitedNow,
  );
  expect(exitedUnref).toBe(false);
  expect(exitedDuringReject).toEqual(okOutcome);

  let graceUnref = false;
  const stuck = await stopWorker(
    {
      terminate: () => new Promise<number>(() => undefined),
      unref: () => {
        graceUnref = true;
      },
    },
    okOutcome,
    () => "docs/b.md",
    100,
    () => false,
  );
  expect(graceUnref).toBe(true);
  expect(stuck).toEqual({
    ok: false,
    kind: "error",
    file: "docs/b.md",
    message: "worker did not stop within termination grace",
  });
});

test.skipIf(
  skipsOnWindows("file-system", "uses mkfifo to block a native read"),
)(
  "timeout settles within termination grace even if a worker blocks on a native FIFO read",
  async () => {
    const fifo = join(tempRoot, "blocked-read.md");
    expectSpawnExit(
      Bun.spawnSync(["mkfifo", fifo], { stdout: "pipe", stderr: "pipe" }),
      0,
    );
    const started = performance.now();
    try {
      const outcome = await runBoundedMarkdown<
        { mode: "read-path"; path: string },
        string
      >(
        echoWorkerUrl,
        "test-echo",
        { mode: "read-path", path: fifo },
        ["blocked-read.md"],
        isString,
        { limitMs: 200, terminateGraceMs: 200 },
      );
      expect(performance.now() - started).toBeLessThan(3_000);
      expect(outcome).toEqual({
        ok: false,
        kind: "timeout",
        file: "blocked-read.md",
        limitMs: 200,
      });
    } finally {
      // Open and close the write end so the unrefd workers open(2) returns.
      try {
        const fd = openSync(fifo, "w");
        closeSync(fd);
      } catch {
        // Already closed or removed.
      }
    }
  },
  15_000,
);

test("worker throw, silent close, exit 0, malformed payloads, missing file, and invalid limits all fail closed", async () => {
  const thrown = await runBoundedMarkdown(
    workers.throwUrl,
    "test-fault",
    {},
    ["docs/a.md"],
    isString,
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
    ["malformed envelope", workers.malformedUrl],
    ["malformed ok payload", workers.malformedOkUrl],
    ["missing ok value", workers.missingValueOkUrl],
    ["missing file", pathToFileURL(join(tempRoot, "no-such-worker.ts")).href],
  ] as const) {
    const outcome = await runBoundedMarkdown(
      url,
      "test-fault",
      {},
      ["docs/a.md"],
      isString,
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
      isString,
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
  const res = await runBoundedMarkdown(${JSON.stringify(workers.stallReadyUrl)}, "stall", {}, ["docs/a.md"], (v): v is string => typeof v === "string", { limitMs: ${limitMs} });
  if (res.ok) return 0;
  console.error(formatBoundedMarkdownFailure(res));
  return 2;
});
`;
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.GITHUB_ACTIONS;
    if (readyFile) env.JIG_TEST_READY_FILE = readyFile;
    return Bun.spawn([process.execPath, "-e", code], {
      cwd: tempRoot,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  };

  const limited = runner(400);
  try {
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
    await assertNoDescendants(limited.pid, undefined, "after limit");
  } finally {
    if (limited.exitCode === null) {
      limited.kill("SIGKILL");
      await limited.exited;
    }
  }

  await assertSignalsLeaveNoProcess((ready) => runner(30_000, ready), tempRoot);
}, 30_000);
