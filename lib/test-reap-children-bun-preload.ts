// Bun `[test] preload` adapter for test-reap-children.ts: as tests run,
// capture the identities of this process's descendants, and after the last
// test kill every descendant a test left running, captured ones init or a
// subreaper has since adopted included, and say so on stderr, because a leak
// is a test defect worth seeing even when the run passed. The capture runs
// every CAPTURE_INTERVAL_MS while tests run, from a timer that does not keep
// the process alive, and after a test when the last capture is older than
// that, so a suite of thousands of short tests does not read the process
// table thousands of times, and a tree that lives longer than the interval is
// captured while its parent links still exist. The timer stops a capture
// interval after a launch, except while a launcher this realm cannot observe
// can still start a process: a shell a test applied, or a worker it created,
// which holds the sampler until it exits and one interval past, so a tree the
// shell or worker starts later, even in the worker's last interval, is
// captured too, rather than only what the final scan finds under the test
// process. A tree orphaned within one interval is never captured; in a
// `--parallel` worker, which leads its own process group, the reap still
// finds it by that group. A capture also drops the identities it shows gone,
// so the record holds what may still be running rather than every process
// the suite ever started. A preload-scope
// `afterAll` runs once per test process (each `--parallel` worker loads the
// preloads), including when tests failed. It does not run when the process
// is killed by a signal (the same residual test-tmpdir-bun-preload.ts
// records), which a scheduled host sweep covers. The hooks carry their own
// timeout rather than inheriting the runner's (5 s for a bare `bun test`),
// which one process-table read and the reap's own deadline can outlast.
import { afterAll, afterEach } from "bun:test";
import { writeFileSync } from "node:fs";
import { swallow } from "../plugin/shared/errors.ts";
import { fixtureObserverActive } from "../plugin/shared/fixture-observer.ts";
import {
  recordDescendants,
  reapSurvivingDescendants,
} from "./test-reap-children.ts";
import { currentMs } from "../plugin/shared/time.ts";

const CAPTURE_INTERVAL_MS = 2_000;
const HOOK_TIMEOUT_MS = 30_000;
const captured = new Map<string, { pid: number; start: string }>();
let lastCapture = 0;
let capturing: Promise<unknown> | null = null;
let sampler: ReturnType<typeof setInterval> | null = null;
let captureCalls = 0;
let reapCalls = 0;
let lastLaunch = 0;
/** When a created worker last exited: the sampler drains one interval past it. */
let lastWorkerExit = 0;

interface SpawnActivityState {
  installed: boolean;
  hasSpawned: boolean;
  liveAsyncChildren: number;
  /** A shell template was applied, whose run this realm cannot observe. */
  shellApplied: boolean;
  /** Workers this realm created and has not seen exit: their launches bypass it. */
  liveWorkers: number;
  onActivity: () => void;
}

const activityKey = Symbol.for("jig.test-reap.spawn-activity");
const globals = globalThis as typeof globalThis & {
  [activityKey]?: SpawnActivityState;
};

/** True once a launch happened; an idle worker never reads the process table. */
function reading(): boolean {
  return activity.hasSpawned;
}

function stopSamplerIfIdle(): void {
  if (
    sampler === null ||
    activity.liveAsyncChildren > 0 ||
    captured.size > 0 ||
    // A shell's execution is unobservable here, so its sampler stays until
    // teardown rather than risk missing the descendants it starts.
    activity.shellApplied ||
    // A live worker's launches are unobservable here, so its sampler runs
    // until it exits rather than a capture interval after this realm's launch.
    activity.liveWorkers > 0 ||
    // A worker's last launches are unobservable here too, so the sampler
    // drains one capture interval past its exit and names what it started in
    // that interval before it left the tree.
    currentMs() - lastWorkerExit < CAPTURE_INTERVAL_MS ||
    currentMs() - lastLaunch < CAPTURE_INTERVAL_MS
  )
    return;
  clearInterval(sampler);
  sampler = null;
}

