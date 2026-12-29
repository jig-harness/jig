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

test("an aborted run settles its walk within 10 s before releasing its port", async () => {
  expect(WALK_SETTLE_MS).toBe(10_000);
  const real = globalThis.fetch;
  const probe = async (honorsAbort: boolean, walkSettleMs?: number) => {
    const gate = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const ac = new AbortController();
    const seen: string[] = [];
    let [present, walked] = [false, false];
    let url: URL | undefined;
    const wrap = async (a: Parameters<typeof fetch>[0], i?: RequestInit) => {
      const u = new URL(String(a));
      if (!present || url || u.pathname !== "/v1/status") return real(a, i);
      url = u;
      setTimeout(() => ac.abort(new Error("aborted-run")), 10);
      const onAbort = (r: () => void) =>
        honorsAbort && i?.signal?.addEventListener("abort", r, { once: true });
      await Promise.race([gate.promise, new Promise<void>(onAbort)]);
      return real(a, i).finally(() => {
        walked = true;
        done.resolve();
      });
    };
    globalThis.fetch = Object.assign(wrap, real);
    try {
      const onPresentStart = () => {
        present = true;
      };
      const opt = { signal: ac.signal, walkSettleMs, onPresentStart };
      const err = await runLoad(ONE, opt).catch((e: Error) => e);
      const ended = walked;
      if (!url) throw new Error("missing /v1/status");
      using _srv = Bun.serve({
        hostname: url.hostname,
        port: Number(url.port),
        fetch(req) {
          seen.push(new URL(req.url).pathname);
          return new Response("{}", { status: 500 });
        },
      });
      gate.resolve();
      await done.promise;
      const msg = err instanceof Error ? err.message : "";
      return [msg, seen, ended, err instanceof WalkTimeout] as const;
    } finally {
      gate.resolve();
      globalThis.fetch = real;
    }
  };
  expect(await probe(true)).toEqual(["aborted-run", [], true, false]);
  const late = "aborted-run; walk did not end within 50 ms";
  expect(await probe(false, 50)).toEqual([late, [], false, true]);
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
