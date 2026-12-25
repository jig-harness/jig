/** Fixture launch interception. Only recursively participating Bun programs close their launch edges. */
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fixtureProgram, type LaunchOptions } from "./test-fixture-program.ts";
import {
  fixtureObserverActive,
  type ShellCallable,
  wrapShellTemplate,
} from "../plugin/shared/fixture-observer.ts";
import { errnoCode, failureFields, JigError } from "../plugin/shared/errors.ts";
import {
  encodeIdentity,
  isAliveSync,
  ownIdentity,
  type ProcessIdentity,
} from "../plugin/shared/liveness.ts";
import { log } from "../plugin/shared/log.ts";
import { ok } from "../plugin/shared/outcome.ts";
import {
  describeFixtureRegistry,
  type FixtureEnclosureIndex,
  recordFixtureNameChange,
  removeFixtureRegistration,
  removeIsolatedRegistrations,
  scopeName,
  unreadFixtureEnclosure,
  visitFixtureRegistryNames,
  withFixtureNameIndex,
} from "../packages/harness/src/shared/fixture-registry-index.ts";
import {
  exclusiveFixtureGcLock,
  gcAdmissionBusy,
  retryFixtureGcAdmission,
} from "../packages/harness/src/shared/gc-lock.ts";
import {
  FIXTURE_NODE_ENV,
  FIXTURE_REGISTRY_ENV,
  acknowledgeFixtureLaunch,
  beginFixtureLaunch,
  registerFixtureScope,
  type FixtureMembership,
  fixtureLockRoot,
  fixtureRegistryScopes,
  fixtureRetirementProof,
  readClosedFixtureMembership,
} from "../packages/harness/src/shared/test-fixture-registry.ts";

interface TrackingState {
  current?: FixtureMembership;
  installed: boolean;
  observing: boolean;
  trusted: boolean;
  started: boolean;
  startupEnv: Readonly<NodeJS.ProcessEnv>;
  /** Preload-scoped variables a child keeps unless it names its own. */
  childEnv: Record<string, string | undefined>;
  opaqueEdges: Map<string, FixtureMembership>;
}
const key = Symbol.for("jig.test-fixture-tracking");
const globals = globalThis as typeof globalThis & {
  [key: symbol]: TrackingState | undefined;
};
// Watch cycles reload modules in one process. Keep one interception layer and
// one membership context rather than wrapping the previous cycle's wrapper.
const state = globals[key] ?? {
  installed: false,
  observing: false,
  trusted: false,
  started: false,
  startupEnv: Object.freeze({ ...process.env }),
  childEnv: {},
  opaqueEdges: new Map<string, FixtureMembership>(),
};
state.opaqueEdges ??= new Map<string, FixtureMembership>();
state.childEnv ??= {};
globals[key] = state;

/** Variables a preload scoped that every later child inherits unless its test names its own. */
export function setChildEnv(env: Record<string, string | undefined>): void {
  state.childEnv = { ...env };
}

/** The home-var that makes a scoped variable apply only while the child keeps the preload's home. */
const SCOPED_HOME_VARS: ReadonlyArray<readonly [string, string]> = [
  ["JIG_STATE_DIR", "JIG_STATE_DIR_HOME"],
  ["JIG_DEFAULT_LEDGER_PATH", "JIG_DEFAULT_LEDGER_PATH_HOME"],
];

