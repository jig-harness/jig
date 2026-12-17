/**
 * `jig hub serve`'s process: the portable core on Bun, with its database
 * through `bun:sqlite`, its three listeners, its timers and its worker
 * thread ([design/control-plane.md § Where it lives](../../../design/control-plane.md#where-it-lives)).
 *
 * It refuses to start when the settings file or the database directory is
 * readable by another user, opens the database in that directory, starts
 * the scheduled jobs' timers and the worker that runs them, installs the
 * reporter that writes each error the hub drops on purpose through its
 * observability port, binds the listeners and records what each bound in
 * `serve.json` in the database directory, which `jig doctor hub` reads. It
 * stops when its signal aborts, removes that record and puts back the
 * reporter it replaced.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../../shared/clock.ts";
import { type DropReporter, reportDroppedWith } from "../../shared/dropped.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentIso } from "../../shared/time.ts";
import { signalingStorage } from "../core/change-wait.ts";
import { hostChanges } from "../core/changes.ts";
import { syncViewerGrants } from "../core/feed-operations.ts";
import { feedRoute } from "../core/feed-routes.ts";
import { loadIdentity } from "../core/host-enrollment.ts";
import { DIRECTORY_PARTITION } from "../core/partitions.ts";
import { observedHostRoutes } from "../core/host-observed.ts";
import { beginQuarantine } from "../core/claims.ts";
import { restoreOwnerDisables } from "../core/owner-disables.ts";
import { hostRoutes } from "../core/host-routes.ts";
import { hostWorldReader } from "../core/world-host-read.ts";
import { worldReader } from "./world-reader.ts";
import { hubVersion } from "../host/version.ts";
import { BACKUP_EVERY_MS, BACKUP_JOB, DATABASE_FILE } from "./backup.ts";
import type { ObservabilityPort } from "../core/observability.ts";
import type { HubPorts } from "../core/ports.ts";
import type { SchedulingPort } from "../core/scheduling.ts";
import {
  emptyRoutes,
  type HubRoutes,
  listenerHandlers,
} from "../core/routes.ts";
import type { RequestHandler } from "../core/serving.ts";
import { REDRIVE_JOB, scheduleRedrive } from "../core/redrive.ts";
import { TRIM_JOB, scheduleTrimming } from "../core/trimming.ts";
import type { WebhookSource } from "../core/webhook-operations.ts";
import { APPLY_JOB, webhookRoutes } from "../core/webhooks.ts";
import { scheduleWorldJobs } from "../core/world-scheduling.ts";
import { runUnit, type UnitContext } from "../core/unit.ts";
import { createStorage } from "../storage/storage.ts";
import { readHealthSources } from "./health-sources.ts";
import { WALKS } from "./job-runs.ts";
import { JOB_NAMES } from "./jobs.ts";
import { NO_OBSERVABILITY } from "./settings-observability.ts";
import type { BoundListener } from "./listeners.ts";
import { dropReporter } from "./observability.ts";
import { readJsonRecord } from "./health-record.ts";
import { hubObserver } from "./observe.ts";
import { receiveTelemetry } from "./telemetry-forward.ts";
import { HUB_JOBS } from "./runner.ts";
import { wakingWorker } from "./changes.ts";
import { type ProcessScheduling, processScheduling } from "./scheduling.ts";
import { processServing } from "./serving.ts";
import {
  checkPrivate,
  type HubSettings,
  type Identity,
  type StatReader,
} from "./settings.ts";
import { openHubSqlite } from "./sqlite.ts";
import { retryBusyStorage } from "./storage-retry.ts";
import { outboundPort } from "./outbound.ts";
import { secretsProvider } from "./webhook-secrets.ts";
import { disableRecordFile, ownerDisablePath } from "./owner-disable-file.ts";
import { serveOwnerPresence } from "./owner-presence.ts";

/** What a running hub bound, in the database directory. */
const SERVE_RECORD = "serve.json";
/**
 * How long a host-protocol write waits asynchronously for another writer's
 * SQLite lock before answering busy: short enough to stay inside a host's
 * two-second call deadline, long enough to ride out brief worker writes.
 */
