// Scope: that the Team load run can fail, and that a small run of it on the
// installed Hub counts everything once. The times come from the whole profile
// (tools/packages/hub-team-load.ts), which a shared runner cannot vouch for.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLanes, laneFor } from "../../packages/hub/src/server/lanes.ts";
import {
  EnrollmentFailure,
  HubRefusal,
} from "../../packages/protocol/src/enrollment-failure.ts";
import { withProgram } from "./hub-program-install.ts";
import { logIn } from "./hub-sources-fixture.ts";
import {
  administer,
  boundedApprovalSleep,
  joinHost,
  retryJoin,
  retryReset,
} from "./hub-team-load/fleet.ts";
import {
  countProblems,
  percentile,
  SMALL,
  TEAM,
  type Times,
  timeProblems,
} from "./hub-team-load/profile.ts";
import {
  firstRenewals,
  type LoadOptions,
  renewalOf,
  runLoad,
} from "./hub-team-load/run.ts";
import { reportOf } from "./hub-team-load.ts";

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
const PREPARATION_WITHIN_MS = 60_000;
const STALL_WITHIN_MS = 30_000;

function faultDir() {
  const path = mkdtempSync(join(tmpdir(), "jig-team-load-fault-"));
  return {
    path,
    [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }),
  };
}

async function waitForReady(
  ready: Promise<void>,
  done: AbortSignal,
  withinMs = PREPARATION_WITHIN_MS,
): Promise<boolean> {
  if (done.aborted) return false;
  const { promise: ended, resolve, reject } = Promise.withResolvers<boolean>();
  const onAbort = () => resolve(false);
  const timer = setTimeout(
    () =>
      reject(
        new Error(
          `preparation did not reach the measured run within ${withinMs} ms`,
        ),
      ),
    withinMs,
  );
  done.addEventListener("abort", onAbort, { once: true });
  void ready.then(() => resolve(true), reject);
  try {
    return await ended;
  } finally {
    clearTimeout(timer);
    done.removeEventListener("abort", onAbort);
  }
}

async function stoppedPid(
  file: string,
  withinMs: number,
  done: AbortSignal,
): Promise<number | undefined> {
  const end = performance.now() + withinMs;
  while (performance.now() < end) {
    if (done.aborted) return undefined;
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, "utf8"));
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await Bun.sleep(10);
  }
  throw new Error(
    `the Hub did not stall within ${withinMs} ms: no pid in ${file}`,
  );
}

/** Wait until preparation has ended, then resume the Hub once it has been
 * stopped for longer than its 2 s renewal deadline. */
async function resumeAfterStall(
  pidFile: string,
  ready: Promise<void>,
  done: AbortSignal,
  options: {
    readonly preparationWithinMs?: number;
    readonly stallWithinMs?: number;
    readonly holdMs?: number;
  } = {},
) {
  const {
    preparationWithinMs = PREPARATION_WITHIN_MS,
    stallWithinMs = STALL_WITHIN_MS,
    holdMs = 3_000,
  } = options;
  if (!(await waitForReady(ready, done, preparationWithinMs))) return;
  const pid = await stoppedPid(pidFile, stallWithinMs, done);
  if (pid === undefined) return;
  let resumeError: unknown;
  try {
    await Bun.sleep(holdMs);
  } finally {
    try {
      process.kill(pid, "SIGCONT");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH")
        resumeError = error;
    }
  }
  if (resumeError !== undefined) throw resumeError;
}

/** Observe a fault watcher concurrently with a run so a watcher timeout cancels
 * the run immediately and never turns into an unhandled rejection. */
async function runWithWatcher<Value>(
  startRun: (ready: () => void, signal: AbortSignal) => Promise<Value>,
  watch: (ready: Promise<void>, done: AbortSignal) => Promise<void>,
): Promise<Value> {
  const ready = Promise.withResolvers<void>();
  const done = new AbortController();
  const loadAbort = new AbortController();
  let watcherError: unknown;
  const watcher = watch(ready.promise, done.signal).catch((error) => {
    watcherError = error;
    loadAbort.abort(error);
  });
  try {
    const value = await startRun(() => ready.resolve(), loadAbort.signal);
    done.abort();
    await watcher;
    if (watcherError !== undefined) throw watcherError;
    return value;
  } catch (error) {
    done.abort();
    await watcher;
    throw watcherError ?? error;
  }
}

/** Run a small load with a Hub stall fault, starting the stall watcher only
 * once preparation has finished and stopping it if the run ends first. */
