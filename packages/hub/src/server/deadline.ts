import type { Socket } from "node:net";
import { failedCheck, RequestRefusal } from "./refusal.ts";
import type { HubRequestDeadline } from "./types.ts";

export interface RequestScope {
  readonly deadline: HubRequestDeadline;
  readonly check: () => void;
  readonly expire: () => void;
  /** From here on the work goes on when the sender leaves, who is still
   * reported as gone.
   *
   * So a complete delivery keeps its place in the queue on purpose, also
   * before its work starts: a forge sends it only once, and doing it saves the
   * retry. But only until its deadline. After that nobody would do it, and
   * while the disk hangs it would hold the queue's room against senders that
   * still wait. */
  readonly outlive: () => void;
}

function expectedCancellation(error: unknown): boolean {
  return (
    (error instanceof RequestRefusal &&
      error.failure.code !== "internal-defect") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export async function withinRequestDeadline<T>(
  socket: Socket,
  now: number,
  timeoutMs: number,
  run: (scope: RequestScope) => Promise<T>,
  reportLateDefect: (cause: unknown) => void,
): Promise<T> {
  const { promise: cancelled, reject } = Promise.withResolvers<never>();
  const controller = new AbortController();
  const signal = controller.signal;
  const deadlineAt = performance.now() + timeoutMs;
  const deadlineAtMs = Math.min(now + timeoutMs, Number.MAX_SAFE_INTEGER);
  function cancel(error: RequestRefusal): void {
    if (signal.aborted) return;
    controller.abort(error);
    reject(error);
  }
  const expire = () => cancel(new RequestRefusal("deadline-passed"));
  // The sender hung up before the reply: it learns nothing, whatever is framed.
  let outlives = false;
  let left = false;
  const disconnected = () => {
    const gone = failedCheck("sender-left", "invalid-request");
    if (!outlives) return cancel(gone);
    left = true;
    // It still ends the wait of a delivery that has not started, but it does
    // not keep a stopping Hub alive.
    timer.unref();
    reject(gone);
  };
  const passed = () => signal.aborted || performance.now() >= deadlineAt;
  function check(): void {
    if (passed()) expire();
    signal.throwIfAborted();
  }

  const timer = setTimeout(expire, timeoutMs);
  socket.once("close", disconnected);
  if (socket.destroyed) disconnected();
  try {
    const work = run({
      deadline: { signal, deadlineAtMs, passed },
      check,
      expire,
      outlive: () => (outlives = true),
    }).catch((cause) => {
      if ((signal.aborted || left) && !expectedCancellation(cause))
        reportLateDefect(cause);
      throw cause;
    });
    const settled = () => clearTimeout(timer);
    void work.then(settled, settled);
    const result = await Promise.race([work, cancelled]);
    check();
    return result;
  } catch (error) {
    const aborted = signal.aborted;
    try {
      check();
    } catch (replacement) {
      if (replacement !== error && !aborted && !expectedCancellation(error))
        reportLateDefect(error);
      throw replacement;
    }
    throw error;
  } finally {
    socket.off("close", disconnected);
    if (!left) clearTimeout(timer);
  }
}
