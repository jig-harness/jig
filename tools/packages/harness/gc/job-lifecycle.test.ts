/**
 * The scheduled job's life after it is written: `jig gc status` and
 * `jig gc doctor` read it back, a new harness program replaces the one it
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
import { jobFiles } from "../../../../packages/harness/src/gc/scheduler/scheduler.ts";
import { run, runInstall, setup } from "./integration-fixture.ts";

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
function refresh(f: ReturnType<typeof setup>, program: string): string | null {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `const { refreshGcJob } = await import(${JSON.stringify(refreshModule)}); console.log(JSON.stringify(await refreshGcJob(${JSON.stringify(program)})));`,
    ],
    { cwd: f.repo, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 30000 },
  );
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString());
}

const onLinux = test.skipIf(process.platform !== "linux");

test("the collection deadline is the lock wait plus two hours", () => {
  const hours = (n: number) => n * 3600 * 1000;
  expect(collectionDeadlineMs({})).toBe(hours(3));
  expect(collectionDeadlineMs({ LOCK_TIMEOUT: "0" })).toBe(hours(2));
  expect(collectionDeadlineMs({ LOCK_TIMEOUT: "60" })).toBe(hours(2) + 60_000);
  for (const bad of ["soon", "-5", "1.5", "", "9".repeat(400)])
    expect(collectionDeadlineMs({ LOCK_TIMEOUT: bad })).toBe(hours(3));
});

onLinux(
  "status says no job is installed, then reads the installed one back",
  () => {
    const { f } = cronMachine();
    const before = run(f, ["status", "--json"]);
    expectSpawnExit(before, 0);
    expect(JSON.parse(before.stdout.toString())[0]).toMatchObject({
      component: "gc",
      installed: false,
    });
    const { result } = runInstall(f, ["install", "--repo", f.repo, "--yes"]);
    expectSpawnExit(result, 0);
    const after = run(f, ["status"]);
    expectSpawnExit(after, 0);
    expect(after.stdout.toString()).toContain("gc: installed");
    expect(after.stdout.toString()).toContain("last run: none");
  },
);

onLinux(
  "doctor passes with the job's program present and fails when it is gone",
  () => {
    const { f } = cronMachine();
    const { program, result } = runInstall(f, [
      "install",
      "--repo",
      f.repo,
      "--yes",
    ]);
    expectSpawnExit(result, 0);
    const ids = (text: string) =>
      Object.fromEntries(
        (JSON.parse(text).checks as { id: string; status: string }[]).map(
          (check) => [check.id, check.status],
        ),
      );
    const passing = run(f, ["doctor", "--json"]);
    expect(ids(passing.stdout.toString())["gc:program"]).toBe("pass");
    expect(ids(passing.stdout.toString())["gc:machine-file"]).toBe("pass");
    // The program stays on disk while a job names it; removing it is what the check finds.
    Bun.spawnSync(["rm", program]);
    const failing = run(f, ["doctor", "--json"]);
    expectSpawnExit(failing, 1);
    expect(ids(failing.stdout.toString())["gc:program"]).toBe("fail");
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
    expect(refresh(f, next)).toBeNull();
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
  "a job written by the plugin launcher is moved to the harness program",
  () => {
    const { f, store } = cronMachine();
    const spec = gcJobSpec();
    const launcherJob = jobFiles("cron", {
      command: [
        "/usr/bin/bun",
        "/state/launcher.ts",
        "--",
        "gc",
        "--scheduled",
      ],
      env: { LOCK_TIMEOUT: "60" },
      spec,
    }).crontab as string;
    writeFileSync(store, launcherJob);
    const next = join(f.root, "next-harness");
    expect(refresh(f, next)).toBeNull();
    const after = readFileSync(store, "utf8");
    expect(after).toContain(`'${next}' 'gc' '--scheduled'`);
    expect(after).not.toContain("launcher.ts");
    expect(after).toMatch(/LOCK_TIMEOUT=60\b/);
  },
);

onLinux(
  "with no job installed a refresh says nothing and writes nothing",
  () => {
    const { f, store } = cronMachine();
    expect(refresh(f, join(f.root, "next-harness"))).toBeNull();
    expect(existsSync(store)).toBe(false);
  },
);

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
    writeFileSync(refusing.store, readFileSync(writable.store, "utf8"));
    const note = refresh(refusing.f, join(refusing.f.root, "next-harness"));
    expect(note).toContain("jig gc install --yes");
    expect(note).toContain("was not moved to this release");
    expect(readFileSync(refusing.store, "utf8")).toBe(
      readFileSync(writable.store, "utf8"),
    );
  },
);