const HOST_BUSY_WAIT_MS = 750;

/** What `serve.json` holds. */
export interface ServeRecord {
  readonly pid: number;
  readonly startedAt: string;
  readonly listeners: readonly { name: string; address: string }[];
}

export interface HubOptions {
  readonly settings: HubSettings;
  readonly identity: Pick<Identity, "uid">;
  /** Aborts to stop the hub. */
  readonly stop: AbortSignal;
  /** Overrides the listeners' route tables; the host protocol and webhook intake the settings name when absent. */
  readonly routes?: HubRoutes;
  /** The module of jobs the worker runs, and their names; the hub's own when absent. */
  readonly jobs?: {
    readonly module: string;
    readonly names: readonly string[];
  };
  readonly stat?: StatReader;
  /** The observability port; the process adapter's, on standard error, when absent. */
  readonly observability?: ObservabilityPort;
}

export interface RunningHub {
  readonly listeners: readonly BoundListener[];
  /** The hub's scheduling, for a caller that runs a job soon. */
  readonly scheduling: SchedulingPort;
  /** Settles once the hub has stopped. */
  readonly stopped: Promise<void>;
}

export type HubStartFailure = "unavailable" | "unreadable" | "exposed";

function isServeRecord(value: unknown): value is ServeRecord {
  if (typeof value !== "object" || value === null) return false;
  const listeners = (value as { listeners?: unknown }).listeners;
  return (
    Array.isArray(listeners) &&
    listeners.every(
      (listener: unknown) =>
        typeof listener === "object" &&
        listener !== null &&
        typeof (listener as { name?: unknown }).name === "string" &&
        typeof (listener as { address?: unknown }).address === "string",
    )
  );
}

/** Reads what the running hub recorded; null when there is no record. */
export function readServeRecord(database: string): ServeRecord | null {
  const read = readJsonRecord(join(database, SERVE_RECORD), isServeRecord);
  return read.ok ? read.value : null;
}

/** The webhook listener's routes for the sources the settings name, over their secrets files. */
function intakeRoutes(
  ports: HubPorts,
  settings: HubSettings,
  options: Pick<HubOptions, "identity">,
): HubRoutes {
  const sources = settings.webhookSources;
  const served: WebhookSource[] = [];
  if (sources.github !== null) served.push("github");
  if (sources.linear !== null) served.push("linear");
  const secrets = secretsProvider(settings.secrets, options.identity);
  return {
    ...emptyRoutes(),
    webhooks: webhookRoutes(ports, {
      sources: served,
      secrets: async (_context, source) => secrets(source),
      linearQueues: sources.linear?.queues ?? [],
      ...(sources.github?.owners === undefined
        ? {}
        : { githubOwners: sources.github.owners }),
    }),
  };
}

function installDropReporter(observability: ObservabilityPort): () => void {
  const own = dropReporter(observability);
  let replaced: DropReporter | null = null;
  let live = true;
  // Once this hub stops, a hub that replaced this reporter and later puts it back still reaches what preceded it.
  const reporter: DropReporter = (err, reason) => {
    if (live) own(err, reason);
    else replaced?.(err, reason);
  };
  replaced = reportDroppedWith(reporter);
  return () => {
    // Put back what it replaced only while its own reporter is the one installed.
    live = false;
    const current = reportDroppedWith(replaced);
    if (current !== reporter) reportDroppedWith(current);
  };
}

function prepareDatabaseDirectory({ settings, identity, stat }: HubOptions) {
  const made = attempt(
    "unavailable",
    `cannot make the database directory ${settings.database}`,
    () => mkdirSync(settings.database, { recursive: true, mode: 0o700 }),
  );
  if (!made.ok) return made;
  return checkPrivate(settings, identity, stat);
}

