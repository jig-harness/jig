/**
 * Timestamp validity for the PR sample: a stamp is a well-formed ISO-8601 UTC
 * instant, and one comment's current body is usable as of a cutoff only when
 * it existed by then and was not edited afterward. Kept beside `sample.ts` so
 * the sample module stays under the source-size limit.
 */
import { parseMs } from "../../../../../../plugin/shared/time.ts";

/** A timestamp string, or `null` for one GitHub did not give us. */
/**
 * An ISO-8601 UTC instant, or `null`.
 *
 * VALIDATED, not merely non-empty. Every consumer compares these
 * lexicographically — which is exact for ISO-8601 UTC and meaningless for
 * anything else — so a parseable-but-malformed payload like `"zzz"` sorts
 * after every real timestamp and can manufacture a recurrence out of nothing.
 * An unrecognised shape is `null`, which
 * every caller already treats as "ordering unreadable" and refuses to count.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function stamp(v: unknown): string | null {
  return typeof v === "string" && ISO_INSTANT.test(v) ? v : null;
}

/**
 * A `stamp()`-validated instant, as epoch milliseconds — `null` if `parseMs`
 * cannot resolve it (a structurally ISO-8601-shaped but calendrically invalid
 * value; `ISO_INSTANT` checks digit shape, not that e.g. month 13 is real).
 *
 * `recoverableAsOf`/`usableAsOf` need this rather than the raw string:
 * `ISO_INSTANT` permits an arbitrary-length fractional-second suffix, so two
 * valid instants at different precisions (`...00Z` vs `...00.5Z`) do not
 * compare correctly as strings — lexicographic order agrees with chronological
 * order only when every compared value shares the same fractional width.
 * Parsing to epoch numbers removes the precision
 * dependency entirely.
 */
export function epochOf(iso: string): number | null {
  const ms = parseMs(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Whether a comment's CURRENT body still reflects what it said `asOf` a given
 * cutoff, ASSUMING it already existed by then — the "was it edited since"
 * half only. GitHub always returns the current body, never a historical one,
 * so a comment edited after the cutoff has no way to recover what it said as
 * of that cutoff — it must be treated as unusable rather than read at either
 * version. Callers that have not already established the comment predates
 * `asOf` want `usableAsOf` below, which checks both halves.
 */
export function recoverableAsOf(
  n: { lastEditedAt?: unknown },
  asOf: string,
): boolean {
  const edited = n.lastEditedAt;
  if (edited === null || edited === undefined) return true;
  const editedAt = stamp(edited);
  if (editedAt === null) return false;
  const editedMs = epochOf(editedAt);
  const asOfMs = epochOf(asOf);
  return editedMs !== null && asOfMs !== null && editedMs <= asOfMs;
}

/**
 * Whether a comment's CURRENT body is usable as a stand-in for its body `asOf`
 * a cutoff at ALL — both halves: it must have existed by then (`createdAt <=
 * asOf`, on a readable timestamp) and, per `recoverableAsOf`, not have been
 * edited afterward. `recoverableAsOf` alone answers only the second half; a
 * comment created AFTER `asOf` — nothing requires a thread's first comment to
 * predate an arbitrary later cutoff — with a null `lastEditedAt` (never edited)
 * passes `recoverableAsOf` vacuously, which is exactly the gap the category
 * guard below had on its own: it checked `recoverableAsOf` but not `createdAt`,
 * so a raising comment posted after the cutoff still contributed its current
 * category to a supposedly `asOf`-frozen sample.
 */
export function usableAsOf(
  n: { createdAt?: unknown; lastEditedAt?: unknown },
  asOf: string,
): boolean {
  const at = stamp(n.createdAt);
  if (at === null) return false;
  const atMs = epochOf(at);
  const asOfMs = epochOf(asOf);
  if (atMs === null || asOfMs === null || atMs > asOfMs) return false;
  return recoverableAsOf(n, asOf);
}
