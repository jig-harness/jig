// Scope: how often a run lost its prompt cache: an answer for which the
// provider had to take in again what an earlier answer of the same
// conversation had already sent. It waited longer than the provider keeps a
// prompt, or the start of the prompt changed.
import type { Used } from "./usage-meters.ts";

/** One answer of a model, in the order they came. */
export interface ConversationAnswer {
  /** Sub-agents have conversations of their own. */
  readonly conversation?: string | undefined;
  readonly used?: Used | undefined;
}

/** Providers cache no short prompt: the longest least length is 4,096 tokens. */
const LEAST_CACHED = 4_096;

/**
 * The answers that lost the cache, or undefined when one of them did not state
 * what it read. A prompt that got shorter was cut by the program, which is no
 * loss. Neither is a part that is read anew after a change near its end.
 */
export function cacheMisses(
  answers: Iterable<ConversationAnswer>,
): number | undefined {
  const sent = new Map<string, number>();
  let misses = 0;
  for (const { conversation = "", used } of answers) {
    if (used?.cacheRead === undefined) return undefined;
    // Each model has a cache of its own.
    const key = JSON.stringify([conversation, used.model]);
    const before = sent.get(key) ?? 0;
    const prompt = used.input + used.cacheRead + (used.cacheWrite ?? 0);
    if (
      before >= LEAST_CACHED &&
      prompt >= before &&
      used.cacheRead < before / 2
    )
      misses += 1;
    sent.set(key, prompt);
  }
  return misses;
}