function recordListeners(
  database: string,
  listeners: readonly BoundListener[],
) {
  const record: ServeRecord = {
    pid: process.pid,
    startedAt: currentIso(),
    listeners: listeners.map(({ name, address }) => ({ name, address })),
  };
  const recordPath = join(database, SERVE_RECORD);
  return attempt(
    "unavailable",
    `cannot record what the hub bound in ${recordPath}`,
    () =>
      writeFileSync(recordPath, JSON.stringify(record, null, 2), {
        mode: 0o600,
      }),
  );
}

async function armHubJobs(
  ports: HubPorts,
  scheduling: ProcessScheduling,
  names: readonly string[],
  context: UnitContext,
): Promise<Outcome<void>> {
  const armed = await scheduling.start(context);
  if (!armed.ok) return armed;
  const world = await scheduleWorldJobs(ports, context, names);
  if (!world.ok) return world;
  if (names.includes(APPLY_JOB)) {
    const apply = await ports.scheduling.schedule(context, APPLY_JOB, {
      everyMs: 60_000,
    });
    if (!apply.ok) return apply;
  }
  if (names.includes(REDRIVE_JOB)) {
    const redrive = await scheduleRedrive(ports, context);
    if (!redrive.ok) return redrive;
  }
  if (names.includes(TRIM_JOB)) {
    const trim = await scheduleTrimming(ports, context);
    if (!trim.ok) return trim;
  }
  return names.includes(BACKUP_JOB)
    ? ports.scheduling.schedule(context, BACKUP_JOB, {
        everyMs: BACKUP_EVERY_MS,
      })
    : ok(undefined);
}

function outboundSettings(settings: HubSettings, uid: number) {
  const tokenFile = settings.webhookSources.linear?.tokenFile;
  const github = settings.webhookSources.github;
  return {
    app: github?.app ?? null,
    ...(github?.owners === undefined ? {} : { githubOwners: github.owners }),
    uid,
    ...(tokenFile === undefined ? {} : { linearTokenFile: tokenFile }),
  };
}

async function syncStartupGrants(
  base: Pick<HubPorts, "storage" | "clock" | "observability">,
  settings: HubSettings,
): Promise<Outcome<void, "unavailable">> {
  const synced = await runUnit(
    base,
    { name: "hub:viewer-grants", timeoutMs: 2_000 },
    (context) =>
      base.storage.run(context, DIRECTORY_PARTITION, syncViewerGrants, {
        grants: settings.feedGrants ?? [],
        actor: settings.user,
        now: systemClock.now(),
      }),
  );
  return synced.ok
    ? ok(undefined)
    : failed("unavailable", synced.failure.reason, synced.failure.cause);
}

function buildFeedRoutes(
  base: Pick<HubPorts, "storage" | "clock" | "observability" | "changes">,
  settings: HubSettings,
  version: string,
  observer: ReturnType<typeof hubObserver>,
): ReadonlyMap<string, RequestHandler> {
  return new Map([
    ["/health", observer.feedHealth],
    [
      "/feed",
      feedRoute({
        ports: base,
        grants: settings.feedGrants ?? [],
        version,
        health: () => observer.report(),
      }),
    ],
  ]);
}

/**
 * The quarantine, then the hub's identity. The quarantine is read before
 * the identity is made and before any host is served: a database with no
 * quarantine row is new, or restored from the enrollment backup.
 */
async function startIdentity(
  ports: Pick<HubPorts, "storage" | "observability" | "disableRecords">,
  context: UnitContext,
) {
  const quarantined = await beginQuarantine(ports, context, systemClock.now());
  if (!quarantined.ok) return quarantined;
  const restored = await restoreOwnerDisables(ports, context);
  return restored.ok ? loadIdentity(ports.storage, context) : restored;
}

async function prepareHostServing(
  ports: Pick<
    HubPorts,
    "storage" | "clock" | "observability" | "disableRecords"
  >,
  settings: HubSettings,
) {
  const identity = await runUnit(
    ports,
    { name: "hub:identity", timeoutMs: 2_000 },
    (context) => startIdentity(ports, context),
  );
  if (!identity.ok)
    return failed(
      "unavailable",
      identity.failure.reason,
      identity.failure.cause,
    );
  const synced = await syncStartupGrants(ports, settings);
  if (!synced.ok) return synced;
  const presence = serveOwnerPresence(settings.database);
  return presence.ok
    ? ok({ identity: identity.value, stopPresence: presence.value })
    : presence;
}

