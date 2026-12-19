import { refuse, type ViewerFailure } from "../core/viewer/ports.ts";

const WINDOW_MS = 60_000;
const REQUESTS_PER_WINDOW = 240;
const CONCURRENT_REQUESTS = 128;
const MAX_ACTIVE_VIEWERS = 4096;
// Only a change poll is held for up to 30 seconds. Bounding the slots all polls
// may take leaves the rest to other requests, operator requests included.
const POLL_SLOTS = 96;
const POLL_SLOTS_PER_VIEWER = 8;
const POLL_RETRY_MS = 2_000;

type RateWindow = { started: number; count: number };

function pruneExpired(windows: Map<string, RateWindow>, now: number): void {
  for (const [id, window] of windows)
    if (window.started + WINDOW_MS <= now) windows.delete(id);
}

const retryable = (
  code: "hub-busy" | "rate-limited",
  reason: string,
  retryMs: number,
): ViewerFailure => ({ ...refuse(code, reason), retryMs });

/** Counts held change polls in total and for each viewer. */
function pollShares() {
  const perViewer = new Map<string, number>();
  let total = 0;
  return {
    refusal(principal: string): ViewerFailure | undefined {
      if ((perViewer.get(principal) ?? 0) >= POLL_SLOTS_PER_VIEWER)
        return retryable(
          "rate-limited",
          "This viewer holds too many change polls.",
          POLL_RETRY_MS,
        );
      if (total >= POLL_SLOTS)
        return retryable(
          "hub-busy",
          "The Hub viewer has too many change polls.",
          POLL_RETRY_MS,
        );
      return undefined;
    },
    take(principal: string): () => void {
      total++;
      perViewer.set(principal, (perViewer.get(principal) ?? 0) + 1);
      return () => {
        total--;
        const left = (perViewer.get(principal) ?? 1) - 1;
        if (left > 0) perViewer.set(principal, left);
        else perViewer.delete(principal);
      };
    },
  };
}

/** Bound authenticated traffic before opening a held feed read or invoking a tool. */
export function viewerLimiter(nowMs: () => number) {
  const windows = new Map<string, RateWindow>();
  const polls = pollShares();
  let active = 0;

  function spend(principal: string, now: number): ViewerFailure | undefined {
    const current = windows.get(principal);
    if (current === undefined || current.started + WINDOW_MS <= now) {
      if (windows.size >= MAX_ACTIVE_VIEWERS) pruneExpired(windows, now);
      if (windows.size >= MAX_ACTIVE_VIEWERS)
        return refuse(
          "hub-busy",
          "The Hub viewer has too many active callers.",
        );
      windows.set(principal, { started: now, count: 1 });
      return undefined;
    }
    if (current.count >= REQUESTS_PER_WINDOW)
      return retryable(
        "rate-limited",
        "The viewer request rate limit was reached.",
        current.started + WINDOW_MS - now,
      );
    current.count++;
    return undefined;
  }

  return (principal: string, isPoll = false): (() => void) | ViewerFailure => {
    if (active >= CONCURRENT_REQUESTS)
      return refuse("hub-busy", "The Hub viewer has too many active requests.");
    // Poll shares come before the minute window so refused polls do not spend
    // the budget the same person needs for stop and hold.
    const refused =
      (isPoll ? polls.refusal(principal) : undefined) ??
      spend(principal, nowMs());
    if (refused !== undefined) return refused;
    active++;
    const freePoll = isPoll ? polls.take(principal) : undefined;
    return () => {
      active--;
      freePoll?.();
    };
  };
}
