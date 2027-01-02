/**
 * drive-pr suite: a repair pass's leftover processes are stopped, witnessed,
 * before any post-pass mailbox checkpoint, retry or lock release.
 */
import { expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { PASS_DEADLINE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import {
  binDir,
  DORMANT_ARM,
  gitCleanEnv,
  SCRIPTS,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  DRIVE_PACING_ENV,
  lockDirs,
  lockHeld,
  pollUntil,
  runDriveIn,
  simulateTakeover,
  spawnDriveIn,
  worktreeLockNameFor,
} from "./drive-loop-harness.ts";
import { isRunning } from "./pass-record-fixtures.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();

const conflictFixture = {
  threads: [],
  checkRuns: [DORMANT_ARM],
  mergeable: "CONFLICTING",
  mergeStateStatus: "DIRTY",
};

const reviewFixture = { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] };

const writer = join(import.meta.dir, "drive-pr-push-held-finish-fixtures.ts");

/** Whether the drive ended `pid`; one it left is ended here, so no test leaks it. */
async function endedByDriver(pid: number): Promise<boolean> {
  const gone = await pollUntil(() => !isRunning(pid), 200);
  if (!gone) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Raced with its exit.
    }
    await Bun.sleep(100);
  }
  return gone === true;
}

it.skipIf(process.platform !== "linux")(
  "stops a held repair's detached task before a pause and a stop signal can release its locks",
  async () => {
    const name = "held-repair-pause-stop";
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(conflictFixture, tree);
    const started = join(dir, "pass-started");
    const release = join(dir, "pass-release");
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        'F="$DRIVE_PR_FIXTURES"',
        ': > "$F/pass-started"',
        'n=0; while [ ! -e "$F/pass-release" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done',
        `setsid sh -c 'echo $$ > "$0"; exec sleep 60' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
        'i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
        `'${process.execPath}' '${writer}' || exit 70`,
        "exit 17",
      ].join("\n"),
    ];
    const mailboxDir = join(dir, "drive-mailbox");
    const proc = spawnDriveIn(dir, stateDir, args, tree, {
      env: {
        DRIVE_PR_MAILBOX_DIR: mailboxDir,
        DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "2",
        DRIVE_PR_PAUSE_MAX_SEC: "30",
      },
    });
    expect(await pollUntil(() => existsSync(started), 1200)).toBe(true);
    await appendDirective(mailboxDir, "999", "test", "pause");
    writeFileSync(release, "");
    const log = join(stateDir, "drive-pr-999.log");
    const paused = await pollUntil(
      () =>
        existsSync(log) &&
        readFileSync(log, "utf8").includes(
          "paused by mailbox directive; waiting for resume --target pause",
        ),
      800,
    );
    expect(paused).toBe(true);
    const bgPid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    proc.kill("SIGTERM");
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expectSpawnExit({ exitCode, stdout: null, stderr }, 143);
    expect(stderr).toContain("paused by mailbox directive");
    expect(await endedByDriver(bgPid)).toBe(true);
  },
  120_000,
);

it.skipIf(process.platform !== "linux")(
  "stops what a repair pass that is not held left running before it continues",
  async () => {
    const name = "repair-general-scan";
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(conflictFixture, tree);
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        'F="$DRIVE_PR_FIXTURES"',
        `setsid sh -c 'echo $$ > "$0"; exec sleep 60' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
        'i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
        "exit 0",
      ].join("\n"),
    ];
    const r = await runDriveIn(dir, stateDir, args, tree, {
      env: { DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1" },
    });
    expectSpawnExit({ ...r, stdout: null }, 9);
    expect(r.stderr).toContain("left 1 process(es) it started still running");
    const bgPid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    expect(await endedByDriver(bgPid)).toBe(true);
  },
  120_000,
);

