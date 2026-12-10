/**
 * drive-pr suite: a pass that exits 0 with a task it started still running in
 * the background is restarted, within the drive's pass restart budget,
 * rather than stopped over the fixes it never shipped.
 */

import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  SCRIPTS,
  tmpRoot,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  lockDirs,
  lockHeld,
  pollUntil,
  state,
  runDrive,
  runDriveIn,
  worktreeLockNameFor,
} from "./drive-loop-harness.ts";
import { parseLedger } from "../scripts/lib/state/ledger.ts";
import { trackedTree } from "./drive-pr-pickup-fixtures.ts";

useDrivePrSuite();
const work = { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] };
const NOTICE = "RESTARTED AFTER A PASS LEFT A BACKGROUND TASK";

/**
 * A pass script that counts its runs in `<name>-count`. A run up to `leave`
 * (with `work`) holds a fix of the current round and leaves it uncommitted,
 * and starts a `sleep` in the background (in a session of its own when
 * `ownSession`, as an agent's shell is), writing its pid to
 * `<name>-pid-<run>`, then exits 0. A
 * later run reports whether it was given the restart notice and leaves a
 * clean tree.
 */
function passScript(
  name: string,
  leave: number,
  ownSession: boolean,
  work = true,
  procRoot?: string,
): string {
  const script = join(tmpRoot, `${name}-999.ts`);
  const module = (m: string) =>
    JSON.stringify(pathToFileURL(join(SCRIPTS, "lib/state", `${m}.ts`)).href);
  const base = JSON.stringify(join(tmpRoot, name));
  writeFileSync(
    script,
    [
      `import { openStore } from ${module("store")};`,
      `import { resolveActor } from ${module("actor")};`,
      'import { spawn } from "node:child_process";',
      'import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";',
      `const base = ${base};`,
      'const counter = base + "-count";',
      'const count = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;',
      "writeFileSync(counter, String(count));",
      `if ((process.env.DRIVE_PR_PASS_NOTICE ?? "").startsWith(${JSON.stringify(NOTICE)})) console.error("pass for 999: RESTART_" + "NOTICE_" + count);`,
      `if (count <= ${leave}) {`,
      ...(work
        ? [
            '  const store = await openStore("999");',
            "  const actor = await resolveActor();",
            '  await store.update(s => ({ ...s, held: [{ key: "PRRT_a", kind: "thread", outcome: "accepted", commentUrl: "https://github.com/example/project/pull/999#discussion_r1", actor, round: s.rounds }] }));',
            '  writeFileSync("unfinished.txt", "promised fix");',
          ]
        : []),
      '  const pidFile = base + "-pid-" + count;',
      `  const child = spawn("sh", ["-c", 'echo $$ > "$0"; exec sleep 60', pidFile], { detached: ${ownSession}, stdio: "ignore" });`,
      "  child.unref();",
      "  const until = Date.now() + 10_000;",
      "  while (!existsSync(pidFile) && Date.now() < until) await Bun.sleep(20);",
      ...(procRoot === undefined
        ? []
        : [
            `  symlinkSync("/proc/" + child.pid, ${JSON.stringify(procRoot)} + "/" + child.pid);`,
          ]),
      "} else {",
      '  rmSync("unfinished.txt", { force: true });',
      "}",
    ].join("\n"),
  );
  return script;
}

const UNREADABLE_PID = 2_147_483_647;

function writeProcStat(
  dir: string,
  entry: string,
  ticks: number,
  parent = 1,
  group = 0,
): void {
  mkdirSync(dir, { recursive: true });
  const fields = [
    "S",
    String(parent),
    String(group),
    ...Array<string>(16).fill("0"),
    String(ticks),
  ];
  writeFileSync(
    join(dir, "stat"),
    `${entry} (confined-helper) ${fields.join(" ")}\n`,
  );
}

