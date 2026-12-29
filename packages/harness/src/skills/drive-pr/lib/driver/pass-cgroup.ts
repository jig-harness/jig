/** Dedicated Linux systemd user-scope isolation for a drive pass. */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../../../../../../../plugin/shared/drive/proc.ts";
import * as errs from "../../../../../../../plugin/shared/errors.ts";
import * as a from "./pass-ancestry.ts";
export interface OwnedCgroup {
  mode: "scope";
  entered: boolean;
  path?: string;
  fault?: string;
  pending?: boolean;
}
export type OwnedCgroupScan =
  | { kind: "none" }
  | { kind: "unknown"; reason: string }
  | { kind: "ok" | "pending"; pids: Set<number>; path: string };
export type PassScope = Awaited<ReturnType<typeof preparePassCgroup>>;
type Stat = NonNullable<ReturnType<typeof a.statOf>>;
type Tgt = { ownedCgroup?: OwnedCgroup };
type Env = NodeJS.ProcessEnv;
type Uid = number | undefined;
const FL = "--user --scope --quiet --collect --expand-environment=no".split(
  " ",
);
const GATE =
  '_e="$1"; _w="$2"; _c0="$3"; _m0="$4"; shift 4; _c=$("$_c0" /proc/self/cgroup 2>/dev/null) || exit 125; [ "$_c" = "0::$_e" ] || exit 125; _u=$(umask); umask 077; printf "%s\n%s\n" "$$" "$_c" > "$_w.tmp" && "$_m0" -f "$_w.tmp" "$_w" || exit 125; umask "$_u"; unset _e _w _c0 _m0 _c _u; exec "$@"';
const { O_RDONLY: RD, O_NOFOLLOW: NF, O_NONBLOCK: NB } = fs.constants;
const msg = (s: string) => `pass cgroup ${s}`;
const unk = (reason: string): OwnedCgroupScan => ({ kind: "unknown", reason });
const ec = (e: unknown) => errs.errnoCode(e) ?? String(e);
const hex = (x: string, r: RegExp) => x.replaceAll(r, "").toLowerCase();
const uid = () => process.getuid?.();
export const inCgroupSubtree = (cg: string, base: string) =>
  base === "/" ? cg.startsWith("/") : cg === base || cg.startsWith(`${base}/`);
