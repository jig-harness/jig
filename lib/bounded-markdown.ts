// Scope: bound total wall-clock time spent reading and searching Markdown
// files across one check run in one Worker ended by the main thread.
import { fileURLToPath } from "node:url";
import * as wt from "node:worker_threads";

/** Total time one check run may spend reading and searching its Markdown files. */
export const MARKDOWN_READ_LIMIT_MS = 60_000;

export interface BoundOptions {
  limitMs?: number | undefined;
  workerUrl?: URL | string | undefined;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };
type Payload<T> = { input: T; progress: Int32Array };

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Define a Worker-backed Markdown scan bounded by one wall-clock limit across all files. */
export function boundedMarkdown<Input, Output>(
  moduleUrl: string,
  work: (input: Input, onFile: (index: number) => void) => Output,
) {
  if (!wt.isMainThread && fileURLToPath(moduleUrl) === Bun.main) {
    const { input, progress } = wt.workerData as Payload<Input>;
    const onFile = (i: number) => Atomics.store(progress, 0, i);
    wt.parentPort?.postMessage(work(input, onFile));
    wt.parentPort?.close();
  }
  return async (
    input: Input,
    files: readonly string[],
    options?: BoundOptions,
  ): Promise<Outcome<Output>> => {
    const limitMs = options?.limitMs ?? MARKDOWN_READ_LIMIT_MS;
    const progress = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(progress, 0, -1);
    const current = () => files[Atomics.load(progress, 0)];
    const fail = (msg: string): Outcome<Output> => ({
      ok: false,
      reason: `reading ${current() ?? "the Markdown files"} failed: ${msg}`,
    });

    let worker: wt.Worker;
    try {
      const raw = options?.workerUrl ?? moduleUrl;
      const target =
        typeof raw === "string" && raw.startsWith("file:") ? new URL(raw) : raw;
      worker = new wt.Worker(target, { workerData: { input, progress } });
    } catch (error) {
      return fail(errMsg(error));
    }

    return await new Promise<Outcome<Output>>((resolve) => {
      let done = false;
      const finish = (outcome: Outcome<Output>, terminate: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker.removeAllListeners();
        worker.on("error", () => undefined);
        const settle = () => resolve(outcome);
        if (terminate) void worker.terminate().then(settle, settle);
        else settle();
      };
      const timer = setTimeout(() => {
        const f = current();
        const where = f ? `stopped in ${f}` : "stopped before reading a file";
        const s = Number((limitMs / 1000).toFixed(3));
        const reason = `reading the Markdown files took longer than ${s} s; ${where}; give the check fewer files per run`;
        finish({ ok: false, reason }, true);
      }, limitMs);
      worker.on("message", (v: Output) => finish({ ok: true, value: v }, true));
      worker.on("error", (e: unknown) => finish(fail(errMsg(e)), true));
      worker.on("exit", (c: number) => {
        finish(fail(`worker ended without an answer (exit code ${c})`), false);
      });
    });
  };
}
