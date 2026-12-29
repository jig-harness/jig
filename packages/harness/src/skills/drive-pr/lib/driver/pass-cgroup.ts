/** Dedicated Linux systemd user-scope isolation for a drive pass. */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../../../../../../../plugin/shared/drive/proc.ts";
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
  | { kind: "ok"; pids: Set<number>; path: string };
export type PassScope = Awaited<ReturnType<typeof preparePassCgroup>>;
type Stat = NonNullable<ReturnType<typeof anc.statOf>>;
type Target = { ownedCgroup?: OwnedCgroup };
type Env = NodeJS.ProcessEnv;
type Uid = number | undefined;
type Cnt = { n: number };
const PRE = "jig-drive-pass-";
const SCOPE = "--user --scope --quiet --collect --expand-environment=no";
const GATE =
  '_e="$1"; _w="$2"; _c0="$3"; _m0="$4"; shift 4; _c=$("$_c0" /proc/self/cgroup 2>/dev/null) || exit 125; [ "$_c" = "0::$_e" ] || exit 125; _u=$(umask); umask 077; printf "%s\\n%s\\n" "$$" "$_c" > "$_w.tmp" && "$_m0" -f "$_w.tmp" "$_w" || exit 125; umask "$_u"; unset _e _w _c0 _m0 _c _u; exec "$@"';
const { O_RDONLY: RD, O_NOFOLLOW: NF, O_NONBLOCK: NB } = fs.constants;
const isCg2 = (d: string) =>
  fs.existsSync(join(d, "cgroup.procs")) ||
  fs.existsSync(join(d, "cgroup.controllers"));
const unk = (reason: string): OwnedCgroupScan => ({ kind: "unknown", reason });
const hex = (x: string, r: RegExp) => x.replaceAll(r, "").toLowerCase();
const myUid = () => process.getuid?.();
export const inCgroupSubtree = (cg: string, base: string) =>
  base === "/" ? cg.startsWith("/") : cg === base || cg.startsWith(`${base}/`);
function parseWitness(raw: string, w: string, wantPid?: number) {
  const m = /^(\d+)\n0::(\/[^\n]+)\n$/.exec(raw);
  const pid = Number(m?.[1]);
  const s = m?.[2] ?? "";
  if (!Number.isSafeInteger(pid) || pid <= 1) return "pass cgroup witness torn";
  if (wantPid !== undefined && pid !== wantPid)
    return `pass cgroup witness pid ${pid}`;
  return anc.validCgroup(s) && s === w ? null : `pass cgroup witness path ${s}`;
}
/** Validate witness: regular, owned by us, non-writable by others, exact PID and path. */
export function verifyWitnessFile(
  f: string,
  w: string,
  p?: number,
  u = myUid(),
) {
  let fd = -1;
  try {
    fd = fs.openSync(f, RD | NF | NB);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o022) !== 0)
      return "pass cgroup witness bad type/mode";
    if (u !== undefined && st.uid !== u)
      return `pass cgroup witness user id ${st.uid}`;
    const buf = Buffer.alloc(4097);
    const n = fs.readSync(fd, buf, 0, 4097, 0);
    if (n <= 0 || n > 4096) return "pass cgroup witness empty or oversized";
    return parseWitness(buf.toString("utf8", 0, n), w, p);
  } catch (e) {
    return `pass cgroup witness unreadable (${errs.errnoCode(e) ?? String(e)})`;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}