function capture(): Promise<unknown> {
  if (!reading()) return Promise.resolve();
  captureCalls++;
  capturing ??= recordDescendants(process.pid, captured)
    .catch((error) =>
      swallow(error, "a missed capture is retried next interval"),
    )
    .finally(() => {
      lastCapture = currentMs();
      capturing = null;
      stopSamplerIfIdle();
    });
  return capturing;
}

function ensureSampler(): void {
  if (sampler !== null || !reading()) return;
  sampler = setInterval(() => void capture(), CAPTURE_INTERVAL_MS);
  sampler.unref();
}

const activity: SpawnActivityState = globals[activityKey] ?? {
  installed: false,
  hasSpawned: false,
  liveAsyncChildren: 0,
  shellApplied: false,
  liveWorkers: 0,
  onActivity: ensureSampler,
};
activity.shellApplied ??= false;
activity.liveWorkers ??= 0;
activity.onActivity = ensureSampler;
globals[activityKey] = activity;

/** Note a launch and start polling; one poll interval after it, an idle worker stops. */
function noteLaunch(): void {
  activity.hasSpawned = true;
  lastLaunch = currentMs();
  ensureSampler();
}

/**
 * Count a worker as live until it exits, so polling outlasts the one
 * interval a launch in this realm buys and still captures what the worker
 * starts later. A worker whose exit cannot be observed stays counted, which
 * keeps polling until teardown: an extra process-table read is the
 * recoverable mistake, a missed leak is not.
 */
function noteWorkerLifetime(worker: object): void {
  activity.liveWorkers++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activity.liveWorkers = Math.max(0, activity.liveWorkers - 1);
    // The worker's launches in its final interval bypass this realm, so the
    // sampler keeps running one interval past its exit: a capture still names
    // the process it started there before that process leaves the tree.
    lastWorkerExit = currentMs();
    stopSamplerIfIdle();
  };
  const emitter = worker as {
    once?: (event: string, listener: () => void) => unknown;
    addEventListener?: (event: string, listener: () => void) => unknown;
  };
  if (typeof emitter.once === "function")
    emitter.once.call(worker, "exit", release);
  else if (typeof emitter.addEventListener === "function")
    emitter.addEventListener.call(worker, "exit", release);
}

function trackAsyncPromise(promise: unknown): void {
  if (
    promise === null ||
    typeof promise !== "object" ||
    typeof (promise as { then?: unknown }).then !== "function"
  )
    return;
  activity.liveAsyncChildren++;
  activity.onActivity();
  const done = () => {
    activity.liveAsyncChildren = Math.max(0, activity.liveAsyncChildren - 1);
    stopSamplerIfIdle();
  };
  (promise as PromiseLike<unknown>).then(done, done);
}

type ShellCallable = (...args: unknown[]) => unknown;
function observeShell(shell: ShellCallable): ShellCallable {
  return new Proxy(shell, {
    apply(target, receiver, args) {
      const result: unknown = Reflect.apply(target, receiver, args);
      // Building a Bun shell promise does not run it, and subscribing to its
      // `then` would start it before the caller configures or awaits it, so
      // only note the launch and poll until teardown.
      if (!fixtureObserverActive()) {
        activity.shellApplied = true;
        noteLaunch();
      }
      return result;
    },
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const configured: unknown = Reflect.apply(value, target, args);
        return typeof configured === "function"
          ? observeShell(configured as ShellCallable)
          : configured;
      };
    },
  });
}

/** Wrap a worker constructor: a worker thread may spawn through its own globals. */
function observeWorker(creator: unknown): unknown {
  if (typeof creator !== "function") return creator;
  return new Proxy(creator as new (...args: unknown[]) => object, {
    construct(target, args) {
      // A worker's own `Bun.spawn` cannot be observed from this realm, so a
      // created worker starts polling before it runs, and is counted as live
      // while it can still launch: this realm's captures read the whole
      // process tree, including what the worker starts long afterwards.
      const observed = !fixtureObserverActive();
      if (observed) noteLaunch();
      const worker = Reflect.construct(target, args, target) as object;
      if (observed) noteWorkerLifetime(worker);
      return worker;
    },
  });
}

