// Scope: one log event for each step of a Hub start, with a fixed step name
// and its elapsed milliseconds, and one for the whole start up to its
// listeners. The names are a closed set, so a step event carries no request or
// repository content.
import type { HubClock } from "../core/clock.ts";
import type { LogEventRegistry, LogInput } from "../core/log-record.ts";
import { PAYER_LOG_EVENTS } from "./payer.ts";
import { VIEWER_ROW_LOG_EVENTS } from "./viewer-row-check.ts";

/** The steps a start reports, in the order the program mostly runs them. */
export const STARTUP_STEPS = [
  "startup.config",
  "startup.verify",
  "startup.package",
  "startup.relay",
  "startup.listeners",
  "startup.repositories",
  "startup.recovery",
  "startup.push-store",
  "startup.push-seed",
  "startup.admission",
  "startup.projection",
  "startup.webhooks",
  "startup.sources",
  "startup.connectors",
  "startup.sign-in",
  "startup.identity",
  "startup.handlers",
  "startup.server",
  "startup.administration",
  "startup.intake",
  "startup.connector-sweep",
  "startup.pickups",
  "startup.adoptions",
  "startup.rounds",
  "startup.followups",
  "startup.lapses",
  "startup.unknown-writes",
  "startup.inbox-upkeep",
  "startup.run-out-watch",
  "startup.measurement-upkeep",
  "startup.push",
] as const;

export type StartupStep = (typeof STARTUP_STEPS)[number];

export const STARTUP_LOG_EVENTS = {
  "hub.start-step": {
    name: { codes: STARTUP_STEPS },
    milliseconds: "finite",
  },
  "hub.started": {
    milliseconds: "finite",
  },
  // What the start found once it was over.
  ...VIEWER_ROW_LOG_EVENTS,
  ...PAYER_LOG_EVENTS,
} as const satisfies LogEventRegistry;

export interface StartupLog {
  /** Record the time a step took since it started at `startedAtMs`. */
  record(name: StartupStep, startedAtMs: number): void;
  /** The monotonic reading when the process began this start. */
  readonly sinceMs: number;
  /** Run one step and record its name and duration, whether it succeeds or fails. */
  step<T>(name: StartupStep, work: () => T | Promise<T>): Promise<T>;
  /** Record the whole start, from `sinceMs` to now. */
  complete(): void;
  isComplete(): boolean;
  /** Record a synchronous block when it ends or throws. */
  span(name: StartupStep): Disposable;
}

export function createStartupLog({
  clock,
  log,
  sinceMs,
  refused = (_name, error) => error,
}: {
  readonly clock: Pick<HubClock, "monotonicMs">;
  readonly log: (input: LogInput) => void;
  /** The monotonic reading when the process began this start. */
  readonly sinceMs: number;
  /** What a step throws in place of the error that ended it. */
  readonly refused?: (name: StartupStep, error: unknown) => unknown;
}): StartupLog {
  const elapsed = (startedAtMs: number) =>
    Math.max(0, Math.round(clock.monotonicMs() - startedAtMs));
  const record = (name: StartupStep, startedAtMs: number) =>
    log({
      level: "info",
      event: "hub.start-step",
      fields: { name, milliseconds: elapsed(startedAtMs) },
    });
  let done = false;
  return {
    record,
    sinceMs,
    isComplete: () => done,
    async step(name, work) {
      const startedAtMs = clock.monotonicMs();
      try {
        return await work();
      } catch (error) {
        throw refused(name, error);
      } finally {
        record(name, startedAtMs);
      }
    },
    complete() {
      done = true;
      log({
        level: "info",
        event: "hub.started",
        fields: { milliseconds: elapsed(sinceMs) },
      });
    },
    span(name) {
      const startedAtMs = clock.monotonicMs();
      return { [Symbol.dispose]: () => record(name, startedAtMs) };
    },
  };
}