/** A fake process list with one owned process whose environment is denied. */
function unreadableProc(name: string, start: number, parent = 1): string {
  const root = join(tmpRoot, `${name}-proc`);
  writeProcStat(join(root, "self"), "self", 1);
  writeFileSync(join(root, "self", "cgroup"), "0::/pass\n");
  const candidate = join(root, String(UNREADABLE_PID));
  writeProcStat(candidate, String(UNREADABLE_PID), start, parent);
  writeFileSync(join(candidate, "cmdline"), "/bin/confined-helper\0arg\0");
  // Mode 000 exercises an actual failed read without depending on a process
  // the host happens to run. A root test runner can bypass the file mode,
  // so use a directory to force a read error in that case.
  const environ = join(candidate, "environ");
  if (process.getuid?.() === 0) mkdirSync(environ);
  else writeFileSync(environ, "", { mode: 0 });
  expect(() => readFileSync(environ)).toThrow(/EACCES|EPERM|EISDIR/);
  return root;
}

/** The readable root of a young service branch. */
const SERVICE_PID = UNREADABLE_PID - 2;
/** The process group the service root leads. */
const SERVICE_GROUP = 77;

/**
 * A service started after the pass below an ancestor shared with the
 * driver, or below an older manager when one is given: a readable root
 * whose environment is `token`, then two unreadable helpers, the last the
 * fixture's candidate.
 */
function serviceBranch(
  root: string,
  token: string | null,
  uid?: number,
  passParent?: number,
  manager?: number,
  candidateCgroup?: string,
): void {
  const service = SERVICE_PID;
  const helper = UNREADABLE_PID - 1;
  const shared = process.pid;
  writeProcStat(join(root, String(shared)), String(shared), 1);
  if (manager !== undefined)
    writeProcStat(join(root, String(manager)), String(manager), 1);
  if (passParent !== undefined) {
    writeProcStat(join(root, String(passParent)), String(passParent), 2);
    writeFileSync(
      join(root, String(passParent), "environ"),
      "JIG_DRIVE_PASS_TOKEN=fixture\0",
    );
    writeFileSync(join(root, String(passParent), "cgroup"), "0::/pass\n");
  }
  writeProcStat(
    join(root, String(service)),
    String(service),
    Number.MAX_SAFE_INTEGER - 2,
    manager ?? passParent ?? (uid === undefined ? shared : 1),
    SERVICE_GROUP,
  );
  const serviceDir = join(root, String(service));
  if (uid !== undefined)
    writeFileSync(
      join(serviceDir, "status"),
      `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`,
    );
  if (token !== null) writeFileSync(join(serviceDir, "environ"), token);
  else if (process.getuid?.() === 0) mkdirSync(join(serviceDir, "environ"));
  else writeFileSync(join(serviceDir, "environ"), "", { mode: 0 });
  writeFileSync(join(root, String(service), "cgroup"), "0::/service\n");
  const candidateDir = join(root, String(UNREADABLE_PID));
  if (uid !== undefined) {
    writeProcStat(
      candidateDir,
      String(UNREADABLE_PID),
      Number.MAX_SAFE_INTEGER,
      service,
    );
  } else {
    writeProcStat(
      join(root, String(helper)),
      String(helper),
      Number.MAX_SAFE_INTEGER - 1,
      service,
    );
    const environ = join(root, String(helper), "environ");
    if (process.getuid?.() === 0) mkdirSync(environ);
    else writeFileSync(environ, "", { mode: 0 });
    writeProcStat(
      candidateDir,
      String(UNREADABLE_PID),
      Number.MAX_SAFE_INTEGER,
      helper,
    );
  }
  if (candidateCgroup !== undefined)
    writeFileSync(join(candidateDir, "cgroup"), `0::${candidateCgroup}\n`);
}

/** Whether the background `sleep` of run `run` is gone. */
async function backgroundGone(name: string, run: number): Promise<boolean> {
  const file = join(tmpRoot, `${name}-pid-${run}`);
  expect(existsSync(file)).toBe(true);
  const pid = Number(readFileSync(file, "utf8").trim());
  expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
  return (
    (await pollUntil(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 200)) === true
  );
}

