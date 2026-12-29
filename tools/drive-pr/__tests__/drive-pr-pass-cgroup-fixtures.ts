/** Shared fixtures and fake /proc + cgroup builders for pass-cgroup tests. */
import type { LockRow } from "../../../packages/harness/src/skills/drive-pr/lib/state/lock.ts";
import { lockIdentity } from "../../../plugin/shared/liveness.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import { afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { pendingPassOf } from "../../../packages/harness/src/skills/drive-pr/lib/driver/pending-pass-record.ts";
import { driveDb } from "../../../packages/harness/src/skills/drive-pr/lib/state/db.ts";
import { readLockRow } from "../../../packages/harness/src/skills/drive-pr/lib/state/lock.ts";
import { runDriveIn, spawnDriveIn } from "./drive-loop-harness.ts";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  cgroupOf,
  inOwnUserServiceTree,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-ancestry.ts";
import { SCRIPTS, tmpRoot } from "./drive-pr-harness.ts";

export const linux = process.platform === "linux";
export const work = { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] };
export const UNREADABLE_PID = 2_147_483_647;
export const OUR_UID = process.getuid?.() ?? 1000;
export const FOREIGN_UID = OUR_UID === 0 ? 1000 : 0;

export const hasSystemdRun = linux && Bun.which("systemd-run") !== null;
export const hasUserScope =
  hasSystemdRun &&
  Boolean(
    process.env.XDG_RUNTIME_DIR || process.env.DBUS_SESSION_BUS_ADDRESS,
  ) &&
  spawnSync(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--expand-environment=no",
      "--",
      "/bin/true",
    ],
    { timeout: 3_000, killSignal: "SIGKILL" },
  ).status === 0;
const realSelfCg = linux ? cgroupOf("/proc/self") : undefined;
const outsideUserService =
  realSelfCg !== undefined && !inOwnUserServiceTree(realSelfCg, OUR_UID);
export const liveScope = hasUserScope;
export const liveRealProcScope = hasUserScope && outsideUserService;

export const spawnedPids: number[] = [];
export const extraDirs: string[] = [];

export function usePassCgroupCleanup(): void {
  afterEach(() => {
    for (const pid of spawnedPids.splice(0)) {
      if (!Number.isSafeInteger(pid) || pid <= 1) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
    for (const d of extraDirs.splice(0))
      rmSync(d, { recursive: true, force: true });
  });
}

export function makeScratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  extraDirs.push(dir);
  return dir;
}

export function writeProcStat(
  dir: string,
  entry: string,
  ticks: number,
  parent = 1,
  group = 0,
  comm = "confined-helper",
  state = "S",
): void {
  mkdirSync(dir, { recursive: true });
  const fields = [
    state,
    String(parent),
    String(group),
    ...Array<string>(16).fill("0"),
    String(ticks),
  ];
  writeFileSync(join(dir, "stat"), `${entry} (${comm}) ${fields.join(" ")}\n`);
}

export function makeUnreadableEnviron(dir: string): void {
  const environ = join(dir, "environ");
  if (process.getuid?.() === 0) mkdirSync(environ);
  else writeFileSync(environ, "", { mode: 0 });
}

export function writeStatus(dir: string, uid: number, extra = ""): void {
  writeFileSync(
    join(dir, "status"),
    `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n${extra}`,
  );
}

/** Populate one synthetic /proc/<pid> directory for deterministic liveness tests. */
export function addProcEntry(
  root: string,
  pid: number,
  opts: {
    ticks?: number;
    parent?: number;
    pgrp?: number;
    comm: string;
    uid?: number;
    cgroup: string;
    environ?: string | "unreadable";
    cmdline?: string;
    statusExtra?: string;
  },
): void {
  const dir = join(root, String(pid));
  writeProcStat(
    dir,
    String(pid),
    opts.ticks ?? Number.MAX_SAFE_INTEGER,
    opts.parent ?? 1,
    opts.pgrp ?? pid,
    opts.comm,
  );
  writeStatus(dir, opts.uid ?? OUR_UID, opts.statusExtra ?? "");
  writeFileSync(join(dir, "cgroup"), `0::${opts.cgroup}\n`);
  if (opts.cmdline !== undefined)
    writeFileSync(join(dir, "cmdline"), opts.cmdline);
  if (opts.environ === "unreadable") makeUnreadableEnviron(dir);
  else if (opts.environ !== undefined)
    writeFileSync(join(dir, "environ"), opts.environ);
}

