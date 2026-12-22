/**
 * The scheduled job's life after it is written: the status and checks `jig status` and
 * `jig doctor` report read it back, a new harness program replaces the one it
 * runs, and a scheduled run is bounded by the collection deadline. The
 * scheduler is a file-backed `crontab` on `PATH`, so nothing on the machine
 * is read or written.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { collectionDeadlineMs } from "../../../../packages/harness/src/gc/deadline.ts";
import { gcJobSpec } from "../../../../packages/harness/src/gc/job-spec.ts";
import { recordFailedRun } from "../../../../packages/harness/src/gc/runner.ts";
import { jobFiles } from "../../../../packages/harness/src/gc/scheduler/scheduler.ts";
import { runInstall, setup } from "./integration-fixture.ts";

const statusModule = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/gc/status.ts",
);

/** What `jig status` and `jig doctor` read of the job, in a child process with the machine's environment. */
function read(f: ReturnType<typeof setup>) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `const m = await import(${JSON.stringify(statusModule)}); const { formatStatus } = await import(${JSON.stringify(statusModule.replace("status.ts", "scheduler/job-status.ts"))}); const status = await m.gcStatus(); console.log(JSON.stringify({ status, text: formatStatus(status), checks: await m.gcChecks(status) }));`,
    ],
    { cwd: f.repo, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 30000 },
  );
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString()) as {
    status: { component: string; installed: boolean };
    text: string;
    checks: { id: string; status: string }[];
  };
}

const refreshModule = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/gc/refresh-job.ts",
);

/** A machine whose only scheduler is a `crontab` kept in a file; `writable: false` makes every write fail. */
function cronMachine(writable = true) {
  const f = setup();
  const bin = join(f.root, "bin");
  const runtime = join(f.root, "runtime");
  const store = join(f.root, "crontab");
  mkdirSync(bin);
  mkdirSync(runtime);
  writeFakeProgram(
    join(bin, "crontab"),
    `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const store = ${JSON.stringify(store)};
if (process.argv[2] === "-l") {
  if (!existsSync(store)) { console.error("no crontab for user"); process.exit(1); }
  process.stdout.write(readFileSync(store, "utf8"));
} else if (${JSON.stringify(writable)}) writeFileSync(store, await Bun.stdin.text());
else { console.error("crontab: the scheduler is read-only"); process.exit(1); }
`,
  );
  f.env.PATH = `${bin}${delimiter}${f.env.PATH}`;
  f.env.XDG_RUNTIME_DIR = runtime;
  return { f, store };
}

/** `refreshGcJob(program)` in a child process with the machine's environment; its answer. */
function refresh(
  f: ReturnType<typeof setup>,
  program: string,
  current = "() => ({ ok: true, value: true })",
): { target: string; outcome: string; detail: string } {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `const { refreshGcJob } = await import(${JSON.stringify(refreshModule)}); console.log(JSON.stringify(await refreshGcJob(${JSON.stringify(program)}, ${current})));`,
    ],
    { cwd: f.repo, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 30000 },
  );
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString());
}

const onLinux = test.skipIf(process.platform !== "linux");

onLinux(
  "status JSON keeps the last run's public fields for a failed receipt",
  () => {
    const { f } = cronMachine();
    const { receipt, path } = recordFailedRun(
      { code: "configuration", reason: "machine file does not read" },
      2,
      { collect: false, receiptRoot: join(f.user, ".local/state/jig/gc") },
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        statusModule.replace("gc/status.ts", "main.ts"),
        "status",
        "--json",
      ],
      {
        cwd: f.repo,
        env: f.env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30000,
      },
    );
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.toString())[0].lastRun).toEqual({
      runId: receipt.runId,
      startedAt: receipt.startedAt,
      completed: true,
      exitStatus: 2,
      path,
    });
  },
);

test("the collection deadline is the lock wait plus two hours", () => {
  const hours = (n: number) => n * 3600 * 1000;
  expect(collectionDeadlineMs({})).toBe(hours(3));
  expect(collectionDeadlineMs({ LOCK_TIMEOUT: "0" })).toBe(hours(2));
  expect(collectionDeadlineMs({ LOCK_TIMEOUT: "60" })).toBe(hours(2) + 60_000);
  // The lock's own longest wait is a week; a larger one overflows the timer.
  expect(collectionDeadlineMs({ LOCK_TIMEOUT: "604800" })).toBe(
    hours(2) + 604_800_000,
  );
  for (const bad of ["soon", "-5", "1.5", "", "604801", "9".repeat(400)])
    expect(collectionDeadlineMs({ LOCK_TIMEOUT: bad })).toBe(hours(3));
});

onLinux(
  "status says no job is installed, then reads the installed one back",
  () => {
    const { f } = cronMachine();
    expect(read(f).status).toMatchObject({
      component: "gc",
      installed: false,
    });
    const { result } = runInstall(f, ["install", "--repo", f.repo, "--yes"]);
    expectSpawnExit(result, 0);
    const after = read(f);
    expect(after.text).toContain("gc: installed");
    expect(after.text).toContain("last run: none");
  },
);

onLinux(
  "the checks pass with the job's program present and fail when it is gone",
  () => {
    const { f } = cronMachine();
    const { program, result } = runInstall(f, [
      "install",
      "--repo",
      f.repo,
      "--yes",
    ]);
    expectSpawnExit(result, 0);
    const ids = (checks: { id: string; status: string }[]) =>
      Object.fromEntries(checks.map((check) => [check.id, check.status]));
    const passing = ids(read(f).checks);
    expect(passing["gc:program"]).toBe("pass");
    expect(passing["gc:machine-file"]).toBe("pass");
    // The program stays on disk while a job names it; removing it is what the check finds.
    Bun.spawnSync(["rm", program]);
    expect(ids(read(f).checks)["gc:program"]).toBe("fail");
  },
);

