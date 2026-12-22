// Scope: notice that the device slept. A laptop that wakes tells the page
// nothing: its request hangs on a connection that is gone, and the page would
// go on showing what it knew before.
import { deviceNow } from "./wall-time.ts";

const TICK_MS = 1_000;
/** Longer than a busy page delays a timer. A hidden page is not connected. */
const ASLEEP_MS = 10_000;

export function onWake(
  wake: () => void,
  signal: AbortSignal,
  now = deviceNow,
  tickMs = TICK_MS,
): void {
  let last = now();
  const timer = setInterval(() => {
    const before = last;
    last = now();
    if (last - before >= ASLEEP_MS) wake();
  }, tickMs);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