function childEnvironment(
  explicit: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...(explicit ?? state.startupEnv),
  };
  for (const [name, value] of Object.entries(state.childEnv)) {
    if (value === undefined) continue;
    if (env[name] === undefined || explicit === undefined) env[name] = value;
  }
  if (explicit !== undefined) {
    for (const [name, homeName] of SCOPED_HOME_VARS) {
      const own = explicit[name];
      if (
        own === undefined ||
        own.trim() === "" ||
        own === state.childEnv[name] ||
        Object.hasOwn(explicit, homeName)
      )
        continue;
      // The test named this child's state directory itself, so the home witness
      // the preload scoped does not suppress it.
      delete env[homeName];
    }
  }
  return env;
}
function inherited(): FixtureMembership | undefined {
  const registry = process.env[FIXTURE_REGISTRY_ENV];
  const node = process.env[FIXTURE_NODE_ENV];
  return registry &&
    isAbsolute(registry) &&
    node &&
    /^[a-f0-9-]{36}$/.test(node)
    ? { registry, node }
    : undefined;
}
function must<T>(
  result:
    | { ok: true; value: T }
    | { ok: false; failure: { reason: string; cause?: unknown } },
): T {
  if (!result.ok)
    throw new JigError("fixture-registration", result.failure.reason, {
      cause: result.failure.cause,
    });
  return result.value;
}
/** Bootstrap executes before the child program, closing its pending launch edge first. */
function acknowledgeTrackedFixture(): void {
  const membership = inherited();
  // A run that ended took its registration with it; a child that outlived it
  // starts one of its own at its first scope.
  if (!membership || !existsSync(membership.registry)) return;
  const acknowledged = acknowledgeFixtureLaunch(membership);
  // It can also leave between the look above and the acknowledgement.
  if (!acknowledged.ok && !existsSync(membership.registry)) return;
  const trusted = must(acknowledged);
  state.current = membership;
  state.trusted = trusted;
  state.started = true;
  if (trusted) install();
}
/** A refused registration the scope survives as report-only, with its warning printed. */
function staysReportOnly(
  failure: { cause?: unknown; code: string; reason: string },
  fresh: boolean,
  root: string,
): boolean {
  const { cause, code, reason } = failure;
  const errno = (cause as NodeJS.ErrnoException | undefined)?.code;
  // The live owner still protects the root, and without durable
  // membership the scratch collector leaves it report-only.
  const busy = gcAdmissionBusy(cause) || errno?.startsWith("SQLITE_BUSY");
  if (
    fresh &&
    (busy ||
      code === "fixture-registry-full" ||
      code === "fixture-stale-collector")
  ) {
    const size = busy
      ? ` (${describeFixtureRegistry()}; if this repeats, run jig gc --kind scratch --collect)`
      : "";
    console.warn(
      `[test-fixtures] ${reason}${size}; the scope remains report-only: ${root}`,
    );
    return true;
  }
  if (!["EROFS", "EACCES", "EPERM"].includes(errno ?? "")) return false;
  console.warn(
    `[test-fixtures] ${reason}; the scope remains report-only: ${root}`,
    ...(cause === undefined ? [] : [cause]),
  );
  return true;
}
/** A run's exit starts no further attempt after this; what it leaves is a collection's. */
const RELEASE_WAIT_MS = 2000;
/** How long one attempt waits for another process's index update. */
const RELEASE_BUSY_MS = 500;
const ENCLOSURE_MS = 1000;
/** Also a scope file being published, whose temporary name goes on after this. */
const SCOPE_NAME = /^scope-[0-9a-f]{64}\.json/;

function ancestors(directory: string): string[] {
  const parent = dirname(directory);
  return parent === directory ? [directory] : [directory, ...ancestors(parent)];
}

/**
 * Which registrations hold a root at or above `roots`, read from the names of
 * their scope files, which carry a hash of the root. A folder that cannot be
 * listed, or a read past its bound, leaves the answer incomplete.
 */
function registeredAround(
  store: string,
  roots: string[],
  deadline = performance.now() + ENCLOSURE_MS,
): FixtureEnclosureIndex {
  const wanted = new Map(
    roots
      .flatMap((root) => ancestors(resolve(root)))
      .map((directory) => [scopeName(directory), directory]),
  );
  const around = unreadFixtureEnclosure();
  const holds = (registry: string): void => {
    for (const entry of readdirSync(registry)) {
      const root = wanted.get(SCOPE_NAME.exec(entry)?.[0] ?? "");
      if (root === undefined) continue;
      const holders = around.roots.get(root) ?? new Set<string>();
      around.roots.set(root, holders.add(registry));
    }
  };
  const listed = visitFixtureRegistryNames(store, (name) => {
    if (performance.now() > deadline) return false;
    try {
      holds(join(store, name));
      return true;
    } catch (error) {
      const code = errnoCode(error);
      return code === "ENOENT" || code === "ENOTDIR";
    }
  });
  around.complete = listed;
  return around;
}

/**
 * Retire the registration this process made, once its scope is removed. The
 * collector's own proof decides, with this process counted as ended: a root
 * that exists, a child that still runs or a launch without its child's
 * acknowledgement keeps it. `closed` says that every launch was accounted for.
 */
