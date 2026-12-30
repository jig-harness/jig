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
import { join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  DORMANT_ARM,
  SCRIPTS,
  tmpRoot,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  lockDirs,
  lockHeld,
  pollUntil,
  refuseWrites,
  state,
  runDrive,
  runDriveIn,
  spawnDriveIn,
  worktreeLockNameFor,
} from "./drive-loop-harness.ts";
import { parseLedger } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { lockRow, runningPassRecorded } from "./state-rows.ts";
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
      'import { closeSync, existsSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";',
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
      '  const pidFile = base + "-pid-" + count; const logFile = pidFile + ".log"; const logFd = openSync(logFile, "w");',
      `  const child = spawn("sh", ["-c", 'tmp="$0.tmp"; echo $$ > "$tmp" && mv "$tmp" "$0" || exit 1; exec sleep 60', pidFile], { detached: ${ownSession}, stdio: ["ignore", logFd, logFd] }); closeSync(logFd);`,
      '  child.unref(); const expected = child.pid === undefined ? "" : String(child.pid); const hasPid = () => expected !== "" && existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() === expected;',
      '  let exited = expected === "", exitCode: number | null = null, exitSig: NodeJS.Signals | null = null; child.once("exit", (c, s) => { exited = true; exitCode = c; exitSig = s; }); const until = Date.now() + 10_000; while (!hasPid() && !exited && Date.now() < until) await Bun.sleep(20);',
      '  child.removeAllListeners(); if (!hasPid()) { const got = existsSync(pidFile) ? JSON.stringify(readFileSync(pidFile, "utf8").trim()) : "missing"; const out = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().slice(-400) : ""; const outNote = out ? ", output=" + JSON.stringify(out) : ""; console.error(expected === "" ? "passScript: background child failed to spawn (no pid)" : exited ? "passScript: background child " + expected + " exited early (code=" + exitCode + ", signal=" + exitSig + outNote + "; " + pidFile + "=" + got + ")" : existsSync(pidFile) ? "passScript: " + pidFile + " held wrong PID " + got + " (expected " + expected + ") after 10000ms" + outNote : "passScript: timed out after 10000ms waiting for " + pidFile + " (file never created, expected PID " + expected + ")" + outNote); try { child.kill("SIGKILL"); } catch { /* exited */ } process.exit(1); }',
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
 * fixture's candidate. `nested` gives the candidate the PID-namespace layer
 * a container runtime creates for the processes it starts.
 */
function serviceBranch(
  root: string,
  token: string | null,
  uid?: number,
  passParent?: number,
  manager?: number,
  candidateCgroup?: string,
  nested = false,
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
      `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n${nested ? `NSpid:\t${service} 1\n` : ""}`,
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
  if (nested) {
    const ours = process.getuid?.() ?? 0;
    writeFileSync(
      join(candidateDir, "status"),
      `Uid:\t${ours}\t${ours}\t${ours}\t${ours}\nNSpid:\t${UNREADABLE_PID} 1\n`,
    );
  }
}

/**
 * A candidate in a container cgroup and a nested PID namespace whose chain of
 * unreadable ancestors runs past the ancestry walk's depth bound.
 */
const DEEP_PIDS = 900_000;
function deepBranch(root: string, depth = 70): void {
  let parent = 1;
  for (let i = depth; i >= 1; i -= 1) {
    const dir = join(root, String(DEEP_PIDS + i));
    writeProcStat(dir, String(DEEP_PIDS + i), 10 + i, parent);
    const environ = join(dir, "environ");
    if (process.getuid?.() === 0) mkdirSync(environ);
    else writeFileSync(environ, "", { mode: 0 });
    parent = DEEP_PIDS + i;
  }
  const candidate = join(root, String(UNREADABLE_PID));
  writeProcStat(
    candidate,
    String(UNREADABLE_PID),
    Number.MAX_SAFE_INTEGER,
    parent,
  );
  writeFileSync(join(candidate, "cgroup"), "0::/container\n");
  const real = process.getuid?.() ?? 0;
  writeFileSync(
    join(candidate, "status"),
    `Uid:\t${real}\t${real}\t${real}\t${real}\nNSpid:\t${UNREADABLE_PID} 1\n`,
  );
}

/** What the scan reports over a fixture `/proc`: its tasks, or its reason. */
function scan(root: string, pass: object): Record<string, unknown> {
  const script = join(tmpRoot, `${basename(root)}-scan.ts`);
  const scanner = pathToFileURL(
    join(SCRIPTS, "lib/driver/pass-processes.ts"),
  ).href;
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
  return JSON.parse(probe.stdout.toString());
}