it.skipIf(process.platform !== "linux").each(["repair", "review"] as const)(
  "a stop signal while a %s pass's leftovers are still being looked for does not release its locks",
  async (kind) => {
    const name = `scan-stop-${kind}`;
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(
      kind === "repair" ? conflictFixture : reviewFixture,
      tree,
    );
    const left = join(dir, "pass-left");
    const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
    // The leftover ignores SIGTERM, so ending it takes the driver a while.
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        'F="$DRIVE_PR_FIXTURES"',
        `setsid sh -c 'trap "" TERM; echo $$ > "$0"; while :; do sleep 0.1; done' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
        'i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
        ': > "$F/pass-left"',
        "exit 0",
      ].join("\n"),
    ];
    const proc = spawnDriveIn(dir, stateDir, args, tree, {
      env: { DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1" },
    });
    expect(await pollUntil(() => existsSync(left), 1200)).toBe(true);
    const bgPid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    // The driver has seen the pass end and waits out the leftover's grace.
    await Bun.sleep(1_000);
    proc.kill("SIGTERM");
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const alive = isRunning(bgPid);
    await endedByDriver(bgPid);
    expectSpawnExit({ exitCode, stdout: null, stderr }, 143);
    expect(stderr).toContain("stopping the active pass");
    // The locks go only after the leftover does. A host whose own processes
    // the scan cannot read leaves it running, and keeps the locks.
    const kept = lockHeld(locks.pr) && lockHeld(locks.worktree);
    expect({ alive, kept }).not.toEqual({ alive: true, kept: false });
    if (!stderr.includes("could not witness")) expect(alive).toBe(false);
  },
  120_000,
);

/** Starts a helper in a session of its own, by a shell that is gone at once, as a daemon is. */
const daemonHelper = `( setsid sh -c 'trap "" TERM; echo $$ > "$0"; while :; do sleep 0.1; done' "$F/bg-pid" </dev/null >/dev/null 2>&1 & )`;

it.skipIf(process.platform !== "linux").each([
  ["a stop signal", "repair", "still runs", 143],
  ["a stop signal", "review", "still runs", 143],
  ["a stop signal", "repair", "has just ended", 143],
  ["a stop signal", "review", "has just ended", 143],
  ["a lost lock", "review", "still runs", 11],
] as const)(
  "%s while a %s pass %s ends a helper whose parent is gone before the locks go",
  async (end, kind, when, exit) => {
    const ended = when === "has just ended";
    const tree = trackedTree(
      `daemon-${end}-${kind}-${ended}`.replaceAll(" ", "-"),
    );
    const { dir, stateDir } = writeFixture(
      kind === "repair" ? conflictFixture : reviewFixture,
      tree,
    );
    // The process listing under way when the pass ends answers only once the
    // driver acts on the signal, so the driver has not looked for what the
    // pass left by then.
    const extraBinDir = join(dir, "held-bin");
    mkdirSync(extraBinDir);
    if (ended)
      writeFileSync(
        join(extraBinDir, "ps"),
        [
          "#!/bin/sh",
          'F="$DRIVE_PR_FIXTURES"',
          'if [ -e "$F/pass-left" ]; then : > "$F/listing"; n=0; while [ ! -e "$F/answer" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done; fi',
          'PATH=/usr/bin:/bin exec ps "$@"',
        ].join("\n"),
        { mode: 0o755 },
      );
    // The driver sees itself, the pass and the helper as they really are, and
    // no other program of this host: one it may not read would keep it from
    // ending the helper.
    const procRoot = join(dir, "proc");
    mkdirSync(procRoot);
    symlinkSync("/proc/self", join(procRoot, "self"));
    const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        'F="$DRIVE_PR_FIXTURES"',
        'ln -s "/proc/$$" "$F/proc/$$"',
        daemonHelper,
        'i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
        'bg=$(cat "$F/bg-pid"); ln -s "/proc/$bg" "$F/proc/$bg"',
        'echo $$ > "$F/pass-pid"',
        ': > "$F/pass-left"',
        ended
          ? 'n=0; while [ ! -e "$F/listing" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done; exit 0'
          : "exec sleep 60",
      ].join("\n"),
    ];
    const proc = spawnDriveIn(dir, stateDir, args, tree, {
      env: {
        DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
        DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS: "100",
        DRIVE_PR_PROC_ROOT: procRoot,
      },
      extraBinDir,
    });
    const output = new Response(proc.stderr).text();
    const pidIn = (file: string) =>
      Number(readFileSync(join(dir, file), "utf8").trim());
    expect(
      await pollUntil(() => existsSync(join(dir, "pass-left")), 1200),
    ).toBe(true);
    const bgPid = pidIn("bg-pid");
    expect(bgPid).toBeGreaterThan(1);
    if (ended)
      expect(await pollUntil(() => !isRunning(pidIn("pass-pid")), 1200)).toBe(
        true,
      );
    if (end === "a lost lock") simulateTakeover(locks.pr, "another");
    else proc.kill("SIGTERM");
    const log = join(stateDir, "drive-pr-999.log");
    const stopping = await pollUntil(
      () => readFileSync(log, "utf8").includes("stopping the active pass"),
      800,
    );
    writeFileSync(join(dir, "answer"), "");
    const [stderr, exitCode] = await Promise.all([output, proc.exited]);
    const alive = isRunning(bgPid);
    await endedByDriver(bgPid);
    expect(stopping).toBe(true);
    expectSpawnExit({ exitCode, stdout: null, stderr }, exit);
    expect(alive).toBe(false);
  },
  120_000,
);

it.skipIf(process.platform !== "linux").each([1, 5])(
  "stops what a review pass that exits %i left running before the drive goes on",
  async (exit) => {
    const tree = trackedTree(`failed-review-${exit}`);
    const { dir, stateDir } = writeFixture(reviewFixture, tree);
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        'F="$DRIVE_PR_FIXTURES"',
        `setsid sh -c 'echo $$ > "$0"; exec sleep 60' "$F/bg-pid" </dev/null >/dev/null 2>&1 &`,
        'i=0; while [ ! -s "$F/bg-pid" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
        `exit ${exit}`,
      ].join("\n"),
    ];
    const r = await runDriveIn(dir, stateDir, args, tree);
    const bgPid = Number(readFileSync(join(dir, "bg-pid"), "utf8").trim());
    expect(bgPid).toBeGreaterThan(1);
    const ended = await endedByDriver(bgPid);
    // A host whose own processes the scan cannot read withholds the answer: the
    // leftover is left alone, and the locks stay.
    if (r.stderr.includes("could not look for processes")) {
      const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
      expect(lockHeld(locks.pr) && lockHeld(locks.worktree)).toBe(true);
      return;
    }
    expectSpawnExit({ ...r, stdout: null }, exit);
    expect(ended, r.stderr).toBe(true);
    expect(r.stderr).toContain("ended with 1 process(es) it started");
  },
  120_000,
);

/** A pid no process has: the kernel's largest is far below it. */
const LISTED_PID = 2_147_483_647;

it.skipIf(process.platform !== "linux").each([
  ["repair", "deadline", 9],
  ["review", "deadline", PASS_DEADLINE_EXIT],
  ["review", "failure", 1],
  ["repair", "stop signal", 143],
  ["review", "stop signal", 143],
  ["review", "stop command", 143],
] as const)(
  "records a %s pass whose end after a %s cannot be witnessed, and refuses a re-arm until it can",
  async (kind, end, exit) => {
    const tree = trackedTree(`unwitnessed-${kind}-${end}`);
    const { dir, stateDir } = writeFixture(
      kind === "repair" ? conflictFixture : reviewFixture,
      tree,
    );
    // The process list keeps a member of the pass's group that never ends.
    const procRoot = join(dir, "proc");
    const member = join(procRoot, String(LISTED_PID));
    mkdirSync(join(procRoot, "self"), { recursive: true });
    const stat = (name: string, group: string) =>
      `${name} (helper) S 1 ${group} ${"0 ".repeat(16)}1`;
    writeFileSync(join(procRoot, "self", "stat"), stat("self", "0"));
    const args = [
      "--no-head-sync",
      ...(end === "deadline" ? ["--pass-timeout", "3"] : []),
      "--",
      "sh",
      "-c",
      [
        ": pass for 999",
        `mkdir -p '${member}'`,
        `echo "${stat(String(LISTED_PID), "$$").replace(/ 1$/, ` ${Number.MAX_SAFE_INTEGER}`)}" > '${member}/stat'`,
        `printf 'OTHER=value\\0' > '${member}/environ'`,
        `: > '${join(dir, "listed")}'`,
        end === "failure" ? "exit 1" : "exec sleep 60",
      ].join("\n"),
    ];
    const settings = {
      env: {
        DRIVE_PR_PROC_ROOT: procRoot,
        DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "1",
      },
    };
    const drive = spawnDriveIn(dir, stateDir, args, tree, settings);
    const output = new Response(drive.stderr).text();
    if (end === "stop signal" || end === "stop command")
      await pollUntil(() => existsSync(join(dir, "listed")), 1200);
    if (end === "stop signal") drive.kill("SIGTERM");
    if (end === "stop command") {
      const stop = Bun.spawn(
        scriptArgv(join(SCRIPTS, "drives.ts"), "--stop", "999"),
        {
          cwd: tree,
          env: {
            ...gitCleanEnv(),
            PATH: `${binDir}:${process.env.PATH}`,
            DRIVE_PR_FIXTURES: dir,
            DRIVE_PR_STATE_DIR: stateDir,
            DRIVE_PR_MAILBOX_DIR: join(dir, "drive-mailbox"),
            ...DRIVE_PACING_ENV,
            ...settings.env,
          },
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      // The command names what keeps the locks it was asked to have released.
      const said = await new Response(stop.stdout).text();
      expect(said).toContain("its pass is not witnessed gone");
      expect(said).toContain(`pid ${LISTED_PID}`);
    }
    const [stderr, exitCode] = await Promise.all([output, drive.exited]);
    expectSpawnExit({ exitCode, stdout: null, stderr }, exit);
    const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
    expect(lockHeld(locks.pr) && lockHeld(locks.worktree)).toBe(true);
    const refused = await runDriveIn(dir, stateDir, args, tree, settings);
    expectSpawnExit({ ...refused, stdout: null }, 11);
    expect(refused.stderr).toContain("retains an unwitnessed pass");
    rmSync(member, { recursive: true });
    const rearmed = await runDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--take-over",
        "--",
        "sh",
        "-c",
        ": pass for 999; exit 1",
      ],
      tree,
      settings,
    );
    expect(rearmed.stderr).toContain("recovered a stale worktree lock");
  },
  180_000,
);

it.skipIf(process.platform !== "linux")(
  "records a killed pass whose own kill was not witnessed, also when the scan finds nothing",
  () => {
    const tree = trackedTree("killed-unwitnessed");
    const { dir, stateDir } = writeFixture(conflictFixture, tree);
    mkdirSync(join(dir, "proc", "self"), { recursive: true });
    const lib = join(
      import.meta.dir,
      "../../../packages/harness/src/skills/drive-pr/lib/driver",
    );
    const script = join(dir, "probe.ts");
    writeFileSync(
      script,
      [
        `const lib = ${JSON.stringify(lib)};`,
        'const { settleRepairPass } = await import(lib + "/repair-settlement.ts");',
        'const { endFailedPass } = await import(lib + "/pending-background.ts");',
        'const { guardPassTasks } = await import(lib + "/held-pass-tasks.ts");',
        'const { acquire, inspectLock } = await import(lib + "/locks.ts");',
        "const killed = { pid: 7, exited: Promise.resolve(), stop: async () => false };",
        "const pending = { token: 'fixture', pgid: 7, start: 1 };",
        "const dirOf = (kind) => process.env.DRIVE_PR_STATE_DIR + '/' + kind;",
        "const taken = (kind) => {",
        "  const locks = ['a', 'b'].map((n) => ({ stateDir: dirOf(kind), name: n, what: n }));",
        "  for (const lock of locks) acquire(lock, '9');",
        "  return locks;",
        "};",
        "const recorded = (kind) => ['a', 'b'].map((n) => inspectLock(dirOf(kind), n).pendingPassReason);",
        "const repair = taken('repair');",
        "const res = { code: 124, timedOut: true };",
        "const out = await settleRepairPass(res, killed, repair, ['true'], { spawned: pending, task: 'ci-repair', pushHeld: false });",
        "const review = taken('review');",
        "const exit = await endFailedPass({ held: review }, 1, { pending, guard: guardPassTasks(review, pending) }, killed);",
        "console.log(JSON.stringify({",
        "  repair: { unwitnessed: out.unwitnessed, timedOut: out.timedOut, kept: repair.length === 0, recorded: recorded('repair') },",
        "  review: { exit, kept: review.length === 0, recorded: recorded('review') },",
        "}));",
        "process.exit(0);",
      ].join("\n"),
    );
    const probe = Bun.spawnSync([process.execPath, script], {
      cwd: tree,
      env: {
        ...process.env,
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_PROC_ROOT: join(dir, "proc"),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const stdout = probe.stdout.toString();
    expectSpawnExit(
      { exitCode: probe.exitCode, stdout, stderr: probe.stderr.toString() },
      0,
    );
    const why = expect.stringContaining("killed at its deadline");
    const kept = { kept: true, recorded: [why, why] };
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "")).toEqual({
      repair: { unwitnessed: true, timedOut: true, ...kept },
      review: { exit: PASS_DEADLINE_EXIT, ...kept },
    });
  },
  70_000,
);
