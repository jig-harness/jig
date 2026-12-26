// Scope: bound the total wall-clock time spent reading and searching Markdown
// files across one check run. All files run in one Worker ended by the main
// thread when the limit passes, so no child process is spawned and a stalled
// run cannot keep waiting or leave stray processes behind.
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";
import {
  couldNotCheck,
  type Finding,
  finishFindings,
  isFindingList,
} from "./findings.ts";

/** Total time one check run may spend reading and searching its Markdown files. */
export const MARKDOWN_READ_LIMIT_MS = 60_000;

/** Grace period to wait for `worker.terminate()` before detaching an uninterruptible worker. */
const WORKER_TERMINATE_GRACE_MS = 2_000;

export interface BoundedMarkdownOptions {
  /** Time limit in milliseconds; tests pass a shorter limit, callers keep the constant. */
  limitMs?: number | undefined;
  /** Worker module URL; tests may supply a fault worker to exercise error paths. */
  workerUrl?: URL | string | undefined;
  /** Cancellation signal for an in-process caller abandoning the check early. */
  signal?: AbortSignal | undefined;
  /** Grace period in milliseconds when waiting for `worker.terminate()`. */
  terminateGraceMs?: number | undefined;
}

export type BoundedMarkdownOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; kind: "timeout"; file: string | undefined; limitMs: number }
  | { ok: false; kind: "input"; message: string }
  | { ok: false; kind: "error"; file: string | undefined; message: string };

export type WorkerReply<T> =
  | { kind: "ok"; value: T }
  | { kind: "input"; message: string };

export interface StoppableWorker {
  terminate(): Promise<number>;
  unref(): void;
}

interface WorkerEnvelope<Input> {
  readonly boundedMarkdownWorker: string;
  readonly input: Input;
  readonly progress: Int32Array;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readEnvelope(
  value: unknown,
  tag: string,
): { input: unknown; progress: Int32Array } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const data = value as {
    boundedMarkdownWorker?: unknown;
    input?: unknown;
    progress?: unknown;
  };
  if (data.boundedMarkdownWorker !== tag) return undefined;
  if (!(data.progress instanceof Int32Array) || data.progress.length < 1)
    return undefined;
  return { input: data.input, progress: data.progress };
}

function parseWorkerReply(
  value: unknown,
):
  | { kind: "ok"; value: unknown }
  | { kind: "input"; message: string }
  | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const msg = value as { kind?: unknown; value?: unknown; message?: unknown };
  if (msg.kind === "ok" && Object.hasOwn(msg, "value"))
    return { kind: "ok", value: msg.value };
  if (msg.kind === "input" && typeof msg.message === "string")
    return { kind: "input", message: msg.message };
  return undefined;
}

function formatSeconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(3))} s`;
}

/**
 * Stop `worker` within `graceMs`. If termination rejects or outlasts `graceMs`
 * while the worker has not been observed exiting, a success outcome becomes a
 * cleanup error so callers never report pass without confirming teardown.
 */
export async function stopWorker<Output>(
  worker: StoppableWorker,
  outcome: BoundedMarkdownOutcome<Output>,
  currentFile: () => string | undefined,
  graceMs: number,
  hasExited: () => boolean,
): Promise<BoundedMarkdownOutcome<Output>> {
  if (hasExited()) return outcome;
  return await new Promise<BoundedMarkdownOutcome<Output>>((resolve) => {
    let done = false;
    const settle = (result: BoundedMarkdownOutcome<Output>) => {
      if (done) return;
      done = true;
      clearTimeout(grace);
      resolve(result);
    };
    const grace = setTimeout(() => {
      if (!hasExited()) worker.unref();
      settle(
        outcome.ok && !hasExited()
          ? {
              ok: false,
              kind: "error",
              file: currentFile(),
              message: "worker did not stop within termination grace",
            }
          : outcome,
      );
    }, graceMs);
    grace.unref();
    void worker.terminate().then(
      () => settle(outcome),
      (error: unknown) => {
        if (!hasExited()) worker.unref();
        settle(
          outcome.ok && !hasExited()
            ? {
                ok: false,
                kind: "error",
                file: currentFile(),
                message: `worker cleanup failed: ${errorMessage(error)}`,
              }
            : outcome,
        );
      },
    );
  });
}

/**
 * Worker-side entry point for a bounded Markdown check. Runs only in a Worker
 * started for `tag`, updates the shared file index atomically before each file
 * is read, and posts one structured reply back to the main thread.
 */
export function runMarkdownWorker<Input, Output>(
  tag: string,
  handle: (
    input: Input,
    onFile: (index: number) => void,
  ) => WorkerReply<Output>,
): void {
  if (isMainThread) return;
  const envelope = readEnvelope(workerData, tag);
  if (envelope === undefined) return;
  const reply = handle(envelope.input as Input, (index) => {
    Atomics.store(envelope.progress, 0, index);
  });
  parentPort?.postMessage(reply);
  parentPort?.close();
}

/**
 * Run a check's Markdown reading and search in one Worker with one shared time
 * limit across all files. Ends the Worker when the limit passes, on abort, on
 * error, or on completion, validates the reply shape, and bounds termination
 * wait so a blocked native call cannot hang the caller indefinitely.
 */
export async function runBoundedMarkdown<Input, Output>(
  workerUrl: URL | string,
  tag: string,
  input: Input,
  files: readonly string[],
  validate: (value: unknown) => value is Output,
  options?: BoundedMarkdownOptions,
): Promise<BoundedMarkdownOutcome<Output>> {
  const limitMs = options?.limitMs ?? MARKDOWN_READ_LIMIT_MS;
  if (!Number.isFinite(limitMs) || limitMs <= 0) {
    return {
      ok: false,
      kind: "error",
      file: undefined,
      message: `time limit must be a positive number of milliseconds, not ${limitMs}`,
    };
  }
  const graceMs = options?.terminateGraceMs ?? WORKER_TERMINATE_GRACE_MS;
  if (!Number.isFinite(graceMs) || graceMs <= 0) {
    return {
      ok: false,
      kind: "error",
      file: undefined,
      message: `termination grace must be a positive number of milliseconds, not ${graceMs}`,
    };
  }
  const signal = options?.signal;
  if (signal?.aborted) {
    return {
      ok: false,
      kind: "error",
      file: undefined,
      message: "aborted",
    };
  }

  const deadline = performance.now() + limitMs;
  const progress = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(progress, 0, -1);
  const currentFile = (): string | undefined => {
    const index = Atomics.load(progress, 0);
    return index >= 0 && index < files.length ? files[index] : undefined;
  };

  const rawTarget = options?.workerUrl ?? workerUrl;
  let worker: Worker;
  try {
    const target =
      typeof rawTarget === "string" && rawTarget.startsWith("file:")
        ? new URL(rawTarget)
        : rawTarget;
    worker = new Worker(target, {
      workerData: {
        boundedMarkdownWorker: tag,
        input,
        progress,
      } satisfies WorkerEnvelope<Input>,
    });
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      file: undefined,
      message: errorMessage(error),
    };
  }

  return await new Promise<BoundedMarkdownOutcome<Output>>((resolve) => {
    let settled = false;
    let exited = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = () => {
      finish(
        {
          ok: false,
          kind: "error",
          file: currentFile(),
          message: "aborted",
        },
        true,
      );
    };

    const finish = (
      outcome: BoundedMarkdownOutcome<Output>,
      terminate: boolean,
    ) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      worker.removeAllListeners();
      worker.on("error", () => undefined);
      worker.once("exit", () => {
        exited = true;
      });
      if (!terminate || exited) {
        resolve(outcome);
        return;
      }
      void stopWorker(worker, outcome, currentFile, graceMs, () => exited).then(
        resolve,
      );
    };

    const remaining = Math.max(0, deadline - performance.now());
    timer = setTimeout(() => {
      finish(
        {
          ok: false,
          kind: "timeout",
          file: currentFile(),
          limitMs,
        },
        true,
      );
    }, remaining);

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }

    worker.on("message", (raw: unknown) => {
      if (performance.now() >= deadline) {
        finish(
          {
            ok: false,
            kind: "timeout",
            file: currentFile(),
            limitMs,
          },
          true,
        );
        return;
      }
      const reply = parseWorkerReply(raw);
      if (reply === undefined) {
        finish(
          {
            ok: false,
            kind: "error",
            file: currentFile(),
            message: "worker sent an unexpected reply",
          },
          true,
        );
        return;
      }
      if (reply.kind === "input") {
        finish({ ok: false, kind: "input", message: reply.message }, true);
        return;
      }
      if (!validate(reply.value)) {
        finish(
          {
            ok: false,
            kind: "error",
            file: currentFile(),
            message: "worker sent a malformed reply payload",
          },
          true,
        );
        return;
      }
      finish({ ok: true, value: reply.value }, true);
    });

    worker.on("messageerror", () => {
      finish(
        {
          ok: false,
          kind: "error",
          file: currentFile(),
          message: "worker reply could not be decoded",
        },
        true,
      );
    });

    worker.on("error", (error: unknown) => {
      finish(
        {
          ok: false,
          kind: "error",
          file: currentFile(),
          message: errorMessage(error),
        },
        true,
      );
    });

    worker.on("exit", (code: number) => {
      exited = true;
      finish(
        {
          ok: false,
          kind: "error",
          file: currentFile(),
          message: `worker ended without an answer (exit code ${code})`,
        },
        false,
      );
    });
  });
}

/** Format a non-ok bounded-Markdown outcome as the reason passed to `couldNotCheck`. */
export function formatBoundedMarkdownFailure(
  outcome: Exclude<BoundedMarkdownOutcome<unknown>, { ok: true }>,
): string {
  if (outcome.kind === "input") return outcome.message;
  if (outcome.kind === "timeout") {
    const where =
      outcome.file !== undefined
        ? `stopped in ${outcome.file}`
        : "stopped before reading a file";
    return `reading the Markdown files took longer than ${formatSeconds(outcome.limitMs)}; ${where}; give the check fewer files per run`;
  }
  const target =
    outcome.file !== undefined ? outcome.file : "the Markdown files";
  return `reading ${target} failed: ${outcome.message}`;
}

/** Run a bounded Markdown check returning `Finding[]`, report findings or `okMessage`, and return its exit code. */
export async function runBoundedFindings<Input>(
  workerUrl: URL | string,
  rule: string,
  input: Input,
  files: readonly string[],
  okMessage: string,
  options?: BoundedMarkdownOptions,
): Promise<number> {
  const outcome = await runBoundedMarkdown<Input, Finding[]>(
    workerUrl,
    rule,
    input,
    files,
    isFindingList,
    options,
  );
  if (!outcome.ok)
    return couldNotCheck(rule, formatBoundedMarkdownFailure(outcome));
  return finishFindings(outcome.value, okMessage);
}
