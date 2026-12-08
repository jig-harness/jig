/**
 * The messages between the serve process and its worker thread: the
 * process asks for one run of a job, the worker answers when it ends, and
 * carries its runs' telemetry to the process as it goes.
 */
import type { TelemetryMessage } from "./telemetry-forward.ts";

/** What the worker is started with. */
export interface WorkerData {
  /** The database file the worker opens its own connection to. */
  readonly database: string;
  /** The module of jobs it runs (`jobs.ts`, or a test's), as a URL. */
  readonly jobs: string;
  /** The hub's GitHub App, which its outbound calls sign in as; null for none. */
  readonly app?: { readonly id: number; readonly privateKey: string } | null;
  /** The hub user's uid, which owns the App's key. */
  readonly uid?: number;
  readonly githubOwners?: readonly string[];
  readonly linearTokenFile?: string;
  readonly linearQueues?: readonly string[];
}

/** The process asks for one run. */
export interface RunMessage {
  readonly kind: "run";
  readonly id: number;
  readonly job: string;
  readonly dueAt: number;
}

/**
 * The worker says it is ready, could not start, how a run ended, that
 * bumps committed in partitions, so the calls held on them wake, or what
 * a run emitted.
 */
export type WorkerMessage =
  | TelemetryMessage
  | { readonly kind: "ready" }
  | { readonly kind: "moved"; readonly partitions: readonly string[] }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "done"; readonly id: number; readonly ok: true }
  | {
      readonly kind: "done";
      readonly id: number;
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
    };