function releaseFixtureRegistration(
  root: string,
  { registry }: FixtureMembership,
): { retired: boolean; closed: boolean } {
  const kept = { retired: false, closed: false };
  const store = dirname(registry);
  const own = encodeIdentity(ownIdentity());
  const check = (identity: ProcessIdentity) =>
    encodeIdentity(identity) === own
      ? ok({ state: "dead" as const, reason: "this process has ended its run" })
      : isAliveSync(identity);
  try {
    // Read before the lock: a scope root is always a new directory, so none
    // registered after this one ended can enclose it.
    let around: FixtureEnclosureIndex | undefined;
    const scopes = fixtureRegistryScopes(registry);
    const roots = scopes.ok ? scopes.value.map((scope) => scope.root) : [];
    const ended = (): boolean =>
      fixtureRetirementProof(
        registry,
        check,
        () => (around ??= registeredAround(store, roots)),
      ).state === "dead";
    if (!ended()) return kept;
    const isolated: string[] = [];
    const released = retryFixtureGcAdmission(
      () =>
        withFixtureNameIndex(
          store,
          (index) => {
            if (!ended()) return kept;
            const closed = readClosedFixtureMembership(root, registry).ok;
            removeFixtureRegistration(registry, (path) => isolated.push(path));
            index.remove(basename(registry));
            recordFixtureNameChange(index, store);
            return { retired: true, closed };
          },
          (body) => exclusiveFixtureGcLock(fixtureLockRoot(store), body),
          RELEASE_BUSY_MS,
        ),
      RELEASE_WAIT_MS,
    );
    removeIsolatedRegistrations(isolated);
    if (released.ok) return released.value;
    log.debug("A finished test run left its fixture registration", {
      registry,
      reason: released.failure.reason,
    });
  } catch (error) {
    log.debug("A finished test run left its fixture registration", {
      registry,
      ...failureFields(error),
    });
  }
  return kept;
}

/** The membership a new scope joins; one whose registration left with its ended run is none. */
function enclosingMembership(): FixtureMembership | undefined {
  const parent = state.current ?? inherited();
  return parent && existsSync(parent.registry) ? parent : undefined;
}
/**
 * Register every scope, including scopes manually nested by tests. Returns
 * what takes the registration away again once a scope that made one is
 * removed; a scope that joined another's registration leaves it to that one.
 */
export function trackFixtureScope(root: string, startup = false): () => void {
  let parent = enclosingMembership();
  const rootStartup = !parent && !state.started && startup;
  state.started = true;
  let registration = registerFixtureScope(root, parent);
  if (parent && !registration.ok && !existsSync(parent.registry)) {
    parent = undefined;
    registration = registerFixtureScope(root);
  }
  if (!registration.ok && staysReportOnly(registration.failure, !parent, root))
    return () => undefined;
  const membership = must(registration);
  // A helper called halfway through a program cannot account for children
  // started before interception. Only the runner's initial preload claims
  // startup coverage; a late first scope remains explicitly incomplete.
  if (!parent && !rootStartup)
    must(beginFixtureLaunch(membership, false, "prior-work"));
  state.current = membership;
  if (rootStartup) state.trusted = true;
  // A late or opaque realm cannot reconstruct Bun's startup environment.
  // Its durable unknown membership keeps scratch safe without changing its
  // native spawn behavior, even if a later helper claims startup coverage.
  if (state.trusted) install();
  if (parent) return () => undefined;
  return () => {
    const { retired, closed } = releaseFixtureRegistration(root, membership);
    if (!retired || state.current?.registry !== membership.registry) return;
    delete state.current;
    // A watch cycle's next scope can still claim startup coverage when every
    // launch so far was accounted for and has ended.
    if (closed) state.started = false;
  };
}
type Launch = { command: string[]; options: LaunchOptions; arrayForm: boolean };
function launchArguments(args: unknown[]): Launch | null {
  const arrayForm = Array.isArray(args[0]);
  const options = (arrayForm ? args[1] : args[0]) as LaunchOptions | undefined;
  const command = arrayForm ? args[0] : options?.cmd;
  if (
    !Array.isArray(command) ||
    !command.every((part) => typeof part === "string")
  )
    return null;
  return { command: [...command], options: { ...options }, arrayForm };
}
/**
 * Record an opaque launch once per `(registry, parent, reason)`. One durable
 * opaque node already marks the registration's proof as unverified and lets any
 * nested child read `state: "opaque"`, so reusing it eliminates per-spawn lock
 * and file churn on native subprocesses (`git`, `gh`, `sh`, `bun --version`).
 */
