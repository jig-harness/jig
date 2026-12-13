// Bun `[test] preload` adapter for test-reap-children.ts: as tests run,
// capture the identities of this process's descendants, and after the last
// test kill every descendant a test left running, captured ones init or a
// subreaper has since adopted included, and say so on stderr, because a leak
// is a test defect worth seeing even when the run passed. The capture runs
// every CAPTURE_INTERVAL_MS while tests run, from a timer that does not keep
// the process alive, and after a test when the last capture is older than
// that, so a suite of thousands of short tests does not read the process
// table thousands of times, and a tree that lives longer than the interval is
// captured while its parent links still exist. A tree orphaned within one
// interval is never captured; in a `--parallel` worker, which leads its own
// process group, the reap still finds it by that group. A capture also drops the
// identities it shows gone, so the record holds what may still be running
// rather than every process the suite ever started. A preload-scope
// `afterAll` runs once per test process (each `--parallel` worker loads the
// preloads), including when tests failed. It does not run when the process
// is killed by a signal (the same residual test-tmpdir-bun-preload.ts
// records), which a scheduled host sweep covers. The hooks carry their own
// timeout rather than inheriting the runner's (5 s for a bare `bun test`),
// which one process-table read and the reap's own deadline can outlast.
import { afterAll, afterEach } from "bun:test";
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

interface SpawnActivityState {
  installed: boolean;
  hasSpawned: boolean;
  liveAsyncChildren: number;
  onActivity: () => void;
}

const activityKey = Symbol.for("jig.test-reap.spawn-activity");
const globals = globalThis as typeof globalThis & {
  [activityKey]?: SpawnActivityState;
};

function hasActiveWork(): boolean {
  return activity.liveAsyncChildren > 0 || captured.size > 0;
}

function capture(): Promise<unknown> {
  if (!hasActiveWork()) return Promise.resolve();
  captureCalls++;
  capturing ??= recordDescendants(process.pid, captured)
    .catch((error) =>
      swallow(error, "a missed capture is retried next interval"),
    )
    .finally(() => {
      lastCapture = currentMs();
      capturing = null;
      if (!hasActiveWork() && sampler !== null) {
        clearInterval(sampler);
        sampler = null;
      }
    });
  return capturing;
}

function ensureSampler(): void {
  if (sampler !== null || !hasActiveWork()) return;
  sampler = setInterval(() => void capture(), CAPTURE_INTERVAL_MS);
  sampler.unref();
}

const activity: SpawnActivityState = globals[activityKey] ?? {
  installed: false,
  hasSpawned: false,
  liveAsyncChildren: 0,
  onActivity: ensureSampler,
};
activity.onActivity = ensureSampler;
globals[activityKey] = activity;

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
  };
  (promise as PromiseLike<unknown>).then(done, done);
}

type ShellCallable = (...args: unknown[]) => unknown;
function observeShell(shell: ShellCallable): ShellCallable {
  return new Proxy(shell, {
    apply(target, receiver, args) {
      const result: unknown = Reflect.apply(target, receiver, args);
      if (!fixtureObserverActive()) {
        activity.hasSpawned = true;
        trackAsyncPromise(result);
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

function installSpawnObserver(): void {
  if (activity.installed) return;
  activity.installed = true;
  const origSpawn = Bun.spawn.bind(Bun);
  const origSpawnSync = Bun.spawnSync.bind(Bun);
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
    const child = origSpawn(...args);
    if (!fixtureObserverActive()) {
      activity.hasSpawned = true;
      trackAsyncPromise(child?.exited);
    }
    return child;
  }) as typeof Bun.spawn;
  Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) => {
    if (!fixtureObserverActive()) activity.hasSpawned = true;
    return origSpawnSync(...args);
  }) as typeof Bun.spawnSync;
  Bun.$ = observeShell(Bun.$ as unknown as ShellCallable) as typeof Bun.$;
}

installSpawnObserver();

// What the captures have recorded so far, read-only: a test that orphans a
// process on purpose waits until the record names it rather than for a
// fixed time.
Object.defineProperty(globalThis, Symbol.for("jig.test-reap.captured"), {
  configurable: true,
  value: () => [...captured.values()],
});

// Read-only telemetry for tests asserting idle workers skip process-table polls.
Object.defineProperty(globalThis, Symbol.for("jig.test-reap.stats"), {
  configurable: true,
  value: () => ({
    hasSpawned: activity.hasSpawned,
    liveAsyncChildren: activity.liveAsyncChildren,
    captureCalls,
  }),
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
  if (hasActiveWork() && currentMs() - lastCapture >= CAPTURE_INTERVAL_MS)
    await capture();
}, HOOK_TIMEOUT_MS);

afterAll(async () => {
  if (sampler !== null) {
    clearInterval(sampler);
    sampler = null;
  }
  await capturing;
  if (!activity.hasSpawned && captured.size === 0) return;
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
