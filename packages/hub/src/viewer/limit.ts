import { refuse, type ViewerFailure } from "../core/viewer/ports.ts";

const WINDOW_MS = 60_000;
const REQUESTS_PER_WINDOW = 240;
const CONCURRENT_REQUESTS = 128;
const MAX_ACTIVE_VIEWERS = 4096;

type RateWindow = { started: number; count: number };

function pruneExpired(windows: Map<string, RateWindow>, now: number): void {
  for (const [id, window] of windows)
    if (window.started + WINDOW_MS <= now) windows.delete(id);
}

/** Bound authenticated traffic before opening a held feed read or invoking a tool. */
export function viewerLimiter(nowMs: () => number) {
  const windows = new Map<string, RateWindow>();
  let active = 0;
  return (principal: string): (() => void) | ViewerFailure => {
    const now = nowMs();
    const current = windows.get(principal);
    if (active >= CONCURRENT_REQUESTS)
      return refuse("hub-busy", "The Hub viewer has too many active requests.");
    if (current === undefined || current.started + WINDOW_MS <= now) {
      if (windows.size >= MAX_ACTIVE_VIEWERS) pruneExpired(windows, now);
      if (windows.size >= MAX_ACTIVE_VIEWERS)
        return refuse(
          "hub-busy",
          "The Hub viewer has too many active callers.",
        );
      windows.set(principal, { started: now, count: 1 });
    } else {
      if (current.count >= REQUESTS_PER_WINDOW)
        return {
          ...refuse(
            "rate-limited",
            "The viewer request rate limit was reached.",
          ),
          retryMs: current.started + WINDOW_MS - now,
        };
      current.count++;
    }
    active++;
    return () => {
      active--;
    };
  };
}