function installSpawnObserver(): void {
  if (activity.installed) return;
  activity.installed = true;
  const origSpawn = Bun.spawn.bind(Bun);
  const origSpawnSync = Bun.spawnSync.bind(Bun);
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
    const child = origSpawn(...args);
    if (!fixtureObserverActive()) {
      noteLaunch();
      trackAsyncPromise(child?.exited);
    }
    return child;
  }) as typeof Bun.spawn;
  Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) => {
    if (!fixtureObserverActive()) noteLaunch();
    return origSpawnSync(...args);
  }) as typeof Bun.spawnSync;
  Bun.$ = observeShell(Bun.$ as unknown as ShellCallable) as typeof Bun.$;
  const globalsWithWorker = globalThis as { Worker?: unknown };
  globalsWithWorker.Worker = observeWorker(globalsWithWorker.Worker);
  try {
    const workers = require("node:worker_threads") as { Worker?: unknown };
    workers.Worker = observeWorker(workers.Worker);
  } catch (error) {
    swallow(error, "could not observe worker threads");
  }
}

installSpawnObserver();

// What the captures have recorded so far, read-only: a test that orphans a
// process on purpose waits until the record names it rather than for a
// fixed time.
Object.defineProperty(globalThis, Symbol.for("jig.test-reap.captured"), {
  configurable: true,
  value: () => [...captured.values()],
});

/** The telemetry a test reads: the two table reads count capture and the teardown reap. */
function statsValue() {
  return {
    hasSpawned: activity.hasSpawned,
    liveAsyncChildren: activity.liveAsyncChildren,
    captureCalls,
    reapCalls,
  };
}

// Read-only telemetry for tests asserting idle workers skip process-table polls.
Object.defineProperty(globalThis, Symbol.for("jig.test-reap.stats"), {
  configurable: true,
  value: statsValue,
});

// Drop what a capture recorded about one pid, for a test that needs the
// uncaptured state however the sampler happened to be scheduled. It waits
// for a capture in flight first, whose snapshot may predate the caller and
// would put the pid back; a capture started after it reads the table as the
// caller left it. Callers await it.
Object.defineProperty(globalThis, Symbol.for("jig.test-reap.forget"), {
  configurable: true,
  value: async (pid: number) => {
    await capturing;
    for (const [key, entry] of captured)
      if (entry.pid === pid) captured.delete(key);
  },
});

afterEach(async () => {
  if (reading() && currentMs() - lastCapture >= CAPTURE_INTERVAL_MS)
    await capture();
}, HOOK_TIMEOUT_MS);

afterAll(async () => {
  if (sampler !== null) {
    clearInterval(sampler);
    sampler = null;
  }
  await capturing;
  // Always read the table once here: this realm only observes its own Bun
  // globals, and a worker thread can start a process through its own, so the
  // teardown scan is the safe fallback for an unrecorded launch.
  reapCalls++;
  // A test that asserts the teardown read writes the final telemetry here,
  // since the harness may not run an `exit` listener.
  if (process.env.JIG_TEST_REAP_STATS !== undefined)
    try {
      writeFileSync(
        process.env.JIG_TEST_REAP_STATS,
        JSON.stringify(statsValue()),
      );
    } catch (error) {
      swallow(error, "could not write the test-reap telemetry");
    }
  const report = await reapSurvivingDescendants(process.pid, {}, [
    ...captured.values(),
  ]);
  if (report === null) {
    console.error(
      "test-reap: the process table could not be read; processes a test left running were not reaped",
    );
    return;
  }
  if (report.signalled.length)
    console.error(
      `test-reap: killed ${report.signalled.length} process(es) a test left running (pid ${report.signalled.join(", ")})`,
    );
  if (report.unreadable.length)
    console.error(
      `test-reap: left ${report.unreadable.length} process(es) a test left running, whose identity could not be read (pid ${report.unreadable.join(", ")})`,
    );
  if (report.survived.length)
    console.error(
      `test-reap: ${report.survived.length} process(es) a test left running could not be confirmed stopped (pid ${report.survived.join(", ")})`,
    );
}, HOOK_TIMEOUT_MS);