/** Starts the hub; it runs until `options.stop` aborts. */
export async function startHub(
  options: HubOptions,
): Promise<Outcome<RunningHub, HubStartFailure>> {
  const { settings } = options;
  const version = attempt(
    "unavailable",
    "hub release metadata is unavailable",
    hubVersion,
  );
  if (!options.routes && !version.ok) return version;
  const kept = prepareDatabaseDirectory(options);
  if (!kept.ok) return kept;
  const file = join(settings.database, DATABASE_FILE);
  // SQLite must yield immediately on this thread, which serves all listeners.
  // Jobs on the worker thread open their own connection.
  const opened = openHubSqlite(file, 0);
  if (!opened.ok) return opened;
  const sqlite = opened.value;
  const jobs = options.jobs ?? { module: HUB_JOBS, names: JOB_NAMES };
  const disablePath = ownerDisablePath(settings.path);
  const linearQueues = settings.webhookSources.linear?.queues ?? [];
  const outboundSetup = outboundSettings(settings, options.identity.uid);
  const hubVersionText = version.ok ? version.value.version : "unknown";
  const ledgerPath = join(settings.database, "outbound.sqlite");
  const spendBaseline = (settings.observability ?? NO_OBSERVABILITY)
    .spendBaseline;
  let workerRef: ReturnType<typeof wakingWorker>["runner"] | null = null;
  const observer = hubObserver({
    settings,
    sqlite,
    clock: systemClock,
    version: hubVersionText,
    ...(options.observability === undefined
      ? {}
      : { base: options.observability }),
    readSourcesAsync: async (kept, now) => {
      const readOnWorker = workerRef?.readHealthSources;
      if (readOnWorker !== undefined) {
        const result = await readOnWorker({
          ledger: ledgerPath,
          baseline: spendBaseline,
          walks: WALKS,
          kept,
          now,
        });
        if (result.ok) return result.value;
      }
      return readHealthSources(
        {
          sqlite,
          ledger: ledgerPath,
          baseline: spendBaseline,
          walks: WALKS,
        },
        kept,
        now,
      );
    },
  });
  const { observability } = observer;
  let schedulingRef: ProcessScheduling | null = null;
  const wakeUnit: UnitContext = {
    unit: "hub:worker-wake",
    signal: options.stop,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  const { changes, runner: worker } = wakingWorker(
    { clock: systemClock },
    file,
    jobs.module,
    {
      ...outboundSetup,
      linearQueues,
      disablePath,
    },
    undefined,
    receiveTelemetry(observability),
    (job, delayMs) => {
      if (schedulingRef === null) return;
      if (delayMs === undefined) void schedulingRef.runSoon(wakeUnit, job);
      else void schedulingRef.wakeAfter?.(wakeUnit, job, delayMs);
    },
  );
  workerRef = worker;
  const runner = observer.observeRunner(worker);
  const storage = signalingStorage(createStorage(sqlite.db, sqlite), changes);
  const hostBase = {
    storage,
    clock: systemClock,
    observability,
    changes,
    disableRecords: disableRecordFile(disablePath),
  };
  // Give webhook admissions and scheduled writes time to take the lock.
  // Host protocol writes retry briefly without blocking the listeners' thread,
  // while world reads and changes keep the raw connection (world reads fail
  // fast to return held copies, and changes uses its own busy loop).
  const base = { ...hostBase, storage: retryBusyStorage(storage, systemClock) };
  const hostWriteBase = {
    ...hostBase,
    storage: retryBusyStorage(storage, systemClock, HOST_BUSY_WAIT_MS),
  };
  const prepared = await prepareHostServing(base, settings);
  if (!prepared.ok) {
    sqlite.close();
    return prepared;
  }
  const { identity, stopPresence } = prepared.value;
  const restoreReporter = installDropReporter(observability);
  const scheduling = processScheduling({
    ports: base,
    runner,
    knownJobs: jobs.names,
  });
  schedulingRef = scheduling;
  let markBound: (listeners: readonly BoundListener[]) => void = () => {
    // Replaced below, before `serve` can call it.
  };
  const bound = new Promise<readonly BoundListener[]>((resolve) => {
    markBound = resolve;
  });
  const ports: HubPorts = {
    ...base,
    outbound: outboundPort({
      ...outboundSetup,
      database: file,
      listener: true,
    }),
    scheduling,
    serving: processServing(
      settings,
      base,
      markBound,
      options.routes ? undefined : identity,
    ),
  };
  const shutdown = async () => {
    stopPresence();
    observer.stop();
    scheduling.stop();
    await runner.stop();
    sqlite.close();
    rmSync(join(settings.database, SERVE_RECORD), { force: true });
    restoreReporter();
  };
  const started = await runUnit(
    ports,
    { name: "hub:start", timeoutMs: 30_000 },
    (context) => armHubJobs(ports, scheduling, jobs.names, context),
  );
  if (!started.ok) {
    await shutdown();
    return failed("unavailable", started.failure.reason);
  }
  const routes = options.routes ?? {
    ...intakeRoutes(ports, settings, options),
    feed: buildFeedRoutes(base, settings, hubVersionText, observer),
    host: observedHostRoutes(
      hostBase,
      hostRoutes({
        ports: hostWriteBase,
        readAuthPorts: hostBase,
        identity,
        releaseAt: version.ok ? version.value.releaseAt : 0,
        readWorld: hostWorldReader(
          { ...ports, ...hostBase },
          worldReader({ ...ports, ...hostBase }, linearQueues),
          (thrown) => {
            const code = sqlite.classify(thrown);
            return code === "busy" || code === "unavailable" ? code : null;
          },
          linearQueues,
        ),
        linearQueues: linearQueues.length > 0,
        changes: hostChanges({ ports: hostBase, identity }),
        health: observer.hostHealth,
      }),
    ),
  };
  observer.start();
  return listen(ports, {
    routes,
    bound,
    database: settings.database,
    stop: options.stop,
    shutdown,
  });
}

async function listen(
  ports: HubPorts,
  {
    routes,
    bound,
    database,
    stop,
    shutdown,
  }: {
    routes: HubRoutes;
    bound: Promise<readonly BoundListener[]>;
    database: string;
    stop: AbortSignal;
    shutdown: () => Promise<void>;
  },
): Promise<Outcome<RunningHub, HubStartFailure>> {
  const halt = new AbortController();
  const forward = () => halt.abort(stop.reason);
  if (stop.aborted) forward();
  else stop.addEventListener("abort", forward, { once: true });
  const serving: UnitContext = {
    unit: "hub:serve",
    signal: halt.signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  const served = ports.serving.serve(serving, listenerHandlers(routes));
  const finish = async () => {
    stop.removeEventListener("abort", forward);
    await shutdown();
  };
  const stopped = served.then(finish, finish);
  // `serve` settles before every listener is up only when one could not bind.
  const up = await Promise.race([
    served.then((outcome) => outcome),
    bound.then((listeners) => ok(listeners)),
  ]);
  if (!up.ok || up.value === undefined) {
    halt.abort("the hub could not start listening");
    await stopped.catch(() => undefined);
    return failed(
      "unavailable",
      up.ok ? "the hub stopped before it listened" : up.failure.reason,
    );
  }
  const listeners = up.value;
  const recorded = recordListeners(database, listeners);
  if (!recorded.ok) {
    stop.removeEventListener("abort", forward);
    halt.abort("the hub could not record what it bound");
    await stopped.catch(() => undefined);
    return recorded;
  }
  return ok({
    listeners,
    scheduling: ports.scheduling,
    stopped,
  });
}
