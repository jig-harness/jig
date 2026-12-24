// Scope: how long deliveries took to have an effect over the last hour, by
// source. A time runs from the stored receipt of the delivery to the moment the
// read that covered it was durable. It is kept in one small count per minute,
// so a busy hour is never cut short. Nothing here waits, starts a timer or holds
// a stop.
import type { CapturedTarget } from "../storage/index.ts";
import { targetNamespace } from "../intake/index.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export interface DeliveryTimes {
  readonly count: number;
  readonly averageMs: number;
  readonly slowestMs: number;
}

interface Minute {
  count: number;
  totalMs: number;
  slowestMs: number;
}

/** One source's items: a repository's partition, or a tracker's with one of its
 * namespaces. */
export const itemsKey = (partition: string, namespace: string | null) =>
  JSON.stringify([partition, namespace]);

export function createDeliveryTimes({
  nowMs,
  receivedAt,
}: {
  readonly nowMs: () => number;
  /** When each delivery that this capture's read made good was received. */
  readonly receivedAt: (
    captured: CapturedTarget,
    sinceMs: number,
  ) => readonly number[];
}) {
  const sources = new Map<string, Map<number, Minute>>();

  function add(key: string, atMs: number, received: readonly number[]) {
    const minutes = sources.get(key) ?? new Map<number, Minute>();
    sources.set(key, minutes);
    for (const start of minutes.keys())
      if (start <= atMs - HOUR_MS - MINUTE_MS) minutes.delete(start);
    const start = atMs - (atMs % MINUTE_MS);
    const minute = minutes.get(start) ?? { count: 0, totalMs: 0, slowestMs: 0 };
    minutes.set(start, minute);
    for (const receivedAtMs of received) {
      const tookMs = Math.max(0, atMs - receivedAtMs);
      minute.count += 1;
      minute.totalMs += tookMs;
      minute.slowestMs = Math.max(minute.slowestMs, tookMs);
    }
  }

  return {
    /** A read is durable: note the deliveries it made good. */
    covered(captured: CapturedTarget): void {
      if (captured.watermark === 0) return;
      try {
        const atMs = nowMs();
        const received = receivedAt(captured, atMs - HOUR_MS);
        if (received.length > 0)
          add(
            itemsKey(captured.partition, targetNamespace(captured)),
            atMs,
            received,
          );
      } catch {
        // The read stands, whatever its measurement meets, also while the
        // storage closes.
      }
    },
    /** The last hour of these sources together, if any delivery took effect. A
     * minute counts until it is wholly older than an hour. */
    lastHour(keys: Iterable<string>): DeliveryTimes | undefined {
      const since = nowMs() - HOUR_MS;
      const all = { count: 0, totalMs: 0, slowestMs: 0 };
      for (const key of keys)
        for (const [start, minute] of sources.get(key) ?? []) {
          if (start <= since - MINUTE_MS) continue;
          all.count += minute.count;
          all.totalMs += minute.totalMs;
          all.slowestMs = Math.max(all.slowestMs, minute.slowestMs);
        }
      return all.count === 0
        ? undefined
        : {
            count: all.count,
            averageMs: Math.round(all.totalMs / all.count),
            slowestMs: all.slowestMs,
          };
    },
  };
}