export function addForeignDockerContainer(
  root: string,
  pid = UNREADABLE_PID,
  shimPid = UNREADABLE_PID - 1,
): void {
  addProcEntry(root, shimPid, {
    ticks: Number.MAX_SAFE_INTEGER - 1,
    comm: "containerd-shim",
    uid: FOREIGN_UID,
    cgroup: "/system.slice/containerd.service",
    environ: "unreadable",
  });
  addProcEntry(root, pid, {
    parent: shimPid,
    comm: "docker-worker",
    cgroup: "/system.slice/docker-abcdef0123456789.scope",
    cmdline: "/usr/bin/docker-worker\0",
    statusExtra: `NSpid:\t${pid} 1\n`,
    environ: "unreadable",
  });
}

export function addTailscaleSshHelper(
  root: string,
  opts: {
    daemonPid: number;
    rootHelperPid?: number;
    userHelperPid?: number;
    sessionCgroup?: string;
  },
): void {
  const rootHelperPid = opts.rootHelperPid ?? UNREADABLE_PID - 1;
  const userHelperPid = opts.userHelperPid ?? UNREADABLE_PID;
  const sessionCgroup =
    opts.sessionCgroup ??
    `/user.slice/user-${OUR_UID}.slice/session-c200.scope`;
  addProcEntry(root, opts.daemonPid, {
    ticks: 1,
    comm: "tailscaled",
    uid: FOREIGN_UID,
    cgroup: "/system.slice/tailscaled.service",
    environ: "unreadable",
  });
  addProcEntry(root, rootHelperPid, {
    ticks: Number.MAX_SAFE_INTEGER - 1,
    parent: opts.daemonPid,
    comm: "tailscaled",
    uid: FOREIGN_UID,
    cgroup: "/system.slice/tailscaled.service",
    environ: "unreadable",
  });
  addProcEntry(root, userHelperPid, {
    parent: rootHelperPid,
    comm: "tailscaled",
    cgroup: sessionCgroup,
    cmdline: "/usr/sbin/tailscaled\0be-child\0ssh\0",
    environ: "unreadable",
  });
}

export function addUserServiceUnreadable(
  root: string,
  pid = UNREADABLE_PID - 10,
  parent = 1,
): void {
  addProcEntry(root, pid, {
    parent,
    comm: "user-scoped-helper",
    cgroup: `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/pass-spawned.scope`,
    cmdline: "/usr/bin/user-scoped-helper\0",
    environ: "unreadable",
  });
}

export function initFakeProc(
  name: string,
  selfCgroup = `/user.slice/user-${OUR_UID}.slice/session-c100.scope`,
): string {
  const root = join(tmpRoot, `${name}-proc`);
  writeProcStat(join(root, "self"), "self", 1, 1, 1, "driver");
  writeFileSync(join(root, "self", "cgroup"), `0::${selfCgroup}\n`);
  return root;
}

export function initFakeCgroupTree(
  name: string,
  opts: {
    scopeRel?: string;
    createScope?: boolean;
    createAppSlice?: boolean;
    procs?: string;
    events?: string;
  } = {},
): { cgRoot: string; scopeRel: string; scopeAbs: string } {
  const cgRoot = join(tmpRoot, `${name}-cg`);
  const userSvc = join(
    cgRoot,
    "user.slice",
    `user-${OUR_UID}.slice`,
    `user@${OUR_UID}.service`,
  );
  const appSlice = join(userSvc, "app.slice");
  const scopeRel =
    opts.scopeRel ??
    `/user.slice/user-${OUR_UID}.slice/user@${OUR_UID}.service/app.slice/jig-drive-pass-deadbeef-1-abcdef123456.scope`;
  const scopeAbs = join(cgRoot, scopeRel.slice(1));
  mkdirSync(userSvc, { recursive: true });
  writeFileSync(join(cgRoot, "cgroup.controllers"), "cpu memory pids\n");
  writeFileSync(join(userSvc, "cgroup.procs"), "");
  writeFileSync(join(userSvc, "cgroup.events"), "populated 1\n");
  if (opts.createAppSlice !== false) {
    mkdirSync(appSlice, { recursive: true });
    writeFileSync(join(appSlice, "cgroup.procs"), "");
    writeFileSync(join(appSlice, "cgroup.events"), "populated 0\n");
  }
  if (opts.createScope !== false) {
    mkdirSync(scopeAbs, { recursive: true });
    if (opts.procs !== undefined)
      writeFileSync(join(scopeAbs, "cgroup.procs"), opts.procs);
    if (opts.events !== undefined)
      writeFileSync(join(scopeAbs, "cgroup.events"), opts.events);
  }
  return { cgRoot, scopeRel, scopeAbs };
}

