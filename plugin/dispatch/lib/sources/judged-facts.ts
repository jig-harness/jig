/**
 * Answers a shared view keeps across changed items and full readings. The
 * reader that asked decides whether one is still fresh, and can still serve
 * an older one while it waits for its turn to read again.
 */
import type { JudgedFact } from "./queue-snapshot.ts";

/** An answer nobody has read again for this long is about an item that left the queue. */
const KEPT_MS = 24 * 60 * 60_000;

export interface JudgedFacts {
  /** The kept answer and when it was read, whatever has changed since. */
  kept<T>(item: string, kind: string): { at: number; value: T } | undefined;
  /** Keep an answer, with the other issues whose changes the probe watches for it. */
  keep(
    item: string,
    kind: string,
    value: unknown,
    watch: readonly string[],
  ): void;
  /** Forget an answer after an action changed its evidence. */
  drop(item: string, kind: string): void;
  saved(): Record<string, JudgedFact>;
}

export function judgedFacts(
  snapshot: Readonly<Record<string, JudgedFact>> | undefined,
  nowMs: number,
  save: () => void,
): JudgedFacts {
  const facts = new Map(
    Object.entries(snapshot ?? {}).filter(([, { at }]) => nowMs - at < KEPT_MS),
  );
  const keyOf = (item: string, kind: string) =>
    JSON.stringify([item.toLowerCase(), kind]);
  return {
    kept<T>(item: string, kind: string) {
      const fact = facts.get(keyOf(item, kind));
      return fact === undefined
        ? undefined
        : { at: fact.at, value: fact.value as T };
    },
    keep(item, kind, value, watch) {
      facts.set(keyOf(item, kind), {
        item,
        at: nowMs,
        value,
        watch: [...watch],
      });
      save();
    },
    drop(item, kind) {
      if (facts.delete(keyOf(item, kind))) save();
    },
    saved: () => Object.fromEntries(facts),
  };
}