export function verifyWitnessFile(f: string, w: string, p?: number, u = uid()) {
  const wm = (s: string) => msg(`witness ${s}`);
  let fd = -1;
  try {
    fd = fs.openSync(f, RD | NF | NB);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o022) !== 0) return wm("bad type/mode");
    if (u !== undefined && st.uid !== u) return wm(`user id ${st.uid}`);
    const buf = Buffer.alloc(4097);
    const n = fs.readSync(fd, buf, 0, 4097, 0);
    if (n <= 0 || n > 4096) return wm("empty or oversized");
    const m = /^(\d+)\n0::(\/[^\n]+)\n$/.exec(buf.toString("utf8", 0, n));
    const [pid, s] = [Number(m?.[1]), m?.[2] ?? ""];
    if (!Number.isSafeInteger(pid) || pid <= 1) return wm("torn");
    if (p !== undefined && pid !== p) return wm(`pid ${pid}`);
    return a.validCgroup(s) && s === w ? null : wm(`path ${s}`);
  } catch (e) {
    return wm(`unreadable (${ec(e)})`);
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}
async function probeScope(env: Env, PATH: string, u: Uid, ms: number) {
  if (!env.XDG_RUNTIME_DIR && !env.DBUS_SESSION_BUS_ADDRESS) return null;
  const bins = ["systemd-run", "sh", "cat", "mv"];
  const b = bins.map((k) => Bun.which(k, { PATH }));
  if (b.some((p) => !p?.startsWith("/"))) return null;
  const [sdRun, sh, cat, mv] = b as [string, string, string, string];
  const pu = `jig-drive-pass-probe-${process.pid}-${randomBytes(4).toString("hex")}`;
  const av = [sdRun, ...FL, `--unit=${pu}`, "--", cat, "/proc/self/cgroup"];
  const r = await run(av, { env, timeoutSec: ms / 1000, maxBufferBytes: 4096 });
  const m = r.code === 0 ? /^0::(\/[^\n]+)\n?$/.exec(r.stdout)?.[1] : "";
  const ok = (s: string) => a.validCgroup(s) && a.inOwnUserServiceTree(s, u);
  const par = m && ok(m) && m.endsWith(`/${pu}.scope`) ? dirname(m) : "";
  return par && ok(par) ? { par, sdRun, sh, cat, mv } : null;
}
export async function preparePassCgroup(
  tok: string,
  av: string[],
  env: Env,
  cwd?: string,
  ms = 2_500,
) {
  const [prog, PATH, me, pe] = [av[0], env.PATH ?? "", uid(), process.env];
  if (process.platform !== "linux" || pe.DRIVE_PR_CGROUP_ROOT) return null;
  const wo = cwd ? { PATH, cwd } : { PATH };
  if (!tok || !prog || !Bun.which(prog, wo)) return null;
  const selfCg = a.cgroupOf(`${pe.DRIVE_PR_PROC_ROOT ?? "/proc"}/self`);
  if (!selfCg || a.inOwnUserServiceTree(selfCg, me)) return null;
  const pr = await probeScope(env, PATH, me, ms);
  if (!pr) return null;
  const raw = a.procFile("/proc/sys/kernel/random", "boot_id") ?? "";
  const [b0, ct] = [hex(raw, /[^a-f0-9]/gi), hex(tok, /[^a-z0-9]/gi)];
  const id = ct.length >= 12 ? ct.slice(0, 12) : randomBytes(6).toString("hex");
  const nm = `jig-drive-pass-${b0.slice(0, 8).padEnd(8, "0")}-${process.pid}-${id}`;
  const path = `${pr.par}/${nm}.scope`;
  const wDir = fs.mkdtempSync(join(tmpdir(), "jig-pass-cg-"));
  fs.chmodSync(wDir, 0o700);
  const w = join(wDir, "entered");
  const head = [pr.sdRun, ...FL, `--unit=${nm}`, "--", pr.sh, "-c", GATE];
  const base = { mode: "scope" as const, path };
  const sync = (t: Tgt, pid: Uid, fin: boolean) => {
    if (t.ownedCgroup?.entered) return true;
    const f = pid ? verifyWitnessFile(w, path, pid) : "not started";
    if (f === null) t.ownedCgroup = { ...base, entered: true };
    else if (fin) t.ownedCgroup = { ...base, entered: false, fault: f };
    return Boolean(t.ownedCgroup?.entered);
  };
  return {
    expectedPath: path,
    witnessPath: w,
    init: (): OwnedCgroup => ({ ...base, entered: false, pending: true }),
    wrapArgv: (x: string[]) => [...head, "_", path, w, pr.cat, pr.mv, ...x],
    sync,
    watch(t: Tgt, pid: Uid, onHit: () => void) {
      if (t.ownedCgroup?.entered) return;
      const tm = setInterval(() => {
        if (!sync(t, pid, false)) return;
        clearInterval(tm);
        onHit();
      }, 25);
      tm.unref?.();
      return () => clearInterval(tm);
    },
    cleanup: () => fs.rmSync(wDir, { recursive: true, force: true }),
  };
}
function locateScope(cgPath: string): string {
  if (!a.validCgroup(cgPath) || cgPath === "/") return msg("invalid");
  let cur = "";
  try {
    cur = fs.realpathSync(process.env.DRIVE_PR_CGROUP_ROOT ?? "/sys/fs/cgroup");
    for (const part of cgPath.slice(1).split("/")) {
      const next = join(cur, part);
      const st = fs.lstatSync(next);
      if (st.isSymbolicLink() || !st.isDirectory())
        return msg(`${part} not dir`);
      cur = next;
    }
    return cur;
  } catch (e) {
    if (errs.errnoCode(e) !== "ENOENT") return msg(`stat failed (${ec(e)})`);
    const has = (f: string) => cur && fs.existsSync(join(cur, `cgroup.${f}`));
    return has("procs") || has("controllers") ? "" : msg(`${cgPath} missing`);
  }
}
function collectPids(d: string, p: Set<number>, c: [number]): string | null {
  if (--c[0] < 0) return msg("nesting limit");
  try {
    const raw = fs.readFileSync(join(d, "cgroup.procs"), "utf8");
    const toks = raw.match(/\S+/g) ?? [];
    const bad = toks.find((s) => !/^\d+$/.test(s));
    if (bad) return `pass cgroup.procs malformed (${bad})`;
    for (const n of toks.map(Number)) if (n > 0) p.add(n);
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) return msg(`symlink ${e.name}`);
      const sub = e.isDirectory() ? collectPids(join(d, e.name), p, c) : null;
      if (sub) return sub;
    }
    return null;
  } catch (e) {
    return msg(`unreadable (${ec(e)})`);
  }
}
function readScopePids(loc: string, path: string, kind: "ok" | "pending") {
  const ok = (pids = new Set<number>()) => ({ kind, pids, path }) as const;
  if (loc === "") return ok();
  const ev = a.procFile(loc, "cgroup.events") ?? "";
  const pop = /^populated (\d+)$/m.exec(ev)?.[1];
  const pids = new Set<number>();
  const err = pop ? collectPids(loc, pids, [256]) : msg("events unreadable");
  if (err) return locateScope(path) === "" ? ok() : unk(err);
  if (Number(pop) && !pids.size) return unk(msg("populated without pids"));
  return ok(pids);
}
export function inspectOwnedCgroup(o?: OwnedCgroup, ns?: string, cur?: string) {
  if (!o) return { kind: "none" } as const;
  if (o.fault !== undefined) return unk(o.fault);
  const kind = o.entered && !o.pending ? "ok" : o.pending ? "pending" : "";
  if (!kind || !o.path) return unk(msg("entry unconfirmed"));
  if (!ns || ns !== cur) return unk(msg("namespace mismatch"));
  const loc = locateScope(o.path);
  if (loc && !loc.startsWith("/")) return unk(loc);
  return readScopePids(loc, o.path, kind);
}
export function clearedByOwnedCgroup(d: string, st: Stat, s: OwnedCgroupScan) {
  if (s.kind !== "ok") return false;
  const cg = a.cgroupOf(d);
  if (!cg || inCgroupSubtree(cg, s.path)) return false;
  if (a.inOwnUserServiceTree(cg, uid())) return false;
  const cur = a.statOf(a.procFile(d, "stat") ?? "");
  return a.sameLink(st, cur) && a.cgroupOf(d) === cg;
}
