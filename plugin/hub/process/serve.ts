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
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../../shared/clock.ts";
import { type DropReporter, reportDroppedWith } from "../../shared/dropped.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentIso } from "../../shared/time.ts";
import type { ObservabilityPort } from "../core/observability.ts";
import type { HubPorts } from "../core/ports.ts";
import type { SchedulingPort } from "../core/scheduling.ts";
import {
  emptyRoutes,
  type HubRoutes,
  listenerHandlers,
} from "../core/routes.ts";
import { REDRIVE_JOB, scheduleRedrive } from "../core/redrive.ts";
import { TRIM_JOB, scheduleTrimming } from "../core/trimming.ts";
import type { WebhookSource } from "../core/webhook-operations.ts";
import { webhookRoutes } from "../core/webhooks.ts";
import { runUnit, type UnitContext } from "../core/unit.ts";
import { createStorage } from "../storage/storage.ts";
import { JOB_NAMES } from "./jobs.ts";
import type { BoundListener } from "./listeners.ts";
import { dropReporter, processObservability } from "./observability.ts";
import { HUB_JOBS, workerRunner } from "./runner.ts";
import { processScheduling } from "./scheduling.ts";
import { processServing } from "./serving.ts";
import {
  checkPrivate,
  type HubSettings,
  type Identity,
  type StatReader,
} from "./settings.ts";
import { openHubSqlite } from "./sqlite.ts";
import { outboundPort } from "./outbound.ts";
import { secretsProvider } from "./webhook-secrets.ts";

/** The database file in the database directory. */
const DATABASE_FILE = "hub.sqlite";
/** What a running hub bound, in the database directory. */
const SERVE_RECORD = "serve.json";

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
  /** The listeners' route tables; the webhook intake the settings name when absent. */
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
  const text = attempt("absent", "", () =>
    readFileSync(join(database, SERVE_RECORD), "utf8"),
  );
  if (!text.ok) return null;
  const parsed = attempt("invalid", "", (): unknown => JSON.parse(text.value));
  return parsed.ok && isServeRecord(parsed.value) ? parsed.value : null;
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
    }),
  };
}

/** Starts the hub; it runs until `options.stop` aborts. */
export async function startHub(
  options: HubOptions,
): Promise<Outcome<RunningHub, HubStartFailure>> {
  const { settings } = options;
  const made = attempt(
    "unavailable",
    `cannot make the database directory ${settings.database}`,
    () => mkdirSync(settings.database, { recursive: true, mode: 0o700 }),
  );
  if (!made.ok) return made;
  const kept = checkPrivate(settings, options.identity, options.stat);
  if (!kept.ok) return kept;
  const file = join(settings.database, DATABASE_FILE);
  const opened = openHubSqlite(file);
  if (!opened.ok) return opened;
  const sqlite = opened.value;
  const jobs = options.jobs ?? { module: HUB_JOBS, names: JOB_NAMES };
  const app = settings.webhookSources.github?.app ?? null;
  const runner = workerRunner(file, jobs.module, {
    app,
    uid: options.identity.uid,
  });
  const observability = options.observability ?? processObservability();
  const base = {
    storage: createStorage(sqlite.db, sqlite),
    clock: systemClock,
    observability,
  };
  const own = dropReporter(observability);
  let replaced: DropReporter | null = null;
  let live = true;
  // Once this hub stops, a hub that replaced this reporter and later puts it back still reaches what preceded it.
  const reporter: DropReporter = (err, reason) => {
    if (live) own(err, reason);
    else replaced?.(err, reason);
  };
  replaced = reportDroppedWith(reporter);
  const scheduling = processScheduling({
    ports: base,
    runner,
    knownJobs: jobs.names,
  });
  let markBound: (listeners: readonly BoundListener[]) => void = () => {
    // Replaced below, before `serve` can call it.
  };
  const bound = new Promise<readonly BoundListener[]>((resolve) => {
    markBound = resolve;
  });
  const ports: HubPorts = {
    ...base,
    outbound: outboundPort({
      app,
      uid: options.identity.uid,
      database: file,
    }),
    scheduling,
    serving: processServing(settings, base, (listeners) =>
      markBound(listeners),
    ),
  };
  const shutdown = async () => {
    scheduling.stop();
    await runner.stop();
    sqlite.close();
    rmSync(join(settings.database, SERVE_RECORD), { force: true });
    // Put back what it replaced only while its own reporter is the one installed.
    live = false;
    const current = reportDroppedWith(replaced);
    if (current !== reporter) reportDroppedWith(current);
  };
  const started = await runUnit(
    ports,
    { name: "hub:start", timeoutMs: 30_000 },
    async (context) => {
      const armed = await scheduling.start(context);
      if (!armed.ok) return armed;
      if (jobs.names.includes(REDRIVE_JOB)) {
        const redrive = await scheduleRedrive(ports, context);
        if (!redrive.ok) return redrive;
      }
      return jobs.names.includes(TRIM_JOB)
        ? scheduleTrimming(ports, context)
        : ok(undefined);
    },
  );
  if (!started.ok) {
    await shutdown();
    return failed("unavailable", started.failure.reason);
  }
  // The listeners stop when the caller's signal aborts, or when the start fails after they are up.
  const halt = new AbortController();
  const forward = () => halt.abort(options.stop.reason);
  if (options.stop.aborted) forward();
  else options.stop.addEventListener("abort", forward, { once: true });
  const serving: UnitContext = {
    unit: "hub:serve",
    signal: halt.signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  const served = ports.serving.serve(
    serving,
    listenerHandlers(options.routes ?? intakeRoutes(ports, settings, options)),
  );
  const stopped = served.then(
    async () => {
      options.stop.removeEventListener("abort", forward);
      await shutdown();
    },
    async () => {
      options.stop.removeEventListener("abort", forward);
      await shutdown();
    },
  );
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
  const record: ServeRecord = {
    pid: process.pid,
    startedAt: currentIso(),
    listeners: listeners.map(({ name, address }) => ({ name, address })),
  };
  const recordPath = join(settings.database, SERVE_RECORD);
  const recorded = attempt(
    "unavailable",
    `cannot record what the hub bound in ${recordPath}`,
    () =>
      writeFileSync(recordPath, JSON.stringify(record, null, 2), {
        mode: 0o600,
      }),
  );
  if (!recorded.ok) {
    options.stop.removeEventListener("abort", forward);
    halt.abort("the hub could not record what it bound");
    await stopped.catch(() => undefined);
    return recorded;
  }
  return ok({
    listeners,
    scheduling,
    stopped,
  });
}