async function probeScope(env: Env, PATH: string, u: Uid, ms: number) {
  if (!env.XDG_RUNTIME_DIR && !env.DBUS_SESSION_BUS_ADDRESS) return null;
  const which = (k: string) => Bun.which(k, { PATH });
  const b = ["systemd-run", "sh", "cat", "mv"].map(which);
  if (b.some((p) => !p?.startsWith("/"))) return null;
  const [sdRun, sh, cat, mv] = b as [string, string, string, string];
  const fl = SCOPE.split(" ");
  const pu = `${PRE}probe-${process.pid}-${randomBytes(4).toString("hex")}`;
  const argv = [sdRun, ...fl, `--unit=${pu}`, "--", cat, "/proc/self/cgroup"];
  const opt = { env, timeoutSec: ms / 1000, maxBufferBytes: 4096 };
  const r = await run(argv, opt);
  const cg =
    r.code === 0 ? (/^0::(\/[^\n]+)\n?$/.exec(r.stdout)?.[1] ?? "") : "";
  const ok = (s: string) =>
    anc.validCgroup(s) && anc.inOwnUserServiceTree(s, u);
  const par = cg && ok(cg) && cg.endsWith(`/${pu}.scope`) ? dirname(cg) : "";
  return par && ok(par) ? { par, sdRun, sh, cat, mv, fl } : null;
}
/** Prepare a systemd user scope asynchronously with a 0700 witness dir when outside `user@<uid>.service`. */
export async function preparePassCgroup(
  tok: string,
  argv: string[],
  env: Env,
  cwd?: string,
  ms = 2_500,
) {
  const [prog, PATH, uid] = [argv[0], env.PATH ?? "", myUid()];
  const proc = process.env.DRIVE_PR_PROC_ROOT ?? "/proc";
  if (process.platform !== "linux" || process.env.DRIVE_PR_CGROUP_ROOT)
    return null;
  if (!tok || !prog || !Bun.which(prog, cwd ? { PATH, cwd } : { PATH }))
    return null;
  const selfCg = anc.cgroupOf(`${proc}/self`);
  if (!selfCg || anc.inOwnUserServiceTree(selfCg, uid)) return null;
  const pr = await probeScope(env, PATH, uid, ms);
  if (!pr) return null;
  const rawB = anc.procFile("/proc/sys/kernel/random", "boot_id") ?? "";
  const boot = hex(rawB, /[^a-f0-9]/gi);
  const ct = hex(tok, /[^a-z0-9]/gi);
  const id = ct.length >= 12 ? ct.slice(0, 12) : randomBytes(6).toString("hex");
  const nm = `${PRE}${/^[0-9a-f]{8}/.test(boot) ? boot.slice(0, 8) : "00000000"}-${process.pid}-${id}`;
  const path = `${pr.par}/${nm}.scope`;
  const wDir = fs.mkdtempSync(join(tmpdir(), "jig-pass-cg-"));
  fs.chmodSync(wDir, 0o700);
  const w = join(wDir, "entered");
  const head = [pr.sdRun, ...pr.fl, `--unit=${nm}`, "--", pr.sh, "-c", GATE];
  const gate = ["_", path, w, pr.cat, pr.mv];
  const sync = (t: Target, pid: Uid, fin: boolean) => {
    if (t.ownedCgroup?.entered) return;
    const f = pid ? verifyWitnessFile(w, path, pid) : "not started";
    if (f === null) t.ownedCgroup = { mode: "scope", entered: true, path };
    else if (fin)
      t.ownedCgroup = { mode: "scope", entered: false, path, fault: f };
  };
  return {
    expectedPath: path,
    witnessPath: w,
    wrapArgv: (a: string[]) => [...head, ...gate, ...a],
    sync,
    watch(t: Target, pid: Uid, onHit: () => void) {
      const tm = setInterval(() => {
        sync(t, pid, false);
        if (t.ownedCgroup?.entered) {
          clearInterval(tm);
          onHit();
        }
      }, 25);
      tm.unref?.();
      return () => clearInterval(tm);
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
function addProcs(raw: string, pids: Set<number>): string | null {
  const toks = raw.split(/\s+/).filter(Boolean);
  const bad = toks.find((s) => !/^\d+$/.test(s));
  if (bad) return `pass cgroup.procs malformed (${bad})`;
  for (const n of toks.map(Number))
    if (Number.isSafeInteger(n) && n > 0) pids.add(n);
  return null;
}
function collectPids(d: string, p: Set<number>, c: Cnt): string | null {
  if (--c.n < 0) return "pass cgroup nesting limit";
  try {
    const raw = fs.readFileSync(join(d, "cgroup.procs"), "utf8");
    const err = addProcs(raw, p);
    if (err) return err;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) return `pass cgroup symlink ${e.name}`;
      const sub = e.isDirectory() ? collectPids(join(d, e.name), p, c) : null;
      if (sub) return sub;
    }
    return null;
  } catch (e) {
    return `pass cgroup unreadable (${errs.errnoCode(e) ?? String(e)})`;
  }
}
/** Inspect a pass's systemd scope; any entry, path, or read doubt yields `unknown`. */
export function inspectOwnedCgroup(o?: OwnedCgroup, ns?: string, cur?: string) {
  if (!o) return { kind: "none" } as const;
  if (o.fault !== undefined) return unk(o.fault);
  const path = o.path;
  if (!o.entered || !path) return unk("pass cgroup entry unconfirmed");
  if (!ns || ns !== cur) return unk("pass cgroup namespace mismatch");
  const loc = locateScope(path);
  const ok = (pids = new Set<number>()) => ({
    kind: "ok" as const,
    pids,
    path,
  });
  if (loc === "") return ok();
  if (!loc.startsWith("/")) return unk(loc);
  const gone = (why: string) => (locateScope(path) === "" ? ok() : unk(why));
  const ev = anc.procFile(loc, "cgroup.events") ?? "";
  const pop = /^populated (\d+)$/m.exec(ev)?.[1];
  if (pop === undefined) return gone("pass cgroup.events unreadable");
  const pids = new Set<number>();
  const err = collectPids(loc, pids, { n: 256 });
  if (err) return gone(err);
  const bad = Number(pop) !== 0 && pids.size === 0;
  return bad ? unk(`pass cgroup ${path} populated without pids`) : ok(pids);
}
/** Clear unreadable foreign process ONLY outside ownedCgroup and user@<uid>.service. */
export function clearedByOwnedCgroup(d: string, st: Stat, s: OwnedCgroupScan) {
  if (s.kind !== "ok") return false;
  const cg = anc.cgroupOf(d);
  if (!cg || inCgroupSubtree(cg, s.path)) return false;
  if (anc.inOwnUserServiceTree(cg, myUid())) return false;
  const cur = anc.statOf(anc.procFile(d, "stat") ?? "");
  return anc.sameLink(st, cur) && anc.cgroupOf(d) === cg;
}
