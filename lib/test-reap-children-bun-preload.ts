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
//
// Whether anything ran before this preload is read from the runtime's module
// registry, which holds every module evaluated so far whatever loaded it (a
// `bunfig.toml`, `--config`, `--preload`, BUN_OPTIONS). Only built-in modules
// are imported statically, so the registry is read before any repository
// module of this preload's own joins it; the rest load afterwards.
import { afterAll, afterEach } from "bun:test";
import { writeFileSync } from "node:fs";
import type { ShellCallable } from "../plugin/shared/fixture-observer.ts";
import type { ReapReport } from "./test-reap-children.ts";

/** Why the module registry could not be read, reported once `swallow` loads. */
let registryUnreadable: unknown;

/**
 * Whether a module was evaluated before this preload: a launch-capable module
 * ahead of the wrappers could start a child this realm never observes, so the
 * teardown read is kept whenever one was (or the registry cannot be read).
 */
function precededByModule(): boolean {
  try {
    const self = import.meta.path;
    return Object.keys(require.cache).some((path) => path !== self);
  } catch (error) {
    registryUnreadable = error;
    return true;
  }
}

const preceded = precededByModule();
const { swallow } = await import("../plugin/shared/errors.ts");
if (registryUnreadable !== undefined)
  swallow(
    registryUnreadable,
    "the module registry could not be read; keeping the teardown read",
  );
const { fixtureObserverActive, wrapShellTemplate } = await import(
  "../plugin/shared/fixture-observer.ts"
);
const { recordDescendants, reapSurvivingDescendants } = await import(
  "./test-reap-children.ts"
);
const { currentMs } = await import("../plugin/shared/time.ts");

const CAPTURE_INTERVAL_MS = 2_000;
const HOOK_TIMEOUT_MS = 30_000;
const captured = new Map<string, { pid: number; start: string }>();
let lastCapture = 0;
let capturing: Promise<unknown> | null = null;
let sampler: ReturnType<typeof setInterval> | null = null;
let captureCalls = 0;
let reapCalls = 0;
let reapSucceeded: boolean | null = null;
let lastLaunch = 0;
/** When a created worker last exited: the sampler drains one interval past it. */
let lastWorkerExit = 0;

interface SpawnActivityState {
  installed: boolean;
  hasSpawned: boolean;
  liveAsyncChildren: number;
  /** A shell template was applied, whose run this realm cannot observe. */
  shellApplied: boolean;
  /** Any worker thread was ever started in this realm: its launches bypass it. */
  workerStarted: boolean;
  /** Workers this realm created and has not seen exit: their launches bypass it. */
  liveWorkers: number;
  /** True when a spawn/worker wrapper could not be installed: fail closed and reap. */
  observerIncomplete: boolean;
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
  workerStarted: false,
  liveWorkers: 0,
  observerIncomplete: false,
  onActivity: ensureSampler,
};
activity.shellApplied ??= false;
activity.workerStarted ??= false;
activity.liveWorkers ??= 0;
activity.observerIncomplete ??= false;
activity.onActivity = ensureSampler;
globals[activityKey] = activity;

