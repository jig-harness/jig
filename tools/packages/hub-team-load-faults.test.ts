// Scope: measured-phase Hub faults and watcher abort settlement for Team load.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countProblems, SMALL } from "./hub-team-load/profile.ts";
import { runLoad, WALK_SETTLE_MS, WalkTimeout } from "./hub-team-load/run.ts";
import { FAULT_PRELOAD, ONE } from "./hub-team-load-fixture.ts";

function faultDir() {
  const path = mkdtempSync(join(tmpdir(), "jig-team-load-fault-"));
  return {
    path,
    [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }),
  };
}

async function resumeAfterStall(file: string, stop: AbortSignal, ms = 30_000) {
  const end = performance.now() + ms;
  let pid = 0;
  while (!stop.aborted && performance.now() < end && !pid) {
    if (existsSync(file)) {
      const n = Number(readFileSync(file, "utf8"));
      if (Number.isInteger(n) && n > 0) pid = n;
    }
    if (!pid) await Bun.sleep(10);
  }
  if (!pid) {
    if (stop.aborted) return false;
    throw new Error(`the Hub did not stall: no pid in ${file}`);
  }
  for (let i = 0; i < 300 && !stop.aborted; i += 1) await Bun.sleep(10);
  try {
    process.kill(pid, "SIGCONT");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  return true;
}

type Hooks = { onPresentStart: () => void; signal: AbortSignal };

async function runWithFault<T>(
  pid: string,
  run: (h: Hooks) => Promise<T>,
  ms = 30_000,
) {
  const load = new AbortController();
  const watch = new AbortController();
  let first: unknown;
  let watcher = Promise.resolve(false);
  let out!: T;
  try {
    out = await run({
      signal: load.signal,
      onPresentStart: () => {
        watcher = resumeAfterStall(pid, watch.signal, ms).catch((e) => {
          first ??= e;
          load.abort(e);
          return false;
        });
      },
    });
  } catch (e) {
    first = e instanceof WalkTimeout ? e : (first ?? e);
  } finally {
    watch.abort();
  }
  const saw = await watcher;
  if (first || !saw)
    throw first ?? new Error(`the Hub did not stall: no pid in ${pid}`);
  return out;
}

test("the fault watcher requires a marker and keeps the first cause", async () => {
  using dir = faultDir();
  const pid = join(dir.path, "pid");
  const fail = (run: (h: Hooks) => Promise<unknown>, ms = 30) =>
    runWithFault(pid, run, ms).catch((e: Error) => e.message);
  let sig!: AbortSignal;
  const hang = (h: Hooks, err = new Error("second")) =>
    new Promise((_, rej) => {
      sig = h.signal;
      h.onPresentStart();
      sig.onabort = () => rej(err);
    });
  const boom = async (h: Hooks) => {
    h.onPresentStart();
    throw new Error("first");
  };
  const missing = await fail(async (h) => h.onPresentStart());
  expect(missing).toContain("did not stall");
  expect(await fail(hang)).toContain("did not stall");
  expect(sig.aborted).toBe(true);
  expect(await fail(boom, 60_000)).toBe("first");
  expect(await fail((h) => hang(h, new WalkTimeout("late")))).toBe("late");
});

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

test("a stalled Hub's late renewal does not fail the small run", async () => {
  using dir = faultDir();
  const pidFile = join(dir.path, "pid");
  const measured = await runWithFault(pidFile, (hooks) =>
    runLoad(SMALL, {
      ...hooks,
      hub: {
        preloads: [FAULT_PRELOAD],
        env: {
          JIG_TEST_HUB_FAULT: "stall",
          JIG_TEST_HUB_PID: pidFile,
        },
      },
    }),
  );
  expect(countProblems(measured.counts)).toEqual([]);
  expect(measured.costs.lateRenewals).toBeGreaterThan(0);
}, 90_000);

test("a late first renewal still holds the usage reports back", async () => {
  // The held host's first renewal is the last one the reports wait for: a
  // late answer to it must not let them close its attempt before it renews.
  using dir = faultDir();
  const pidFile = join(dir.path, "pid");
  const measured = await runWithFault(pidFile, (hooks) =>
    runLoad(SMALL, {
      ...hooks,
      holdFirstRenewalMs: (SMALL.burstSeconds * 1_000) / 2,
      hub: {
        preloads: [FAULT_PRELOAD],
        env: {
          JIG_TEST_HUB_FAULT: "stall",
          JIG_TEST_HUB_FAULT_HOSTS: String(SMALL.hosts),
          JIG_TEST_HUB_PID: pidFile,
        },
      },
    }),
  );
  expect(countProblems(measured.counts)).toEqual([]);
  expect(measured.costs.lateRenewals).toBeGreaterThan(0);
}, 90_000);

test("a reset host connection is tried again before the run ends", async () => {
  using dir = faultDir();
  const pidFile = join(dir.path, "pid");
  const measured = await runWithFault(pidFile, (hooks) =>
    runLoad(SMALL, {
      ...hooks,
      hub: {
        preloads: [FAULT_PRELOAD],
        env: {
          JIG_TEST_HUB_FAULT: "reset",
          JIG_TEST_HUB_PID: pidFile,
        },
      },
    }),
  );
  expect(countProblems(measured.counts)).toEqual([]);
}, 90_000);
