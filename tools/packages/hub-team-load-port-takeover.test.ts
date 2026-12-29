// Scope: walk settlement before port release on abort or host failure in Team load.
import { expect, test } from "bun:test";
import { runLoad, WALK_SETTLE_MS, WalkTimeout } from "./hub-team-load/run.ts";
import { ONE } from "./hub-team-load-fixture.ts";

const FAST = { ...ONE, burstSeconds: 0.1, deliveriesPerSecond: 0 };
const TWO = { ...ONE, hosts: 2, issuesEach: 2, burstSeconds: 1 };
type Opt = { msg?: string; ok?: boolean; ms?: number; wait?: number };
type Hold = (ok?: boolean) => Promise<Response>;
type On = (u: URL, h: Hold, a: () => void) => Promise<Response> | undefined;

async function probe(profile: typeof ONE, match: string | On, opt: Opt = {}) {
  const [real, ac] = [globalThis.fetch, new AbortController()];
  const seen: string[] = [];
  const gate = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  let [present, walked, held, kept, n] = [false, false, false, false, 0];
  let [url, srv]: [URL?, ReturnType<typeof Bun.serve>?] = [];
  const abort = () =>
    setTimeout(() => ac.abort(new Error(opt.msg ?? "aborted-run")), 10);
  const wrap = (a: Parameters<typeof fetch>[0], i?: RequestInit) => {
    if (!present) return real(a, i);
    const u = new URL(String(a));
    const hold = async (ok = true) => {
      [url, held] = [u, true];
      const on = (r: () => void) =>
        ok && i?.signal?.addEventListener("abort", r, { once: true });
      await Promise.race([gate.promise, new Promise<void>(on)]);
      return real(a, i).finally(() => {
        walked = true;
        done.resolve();
      });
    };
    if (typeof match === "string") {
      if (u.pathname !== match || n++) return real(a, i);
      abort();
      return hold(opt.ok);
    }
    const r = match(u, hold, abort);
    if (r && !url) url = u;
    return r ?? real(a, i);
  };
  globalThis.fetch = Object.assign(wrap, real);
  try {
    const signal = typeof match === "string" || opt.msg ? ac.signal : undefined;
    const onPresentStart = () => {
      present = true;
    };
    const lo = { signal, walkSettleMs: opt.ms, onPresentStart };
    const err = await runLoad(profile, lo).catch((e) => e);
    const ended = walked;
    if (!url) throw new Error("missing target request");
    const fetch = (req: Request) => {
      seen.push(new URL(req.url).pathname);
      return new Response("{}", { status: 500 });
    };
    const { hostname, port } = url;
    try {
      srv = Bun.serve({ hostname, port: Number(port), fetch });
    } catch {
      kept = true;
    }
    gate.resolve();
    if (held) await done.promise;
    if (opt.wait) await Bun.sleep(opt.wait);
    const msg = err instanceof Error ? err.message : "";
    return [msg, seen, ended, err instanceof WalkTimeout, kept] as const;
  } finally {
    srv?.stop(true);
    gate.resolve();
    globalThis.fetch = real;
  }
}

test("an aborted run settles its walk within 10 s before releasing its port", async () => {
  expect(WALK_SETTLE_MS).toBe(10_000);
  const ok = await probe(ONE, "/v1/status");
  expect(ok).toEqual(["aborted-run", [], true, false, false]);
  const late = "aborted-run; walk did not end within 50 ms; port kept";
  const stuck = await probe(ONE, "/v1/status", { ok: false, ms: 50 });
  expect(stuck).toEqual([late, [], false, true, true]);
}, 60_000);

test("a failing host loop settles its siblings before releasing the port", async () => {
  let [claimed, n] = [false, 0];
  const res = await probe(TWO, (u, hold) => {
    if (u.pathname === "/v1/work/claim") claimed = true;
    if (!claimed || u.pathname !== "/v1/feed") return undefined;
    if (++n === 1) return hold();
    return n === 2 ? Promise.reject(new Error("host-loop-failed")) : undefined;
  });
  expect(res).toEqual(["host-loop-failed", [], true, false, false]);
}, 60_000);

test("aborting during the final health read settles before releasing the port", async () => {
  const opt = { msg: "aborted-health", ms: 50 };
  const res = await probe(FAST, "/feed/health/totals", opt);
  expect(res).toEqual(["aborted-health", [], true, false, false]);
}, 60_000);

test("a retry timer does not send to a freed port after abort", async () => {
  let [f, s] = [0, 0];
  const empty =
    '{"kind":"host.batch","v":1,"id":"r","replyTo":"r","payload":{"cursor":null,"grantRevision":1,"grantExpiresAtMs":9e12,"serverTimeMs":1,"events":[]}}';
  const onPoll: On = (u, _h, abort) => {
    if (u.pathname !== "/v1/feed" || ++f !== 2) return undefined;
    abort();
    return Promise.resolve(new Response(empty));
  };
  const po = { msg: "aborted-retry", ms: 50, wait: 600 };
  const poll = await probe(ONE, onPoll, po);
  const err = Object.assign(new Error("reset"), { code: "ECONNRESET" });
  const onReset: On = (u) => {
    if (u.pathname !== "/v1/status") return undefined;
    if (++s === 1) return Bun.sleep(150).then(() => Promise.reject(err));
    return s === 2 ? Promise.reject(new Error("sibling-abort")) : undefined;
  };
  const reset = await probe(TWO, onReset, { wait: 250 });
  const got = [poll[0], poll[1], poll[3], reset[0], reset[1]];
  expect(got).toEqual(["aborted-retry", [], false, "sibling-abort", []]);
}, 60_000);
