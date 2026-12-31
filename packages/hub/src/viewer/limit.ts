import { refuse, type ViewerFailure } from "../core/viewer/ports.ts";

const WINDOW_MS = 60_000;
const REQUESTS_PER_WINDOW = 240;
const CONCURRENT_REQUESTS = 128;
const CONCURRENT_PER_VIEWER = 24;
// Only a change poll is held for up to 30 seconds. Bounding the slots all polls
// may take leaves the rest to other requests, operator requests included.
const CONCURRENT_POLLS = 96;
const CONCURRENT_POLLS_PER_VIEWER = 8;
// An agent's wait for answers takes a poll's slot too. Its own bounds leave 64
// of them to pages, and one person's agents can't take every wait's.
const CONCURRENT_WAITS = 32;
const CONCURRENT_WAITS_PER_VIEWER = 16;
const BUSY_RETRY_MS = 2_000;
const MAX_ACTIVE_VIEWERS = 4096;

type RateWindow = { started: number; count: number };
type Held = { requests: number; polls: number };

function pruneExpired(windows: Map<string, RateWindow>, now: number): void {
  for (const [id, window] of windows)
    if (window.started + WINDOW_MS <= now) windows.delete(id);
}

const refuseFor = (
  retryMs: number,
  code: "hub-busy" | "rate-limited",
  reason: string,
): ViewerFailure => ({ ...refuse(code, reason), retryMs });

/** The slots held in total and by each viewer. A viewer holding none has no entry. */
function slots() {
  const total: Held = { requests: 0, polls: 0 };
  const viewers = new Map<string, Held>();

  return {
    refusal(principal: string, isPoll: boolean): ViewerFailure | undefined {
      const own = viewers.get(principal);
      // A viewer over its own share is refused on that share before shared
      // saturation decides between rate-limited and hub-busy.
      if (
        isPoll &&
        own !== undefined &&
        own.polls >= CONCURRENT_POLLS_PER_VIEWER
      )
        return refuseFor(
          BUSY_RETRY_MS,
          "rate-limited",
          "This viewer holds too many change polls.",
        );
      if (own !== undefined && own.requests >= CONCURRENT_PER_VIEWER)
        return refuseFor(
          BUSY_RETRY_MS,
          "rate-limited",
          "This viewer has too many active requests.",
        );
      if (total.requests >= CONCURRENT_REQUESTS)
        return refuseFor(
          BUSY_RETRY_MS,
          "hub-busy",
          "The Hub viewer has too many active requests.",
        );
      if (isPoll && total.polls >= CONCURRENT_POLLS)
        return refuseFor(
          BUSY_RETRY_MS,
          "hub-busy",
          "The Hub viewer has too many change polls.",
        );
      return undefined;
    },
    /** A poll's slot that is nobody's own, if one is free. */
    places(): (() => void) | undefined {
      if (
        total.requests >= CONCURRENT_REQUESTS ||
        total.polls >= CONCURRENT_POLLS
      )
        return undefined;
      total.requests++;
      total.polls++;
      return () => {
        total.requests--;
        total.polls--;
      };
    },
    take(principal: string, isPoll: boolean): () => void {
      const own = viewers.get(principal) ?? { requests: 0, polls: 0 };
      viewers.set(principal, own);
      const polls = isPoll ? 1 : 0;
      for (const held of [total, own]) {
        held.requests++;
        held.polls += polls;
      }
      return () => {
        for (const held of [total, own]) {
          held.requests--;
          held.polls -= polls;
        }
        if (own.requests === 0) viewers.delete(principal);
      };
    },
  };
}

/** Counts each viewer's requests in its current minute. */
function minuteBudget() {
  const windows = new Map<string, RateWindow>();
  return function spend(
    principal: string,
    now: number,
  ): ViewerFailure | undefined {
    const current = windows.get(principal);
    if (current === undefined || current.started + WINDOW_MS <= now) {
      if (windows.size >= MAX_ACTIVE_VIEWERS) pruneExpired(windows, now);
      if (windows.size >= MAX_ACTIVE_VIEWERS)
        return refuseFor(
          BUSY_RETRY_MS,
          "hub-busy",
          "The Hub viewer has too many active callers.",
        );
      windows.set(principal, { started: now, count: 1 });
      return undefined;
    }
    if (current.count >= REQUESTS_PER_WINDOW)
      return refuseFor(
        current.started + WINDOW_MS - now,
        "rate-limited",
        "The viewer request rate limit was reached.",
      );
    current.count++;
    return undefined;
  };
}

/** Counts the polls of pages and the waits of agents together, so that both
 * leave the other requests their slots. */
export function heldPolls(nowMs: () => number) {
  const { refusal, take, places } = slots();
  const spend = minuteBudget();
  const waits = new Map<string, number>();
  const ended = new AbortController();
  return {
    /** Aborted once the Hub stops holding requests. */
    ended: ended.signal,
    end: () => ended.abort(),
    /** A request, or the poll of a page. */
    admit: (principal: string, isPoll = false): (() => void) | ViewerFailure =>
      // A request refused for want of a slot does not spend the minute budget,
      // which the same person needs for stop and hold.
      refusal(principal, isPoll) ??
      spend(principal, nowMs()) ??
      take(principal, isPoll),
    /** A slot for the wait of an agent, or undefined when it can't be held. It
     * counts neither as one of the person's own requests nor in their minute. */
    admitWait(principal: string): (() => void) | undefined {
      const own = waits.get(principal) ?? 0;
      const all = waits.values().reduce((sum, count) => sum + count, 0);
      if (own >= CONCURRENT_WAITS_PER_VIEWER || all >= CONCURRENT_WAITS) return;
      const leave = places();
      if (!leave) return;
      waits.set(principal, own + 1);
      return () => {
        leave();
        const left = (waits.get(principal) ?? 1) - 1;
        if (left) waits.set(principal, left);
        else waits.delete(principal);
      };
    },
  };
}

/** Bound authenticated traffic before opening a held feed read or invoking a tool. */
export const viewerLimiter = (nowMs: () => number) => heldPolls(nowMs).admit;