/** Whether the background `sleep` of run `run` is gone. */
async function backgroundGone(name: string, run: number): Promise<boolean> {
  const file = join(tmpRoot, `${name}-pid-${run}`);
  expect(existsSync(file), `background PID file missing: ${file}`).toBe(true);
  const text = readFileSync(file, "utf8").trim();
  expect(
    text,
    `background PID file ${file} held invalid PID ${JSON.stringify(text)}`,
  ).toMatch(/^[1-9][0-9]*$/);
  const pid = Number(text);
  expect(
    Number.isSafeInteger(pid) && pid > 1,
    `background PID file ${file} held out-of-range PID ${JSON.stringify(text)}`,
  ).toBe(true);
  return (
    (await pollUntil(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        throw error;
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
  // has one, the namespace layer a container runtime would have created for
  // it, and whether the scan clears the unreadable helpers below it.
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
    nested = false,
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
      false,
      "/pass",
      foreignUid,
      undefined,
      undefined,
      "/container",
      true,
    ],
    [
      "container candidate below a same-UID root",
      null,
      42,
      [],
      false,
      "/pass",
      process.getuid?.(),
      undefined,
      undefined,
      "/container",
      true,
    ],
    [
      "different cgroup outside a nested namespace",
      null,
      42,
      [],
      false,
      "/pass",
      foreignUid,
      undefined,
      undefined,
      "/container",
    ],
    [
      "nested namespace in the pass's cgroup",
      null,
      42,
      [],
      false,
      "/pass",
      foreignUid,
      undefined,
      undefined,
      "/pass",
      true,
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
      true,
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
      true,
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
    boolean?,
  ])[])
    it.skipIf(process.platform !== "linux")(
      `checks a young service branch: ${scenario}`,
      async () => {
        const name = `service-branch-${scenario.replaceAll(/\W+/g, "-")}`;
        const root = unreadableProc(name, Number.MAX_SAFE_INTEGER);
        serviceBranch(
          root,
          environ,
          uid,
          passParent,
          manager,
          candidateCgroup,
          nested,
        );
        const pass = {
          token: "fixture",
          pgid,
          start: 2,
          ancestors: [process.pid, ...adopters],
          cgroup: passCgroup,
          cgroupNamespace: readlinkSync("/proc/self/ns/cgroup"),
        };
        const result = scan(root, pass);
        if (clears) expect(result).toEqual({ tasks: [] });
        else expect(result.unknown).toContain(`pid ${UNREADABLE_PID}`);
      },
    );

  it.skipIf(process.platform !== "linux")(
    "keeps a candidate unknown when its ancestry walk reaches the depth bound",
    () => {
      const name = "deep-ancestry";
      const root = unreadableProc(name, Number.MAX_SAFE_INTEGER);
      deepBranch(root);
      const result = scan(root, {
        token: "fixture",
        pgid: 42,
        start: 2,
        ancestors: [process.pid],
        cgroup: "/pass",
        cgroupNamespace: readlinkSync("/proc/self/ns/cgroup"),
      });
      expect(result.unknown).toContain(`pid ${UNREADABLE_PID}`);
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

  // A task is shown to be the pass's by the token in its environment, which
  // only `/proc` shows; elsewhere the driver keeps the locks beside it.
  for (const ownSession of [true, false])
    it.skipIf(process.platform !== "linux")(
      `is restarted once rather than stopped over its unshipped fix${ownSession ? " (the task in a session of its own)" : ""}`,
      async () => {
        const name = `pending-bg-once-${String(ownSession)}`;
        const script = passScript(name, 1, ownSession);
        const r = await runDrive(
          work,
          [
            "--no-head-sync",
            "--max-rounds",
            "2",
            "--",
            process.execPath,
            script,
          ],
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
      },
      120_000,
    );

  it.skipIf(process.platform !== "linux")(
    "restarts only within drive.pass_deadline_retries, then stops as before",
    async () => {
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
      expect(r.stderr.match(/still running in the background/g)?.length).toBe(
        2,
      );
      expect(r.stderr).toContain("WORKTREE_UNCLEAN");
      expect(r.stderr).toContain("RESTART_NOTICE_2");
      expect(r.stderr).not.toContain("RESTART_NOTICE_3");
      expect(await backgroundGone(name, 1)).toBe(true);
      expect(await backgroundGone(name, 2)).toBe(true);
    },
    120_000,
  );

  it.skipIf(process.platform !== "linux")(
    "is restarted even when it left no work in the tree, since the stopped task may have been validation",
    async () => {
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
    },
    120_000,
  );
});

it.skipIf(process.platform !== "linux").each([0, 17])(
  "stops a held repair that exits %i with an unreadable process scan and refuses a re-arm",
  async (exit) => {
    const name = `held-repair-unreadable-${exit}`;
    const procRoot = unreadableProc(name, Number.MAX_SAFE_INTEGER);
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(
      {
        threads: [],
        checkRuns: [DORMANT_ARM],
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      },
      tree,
    );
    const writer = join(
      import.meta.dir,
      "drive-pr-push-held-finish-fixtures.ts",
    );
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      `: pass for 999; '${process.execPath}' '${writer}' || exit 70; exit ${exit}`,
    ];
    const settings = {
      env: {
        DRIVE_PR_PROC_ROOT: procRoot,
        DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "2",
      },
    };
    const stopped = await runDriveIn(dir, stateDir, args, tree, settings);
    expectSpawnExit({ ...stopped, stdout: null }, 9);
    expect(stopped.stderr).toMatch(
      /could NOT be witnessed gone.*confined-helper/i,
    );
    expect(stopped.stderr).not.toContain(
      "Running conflict-resolution pass 2/2",
    );

    const rearmed = await runDriveIn(dir, stateDir, args, tree, settings);
    expectSpawnExit({ ...rearmed, stdout: null }, 11);
    expect(rearmed.stderr).toMatch(
      /retains an unwitnessed pass.*confined-helper/,
    );
    const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
    expect(lockHeld(locks.worktree)).toBe(true);
    expect(lockHeld(locks.pr)).toBe(true);
  },
  120_000,
);

it
  .skipIf(process.platform !== "linux")
  .each(["storage recovers", "processes end", "driver is stopped"] as const)(
  "keeps a held repair's driver alive while its pass can be neither recorded nor witnessed gone, until %s",
  async (ending) => {
    const name = `held-repair-unrecorded-${ending.replaceAll(" ", "-")}`;
    const procRoot = unreadableProc(name, Number.MAX_SAFE_INTEGER);
    const tree = trackedTree(name);
    const { dir, stateDir } = writeFixture(
      {
        threads: [],
        checkRuns: [DORMANT_ARM],
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      },
      tree,
    );
    const writer = join(
      import.meta.dir,
      "drive-pr-push-held-finish-fixtures.ts",
    );
    const ready = join(tmpRoot, `${name}-ready`);
    const args = [
      "--no-head-sync",
      "--",
      "sh",
      "-c",
      `: pass for 999; echo > '${ready}-up'; n=0; while [ ! -e '${ready}' ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done; if [ -e '${ready}-ran' ]; then exit 1; fi; : > '${ready}-ran'; '${process.execPath}' '${writer}' || exit 70; exit 17`,
    ];
    const settings = {
      env: {
        DRIVE_PR_PROC_ROOT: procRoot,
        DRIVE_PR_CONFLICT_REPAIR_ROUNDS: "2",
      },
    };
    const locks = lockDirs(dir, stateDir, await worktreeLockNameFor(tree));
    const driver = spawnDriveIn(dir, stateDir, args, tree, settings);
    const running = Promise.all([
      new Response(driver.stderr).text(),
      driver.exited,
    ]).then(([stderr, exitCode]) => ({ stderr, exitCode }));
    let allowWrites: (() => void) | undefined;
    try {
      // Storage refused before the pass starts would start none.
      await pollUntil(() => existsSync(`${ready}-up`) || undefined, 1200);
      await pollUntil(() => runningPassRecorded(stateDir, locks.pr.name), 1200);
      const row = lockRow(stateDir, locks.pr.name);
      if (!row) throw new Error("the drive started no pass");
      expect(row.pid).toBe(driver.pid);
      allowWrites = refuseWrites(stateDir, "locks", { name: locks.pr.name }, [
        "detail",
      ]);
      // A directory where the fallback record is staged makes its write fail
      // while the record itself still reads as absent.
      mkdirSync(
        join(stateDir, `pending-pass-${row.token}.json.${row.pid}.tmp`),
      );
      writeFileSync(ready, "");
      const log = join(stateDir, "drive-pr-999.log");
      const logWait = () =>
        existsSync(log) &&
        /Staying alive|NOT releasing/.test(readFileSync(log, "utf8"));
      expect(await pollUntil(logWait, 1600)).toBe(true);
      expect(readFileSync(log, "utf8")).toContain(
        "Staying alive and keeping the locks",
      );

      if (ending === "processes end") {
        rmSync(join(procRoot, String(UNREADABLE_PID)), { recursive: true });
        const ended = await running;
        expectSpawnExit({ ...ended, stdout: null }, 1);
        expect(ended.stderr).toContain("They are gone now.");
        expect(ended.stderr).toContain("Running conflict-resolution pass");
        expect(ended.stderr).toContain("re-running the round");
        expect(ended.stderr).toContain("not starting the pass: it could not");
        expect(lockHeld(locks.worktree) || lockHeld(locks.pr)).toBe(false);
        expect(ended.stderr).not.toContain("NOT releasing this drive's locks");
        return;
      }
      if (ending === "driver is stopped") {
        driver.kill("SIGTERM");
        const ended = await running;
        expectSpawnExit({ ...ended, stdout: null }, 143);
        expect(ended.stderr).toContain("NOT releasing the locks");
        expect(lockHeld(locks.worktree)).toBe(true);
        expect(lockHeld(locks.pr)).toBe(true);
        return;
      }
      allowWrites();
      expectSpawnExit({ ...(await running), stdout: null }, 9);
      const rearmed = await runDriveIn(dir, stateDir, args, tree, settings);
      expectSpawnExit({ ...rearmed, stdout: null }, 11);
      expect(rearmed.stderr).toMatch(
        /retains an unwitnessed pass.*confined-helper/,
      );
    } finally {
      allowWrites?.();
      if (driver.exitCode === null && driver.signalCode === null) {
        driver.kill("SIGKILL");
        await running;
      }
    }
  },
  120_000,
);
