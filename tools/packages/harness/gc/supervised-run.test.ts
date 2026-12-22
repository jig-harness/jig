// The scheduled run's supervision, on real processes: the deadline and a stop
// signal end the whole process group, a run that handles SIGTERM has the grace
// to finish, and a stopped run fails whatever status it exits with.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { superviseRun } from "../../../../packages/harness/src/gc/supervised-run.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";

const onPosix = test.skipIf(
  skipsOnWindows("powershell", "process groups and signals are POSIX"),
);
const module = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/gc/supervised-run.ts",
);

/** A run that says it started, then on SIGTERM takes `cleanupMs` to clean up and exits 0. */
function slowRun(cleanupMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "supervised-run-"));
  const started = join(dir, "started");
  const cleaned = join(dir, "cleaned");
  const script = join(dir, "run.ts");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => setTimeout(() => {
  writeFileSync(${JSON.stringify(cleaned)}, "yes");
  process.exit(0);
}, ${cleanupMs}));
writeFileSync(${JSON.stringify(started)}, String(process.pid));
setInterval(() => {}, 1000);
`,
  );
  return {
    started,
    cleaned,
    command: [process.execPath, "--no-env-file", script],
  };
}

async function until(met: () => boolean): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!met()) {
    if (performance.now() > deadline) throw new Error("the wait ran out");
    await Bun.sleep(10);
  }
}

onPosix("a run that ends by itself keeps its exit status", async () => {
  const exit = (code: number) =>
    superviseRun([process.execPath, "-e", `process.exit(${code})`], {
      deadlineMs: 30_000,
    });
  expect(await exit(0)).toBe(0);
  expect(await exit(2)).toBe(2);
});

onPosix("a program that does not start fails the run", async () => {
  expect(
    await superviseRun(["/nonexistent/program"], { deadlineMs: 30_000 }),
  ).toBe(1);
});

onPosix(
  "past the deadline the run is told to stop, finishes its cleanup, and fails",
  async () => {
    const slow = slowRun(600);
    // The deadline is ample for the run to start on a loaded machine.
    const code = await superviseRun(slow.command, {
      deadlineMs: 3_000,
      graceMs: 20_000,
    });
    expect(code).toBe(1);
    expect(readFileSync(slow.cleaned, "utf8")).toBe("yes");
  },
  40_000,
);

onPosix(
  "a run that outlives the grace is killed",
  async () => {
    const slow = slowRun(60_000);
    const code = await superviseRun(slow.command, {
      deadlineMs: 3_000,
      graceMs: 200,
    });
    expect(code).toBe(1);
    expect(existsSync(slow.cleaned)).toBe(false);
    const pid = Number(readFileSync(slow.started, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  },
  40_000,
);

onPosix(
  "a stop signal reaches the run, and the stopped run fails",
  async () => {
    const slow = slowRun(600);
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `const { superviseRun } = await import(${JSON.stringify(module)}); process.exitCode = await superviseRun(${JSON.stringify(slow.command)}, { deadlineMs: 60_000, graceMs: 20_000 });`,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    await until(() => existsSync(slow.started));
    child.kill("SIGTERM");
    const exitCode = await child.exited;
    expectSpawnExit(
      {
        exitCode,
        stdout: null,
        stderr: await new Response(child.stderr).text(),
      },
      1,
    );
    expect(readFileSync(slow.cleaned, "utf8")).toBe("yes");
  },
  40_000,
);