describe("a successful pass that left a background task running", () => {
  it.skipIf(process.platform !== "linux")(
    "restarts despite an unreadable process that predates the pass",
    async () => {
      const name = "pending-bg-unrelated";
      const procRoot = unreadableProc(name, 2);
      const script = passScript(name, 1, true, true, procRoot);
      const r = await runDrive(
        work,
        ["--no-head-sync", "--max-rounds", "2", "--", process.execPath, script],
        trackedTree(name),
        { env: { DRIVE_PR_PROC_ROOT: procRoot } },
      );
      expectSpawnExit({ ...r, stdout: null }, 6);
      expect(r.stderr).toContain("RESTART_NOTICE_2");
      expect(await backgroundGone(name, 1)).toBe(true);
    },
    120_000,
  );

  it.skipIf(process.platform !== "linux")(
    "ignores an unreadable process rooted in an older unrelated process",
    async () => {
      const name = "pending-bg-unrelated-ancestry";
      const ancestor = UNREADABLE_PID - 2;
      const parent = UNREADABLE_PID - 1;
      const procRoot = unreadableProc(name, Number.MAX_SAFE_INTEGER, parent);
      writeProcStat(
        join(procRoot, String(parent)),
        String(parent),
        Number.MAX_SAFE_INTEGER,
        ancestor,
      );
      writeProcStat(join(procRoot, String(ancestor)), String(ancestor), 1);
      const script = passScript(name, 0, false);
      const r = await runDrive(
        work,
        ["--no-head-sync", "--max-rounds", "2", "--", process.execPath, script],
        trackedTree(name),
        { env: { DRIVE_PR_PROC_ROOT: procRoot } },
      );
      expectSpawnExit({ ...r, stdout: null }, 6);
      expect(r.stderr).not.toContain("possible pass processes");
    },
    120_000,
  );

  // Each scenario: the service root's environment, the pass's process
  // group, the driver's recorded ancestors, the optional path from the root
  // to the pass or to an older manager, the candidate's own cgroup when it
  // has one, and whether the scan clears the unreadable helpers below it.
  const foreignUid = process.getuid?.() === 0 ? 1000 : 0;
  for (const [
    scenario,
    environ,
    pgid,
    adopters,
    clears,
    passCgroup = "/pass",
    uid,
    passParent,
    manager,
    candidateCgroup,
  ] of [
    ["token-free root", "OTHER=value\0", 42, [], true],
    ["root carries the token", "JIG_DRIVE_PASS_TOKEN=fixture\0", 42, [], false],
    ["empty root environment", "", 42, [], false],
    ["zeroed root environment", "\0\0\0", 42, [], false],
    [
      "root environment overwritten",
      "ash-count=0 --disable-dev-shm-usage\0",
      42,
      [],
      false,
    ],
    ["root in the pass's group", "OTHER=value\0", SERVICE_GROUP, [], false],
    ["root a recorded ancestor", "OTHER=value\0", 42, [SERVICE_PID], false],
    ["pass group unknown", "OTHER=value\0", undefined, [], false],
    ["root in the pass's cgroup", "OTHER=value\0", 42, [], false, "/service"],
    [
      "unreadable foreign-UID root ending at init",
      null,
      42,
      [],
      false,
      "/pass",
      foreignUid,
    ],
    [
      "unreadable foreign-UID root below an older manager",
      null,
      42,
      [],
      true,
      "/pass",
      foreignUid,
      undefined,
      SERVICE_PID - 1,
    ],
    [
      "container candidate below a foreign-UID root",
      null,
      42,
      [],
      true,
      "/pass",
      foreignUid,
      undefined,
      undefined,
      "/container",
    ],
    [
      "container candidate below a same-UID root",
      null,
      42,
      [],
      true,
      "/pass",
      process.getuid?.(),
      undefined,
      undefined,
      "/container",
    ],
    [
      "container candidate below a live pass process",
      null,
      42,
      [],
      false,
      "/pass",
      process.getuid?.(),
      SERVICE_PID - 1,
      undefined,
      "/container",
    ],
    [
      "container candidate below a pass-token root",
      "JIG_DRIVE_PASS_TOKEN=fixture\0",
      42,
      [],
      false,
      "/pass",
      undefined,
      undefined,
      undefined,
      "/container",
    ],
    [
      "unreadable root whose candidate shares the pass cgroup",
      null,
      42,
      [],
      false,
      "/pass",
      foreignUid,
      undefined,
      undefined,
      "/pass",
    ],
    [
      "unreadable same-UID root",
      null,
      42,
      [],
      false,
      "/pass",
      process.getuid?.(),
    ],
    [
      "unreadable foreign-UID root in pass cgroup",
      null,
      42,
      [],
      false,
      "/service",
      foreignUid,
    ],
    [
      "unreadable foreign-UID root carrying the token",
      "JIG_DRIVE_PASS_TOKEN=fixture\0",
      42,
      [],
      false,
      "/pass",
      foreignUid,
    ],
    [
      "unreadable foreign-UID root in the pass's group",
      null,
      SERVICE_GROUP,
      [],
      false,
      "/pass",
      foreignUid,
    ],
    [
      "unreadable foreign-UID helper below the pass",
      null,
      42,
      [],
      false,
      "/pass",
      foreignUid,
      SERVICE_PID - 1,
    ],
  ] as readonly (readonly [
    string,
    string | null,
    number | undefined,
    number[],
    boolean,
    string?,
    number?,
    number?,
    number?,
    string?,
  ])[])
    it.skipIf(process.platform !== "linux")(
      `checks a young service branch: ${scenario}`,
      async () => {
        const name = `service-branch-${scenario.replaceAll(/\W+/g, "-")}`;
        const root = unreadableProc(name, Number.MAX_SAFE_INTEGER);
        serviceBranch(root, environ, uid, passParent, manager, candidateCgroup);
        const script = join(tmpRoot, `${name}.ts`);
        const scanner = pathToFileURL(
          join(SCRIPTS, "lib/driver/pass-processes.ts"),
        ).href;
        const pass = {
          token: "fixture",
          pgid,
          start: 2,
          ancestors: [process.pid, ...adopters],
          cgroup: passCgroup,
          cgroupNamespace: readlinkSync("/proc/self/ns/cgroup"),
        };
        writeFileSync(
          script,
          `import { pendingTasks } from ${JSON.stringify(scanner)}; console.log(JSON.stringify(await pendingTasks(${JSON.stringify(pass)})));`,
        );
        const probe = Bun.spawnSync([process.execPath, script], {
          env: { ...process.env, DRIVE_PR_PROC_ROOT: root },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10_000,
        });
        expectSpawnExit(probe, 0);
        const result = JSON.parse(probe.stdout.toString());
        if (clears) expect(result).toEqual({ tasks: [] });
        else expect(result.unknown).toContain(`pid ${UNREADABLE_PID}`);
      },
    );

  it.skipIf(process.platform !== "linux")(
    "re-arms while an unreadable service below a token-free root still runs",
    async () => {
      const name = "retained-service-branch";
      const root = unreadableProc(
        name,
        Number.MAX_SAFE_INTEGER,
        UNREADABLE_PID - 1,
      );
      const script = passScript(name, 0, false);
      const tree = trackedTree(name);
      const { dir, stateDir } = writeFixture(work, tree);
      const args = [
        "--no-head-sync",
        "--max-rounds",
        "2",
        "--",
        process.execPath,
        script,
      ];
      const settings = {
        env: { DRIVE_PR_PROC_ROOT: root, DRIVE_PR_LEDGER: "on" },
      };
      const stopped = await runDriveIn(dir, stateDir, args, tree, settings);
      expectSpawnExit({ ...stopped, stdout: null }, 1);
      expect(stopped.stderr).toContain("NOT releasing this drive's locks");
      expect(stopped.stderr).toContain("confined-helper");
      const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
      expect(lockHeld(locks.pr)).toBe(true);
      expect(lockHeld(locks.worktree)).toBe(true);
      serviceBranch(root, "OTHER=value\0");
      const rearmed = await runDriveIn(
        dir,
        stateDir,
        ["--take-over", ...args],
        tree,
        settings,
      );
      expectSpawnExit({ ...rearmed, stdout: null }, 6);
      expect(rearmed.stderr).toContain("recovered a stale PR #999 lock");
      expect(rearmed.stderr).toContain("recovered a stale worktree lock");
      expect(rearmed.stderr).not.toContain("possible pass processes");
      expect(existsSync(join(root, String(UNREADABLE_PID), "stat"))).toBe(true);
    },
    120_000,
  );

  it.skipIf(process.platform !== "linux")(
    "holds both locks when a possible descendant stays unreadable",
    async () => {
      const name = "pending-bg-persistent";
      const procRoot = unreadableProc(name, Number.MAX_SAFE_INTEGER);
      const script = passScript(name, 0, false);
      const tree = trackedTree(name);
      const { dir, stateDir } = writeFixture(work, tree);
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--no-head-sync", "--max-rounds", "2", "--", process.execPath, script],
        tree,
        { env: { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_LEDGER: "on" } },
      );
      expectSpawnExit({ ...r, stdout: null }, 1);
      expect(r.stderr).toMatch(/confined-helper.*(?:EACCES|EPERM|EISDIR)/);
      expect(r.stderr).toContain("NOT releasing this drive's locks");
      const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
      expect(lockHeld(locks.worktree)).toBe(true);
      expect(lockHeld(locks.pr)).toBe(true);
      const read = await state(stateDir, ["get", "999"], tree);
      expectSpawnExit(read, 0);
      expect(JSON.parse(read.stdout).events.at(-1)).toMatchObject({
        kind: "stop",
        probe: {
          state: "LIVENESS_READ_FAILED",
          failure: "read",
          reason: expect.stringContaining("confined-helper"),
        },
      });
      const posted = Bun.spawnSync(
        ["jq", "--slurp", "map(.body)", join(dir, "posted.jsonl")],
        { stdout: "pipe", stderr: "pipe" },
      );
      expectSpawnExit(posted, 0);
      const bodies: string[] = JSON.parse(posted.stdout.toString());
      const ledger = bodies
        .map(parseLedger)
        .findLast((entry) => entry?.kind === "ledger");
      if (ledger === undefined) throw new Error(r.stderr);
      expect(ledger.ledger.driver).toMatchObject({
        state: "stopped",
        exit: 1,
        probe: {
          state: "LIVENESS_READ_FAILED",
          failure: "read",
          reason: expect.stringContaining("confined-helper"),
        },
      });
      const args = [
        "--no-head-sync",
        "--max-rounds",
        "2",
        "--",
        process.execPath,
        script,
      ];
      const settings = {
        env: { DRIVE_PR_PROC_ROOT: procRoot, DRIVE_PR_LEDGER: "on" },
      };
      const refused = await runDriveIn(dir, stateDir, args, tree, settings);
      expectSpawnExit({ ...refused, stdout: null }, 11);
      expect(refused.stderr).toMatch(
        /retains an unwitnessed pass.*confined-helper/,
      );
      expect(lockHeld(locks.worktree)).toBe(true);
      expect(lockHeld(locks.pr)).toBe(true);

      rmSync(join(procRoot, String(UNREADABLE_PID)), { recursive: true });
      const rearmed = await runDriveIn(
        dir,
        stateDir,
        ["--take-over", ...args],
        tree,
        settings,
      );
      expectSpawnExit({ ...rearmed, stdout: null }, 6);
      expect(rearmed.stderr).toContain("recovered a stale worktree lock");
      expect(rearmed.stderr).toContain("recovered a stale PR #999 lock");
      expect(lockHeld(locks.worktree)).toBe(false);
      expect(lockHeld(locks.pr)).toBe(false);
    },
    120_000,
  );

  it.skipIf(process.platform !== "linux")(
    "finds the tasks when an unreadable candidate disappears",
    async () => {
      const name = "pending-bg-transient";
      const procRoot = unreadableProc(name, 2);
      const taskPid = UNREADABLE_PID - 1;
      const task = join(procRoot, String(taskPid));
      writeProcStat(task, String(taskPid), 2);
      writeFileSync(join(task, "cmdline"), "/bin/background-task\0");
      writeFileSync(join(task, "environ"), "JIG_DRIVE_PASS_TOKEN=fixture\0");
      const script = join(tmpRoot, `${name}.ts`);
      const scanner = pathToFileURL(
        join(SCRIPTS, "lib/driver/pass-processes.ts"),
      ).href;
      writeFileSync(
        script,
        [
          `import { pendingTasks } from ${JSON.stringify(scanner)};`,
          'import { rmSync } from "node:fs";',
          // The scan's first synchronous /proc read sees the candidate. The
          // retry must look again after the entry has been removed.
          'const scan = pendingTasks({ token: "fixture", pgid: undefined, start: 2 });',
          `rmSync(${JSON.stringify(join(procRoot, String(UNREADABLE_PID)))}, { recursive: true });`,
          "console.log(JSON.stringify(await scan));",
        ].join("\n"),
      );
      const config = join(tmpRoot, `${name}.toml`);
      writeFileSync(config, "");
      const probe = Bun.spawnSync(
        [process.execPath, "--no-env-file", `--config=${config}`, script],
        {
          env: { ...process.env, DRIVE_PR_PROC_ROOT: procRoot },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10_000,
        },
      );
      expectSpawnExit(probe, 0);
      expect(probe.stdout.toString().trim()).toBe(
        JSON.stringify({
          tasks: [
            { pid: taskPid, command: "background-task", pgrp: 0, start: "2" },
          ],
        }),
      );
    },
  );

  // The session of its own is found by the token in its environment, which
  // only `/proc` shows; elsewhere the pass's process group alone answers.
  for (const ownSession of process.platform === "linux"
    ? [true, false]
    : [false])
    it(`is restarted once rather than stopped over its unshipped fix${ownSession ? " (the task in a session of its own)" : ""}`, async () => {
      const name = `pending-bg-once-${String(ownSession)}`;
      const script = passScript(name, 1, ownSession);
      const r = await runDrive(
        work,
        ["--no-head-sync", "--max-rounds", "2", "--", process.execPath, script],
        trackedTree(name),
      );
      expectSpawnExit({ ...r, stdout: null }, 6);
      expect(r.stderr).toContain("still running in the background");
      expect(r.stderr).toContain("Stopped them.");
      expect(r.stderr).toContain("pass restart 1 of 2");
      expect(r.stderr).toContain("unfinished.txt");
      expect(r.stderr).toContain("RESTART_NOTICE_2");
      expect(r.stderr).not.toContain("WORKTREE_UNCLEAN");
      expect(await backgroundGone(name, 1)).toBe(true);
    }, 120_000);

  it("restarts only within drive.pass_deadline_retries, then stops as before", async () => {
    const name = "pending-bg-budget";
    const script = passScript(name, 2, false);
    const r = await runDrive(
      work,
      ["--no-head-sync", "--max-rounds", "3", "--", process.execPath, script],
      trackedTree(name),
      { env: { JIG__DRIVE__PASS_DEADLINE_RETRIES: "1" } },
    );
    // The second pass leaves a task as well, past the budget: its task is
    // still stopped, and the drive stops over the unshipped fix.
    expectSpawnExit({ ...r, stdout: null }, 12);
    expect(r.stderr).toContain("pass restart 1 of 1");
    expect(r.stderr).toContain("restart budget is spent (1");
    expect(r.stderr.match(/still running in the background/g)?.length).toBe(2);
    expect(r.stderr).toContain("WORKTREE_UNCLEAN");
    expect(r.stderr).toContain("RESTART_NOTICE_2");
    expect(r.stderr).not.toContain("RESTART_NOTICE_3");
    expect(await backgroundGone(name, 1)).toBe(true);
    expect(await backgroundGone(name, 2)).toBe(true);
  }, 120_000);

  it("is restarted even when it left no work in the tree, since the stopped task may have been validation", async () => {
    const name = "pending-bg-no-work";
    const script = passScript(name, 1, false, false);
    const r = await runDrive(
      work,
      ["--no-head-sync", "--max-rounds", "2", "--", process.execPath, script],
      trackedTree(name),
    );
    expectSpawnExit({ ...r, stdout: null }, 6);
    expect(r.stderr).toContain("still running in the background");
    expect(r.stderr).toContain("Stopped them.");
    expect(r.stderr).toContain("pass restart 1 of 2");
    expect(r.stderr).toContain("RESTART_NOTICE_2");
    expect(await backgroundGone(name, 1)).toBe(true);
  }, 120_000);
});