function runWithStallResume(
  pidFile: string,
  options: Omit<LoadOptions, "onPresentStart" | "signal">,
) {
  return runWithWatcher(
    (onPresentStart, signal) =>
      runLoad(SMALL, { ...options, onPresentStart, signal }),
    (ready, done) => resumeAfterStall(pidFile, ready, done),
  );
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

test("sign-up retries transient deadline refusals within a bound and fails at once on real ones", async () => {
  const retried: string[] = [];
  let calls = 0;
  const transient = [
    new HubRefusal("deadline-passed", "The request deadline has passed"),
    new HubRefusal("hub-busy", "busy"),
    new HubRefusal("rate-limited", "slow down"),
    new EnrollmentFailure("hub-unreachable", "The hub did not answer"),
  ];
  await expect(
    retryJoin(
      "host-01",
      async ({ attempt }) => {
        calls = attempt;
        const next = transient[attempt - 1];
        if (next) throw next;
        return "joined";
      },
      {
        retryDelayMs: 0,
        sleep: async () => undefined,
        onRetry(error) {
          retried.push((error as { code?: string }).code ?? "unknown");
        },
      },
    ),
  ).resolves.toBe("joined");
  expect(calls).toBe(5);
  expect(retried).toEqual([
    "deadline-passed",
    "hub-busy",
    "rate-limited",
    "hub-unreachable",
  ]);

  // Real refusals are never retried.
  for (const permanent of [
    new HubRefusal("unauthorized", "denied"),
    new HubRefusal("host-conflict", "duplicate"),
    new HubRefusal("invalid-request", "bad"),
    new EnrollmentFailure("join-denied", "denied"),
  ]) {
    let seen = 0;
    await expect(
      retryJoin(
        "host-01",
        async () => {
          seen += 1;
          throw permanent;
        },
        { retryDelayMs: 0, sleep: async () => undefined },
      ),
    ).rejects.toThrow(permanent.message);
    expect(seen).toBe(1);
  }

  // Persistent deadline refusals stop at the attempt bound with a clear sentence.
  await expect(
    retryJoin(
      "host-01",
      async () => {
        throw new HubRefusal(
          "deadline-passed",
          "The request deadline has passed",
        );
      },
      { maxAttempts: 3, retryDelayMs: 0, sleep: async () => undefined },
    ),
  ).rejects.toThrow(
    "host-01 did not finish sign-up within 30000 ms (3 attempts): The request deadline has passed",
  );

  // Wall-clock expiry stops even before maxAttempts.
  let clock = 0;
  await expect(
    retryJoin(
      "host-02",
      async () => {
        clock += 50;
        throw new HubRefusal(
          "deadline-passed",
          "The request deadline has passed",
        );
      },
      {
        withinMs: 40,
        maxAttempts: 5,
        now: () => clock,
        sleep: async () => undefined,
      },
    ),
  ).rejects.toThrow(
    "host-02 did not finish sign-up within 40 ms (1 attempt): The request deadline has passed",
  );

  // A slow attempt that succeeds after the wall-clock deadline is rejected and
  // its cancellation signal is aborted.
  let slowSignalAborted = false;
  await expect(
    retryJoin(
      "host-03",
      async ({ signal }) => {
        signal.addEventListener("abort", () => {
          slowSignalAborted = true;
        });
        await Bun.sleep(80);
        return "too-late";
      },
      { withinMs: 30, maxAttempts: 3 },
    ),
  ).rejects.toThrow(
    "host-03 did not finish sign-up within 30 ms (1 attempt): deadline elapsed",
  );
  expect(slowSignalAborted).toBe(true);

  // Slow cleanup in onRetry is also cancelled at the shared deadline.
  let cleanupAborted = false;
  await expect(
    retryJoin(
      "host-04",
      async () => {
        throw new HubRefusal(
          "deadline-passed",
          "The request deadline has passed",
        );
      },
      {
        withinMs: 35,
        maxAttempts: 3,
        async onRetry(_error, { signal }) {
          signal.addEventListener("abort", () => {
            cleanupAborted = true;
          });
          await Bun.sleep(100);
        },
      },
    ),
  ).rejects.toThrow(
    "host-04 did not finish sign-up within 35 ms (1 attempt): The request deadline has passed",
  );
  expect(cleanupAborted).toBe(true);
});

test("the approval wait ends on real wall time even when the fake clock stands still", async () => {
  let now = 0;
  const sleep = boundedApprovalSleep(
    "host-01",
    async () => false,
    50,
    () => now,
    async (ms) => {
      now += ms;
    },
  );
  await sleep();
  await sleep();
  await sleep();
  await expect(sleep()).rejects.toThrow(
    "host-01 was not approved within 50 ms",
  );
});

test("the stall watcher waits for preparation, aborts cleanly, and bounds a missing stall", async () => {
  using dir = faultDir();
  const pidFile = join(dir.path, "pid");

  // Preparation does not spend the stall deadline.
  const ready = Promise.withResolvers<void>();
  const done = new AbortController();
  const waiting = resumeAfterStall(pidFile, ready.promise, done.signal, {
    preparationWithinMs: 500,
    stallWithinMs: 40,
  });
  await Bun.sleep(60);
  expect(await settled(waiting)).toBe(false);
  done.abort();
  await waiting;

  // Missing stall after preparation ends fails with a clear sentence.
  await expect(
    resumeAfterStall(pidFile, Promise.resolve(), new AbortController().signal, {
      stallWithinMs: 30,
    }),
  ).rejects.toThrow(`the Hub did not stall within 30 ms: no pid in ${pidFile}`);

  // Preparation that never reaches the measured run fails with a clear sentence.
  await expect(
    resumeAfterStall(
      pidFile,
      new Promise(() => undefined),
      new AbortController().signal,
      { preparationWithinMs: 30, stallWithinMs: 30 },
    ),
  ).rejects.toThrow("preparation did not reach the measured run within 30 ms");

  // A failing watcher cancels a still-running load immediately with no
  // unhandled rejection.
  let loadCancelled = false;
  await expect(
    runWithWatcher(
      async (onReady, signal) => {
        onReady();
        const { promise, reject } = Promise.withResolvers<never>();
        signal.addEventListener(
          "abort",
          () => {
            loadCancelled = true;
            reject(signal.reason);
          },
          { once: true },
        );
        return await promise;
      },
      (readyPromise, doneSignal) =>
        resumeAfterStall(pidFile, readyPromise, doneSignal, {
          stallWithinMs: 30,
        }),
    ),
  ).rejects.toThrow(`the Hub did not stall within 30 ms: no pid in ${pidFile}`);
  expect(loadCancelled).toBe(true);
});

test("a host sign-up that passes the Hub's deadline on join and redeem is tried again without leaving an orphan", async () => {
  await withProgram(async (program) => {
    const overrides = logIn(program.config);
    program.clock.set(-360_000);
    program.run("provision", overrides);
    await program.serve(() => Promise.resolve(), { overrides });
    program.clock.set(0);
    let attempts = 0;
    await program.serve(
      async ({ host }) => {
        await joinHost(program, host, "host-01", ["sample/widgets"], {
          onAttempt(attempt) {
            attempts = attempt;
          },
        });
        const enrolled = await administer<{ status: string }[]>(
          program,
          "hosts",
        );
        expect(
          enrolled.filter(({ status }) => status === "active"),
        ).toHaveLength(1);
        // Attempt 2 durably committed its enrollment before `deadline-passed`
        // was returned, so cleanup must have revoked that orphaned enrollment.
        expect(
          enrolled.filter(({ status }) => status === "revoked"),
        ).toHaveLength(1);
      },
      {
        overrides,
        preload: FAULT_PRELOAD,
        env: { JIG_TEST_HUB_FAULT: "expire-signup" },
      },
    );
    // Attempt 1 expires on /v1/join (2 s challenge deadline), attempt 2
    // commits /v1/join-redeem then expires (5 s path deadline) and revokes the
    // orphaned enrollment, and attempt 3 finishes sign-up cleanly.
    expect(attempts).toBe(3);
  });
}, 30_000);

test("a stalled Hub's late renewal does not fail the small run", async () => {
  using dir = faultDir();
  const pidFile = join(dir.path, "pid");
  const measured = await runWithStallResume(pidFile, {
    hub: {
      preloads: [FAULT_PRELOAD],
      env: {
        JIG_TEST_HUB_FAULT: "stall",
        JIG_TEST_HUB_PID: pidFile,
      },
    },
  });
  expect(countProblems(measured.counts)).toEqual([]);
  expect(measured.costs.lateRenewals).toBeGreaterThan(0);
}, 90_000);

test("a late first renewal still holds the usage reports back", async () => {
  // The held host's first renewal is the last one the reports wait for: a
  // late answer to it must not let them close its attempt before it renews.
  using dir = faultDir();
  const pidFile = join(dir.path, "pid");
  const measured = await runWithStallResume(pidFile, {
    holdFirstRenewalMs: (SMALL.burstSeconds * 1_000) / 2,
    hub: {
      preloads: [FAULT_PRELOAD],
      env: {
        JIG_TEST_HUB_FAULT: "stall",
        JIG_TEST_HUB_FAULT_HOSTS: String(SMALL.hosts),
        JIG_TEST_HUB_PID: pidFile,
      },
    },
  });
  expect(countProblems(measured.counts)).toEqual([]);
  expect(measured.costs.lateRenewals).toBeGreaterThan(0);
}, 90_000);

test("a reset host connection is tried again before the run ends", async () => {
  using dir = faultDir();
  const pidFile = join(dir.path, "pid");
  const measured = await runWithStallResume(pidFile, {
    hub: {
      preloads: [FAULT_PRELOAD],
      env: {
        JIG_TEST_HUB_FAULT: "reset",
        JIG_TEST_HUB_PID: pidFile,
      },
    },
  });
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
