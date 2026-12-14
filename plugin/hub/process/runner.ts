/**
 * The serve process's side of its worker thread: hands one run of a job to
 * the worker and waits for its answer. A worker that fails or exits fails
 * every run it held as `unavailable`, and the next run starts a new one.
 */
import { Worker } from "node:worker_threads";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { HealthSources, SourceFailure } from "./health-sources.ts";
import type { TelemetryMessage } from "./telemetry-forward.ts";
import type {
  HealthSourcesMessage,
  RunMessage,
  WorkerData,
  WorkerMessage,
} from "./worker-protocol.ts";

export interface HealthSourcesQuery {
  readonly ledger: string;
  readonly baseline: Readonly<Record<string, number>>;
  readonly walks: readonly {
    readonly job: string;
    readonly cadenceMs: number;
  }[];
  readonly kept: HealthSources;
  readonly now: number;
}

export interface HealthSourcesResult {
  readonly sources: HealthSources;
  readonly failures: readonly SourceFailure[];
}

/** Runs jobs away from the listeners' thread. */
export interface JobRunner {
  run(job: string, dueAt: number): Promise<Outcome<void>>;
  /** Optionally gathers health sources on the worker thread, off the HTTP loop. */
  readHealthSources?(
    query: HealthSourcesQuery,
  ): Promise<Outcome<HealthSourcesResult, "unavailable">>;
  /** Ends the worker; a run still held fails `unavailable`. */
  stop(): Promise<void>;
}

/** The hub's own jobs module, as the worker imports it. */
export const HUB_JOBS = new URL("./jobs.ts", import.meta.url).href;
const WORKER = new URL("./worker.ts", import.meta.url);

type Settle = (outcome: Outcome<void>) => void;
type SettleHealth = (
  outcome: Outcome<HealthSourcesResult, "unavailable">,
) => void;

/**
 * A runner over a worker thread with its own connection to `database`,
 * signing in as `setup.app` when one is set; `onMoved` hears the
 * partitions where the worker's runs committed bumps, `onTelemetry`
 * what its runs emitted, and `onWake` worker requests to wake a job sooner.
 */
export function workerRunner(
  database: string,
  jobs = HUB_JOBS,
  setup: Omit<WorkerData, "database" | "jobs"> = {},
  onMoved: (partitions: readonly string[]) => void = () => undefined,
  onTelemetry: (message: TelemetryMessage) => void = () => undefined,
  onWake: (job: string, delayMs?: number) => void = () => undefined,
): JobRunner {
  let worker: Worker | null = null;
  let ready: Promise<Outcome<Worker, "unavailable">> | null = null;
  let next = 0;
  const pending = new Map<number, Settle>();
  const pendingHealth = new Map<number, SettleHealth>();
  const failAll = (reason: string) => {
    for (const settle of pending.values())
      settle(failed("unavailable", reason));
    pending.clear();
    for (const settle of pendingHealth.values())
      settle(failed("unavailable", reason));
    pendingHealth.clear();
    worker = null;
    ready = null;
  };
  const start = (): Promise<Outcome<Worker, "unavailable">> =>
    new Promise((resolve) => {
      const started = new Worker(WORKER, {
        workerData: { database, jobs, ...setup } satisfies WorkerData,
      });
      started.on("message", (message: WorkerMessage) => {
        if (message.kind === "ready") resolve(ok(started));
        else if (message.kind === "moved") onMoved(message.partitions);
        else if (message.kind === "wake") onWake(message.job, message.delayMs);
        else if (message.kind === "telemetry") onTelemetry(message);
        else if (message.kind === "unavailable") {
          resolve(failed("unavailable", message.reason));
          void started.terminate();
        } else if (message.kind === "health-sources") {
          const settle = pendingHealth.get(message.id);
          pendingHealth.delete(message.id);
          settle?.(
            ok({ sources: message.sources, failures: message.failures }),
          );
        } else {
          const settle = pending.get(message.id);
          pending.delete(message.id);
          settle?.(
            message.ok ? ok(undefined) : failed(message.code, message.reason),
          );
        }
      });
      started.on("error", (error: unknown) => {
        const reason = `the worker failed: ${error instanceof Error ? error.message : String(error)}`;
        resolve(failed("unavailable", reason));
        failAll(reason);
      });
      started.on("exit", (code) => {
        resolve(failed("unavailable", `the worker exited with ${code}`));
        failAll(`the worker exited with ${code}`);
      });
      worker = started;
    });
  return {
    run: async (job, dueAt) => {
      ready ??= start();
      const started = await ready;
      if (!started.ok) {
        ready = null;
        return started;
      }
      const id = ++next;
      return new Promise<Outcome<void>>((settle) => {
        pending.set(id, settle);
        const message: RunMessage = { kind: "run", id, job, dueAt };
        started.value.postMessage(message);
      });
    },
    readHealthSources: async (query) => {
      ready ??= start();
      const started = await ready;
      if (!started.ok) {
        ready = null;
        return started;
      }
      const id = ++next;
      return new Promise<Outcome<HealthSourcesResult, "unavailable">>(
        (settle) => {
          pendingHealth.set(id, settle);
          const message: HealthSourcesMessage = {
            kind: "health-sources",
            id,
            ...query,
          };
          started.value.postMessage(message);
        },
      );
    },
    stop: async () => {
      const running = worker;
      failAll("the hub is stopping");
      if (running !== null) await running.terminate();
    },
  };
}