onLinux(
  "a new harness program replaces the job's program and keeps its schedule and environment",
  () => {
    const { f, store } = cronMachine();
    f.env.LOCK_TIMEOUT = "60";
    const { program, result } = runInstall(f, [
      "install",
      "--repo",
      f.repo,
      "--yes",
    ]);
    expectSpawnExit(result, 0);
    const before = readFileSync(store, "utf8");
    expect(before).toContain(program);
    const next = join(f.root, "next-harness");
    expect(refresh(f, next).outcome).toBe("refreshed");
    const after = readFileSync(store, "utf8");
    expect(after).toContain(next);
    expect(after).not.toContain(program);
    expect(after.split(program).join(next)).toBe(after);
    expect(after).toBe(before.split(program).join(next));
    expect(after).toMatch(/LOCK_TIMEOUT=60\b/);
    expect(after).toContain("--scheduled");
  },
);

onLinux(
  "an install that a newer one has replaced leaves the job to the newer one",
  () => {
    const { f, store } = cronMachine();
    const { program, result } = runInstall(f, [
      "install",
      "--repo",
      f.repo,
      "--yes",
    ]);
    expectSpawnExit(result, 0);
    const before = readFileSync(store, "utf8");
    expect(
      refresh(
        f,
        join(f.root, "older-harness"),
        "() => ({ ok: true, value: false })",
      ).outcome,
    ).toBe("skipped");
    expect(readFileSync(store, "utf8")).toBe(before);
    expect(before).toContain(program);
  },
);

onLinux(
  "a job written by the plugin launcher is moved to the harness program",
  () => {
    const { f, store } = cronMachine();
    const spec = gcJobSpec();
    const launcherJob = jobFiles("cron", {
      command: [
        "/usr/bin/bun",
        "--no-env-file",
        "--config=/state/launcher/bunfig.toml",
        "/state/launcher/launcher.ts",
        "--claude=/usr/bin/claude",
        "--codex=/usr/bin/codex",
        "--",
        "gc",
        "--scheduled",
      ],
      env: {
        LOCK_TIMEOUT: "60",
        JIG_HOME: f.env.JIG_HOME ?? join(f.env.HOME as string, ".jig"),
        NODE_OPTIONS: "--trace-warnings",
        BUN_OPTIONS: "--smol",
      },
      spec,
    }).crontab as string;
    writeFileSync(store, launcherJob);
    const next = join(f.root, "next-harness");
    expect(refresh(f, next).outcome).toBe("refreshed");
    const after = readFileSync(store, "utf8");
    expect(after).toContain(`'${next}' 'gc' '--scheduled'`);
    expect(after).not.toContain("launcher.ts");
    expect(after).toMatch(/LOCK_TIMEOUT=60\b/);
    // The harness refuses to start with either.
    expect(after).not.toMatch(/NODE_OPTIONS|BUN_OPTIONS/);
  },
);

onLinux("with no job installed a refresh is skipped and writes nothing", () => {
  const { f, store } = cronMachine();
  expect(refresh(f, join(f.root, "next-harness")).outcome).toBe("skipped");
  expect(existsSync(store)).toBe(false);
});

onLinux("a job of another Jig home stays as it is", () => {
  const { f, store } = cronMachine();
  const job = jobFiles("cron", {
    command: ["/other/harness/jig", "gc", "--scheduled"],
    env: { JIG_HOME: join(f.root, "another-home") },
    spec: gcJobSpec(),
  }).crontab as string;
  writeFileSync(store, job);
  expect(refresh(f, join(f.root, "next-harness")).outcome).toBe("skipped");
  expect(readFileSync(store, "utf8")).toBe(job);
});

onLinux(
  "a record that cannot be read fails the refresh and leaves the job",
  () => {
    const { f, store } = cronMachine();
    const job = jobFiles("cron", {
      command: [join(f.root, "older-harness"), "gc", "--scheduled"],
      env: {},
      spec: gcJobSpec(),
    }).crontab as string;
    writeFileSync(store, job);
    const refreshed = refresh(
      f,
      join(f.root, "next-harness"),
      '() => ({ ok: false, code: "incompatible-version", reason: "not readable" })',
    );
    expect(refreshed.outcome).toBe("failed");
    expect(refreshed.detail).toContain("not readable");
    expect(readFileSync(store, "utf8")).toBe(job);
  },
);

onLinux("a missing scheduler program leaves the job state unverified", () => {
  const { f } = cronMachine();
  const empty = join(f.root, "empty");
  mkdirSync(empty);
  f.env.PATH = empty;
  expect(refresh(f, join(f.root, "next-harness"))).toMatchObject({
    outcome: "failed",
    detail: expect.stringContaining("crontab is not on PATH"),
  });
});

onLinux(
  "a job that cannot be rewritten leaves a note naming the command that writes it again",
  () => {
    const writable = cronMachine();
    const installed = runInstall(writable.f, [
      "install",
      "--repo",
      writable.f.repo,
      "--yes",
    ]);
    expectSpawnExit(installed.result, 0);
    // The same job on a scheduler that refuses every write.
    const refusing = cronMachine(false);
    const job = readFileSync(writable.store, "utf8")
      .split(writable.f.root)
      .join(refusing.f.root);
    writeFileSync(refusing.store, job);
    const note = refresh(refusing.f, join(refusing.f.root, "next-harness"));
    expect(note.outcome).toBe("failed");
    expect(note.detail).toContain("next-harness gc install --yes");
    expect(note.detail).toContain("was not moved to this release");
    expect(readFileSync(refusing.store, "utf8")).toBe(job);
  },
);