/** Silent Unix sockets on both systemd/private and bus so systemd-run hangs until timeout. */
export async function createHungBus(onConnect?: () => void): Promise<{
  env: Record<string, string>;
  close: () => void;
}> {
  const dir = mkdtempSync("/tmp/jig-hb-");
  extraDirs.push(dir);
  const sdDir = join(dir, "systemd");
  mkdirSync(sdDir, { recursive: true });
  const privSock = join(sdDir, "private");
  const busSock = join(dir, "bus");
  const srv1 = net.createServer(() => onConnect?.());
  const srv2 = net.createServer(() => onConnect?.());
  await new Promise<void>((res) => srv1.listen(privSock, res));
  await new Promise<void>((res) => srv2.listen(busSock, res));
  return {
    env: {
      XDG_RUNTIME_DIR: dir,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${busSock}`,
    },
    close: () => {
      srv1.close();
      srv2.close();
    },
  };
}

export function scanProc(
  procRoot: string,
  pass: Record<string, unknown>,
  extraEnv: Record<string, string> = {},
): { tasks?: Array<{ pid: number; command: string }>; unknown?: string } {
  const scanner = pathToFileURL(
    join(SCRIPTS, "lib/driver/pass-processes.ts"),
  ).href;
  const script = join(
    tmpRoot,
    `scan-${Date.now()}-${Math.random().toString(36).slice(2)}.ts`,
  );
  writeFileSync(
    script,
    [
      `import { pendingTasks } from ${JSON.stringify(scanner)};`,
      `console.log(JSON.stringify(await pendingTasks(${JSON.stringify(pass)})));`,
    ].join("\n"),
  );
  const config = join(tmpRoot, "scan-empty.toml");
  if (!existsSync(config)) writeFileSync(config, "");
  const probe = Bun.spawnSync(
    [process.execPath, "--no-env-file", `--config=${config}`, script],
    {
      env: { ...process.env, DRIVE_PR_PROC_ROOT: procRoot, ...extraEnv },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  expectSpawnExit(probe, 0);
  return JSON.parse(probe.stdout.toString().trim());
}

export function detachedUnmarkedPassScript(name: string): {
  script: string;
  pidFile: string;
  ranFile: string;
} {
  const script = join(tmpRoot, `${name}-999.ts`);
  const pidFile = join(tmpRoot, `${name}-helper.pid`);
  const ranFile = join(tmpRoot, `${name}-ran.count`);
  writeFileSync(
    script,
    [
      'import { spawn } from "node:child_process";',
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      `const pidFile = ${JSON.stringify(pidFile)};`,
      `const ranFile = ${JSON.stringify(ranFile)};`,
      'const count = existsSync(ranFile) ? Number(readFileSync(ranFile, "utf8")) + 1 : 1;',
      "writeFileSync(ranFile, String(count));",
      "if (count === 1) {",
      "  const env = { ...process.env };",
      "  delete env.JIG_DRIVE_PASS_TOKEN;",
      `  const child = spawn("sh", ["-c", 'echo $$ > "$0"; exec sleep 60', pidFile], { detached: true, env, stdio: "ignore" });`,
      "  child.unref();",
      "  const until = Date.now() + 10_000;",
      "  while (!existsSync(pidFile) && Date.now() < until) await Bun.sleep(20);",
      "}",
    ].join("\n"),
  );
  return { script, pidFile, ranFile };
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
): T {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function withEnvAsync<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export const hasBwrap = linux && Bun.which("bwrap") !== null;

/** Copy all regular files of `src` to `dst` (snapshot/restore dead-driver state). */
export function copyStateFiles(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(dst))
    rmSync(join(dst, name), { recursive: true, force: true });
  for (const name of readdirSync(src)) {
    const p = join(src, name);
    try {
      copyFileSync(p, join(dst, name));
    } catch {
      // Skip subdirectories/sockets if any
    }
  }
}

/** Write a test-only preload script that pauses or fills a small mount at exact pass lifecycle steps. */
export function writeDriverHook(dir: string): string {
  const hook = join(dir, "driver-step-hook.ts");
  writeFileSync(
    hook,
    [
      'import { ChildProcess } from "node:child_process";',
      'import { closeSync, existsSync, openSync, writeFileSync, writeSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { Database } from "bun:sqlite";',
      'if (process.argv.some((a) => a.endsWith("/drive.ts"))) {',
      '  const pauseAt = process.env.JIG_HOOK_PAUSE ?? "";',
      '  const fillSeq = Number(process.env.JIG_HOOK_FILL_SEQ ?? "0");',
      '  const fillMount = process.env.JIG_HOOK_FILL_MOUNT ?? "";',
      '  const passMatch = process.env.JIG_HOOK_PASS_MATCH ?? "";',
      '  const readyFile = process.env.JIG_HOOK_READY ?? "";',
      '  const waitFiles = (process.env.JIG_HOOK_WAIT_FILES ?? "").split(",").filter(Boolean);',
      "  const sab = new Int32Array(new SharedArrayBuffer(4));",
      "  const sleepSync = (ms: number) => Atomics.wait(sab, 0, 0, ms);",
      "  const holdForever = () => { if (readyFile) writeFileSync(readyFile, String(process.pid)); while (true) sleepSync(200); };",
      "  let filled = false;",
      "  const fillDisk = () => {",
      "    if (filled || !fillMount) return;",
      "    filled = true;",
      '    const fd = openSync(join(fillMount, "filler"), "w");',
      "    const chunk = Buffer.alloc(4096, 0x58);",
      "    const tiny = Buffer.alloc(1, 0x58);",
      "    try { while (true) writeSync(fd, chunk); } catch {",
      "      try { while (true) writeSync(fd, tiny); } catch {}",
      "    } finally { try { closeSync(fd); } catch {} }",
      '    if (readyFile) writeFileSync(readyFile, "filled");',
      "  };",
      "  const origSpawn = ChildProcess.prototype.spawn;",
      "  ChildProcess.prototype.spawn = function (opts: unknown) {",
      "    const args = (opts as { args?: string[] } | undefined)?.args ?? [];",
      "    const isPass = Boolean(passMatch) && args.some((a) => String(a).includes(passMatch));",
      '    if (isPass && pauseAt === "step1") holdForever();',
      "    const res = origSpawn.call(this, opts as never);",
      '    if (isPass && pauseAt === "step2") {',
      "      const end = Date.now() + 15_000;",
      "      while (Date.now() < end && !waitFiles.every((f) => existsSync(f))) sleepSync(20);",
      "      holdForever();",
      "    }",
      "    return res;",
      "  };",
      "  const origRun = Database.prototype.run;",
      "  Database.prototype.run = function (sql: string, ...rest: unknown[]) {",
      '    if (typeof sql === "string") {',
      '      if (pauseAt === "step5-forget" && sql.includes("json_remove(detail")) holdForever();',
      '      if (sql.includes("UPDATE locks SET detail = ?")) {',
      "        const params = Array.isArray(rest[0]) ? rest[0] : rest;",
      "        let pp: { seq?: number; active?: boolean; ownedCgroup?: { entered?: boolean } } | undefined;",
      '        try { pp = JSON.parse(String(params[0] ?? "{}")).pendingPass; } catch {}',
      '        if (pauseAt === "step4" && pp?.ownedCgroup?.entered) holdForever();',
      '        if (pauseAt === "step5-retain" && pp && !pp.active) holdForever();',
      '        if ((fillSeq > 0 && pp?.seq === fillSeq) || (process.env.JIG_HOOK_FILL_SEQ === "retain" && pp && !pp.active)) fillDisk();',
      "      }",
      "    }",
      "    return origRun.call(this, sql, ...rest);",
      "  };",
      "}",
    ].join("\n"),
  );
  return hook;
}

/** Write a PATH wrapper for `mv` that pauses right before the witness file lands (Step 3). */
export function writeStep3MvWrapper(
  dir: string,
  opts: {
    readyFile: string;
    goFile: string;
    helperPidFile?: string;
  },
): string {
  const realMv = Bun.which("mv") ?? "/usr/bin/mv";
  const binDir = join(dir, "step3-bin");
  mkdirSync(binDir, { recursive: true });
  const mvPath = join(binDir, "mv");
  const helperBlock = opts.helperPidFile
    ? [
        `  setsid env -u JIG_DRIVE_PASS_TOKEN sleep 60 </dev/null >/dev/null 2>&1 &`,
        `  echo $! > ${JSON.stringify(opts.helperPidFile)}`,
        `  exit 125`,
      ]
    : [`  exec ${JSON.stringify(realMv)} "$@"`];
  writeFileSync(
    mvPath,
    [
      "#!/bin/sh",
      'case "$*" in',
      "  */entered)",
      `    echo "$$" > ${JSON.stringify(opts.readyFile)}`,
      "    n=0",
      `    while [ ! -e ${JSON.stringify(opts.goFile)} ] && [ $n -lt 400 ]; do sleep 0.05; n=$((n+1)); done`,
      ...helperBlock,
      "    ;;",
      "esac",
      `exec ${JSON.stringify(realMv)} "$@"`,
    ].join("\n"),
  );
  chmodSync(mvPath, 0o755);
  return binDir;
}

/**
 * Run one real-disk-full write phase inside a private 2 MiB tmpfs mount (bwrap),
 * verifying mount+size first and snapshotting state to hostSd so post-crash
 * recovery runs in the host user namespace (avoiding CLONE_NEWUSER EACCES noise).
 */
export interface BwrapPhaseResult {
  sd: string;
  script: string;
  ranFile: string;
  relFile: string;
  helperPid?: number;
  cgAbs?: string;
}
export async function runBwrapFullDiskPhase(
  phase: "w1" | "w2" | "w3" | "w4",
  dir: string,
  mnt: string,
  tree: string,
  extraBinDir: string,
  cloneHash: string,
): Promise<BwrapPhaseResult> {
  // 1. Verify FIRST that the private mount stands and is small (<= 4 MiB tmpfs).
  const fm = spawnSync("findmnt", ["-n", "-o", "FSTYPE,TARGET", "-T", mnt], {
    encoding: "utf8",
  });
  if (fm.status !== 0 || fm.stdout.trim() !== `tmpfs ${mnt}`)
    throw new Error(`mount check failed: ${fm.stdout} ${fm.stderr}`);
  const df = spawnSync("df", ["-B1", "--output=size", mnt], {
    encoding: "utf8",
  });
  const bytes = Number(df.stdout.trim().split(/\s+/).at(-1));
  if (
    df.status !== 0 ||
    !Number.isFinite(bytes) ||
    bytes <= 0 ||
    bytes > 4 * 1024 * 1024
  )
    throw new Error(`size check failed: ${df.stdout}`);

  const waitFor = async (p: string, ms = 15_000) => {
    const e = Date.now() + ms;
    while (!existsSync(p) && Date.now() < e) await Bun.sleep(25);
    if (!existsSync(p)) throw new Error(`timeout waiting for ${p}`);
  };
  const waitDead = async (pid: number) => {
    const e = Date.now() + 10_000;
    while (pidAlive(pid) && Date.now() < e) await Bun.sleep(25);
  };
  const sd = join(mnt, phase, cloneHash);
  mkdirSync(sd, { recursive: true });
  const hostSd = join(dir, "host-sd", phase, cloneHash);
  const hook = writeDriverHook(dir);
  const baseEnv = { DRIVE_PR_ATTACH: "off" };
  const ranFile = join(dir, `${phase}.ran`);
  const pidFile = join(dir, `${phase}.pid`);
  const helperFile = join(dir, `${phase}.helper`);
  const relFile = join(dir, `${phase}.rel`);
  const script = join(dir, `${phase}-999.ts`);
  const withHelper = phase !== "w1";
  const lines = [
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    ...(withHelper ? ['import { spawn } from "node:child_process";'] : []),
    `const ran = ${JSON.stringify(ranFile)};`,
    'const n = existsSync(ran) ? Number(readFileSync(ran, "utf8").trim()) : 0;',
    "writeFileSync(ran, String(n + 1));",
    ...(withHelper
      ? [
          "if (n === 0) {",
          "  const e = { ...process.env }; delete e.JIG_DRIVE_PASS_TOKEN;",
          '  const c = spawn("sleep", ["60"], { detached: true, stdio: "ignore", env: e });',
          `  writeFileSync(${JSON.stringify(helperFile)}, String(c.pid));`,
          "  c.unref();",
          "}",
        ]
      : []),
    `if (n === 0) { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); const e = Date.now() + 20_000; while (!existsSync(${JSON.stringify(relFile)}) && Date.now() < e) await Bun.sleep(25); }`,
  ];
  writeFileSync(script, lines.join("\n"));
  const ready = join(dir, `${phase}.filled`);
  const args = [
    "--no-head-sync",
    "--max-rounds",
    phase === "w4" ? "1" : "2",
    "--",
    process.execPath,
    script,
  ];

  if (phase === "w1") {
    const r = await runDriveIn(dir, sd, args, tree, {
      preload: hook,
      extraBinDir,
      env: {
        ...baseEnv,
        JIG_HOOK_FILL_SEQ: "1",
        JIG_HOOK_FILL_MOUNT: mnt,
        JIG_HOOK_READY: ready,
      },
    });
    if (!existsSync(ready))
      throw new Error(
        `w1 filler never fired (exit ${r.exitCode}): ${r.stderr}`,
      );
    expectSpawnExit({ ...r, stdout: null }, 1);
    if (existsSync(ranFile)) throw new Error("w1 pass ran despite full disk");
    if (
      !r.stderr.includes(
        "drive.ts: cannot record the pass on disk; refusing to start.",
      )
    )
      throw new Error(`w1 missing refusal message: ${r.stderr}`);
    const tmps = readdirSync(sd).filter((x) => x.endsWith(".tmp"));
    if (tmps.length !== 0)
      throw new Error(`w1 left tmp files: ${tmps.join(",")}`);
    rmSync(join(mnt, "filler"), { force: true });
    copyStateFiles(dirname(sd), dirname(hostSd));
    copyStateFiles(sd, hostSd);
    return { sd: hostSd, script, ranFile, relFile };
  }

  if (phase === "w2" || phase === "w3") {
    const seq = phase === "w2" ? "2" : "3";
    const d1 = spawnDriveIn(dir, sd, args, tree, {
      preload: hook,
      extraBinDir,
      env: {
        ...baseEnv,
        JIG_HOOK_FILL_SEQ: seq,
        JIG_HOOK_FILL_MOUNT: mnt,
        JIG_HOOK_READY: ready,
      },
    });
    await waitFor(ready);
    await waitFor(pidFile);
    await waitFor(helperFile);
    await Bun.sleep(150);
    d1.kill("SIGKILL");
    await d1.exited;
    const tmps = readdirSync(sd).filter((x) => x.endsWith(".tmp"));
    if (tmps.length !== 0)
      throw new Error(`${phase} left tmp files: ${tmps.join(",")}`);
    const row = readLockRow(driveDb(sd), "pr-drive-999");
    const pp = row ? pendingPassOf(row) : null;
    if (!pp || pp === "unreadable" || !pp.ownedCgroup?.path)
      throw new Error(`${phase} prior durable record lost`);
    const cgAbs = join("/sys/fs/cgroup", pp.ownedCgroup.path.slice(1));
    rmSync(join(mnt, "filler"), { force: true });
    writeFileSync(relFile, "go");
    const passPid = Number(readFileSync(pidFile, "utf8").trim());
    const helperPid = Number(readFileSync(helperFile, "utf8").trim());
    await waitDead(passPid);
    if (!pidAlive(helperPid)) throw new Error(`${phase} helper died early`);
    copyStateFiles(dirname(sd), dirname(hostSd));
    copyStateFiles(sd, hostSd);
    return { sd: hostSd, script, ranFile, relFile, helperPid, cgAbs };
  }

  // Write 4 (retainHeldPass post-pass): full disk keeps driver alive holding locks until space returns
  writeFileSync(relFile, "go");
  const d1 = spawnDriveIn(dir, sd, args, tree, {
    preload: hook,
    extraBinDir,
    env: {
      ...baseEnv,
      JIG_HOOK_FILL_SEQ: "retain",
      JIG_HOOK_FILL_MOUNT: mnt,
      JIG_HOOK_READY: ready,
    },
  });
  await waitFor(ready);
  await waitFor(helperFile);
  const helperPid = Number(readFileSync(helperFile, "utf8").trim());
  const chunks: string[] = [];
  const rd = d1.stderr.getReader();
  const dec = new TextDecoder();
  let saw = false;
  type ChunkRead = { done: boolean; value?: Uint8Array | undefined };
  let pendingRead: Promise<ChunkRead> | null = rd.read();
  const dl = Date.now() + 15_000;
  while (!saw && pendingRead !== null && Date.now() < dl) {
    const res: ChunkRead | null = await Promise.race([
      pendingRead,
      Bun.sleep(100).then(() => null),
    ]);
    if (res === null) continue;
    pendingRead = res.done ? null : rd.read();
    if (!res.done) {
      chunks.push(dec.decode(res.value));
      if (chunks.join("").includes("Staying alive and keeping the locks"))
        saw = true;
    }
  }
  if (!saw) throw new Error(`w4 did not stay alive: ${chunks.join("")}`);
  rmSync(join(mnt, "filler"), { force: true });
  while (pendingRead !== null) {
    const r = await pendingRead;
    if (r.done) break;
    chunks.push(dec.decode(r.value));
    pendingRead = rd.read();
  }
  expectSpawnExit(
    { exitCode: await d1.exited, stdout: null, stderr: chunks.join("") },
    1,
  );
  const row = readLockRow(driveDb(sd), "pr-drive-999");
  const pp = row ? pendingPassOf(row) : null;
  const cgAbs =
    pp && pp !== "unreadable" && pp.ownedCgroup?.path
      ? join("/sys/fs/cgroup", pp.ownedCgroup.path.slice(1))
      : "";
  copyStateFiles(dirname(sd), dirname(hostSd));
  copyStateFiles(sd, hostSd);
  return { sd: hostSd, script, ranFile, relFile, helperPid, cgAbs };
}

export const isoAgo = (ms: number) => isoFromMs(currentMs() - ms);

export function plantLockRow(
  stateDir: string,
  name: string,
  token: string,
  fields: Partial<LockRow> = {},
): LockRow {
  const me = lockIdentity();
  const row: LockRow = {
    name,
    label: "drive.ts",
    token,
    pid: 999_999,
    host_id: me.hostId,
    host: me.host,
    boot_id: me.bootId,
    start: "1",
    platform: process.platform,
    detail: JSON.stringify({
      pr: "999",
      worktree: "/tmp/wt",
      log: "/tmp/l",
      started: isoAgo(180 * 60_000),
      account: { account: null, vendor: null, provenance: "t", reason: "t" },
    }),
    acquired_at: isoAgo(180 * 60_000),
    renewed_at: isoAgo(10 * 60_000),
    ...fields,
  };
  const drive = driveDb(stateDir);
  drive.db.run(
    `INSERT OR REPLACE INTO locks (clone, name, token, label, pid, host_id, host, boot_id, start, platform, detail, acquired_at, renewed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      drive.clone,
      row.name,
      row.token,
      row.label,
      row.pid,
      row.host_id,
      row.host,
      row.boot_id,
      row.start,
      row.platform,
      row.detail,
      row.acquired_at,
      row.renewed_at,
    ],
  );
  return row;
}
