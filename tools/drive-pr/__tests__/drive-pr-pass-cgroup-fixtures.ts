/** Shared fixtures and fake /proc + cgroup builders for pass-cgroup tests. */
import { afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
