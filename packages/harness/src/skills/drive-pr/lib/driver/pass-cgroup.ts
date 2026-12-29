/** Dedicated Linux systemd user scope (C2) isolation for a drive pass. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as errs from "../../../../../../../plugin/shared/errors.ts";
import * as anc from "./pass-ancestry.ts";

export interface OwnedCgroup {
  mode: "scope";
  entered: boolean;
  path?: string;
  fault?: string;
}
export type OwnedCgroupScan =
  | { kind: "none" }
  | { kind: "unknown"; reason: string }
  | { kind: "ok"; pids: Set<number>; absDir: string; path: string };
type Stat = NonNullable<ReturnType<typeof anc.statOf>>;
type SyncTarget = { ownedCgroup?: OwnedCgroup };
type Cap = { n: number };
const PREFIX = "jig-drive-pass-";
const FLAGS = "--user --scope --quiet --collect --expand-environment=no".split(
  " ",
);
const GATE =
  '_e="$1"; _w="$2"; shift 2; _c=$(cat /proc/self/cgroup 2>/dev/null) || exit 125; [ "$_c" = "0::$_e" ] || exit 125; _u=$(umask); umask 077; printf "%s\\n%s\\n" "$$" "$_c" > "$_w.tmp" && mv -f "$_w.tmp" "$_w" || exit 125; umask "$_u"; unset _e _w _c _u; exec "$@"';
const SH = ["--", "/bin/sh", "-c", GATE, "_"];
const OPEN =
  fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const isCg2 = (d: string) =>
  fs.existsSync(join(d, "cgroup.procs")) ||
  fs.existsSync(join(d, "cgroup.controllers"));
const unk = (reason: string): OwnedCgroupScan => ({ kind: "unknown", reason });

export const inCgroupSubtree = (cg: string, base: string) =>
  base === "/" ? cg.startsWith("/") : cg === base || cg.startsWith(`${base}/`);

function passGroupName(token: string): string {
  const raw = anc.procFile("/proc/sys/kernel/random", "boot_id") ?? "";
  const b = raw.replaceAll(/[^a-f0-9]/gi, "").toLowerCase();
  const c = token.replaceAll(/[^a-z0-9]/gi, "").toLowerCase();
  const t = c.length >= 12 ? c.slice(0, 12) : randomBytes(6).toString("hex");
  const h = /^[0-9a-f]{8}/.test(b) ? b.slice(0, 8) : "00000000";
  return `${PREFIX}${h}-${process.pid}-${t}`;
}

function parseWitness(raw: string, want: string, wantPid?: number) {
  const m = /^(\d+)\n0::(\/[^\n]+)\n$/.exec(raw);
  const pid = m ? Number(m[1]) : Number.NaN;
  const seen = m?.[2] ?? "";
  if (!Number.isSafeInteger(pid) || pid <= 1) return "pass cgroup witness torn";
  if (wantPid !== undefined && pid !== wantPid)
    return `pass cgroup witness pid ${pid}`;
  return anc.validCgroup(seen) && seen === want
    ? null
    : `pass cgroup witness path ${seen}`;
}

/** Validate witness: regular, owned by us, non-writable by others, exact PID and path. */
export function verifyWitnessFile(
  file: string,
  want: string,
  wantPid?: number,
  uid = process.getuid?.(),
) {
  let fd = -1;
  try {
    fd = fs.openSync(file, OPEN);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o022) !== 0)
      return "pass cgroup witness bad type/mode";
    if (uid !== undefined && st.uid !== uid)
      return `pass cgroup witness uid ${st.uid}`;
    const buf = Buffer.alloc(4097);
    const n = fs.readSync(fd, buf, 0, 4097, 0);
    if (n <= 0 || n > 4096) return "pass cgroup witness empty or oversized";
    return parseWitness(buf.toString("utf8", 0, n), want, wantPid);
  } catch (e) {
    return `pass cgroup witness unreadable (${errs.errnoCode(e) ?? String(e)})`;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}

function probeScope(env: NodeJS.ProcessEnv, PATH: string, timeout: number) {
  const uid = process.getuid?.();
  const selfCg = anc.cgroupOf(
    `${process.env.DRIVE_PR_PROC_ROOT ?? "/proc"}/self`,
  );
  if (!selfCg || anc.inOwnUserServiceTree(selfCg, uid)) return null;
  const bus = env.XDG_RUNTIME_DIR || env.DBUS_SESSION_BUS_ADDRESS;
  const sdRun = bus ? Bun.which("systemd-run", { PATH }) : null;
  if (!sdRun) return null;
  const pu = `${PREFIX}probe-${process.pid}-${randomBytes(4).toString("hex")}`;
  const cat = Bun.which("cat", { PATH }) ?? "/bin/cat";
  const args = [...FLAGS, `--unit=${pu}`, "--", cat, "/proc/self/cgroup"];
  const res = spawnSync(sdRun, args, {
    env,
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
  });
  const out = res.status === 0 ? (res.stdout ?? "") : "";
  const cg = /^0::(\/[^\n]+)\n?$/.exec(out)?.[1] ?? "";
  const valid = (s: string) =>
    anc.validCgroup(s) && anc.inOwnUserServiceTree(s, uid);
  const parent =
    cg && valid(cg) && cg.endsWith(`/${pu}.scope`) ? dirname(cg) : "";
  return parent && valid(parent) ? { sdRun, parent } : null;
}

