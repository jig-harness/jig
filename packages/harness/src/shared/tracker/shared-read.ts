/**
 * One read shared by its callers. It runs under a controller of its own, which
 * aborts the read in flight once every caller holding a signal has given up
 * (a caller with none keeps it running); a failed or abandoned read is
 * forgotten, so the next caller starts afresh. `stopped` is the error a caller
 * whose signal has aborted is refused with.
 */
export function sharedRead<T>(
  run: (signal: AbortSignal) => Promise<T>,
  stopped: (signal: AbortSignal) => Error,
): (signal?: AbortSignal) => Promise<T> {
  interface Op {
    promise: Promise<T>;
    control: AbortController;
    waiters: number;
    done: boolean;
  }
  let op: Op | undefined;
  return (signal) => {
    if (signal?.aborted === true) return Promise.reject(stopped(signal));
    if (op === undefined) {
      const control = new AbortController();
      const started: Op = {
        promise: run(control.signal),
        control,
        waiters: 0,
        done: false,
      };
      op = started;
      started.promise.then(
        () => {
          started.done = true;
        },
        () => {
          started.done = true;
          if (op === started) op = undefined;
        },
      );
    }
    const current = op;
    current.waiters++;
    if (signal === undefined || current.done) return current.promise;
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        current.waiters--;
        if (current.waiters === 0 && !current.done) {
          current.control.abort(signal.reason);
          if (op === current) op = undefined;
        }
        reject(stopped(signal));
      };
      signal.addEventListener("abort", abort, { once: true });
      current.promise
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
    });
  };
}
