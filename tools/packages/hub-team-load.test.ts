// Scope: that the Team load run can fail, and that a small run of it on the
// installed Hub counts everything once. The times come from the whole profile
// (tools/packages/hub-team-load.ts), which a shared runner cannot vouch for.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLanes, laneFor } from "../../packages/hub/src/server/lanes.ts";
import { administer, retryReset } from "./hub-team-load/fleet.ts";
import {
  countProblems,
  percentile,
  SMALL,
  TEAM,
  type Times,
  timeProblems,
} from "./hub-team-load/profile.ts";
import { reportOf } from "./hub-team-load.ts";
import { firstRenewals, renewalOf, runLoad } from "./hub-team-load/run.ts";

const even = (count: number, ms: number) =>
  Array.from({ length: count }, () => ms);
const good: Times = {
  acknowledgements: even(200, 900),
  snapshots: even(40, 290),
  hostReads: even(40, 490),
};

test("a percentile is the sample that its share does not exceed", () => {
  const hundred = Array.from({ length: 100 }, (_, at) => 100 - at);
  expect(percentile(hundred, 0.95)).toBe(95);
  expect(percentile(hundred, 0.99)).toBe(99);
  expect(percentile([7], 0.95)).toBe(7);
  expect(percentile([], 0.95)).toBeNaN();
});

test("a slow tail or too few samples miss a target, and one outlier does not", () => {
  expect(timeProblems(good)).toEqual([]);
  const tail = (samples: readonly number[], slow: number, ms: number) => [
    ...samples.slice(slow),
    ...even(slow, ms),
  ];
  expect(
    timeProblems({ ...good, snapshots: tail(good.snapshots, 2, 9_000) }),
  ).toEqual([]);
  expect(
    timeProblems({ ...good, snapshots: tail(good.snapshots, 3, 301) }),
  ).toEqual(["snapshots: p95 is 301.0 ms, over 300"]);
  expect(
    timeProblems({ ...good, hostReads: tail(good.hostReads, 3, 501) }),
  ).toEqual(["hostReads: p95 is 501.0 ms, over 500"]);
  expect(
    timeProblems({
      ...good,
      acknowledgements: tail(good.acknowledgements, 3, 1_001),
    }),
  ).toEqual(["acknowledgements: p99 is 1001.0 ms, over 1000"]);
  expect(timeProblems({ ...good, acknowledgements: [] })).toEqual([
    "acknowledgements: 0 samples, and the target needs 100",
  ]);
});

test("a count that is off is a problem in either direction", () => {
  const count = { what: "rows", expected: 2 };
  expect(countProblems([{ ...count, found: 2 }])).toEqual([]);
  expect(countProblems([{ ...count, found: 1 }])).toEqual(["rows: 1, not 2"]);
  expect(countProblems([{ ...count, found: 3 }])).toEqual(["rows: 3, not 2"]);
});

test("a Team run answers for its times, and a small one for its counts alone", () => {
  const spread = { p50: 1, p95: 1 };
  const measured = {
    times: { ...good, snapshots: even(40, 301) },
    counts: [{ what: "rows", expected: 2, found: 2 }],
    costs: {
      sourceDelayMs: spread,
      applyToPageMs: spread,
      sourceCalls: {},
      storageBytes: 0,
      logBytes: 0,
      trimmedReports: 0,
      lateRenewals: 0,
    },
  };
  expect(reportOf(TEAM, measured, {})).toMatchObject({
    ok: false,
    problems: ["snapshots: p95 is 301.0 ms, over 300"],
  });
  expect(reportOf(SMALL, measured, {}).ok).toBe(true);
  const lost = [{ what: "rows", expected: 2, found: 1 }];
  expect(reportOf(SMALL, { ...measured, counts: lost }, {})).toMatchObject({
    ok: false,
    problems: ["rows: 1, not 2"],
  });
});

test("every host of a Team holds its feed while a claim and a report get through", async () => {
  const { authentication, execution } = createLanes();
  const { signal } = new AbortController();
  const enter = async (path: string) => {
    const lane = laneFor("host", path, false);
    for (const pool of [authentication, execution]) await pool(lane, signal);
  };
  for (let host = 0; host < TEAM.hosts; host += 1) await enter("/v1/feed");
  for (const path of ["/v1/work/claim", "/v1/work/result", "/v1/lease/renew"])
    await enter(path);
});

