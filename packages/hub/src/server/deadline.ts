import type { Socket } from "node:net";
import { type RefusalCode, RequestRefusal } from "./refusal.ts";
import type { HubRequestDeadline } from "./types.ts";

export interface RequestScope {
  readonly deadline: HubRequestDeadline;
  readonly check: () => void;
  readonly expire: () => void;
}

export async function withinRequestDeadline<T>(
  socket: Socket,
  now: number,
  timeoutMs: number,
  run: (scope: RequestScope) => Promise<T>,
): Promise<T> {
  const { promise: cancelled, reject } = Promise.withResolvers<never>();
  const controller = new AbortController();
  const signal = controller.signal;
  const deadlineAt = performance.now() + timeoutMs;
  const deadlineAtMs = Math.min(now + timeoutMs, Number.MAX_SAFE_INTEGER);
  function cancel(code: RefusalCode): void {
    if (signal.aborted) return;
    const error = new RequestRefusal(code);
    controller.abort(error);
    reject(error);
  }
  const expire = () => cancel("deadline-passed");
  const disconnected = () => cancel("invalid-request");
  function check(): void {
    if (performance.now() >= deadlineAt) expire();
    signal.throwIfAborted();
  }

  const timer = setTimeout(expire, timeoutMs);
  socket.once("close", disconnected);
  if (socket.destroyed) disconnected();
  try {
    const result = await Promise.race([
      run({ deadline: { signal, deadlineAtMs }, check, expire }),
      cancelled,
    ]);
    check();
    return result;
  } catch (error) {
    check();
    throw error;
  } finally {
    socket.off("close", disconnected);
    clearTimeout(timer);
  }
}
