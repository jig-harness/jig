/**
 * The worker thread of `jig hub serve`: it opens its own connection to the
 * hub's database and runs each run of a job the serve process asks for, as
 * one unit (`runUnit`) with its deadline, so a long run never blocks the
 * listeners on the main thread
 * ([design/control-plane.md § Concurrency and failures](../../../design/control-plane.md#concurrency-and-failures)).
 */
import { parentPort, workerData } from "node:worker_threads";
import { systemClock } from "../../shared/clock.ts";
import { Defect, failed, ok } from "../../shared/outcome.ts";
import { signalingStorage } from "../core/change-wait.ts";
import type { HubPorts } from "../core/ports.ts";
import { disableRecordFile } from "./owner-disable-file.ts";
import { runUnit } from "../core/unit.ts";
import { createStorage } from "../storage/storage.ts";
import { readHealthSources } from "./health-sources.ts";
import type { JobModule } from "./jobs.ts";
import { forwardingObservability } from "./telemetry-forward.ts";
import { openHubSqlite } from "./sqlite.ts";
import { outboundPort } from "./outbound.ts";
import type {
  MainMessage,
  WorkerData,
  WorkerMessage,
} from "./worker-protocol.ts";

/** How long one run of a job may take, beyond the job's own deadline. */
const JOB_UNIT_MS = 60 * 60 * 1000;

const port = parentPort;
if (port === null)
  throw new Defect("the hub's worker runs only as a worker thread");
const post = (message: WorkerMessage) => port.postMessage(message);
const data = workerData as WorkerData;
const opened = openHubSqlite(data.database);
if (!opened.ok) post({ kind: "unavailable", reason: opened.failure.reason });
else {
  const sqlite = opened.value;
  const unsupported = (what: string) =>
    failed("unavailable", `a job's run cannot ${what} from the worker`);
  // A bump the worker commits wakes the calls the serve process holds.
  const changes = {
    moved: (partitions: readonly string[]) =>
      post({ kind: "moved", partitions }),
    wait: async () => "elapsed" as const,
  };
  const ports: HubPorts = {
    storage: signalingStorage(createStorage(sqlite.db, sqlite), changes),
    changes,
    disableRecords:
      data.disablePath === undefined
        ? {
            read: async () => unsupported("read owner disables"),
            write: async () => unsupported("write owner disables"),
          }
        : disableRecordFile(data.disablePath),
    clock: systemClock,
    observability: forwardingObservability(post),
    serving: { serve: async () => unsupported("serve") },
    scheduling: {
      schedule: async () => unsupported("schedule a job"),
      runSoon: async (_context, job) => {
        post({ kind: "wake", job });
        return ok(undefined);
      },
      wakeAfter: async (_context, job, delayMs) => {
        post({ kind: "wake", job, delayMs });
        return ok(undefined);
      },
      cancel: async () => unsupported("schedule a job"),
    },
    outbound: outboundPort(data),
  };
  const module = (await import(data.jobs)) as JobModule;
  const handlers = module.jobHandlers(ports, sqlite, {
    githubApp: data.app != null,
    ...(data.githubOwners === undefined
      ? {}
      : { githubOwners: data.githubOwners }),
    linearQueues: data.linearQueues ?? [],
    linearRead: data.linearTokenFile !== undefined,
  });
  port.on("message", async (message: MainMessage) => {
    if (message.kind === "health-sources") {
      const read = readHealthSources(
        {
          sqlite,
          ledger: message.ledger,
          baseline: message.baseline,
          walks: message.walks,
        },
        message.kept,
        message.now,
      );
      post({
        kind: "health-sources",
        id: message.id,
        sources: read.sources,
        failures: read.failures,
      });
      return;
    }
    const handler = handlers.get(message.job);
    const ran =
      handler === undefined
        ? failed("unknown-job", `no handler runs ${message.job}`)
        : await runUnit(
            ports,
            { name: `job:${message.job}`, timeoutMs: JOB_UNIT_MS },
            (context) =>
              handler(context, { job: message.job, dueAt: message.dueAt }),
          );
    post(
      ran.ok
        ? { kind: "done", id: message.id, ok: true }
        : {
            kind: "done",
            id: message.id,
            ok: false,
            code: ran.failure.code,
            reason: withCause(ran.failure.reason, ran.failure.cause),
          },
    );
  });
  post({ kind: "ready" });
}

/** A thrown value as text; a value whose conversion throws still yields some. */
function describe(value: unknown): string {
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** The reason with the messages of its cause chain, which a worker message can carry. */
function withCause(reason: string, cause: unknown): string {
  const parts: string[] = [];
  for (let link = cause, depth = 0; depth < 4 && link !== undefined; depth++) {
    parts.push(link instanceof Error ? link.message : describe(link));
    link = link instanceof Error ? link.cause : undefined;
  }
  const text = parts.filter((part) => !reason.includes(part)).join(" <- ");
  return text === "" ? reason : `${reason} (cause: ${text})`;
}