/** Whether a promise has settled once the queued work has run. */
async function settled(promise: Promise<unknown>) {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

test("the usage reports wait for every lease's first renewal answer", async () => {
  const renewals = firstRenewals(["a", "b"], 60_000);
  const waiting = renewals.awaited(new AbortController().signal);
  renewals.answered("a");
  renewals.answered("a");
  expect(await settled(waiting)).toBe(false);
  renewals.answered("b");
  expect(await settled(waiting)).toBe(true);
  await waiting;
  expect(
    await settled(firstRenewals([]).awaited(new AbortController().signal)),
  ).toBe(true);
});

test("a renewal that never gets an answer holds the reports only to the bound", async () => {
  const renewals = firstRenewals(["a", "b"], 50);
  renewals.answered("a");
  const began = performance.now();
  await renewals.awaited(new AbortController().signal);
  expect(performance.now() - began).toBeGreaterThanOrEqual(40);
});

test("the end of the run releases the wait at once, also before it began", async () => {
  const renewals = firstRenewals(["a"], 60_000);
  const over = new AbortController();
  const waiting = renewals.awaited(over.signal);
  expect(await settled(waiting)).toBe(false);
  over.abort();
  expect(await settled(waiting)).toBe(true);
  expect(await settled(renewals.awaited(over.signal))).toBe(true);
});

const FAULT_PRELOAD = join(
  import.meta.dirname,
  "hub-team-load/hub-faults-preload.ts",
);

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
    first ??= e;
  } finally {
    watch.abort();
  }
  const saw = await watcher;
  if (first || !saw)
    throw first ?? new Error(`the Hub did not stall: no pid in ${pid}`);
  return out;
}

test("only a late renewal is told apart from a refused lease", () => {
  const reported = new Set(["reported"]);
  expect(renewalOf("renewed", "lease", new Set())).toBe("renewed");
  expect(renewalOf("deadline-passed", "lease", new Set())).toBe("late");
  expect(renewalOf("lease-lost", "lease", new Set())).toBe("refused");
  expect(renewalOf("lease-expired", "lease", new Set())).toBe("refused");
  expect(renewalOf("attempt-closed", "lease", new Set())).toBe("refused");
  expect(renewalOf("attempt-closed", "reported", reported)).toBe("ignored");
});

test("a reset request is tried once more on a new connection", async () => {
  const attempts: boolean[] = [];
  await expect(
    retryReset(async (newConnection) => {
      attempts.push(newConnection);
      if (attempts.length === 1)
        throw Object.assign(new Error("connection reset"), {
          code: "ECONNRESET",
        });
      return "answered";
    }),
  ).resolves.toBe("answered");
  expect(attempts).toEqual([false, true]);
  await expect(
    retryReset(async () => {
      throw Object.assign(new Error("bad request"), { code: "EINVAL" });
    }),
  ).rejects.toThrow("bad request");
});

const ONE = { ...SMALL, hosts: 1, repositories: 2, issuesEach: 1 };
const prep = (JIG_TEST_HUB_FAULT: string) => ({
  preloads: [FAULT_PRELOAD],
  env: { JIG_TEST_HUB_FAULT },
});

async function runWithPrepFault(name: string) {
  let firstDir = "";
  let committed = 0;
  const { counts } = await runLoad(ONE, {
    preparationHub: (n) => (n === 1 ? prep(name) : undefined),
    onSignupDeadline: async (p) => {
      firstDir = p.cwd;
      const list = await administer<{ status: string }[]>(p, "hosts");
      committed = list.filter((h) => h.status === "active").length;
    },
    onPresentStart: () => expect(existsSync(firstDir)).toBe(false),
  });
  expect(firstDir).not.toBe("");
  expect(countProblems(counts)).toEqual([]);
  return committed;
}

test("the fault watcher requires a marker and keeps the first cause", async () => {
  using dir = faultDir();
  const pid = join(dir.path, "pid");
  const fail = (run: (h: Hooks) => Promise<unknown>, ms = 30) =>
    runWithFault(pid, run, ms).catch((e: Error) => e.message);
  let sig!: AbortSignal;
  const hang = (h: Hooks) =>
    new Promise((_, rej) => {
      sig = h.signal;
      h.onPresentStart();
      sig.onabort = () => rej(new Error("second"));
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
});

test("a join deadline restarts once and fails clearly on a second", async () => {
  expect(await runWithPrepFault("expire-join")).toBe(0);
  const twice = runLoad(ONE, { preparationHub: () => prep("expire-join") });
  await expect(twice).rejects.toThrow("sign-up deadline twice");
}, 60_000);

test("a late-committed redemption leaves one active host in the fresh fixture", async () => {
  expect(await runWithPrepFault("expire-redeem")).toBe(1);
}, 60_000);

test("a permanent sign-up refusal fails on the first attempt without restart", async () => {
  let calls = 0;
  const preparationHub = () => {
    calls += 1;
    return prep("refuse-join");
  };
  const err = await runLoad(ONE, { preparationHub }).catch((e) => e);
  expect(err).toMatchObject({ code: "invalid-request" });
  expect(calls).toBe(1);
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

test("a small load records every delivery, claim and usage report once", async () => {
  // The first host renews only after the usage reports would have gone, as on
  // a slow runner: its lease still has one renewal before its run reports.
  const { counts } = await runLoad(SMALL, {
    holdFirstRenewalMs: (SMALL.burstSeconds * 1_000) / 2,
  });
  expect(countProblems(counts)).toEqual([]);
}, 90_000);
