/**
 * The process adapter's change wait port: an in-process notifier keyed by
 * partition. A bump committed on the main thread (a host's read-through)
 * wakes the calls held on its partition through the storage the core is
 * handed (`signalingStorage`); one committed in the worker thread (an
 * applied delivery, a re-validation, a sweep) reaches it as the worker's
 * `moved` message. Storage stays the source of truth: every held call also
 * wakes to read its partitions again once per re-check interval, so a
 * signal lost with a restarted worker costs at most that interval.
 */
import type { ChangeWaitPort, WaitEnd } from "../core/change-wait.ts";
import type { HubPorts } from "../core/ports.ts";
import { type JobRunner, workerRunner } from "./runner.ts";
import type { TelemetryMessage } from "./telemetry-forward.ts";
import type { WorkerData } from "./worker-protocol.ts";

/** How often a held call reads its partitions again with no signal. */
const RECHECK_MS = 5_000;

/** A change wait port over this process's timers. */
export function processChanges(
  ports: Pick<HubPorts, "clock">,
  recheckMs = RECHECK_MS,
): ChangeWaitPort {
  const waiting = new Map<string, Set<() => void>>();
  return {
    moved: (partitions) => {
      for (const partition of partitions)
        for (const wake of waiting.get(partition) ?? []) wake();
    },
    wait: (context, partitions, untilAt) =>
      new Promise<WaitEnd>((resolve) => {
        const left = untilAt - ports.clock.now();
        if (left <= 0 || context.signal.aborted) {
          resolve("elapsed");
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (end: WaitEnd) => {
          clearTimeout(timer);
          context.signal.removeEventListener("abort", stopped);
          for (const partition of partitions) {
            const wakers = waiting.get(partition);
            wakers?.delete(moved);
            if (wakers?.size === 0) waiting.delete(partition);
          }
          resolve(end);
        };
        const moved = () => settle("moved");
        const stopped = () => settle("elapsed");
        for (const partition of partitions) {
          const wakers = waiting.get(partition) ?? new Set();
          wakers.add(moved);
          waiting.set(partition, wakers);
        }
        context.signal.addEventListener("abort", stopped, { once: true });
        timer =
          left <= recheckMs
            ? setTimeout(() => settle("elapsed"), left)
            : setTimeout(moved, recheckMs);
      }),
  };
}

/**
 * The serve process's change wait port and its worker thread, wired so a
 * bump the worker commits wakes the calls held on its partition at once.
 */
export function wakingWorker(
  ports: Pick<HubPorts, "clock">,
  database: string,
  jobs: string,
  setup: Omit<WorkerData, "database" | "jobs">,
  recheckMs = RECHECK_MS,
  onTelemetry?: (message: TelemetryMessage) => void,
  onWake?: (job: string, delayMs?: number) => void,
): { readonly changes: ChangeWaitPort; readonly runner: JobRunner } {
  const changes = processChanges(ports, recheckMs);
  const runner = workerRunner(
    database,
    jobs,
    setup,
    changes.moved,
    onTelemetry,
    onWake,
  );
  return { changes, runner };
}