/** Note a launch and start polling; one poll interval after it, an idle worker stops. */
function noteLaunch(): void {
  activity.hasSpawned = true;
  lastLaunch = currentMs();
  activity.onActivity();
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

// Building a Bun shell promise does not run it, and subscribing to its
// `then` would start it before the caller configures or awaits it, so
// only note the launch and poll until teardown.
function noteShellApply(): void {
  if (fixtureObserverActive()) return;
  activity.shellApplied = true;
  noteLaunch();
}

/** Wrap a worker constructor: a worker thread may spawn through its own globals. */
function observeWorker(creator: unknown): unknown {
  if (typeof creator !== "function") {
    activity.observerIncomplete = true;
    return creator;
  }
  return new Proxy(creator as new (...args: unknown[]) => object, {
    construct(target, args) {
      // A worker's own `Bun.spawn` cannot be observed from this realm, so a
      // created worker starts polling before it runs, and is counted as live
      // while it can still launch: this realm's captures read the whole
      // process tree, including what the worker starts long afterwards.
      const observed = !fixtureObserverActive();
      if (observed) {
        activity.workerStarted = true;
        noteLaunch();
      }
      const worker = Reflect.construct(target, args, target) as object;
      if (observed) noteWorkerLifetime(worker);
      return worker;
    },
  });
}

/** Install one wrapper: a failure keeps observation incomplete and the teardown read. */
function install(what: string, apply: () => void): void {
  try {
    apply();
  } catch (error) {
    activity.observerIncomplete = true;
    swallow(error, `could not observe ${what}`);
  }
}

function installSpawnObserver(): void {
  if (activity.installed) return;
  activity.installed = true;
  if (preceded) activity.observerIncomplete = true;
  const origSpawn = Bun.spawn.bind(Bun);
  const origSpawnSync = Bun.spawnSync.bind(Bun);
  install("Bun.spawn", () => {
    Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
      const observed = !fixtureObserverActive();
      if (observed) noteLaunch();
      const child = origSpawn(...args);
      if (observed) trackAsyncPromise(child?.exited);
      return child;
    }) as typeof Bun.spawn;
  });
  install("Bun.spawnSync", () => {
    Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) => {
      if (!fixtureObserverActive()) noteLaunch();
      return origSpawnSync(...args);
    }) as typeof Bun.spawnSync;
  });
  install("Bun.$", () => {
    Bun.$ = wrapShellTemplate(
      Bun.$ as unknown as ShellCallable,
      noteShellApply,
    ) as typeof Bun.$;
  });
  const globalsWithWorker = globalThis as { Worker?: unknown };
  install("a global Worker", () => {
    globalsWithWorker.Worker = observeWorker(globalsWithWorker.Worker);
  });
  install("node:worker_threads", () => {
    const workers = require("node:worker_threads") as { Worker?: unknown };
    workers.Worker = observeWorker(workers.Worker);
  });
}

installSpawnObserver();

// What the captures have recorded so far, read-only: a test that orphans a
// process on purpose waits until the record names it rather than for a
// fixed time.
Object.defineProperty(globalThis, Symbol.for("jig.test-reap.captured"), {
  configurable: true,
  value: () => [...captured.values()],
});

/** Whether teardown must read the process table: only skipped when provably idle. */
function needsTeardownReap(): boolean {
  return (
    activity.hasSpawned ||
    activity.shellApplied ||
    activity.workerStarted ||
    activity.liveWorkers > 0 ||
    activity.liveAsyncChildren > 0 ||
    activity.observerIncomplete ||
    captured.size > 0
  );
}

/**
 * The telemetry a test reads: capture and teardown reap counts, plus whether
 * the teardown reap's process-table read succeeded (`null` when skipped).
 */
function statsValue() {
  return {
    hasSpawned: activity.hasSpawned,
    shellApplied: activity.shellApplied,
    workerStarted: activity.workerStarted,
    liveAsyncChildren: activity.liveAsyncChildren,
    captureCalls,
    reapCalls,
    reapSucceeded,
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

function writeTeardownStats(): void {
  if (process.env.JIG_TEST_REAP_STATS === undefined) return;
  try {
    writeFileSync(
      process.env.JIG_TEST_REAP_STATS,
      JSON.stringify(statsValue()),
    );
  } catch (error) {
    swallow(error, "could not write the test-reap telemetry");
  }
}

function reportReap(report: ReapReport | null): void {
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
}

afterAll(async () => {
  if (sampler !== null) {
    clearInterval(sampler);
    sampler = null;
  }
  await capturing;
  // Skip the teardown process-table read only when this test process provably
  // started no child, applied no shell template, and created no worker thread
  // (whose own globals can spawn unseen).
  const shouldReap = needsTeardownReap();
  if (!shouldReap) {
    writeTeardownStats();
    return;
  }
  const report = await reapSurvivingDescendants(process.pid, {}, [
    ...captured.values(),
  ]);
  reapCalls++;
  reapSucceeded = report !== null;
  writeTeardownStats();
  reportReap(report);
}, HOOK_TIMEOUT_MS);