/** The most opaque launches one watch process remembers, so a long watch cannot grow without bound. */
const OPAQUE_EDGE_CAP = 1024;
function ensureOpaqueEdge(
  parent: FixtureMembership,
  opaqueReason: "native" | "prior-work" = "native",
): FixtureMembership {
  const cacheKey = `${parent.registry}\0${parent.node}\0${opaqueReason}`;
  const existing = state.opaqueEdges.get(cacheKey);
  if (existing !== undefined) return existing;
  if (state.opaqueEdges.size >= OPAQUE_EDGE_CAP) state.opaqueEdges.clear();
  const created = must(beginFixtureLaunch(parent, false, opaqueReason));
  state.opaqueEdges.set(cacheKey, created);
  return created;
}

function opaqueLaunch(): void {
  if (!state.current) state.started = true;
  if (state.current && !fixtureObserverActive())
    ensureOpaqueEdge(state.current, "native");
}
function install(): void {
  if (state.installed) return;
  state.installed = true;
  const nativeSpawn = Bun.spawn.bind(Bun);
  const nativeSync = Bun.spawnSync.bind(Bun);
  Bun.$ = wrapShellTemplate(
    Bun.$ as unknown as ShellCallable,
    opaqueLaunch,
  ) as typeof Bun.$;
  globalThis.Worker = new Proxy(globalThis.Worker, {
    construct(target, args, newTarget) {
      opaqueLaunch();
      return Reflect.construct(target, args, newTarget);
    },
  });
  // Bun's node adapter captures its native worker constructor separately.
  // Replace the CommonJS export before fixture modules import its binding.
  const workers: typeof import("node:worker_threads") = require("node:worker_threads");
  workers.Worker = new Proxy(workers.Worker, {
    construct(target, args, newTarget) {
      opaqueLaunch();
      return Reflect.construct(target, args, newTarget);
    },
  });
  const wrap =
    (original: (...args: unknown[]) => unknown) =>
    (...args: unknown[]): unknown => {
      if (state.observing || fixtureObserverActive()) return original(...args);
      if (!state.current) {
        // Between two scopes nothing records this launch.
        state.started = true;
        return original(...args);
      }
      const launch = launchArguments(args);
      if (!launch) {
        ensureOpaqueEdge(state.current, "native");
        return original(...args);
      }
      // Bun's implicit environment is its startup snapshot. Node's adapter
      // supplies its live environment explicitly, which stays explicit here.
      // Copy outside observer admission so user-supplied getters still have
      // their own launches registered.
      const effective = {
        ...launch.options,
        env: childEnvironment(launch.options.env),
      };
      // Lock/identity probes are observers, never fixture programs. They run
      // before launch and cannot recursively acquire membership of themselves.
      state.observing = true;
      let edge: FixtureMembership;
      let rewritten: string[] | null;
      try {
        rewritten = fixtureProgram(
          launch.command,
          effective,
          state.current.registry,
        );
        edge =
          rewritten !== null
            ? must(beginFixtureLaunch(state.current, true))
            : ensureOpaqueEdge(state.current, "native");
      } finally {
        state.observing = false;
      }
      const options = {
        ...effective,
        env: {
          ...effective.env,
          [FIXTURE_REGISTRY_ENV]: edge.registry,
          [FIXTURE_NODE_ENV]: edge.node,
        },
      };
      const command = rewritten ?? launch.command;
      // Even a throwing launch retains its pending edge: a partial platform
      // spawn must never become an invented no-child completion witness.
      return launch.arrayForm
        ? original(command, options)
        : original({ ...options, cmd: command });
    };
  Bun.spawn = wrap(
    nativeSpawn as (...args: unknown[]) => unknown,
  ) as typeof Bun.spawn;
  Bun.spawnSync = wrap(
    nativeSync as (...args: unknown[]) => unknown,
  ) as typeof Bun.spawnSync;
}

// The same statically imported module is the child bootstrap. Root test
// preloads have no inherited edge; injected child preloads acknowledge it
// before their program imports or executes fixture code.
acknowledgeTrackedFixture();
