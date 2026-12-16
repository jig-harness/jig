import type { ChangesAnswer, ReadFailure, ReadResult } from "./api.ts";

/** Long-poll hold for hub-backed change-driven refresh (`GET /changes`). */
export const CHANGES_WAIT_MS = 25_000;

const MIN_EMPTY_HOLD_MS = 1_000;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 30_000;

const TERMINAL_CODES = new Set([
  "changes-unavailable",
  "viewer-required",
  "viewer-refused",
  "viewer-ambiguous",
  "invalid-params",
]);

const AUTH_FAILURE_CODES = new Set([
  "viewer-required",
  "viewer-refused",
  "viewer-ambiguous",
]);

export interface ChangesWatchOptions {
  readonly cursor: string;
  readonly waitMs?: number;
  readonly minEmptyHoldMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly readChanges: (
    cursor: string,
    waitMs: number,
    signal: AbortSignal,
  ) => Promise<ReadResult<ChangesAnswer>>;
  readonly onChange: () => Promise<void> | void;
  readonly onRefused?: () => Promise<void> | void;
  readonly onTransientFailure?: (outcome: ReadFailure) => void;
  readonly onUnexpectedError?: (cause: unknown) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly isHidden?: () => boolean;
  readonly subscribeVisibility?: (listener: () => void) => () => void;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function defaultIsHidden(): boolean {
  return (
    typeof document !== "undefined" && document.visibilityState === "hidden"
  );
}

function defaultSubscribeVisibility(listener: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

function nextBackoffMs(prevMs: number, baseMs: number, maxMs: number): number {
  return prevMs === 0 ? baseMs : Math.min(prevMs * 2, maxMs);
}

type FailureAction = "stop-silent" | "stop-error" | "stop-auth" | "retry";

function classifyFailure(outcome: ReadFailure): FailureAction {
  if (outcome.kind === "refused") return "stop-auth";
  if (outcome.kind === "failed" && TERMINAL_CODES.has(outcome.code)) {
    if (AUTH_FAILURE_CODES.has(outcome.code)) return "stop-auth";
    return outcome.code === "changes-unavailable"
      ? "stop-silent"
      : "stop-error";
  }
  return "retry";
}

function isAbortCause(cause: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  if (cause === signal.reason) return true;
  return cause instanceof DOMException && cause.name === "AbortError";
}

/**
 * Runs a visibility-aware `/changes` long-poll loop until stopped.
 * Aborts in-flight requests while hidden, resumes on visibility, backs off on
 * transient failures or fast empty responses, and stops only on terminal errors.
 */
export function startChangesWatch(options: ChangesWatchOptions): () => void {
  const waitMs = options.waitMs ?? CHANGES_WAIT_MS;
  const minEmptyHoldMs = options.minEmptyHoldMs ?? MIN_EMPTY_HOLD_MS;
  const backoffBaseMs = options.backoffBaseMs ?? BACKOFF_BASE_MS;
  const backoffMaxMs = options.backoffMaxMs ?? BACKOFF_MAX_MS;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? defaultSleep;
  const isHidden = options.isHidden ?? defaultIsHidden;
  const subscribeVisibility =
    options.subscribeVisibility ?? defaultSubscribeVisibility;
  const onTransientFailure =
    options.onTransientFailure ??
    ((outcome) => {
      console.warn(
        "dashboard /changes transient failure:",
        outcome.kind === "failed"
          ? `${outcome.code}: ${outcome.reason}`
          : outcome.kind,
      );
    });
  const onUnexpectedError =
    options.onUnexpectedError ??
    ((cause) => {
      console.error("dashboard /changes watch failed:", cause);
    });

  let cancelled = false;
  let running = false;
  let stoppedPermanently = false;
  let current = options.cursor;
  let active: AbortController | null = null;

  const pauseCurrent = () => {
    active?.abort();
    active = null;
  };

  const handleFailure = async (
    result: ReadFailure,
    signal: AbortSignal,
    backoffMs: number,
  ): Promise<{ readonly done: boolean; readonly nextBackoff: number }> => {
    const action = classifyFailure(result);
    if (action === "stop-silent") {
      stoppedPermanently = true;
      return { done: true, nextBackoff: 0 };
    }
    if (action === "stop-error") {
      stoppedPermanently = true;
      onUnexpectedError(result);
      return { done: true, nextBackoff: 0 };
    }
    if (action === "stop-auth") {
      stoppedPermanently = true;
      await options.onRefused?.();
      return { done: true, nextBackoff: 0 };
    }
    onTransientFailure(result);
    const delay = nextBackoffMs(backoffMs, backoffBaseMs, backoffMaxMs);
    await sleep(delay, signal);
    return { done: false, nextBackoff: delay };
  };

  const stepOnce = async (
    signal: AbortSignal,
    backoffMs: number,
  ): Promise<{ readonly done: boolean; readonly nextBackoff: number }> => {
    const startedAt = now();
    const result = await options.readChanges(current, waitMs, signal);
    if (cancelled || signal.aborted || isHidden())
      return { done: true, nextBackoff: backoffMs };
    if (result.kind !== "answer")
      return handleFailure(result, signal, backoffMs);
    current = result.value.cursor || current;
    if (result.value.changed || result.value.reset) {
      await options.onChange();
      return { done: false, nextBackoff: 0 };
    }
    if (now() - startedAt < minEmptyHoldMs) {
      const delay = nextBackoffMs(backoffMs, backoffBaseMs, backoffMaxMs);
      await sleep(delay, signal);
      return { done: false, nextBackoff: delay };
    }
    return { done: false, nextBackoff: 0 };
  };

  const startLoop = () => {
    if (cancelled || running || stoppedPermanently || isHidden()) return;
    running = true;
    const controller = new AbortController();
    active = controller;
    const run = async () => {
      let backoffMs = 0;
      try {
        while (
          !cancelled &&
          !stoppedPermanently &&
          !controller.signal.aborted &&
          !isHidden()
        ) {
          const outcome = await stepOnce(controller.signal, backoffMs);
          if (outcome.done) return;
          backoffMs = outcome.nextBackoff;
        }
      } finally {
        if (active === controller) active = null;
        running = false;
        if (
          controller.signal.aborted &&
          !cancelled &&
          !stoppedPermanently &&
          !isHidden()
        ) {
          startLoop();
        }
      }
    };
    run().catch((cause) => {
      if (!cancelled && !isAbortCause(cause, controller.signal))
        onUnexpectedError(cause);
    });
  };

  const unsubscribe = subscribeVisibility(() => {
    if (cancelled || stoppedPermanently) return;
    if (isHidden()) {
      pauseCurrent();
      return;
    }
    Promise.resolve(options.onChange()).catch((cause) => {
      if (!cancelled) onUnexpectedError(cause);
    });
    startLoop();
  });

  startLoop();

  return () => {
    cancelled = true;
    pauseCurrent();
    unsubscribe();
  };
}