/** Open a C2 user scope with a private 0700 witness dir when outside `user@<uid>.service`. */
export function preparePassCgroup(
  token: string,
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
  timeout = 2_500,
) {
  const [prog] = argv;
  const PATH = env.PATH ?? "";
  const whichOpt = cwd ? { PATH, cwd } : { PATH };
  if (process.platform !== "linux" || process.env.DRIVE_PR_CGROUP_ROOT)
    return null;
  if (!token || !prog || !Bun.which(prog, whichOpt)) return null;
  const p = probeScope(env, PATH, timeout);
  if (!p) return null;
  const name = passGroupName(token);
  const path = `${p.parent}/${name}.scope`;
  const wDir = fs.mkdtempSync(join(tmpdir(), "jig-pass-cg-"));
  fs.chmodSync(wDir, 0o700);
  const witness = join(wDir, "entered");
  const head = [p.sdRun, ...FLAGS, `--unit=${name}`, ...SH, path, witness];
  return {
    expectedPath: path,
    witnessPath: witness,
    wrapArgv: (a: string[]) => [...head, ...a],
    sync(target: SyncTarget, pid: number | undefined, final: boolean) {
      if (target.ownedCgroup?.entered) return;
      const f = pid ? verifyWitnessFile(witness, path, pid) : "not started";
      if (f === null)
        target.ownedCgroup = { mode: "scope", entered: true, path };
      else if (final)
        target.ownedCgroup = { mode: "scope", entered: false, path, fault: f };
    },
    cleanup: () => fs.rmSync(wDir, { recursive: true, force: true }),
  };
}

function locateScope(cgPath: string): string {
  if (!anc.validCgroup(cgPath) || cgPath === "/") return "pass cgroup invalid";
  let cur = "";
  try {
    cur = fs.realpathSync(process.env.DRIVE_PR_CGROUP_ROOT ?? "/sys/fs/cgroup");
    for (const part of cgPath.slice(1).split("/")) {
      const next = join(cur, part);
      const st = fs.lstatSync(next);
      if (st.isSymbolicLink() || !st.isDirectory())
        return `pass cgroup ${part} not a dir`;
      cur = next;
    }
    return cur;
  } catch (e) {
    if (cur && errs.errnoCode(e) === "ENOENT")
      return isCg2(cur) ? "" : `pass cgroup ${cgPath} missing`;
    return `pass cgroup stat failed (${errs.errnoCode(e) ?? String(e)})`;
  }
}

function addProcs(dir: string, pids: Set<number>): string | null {
  const text = fs.readFileSync(join(dir, "cgroup.procs"), "utf8");
  for (const s of text.split(/\s+/)) {
    if (!s) continue;
    if (!/^\d+$/.test(s)) return `pass cgroup.procs malformed (${s})`;
    const pid = Number(s);
    if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
  }
  return null;
}

function collectPids(dir: string, pids: Set<number>, left: Cap): string | null {
  if (--left.n < 0) return "pass cgroup nesting limit";
  try {
    const err = addProcs(dir, pids);
    if (err) return err;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) return `pass cgroup symlink ${e.name}`;
      if (!e.isDirectory()) continue;
      const sub = collectPids(join(dir, e.name), pids, left);
      if (sub) return sub;
    }
    return null;
  } catch (e) {
    return `pass cgroup unreadable (${errs.errnoCode(e) ?? String(e)})`;
  }
}

/** Inspect a pass's dedicated C2 scope; any entry, path, or read doubt yields `unknown`. */
export function inspectOwnedCgroup(
  owned?: OwnedCgroup,
  ns?: string,
  curNs?: string,
): OwnedCgroupScan {
  if (!owned) return { kind: "none" };
  if (owned.fault !== undefined) return unk(owned.fault);
  const p = owned.path;
  if (!owned.entered || !p) return unk("pass cgroup entry unconfirmed");
  if (!ns || ns !== curNs) return unk("pass cgroup namespace mismatch");
  const loc = locateScope(p);
  const done = (pids = new Set<number>(), absDir = ""): OwnedCgroupScan => ({
    kind: "ok",
    pids,
    absDir,
    path: p,
  });
  if (loc === "") return done();
  if (!loc.startsWith("/")) return unk(loc);
  const goneOr = (why: string) => (locateScope(p) === "" ? done() : unk(why));
  const ev = anc.procFile(loc, "cgroup.events") ?? "";
  const pop = /^populated (\d+)$/m.exec(ev)?.[1];
  if (pop === undefined) return goneOr("pass cgroup.events unreadable");
  const pids = new Set<number>();
  const err = collectPids(loc, pids, { n: 256 });
  if (err) return goneOr(err);
  return Number(pop) !== 0 && pids.size === 0
    ? unk(`pass cgroup ${p} populated without pids`)
    : done(pids, loc);
}

/** Condition 2: clear unreadable foreign process ONLY outside ownedCgroup and user@<uid>.service. */
export function clearedByOwnedCgroup(
  dir: string,
  stat: Stat,
  scan: OwnedCgroupScan,
): boolean {
  if (scan.kind !== "ok") return false;
  const cg = anc.cgroupOf(dir);
  if (!cg || inCgroupSubtree(cg, scan.path)) return false;
  if (anc.inOwnUserServiceTree(cg, process.getuid?.())) return false;
  const cur = anc.statOf(anc.procFile(dir, "stat") ?? "");
  return anc.sameLink(stat, cur) && anc.cgroupOf(dir) === cg;
}

/** Write `cgroup.kill` ONLY when callers confirmed every live member is marked pass work. */
export function killOwnedCgroup(
  pass: SyncTarget & { cgroupNamespace?: string },
  curNs?: string,
): void {
  const s = inspectOwnedCgroup(pass.ownedCgroup, pass.cgroupNamespace, curNs);
  if (s.kind !== "ok" || !s.absDir) return;
  try {
    fs.writeFileSync(join(s.absDir, "cgroup.kill"), "1");
  } catch (e) {
    errs.swallow(e, `cgroup.kill ${s.absDir}`);
  }
}
