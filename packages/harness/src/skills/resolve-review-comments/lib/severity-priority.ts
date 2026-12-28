/**
 * The priority a deferred review finding is filed at, from its severity: the
 * one mapping the deferred-section filing path reads (`file-deferred.ts`
 * through the tracker interface), so a finding keeps one priority.
 *
 * Priorities are the tracker interface's: 0 none, then 1 (urgent) to 4
 * (low). A finding of `unknown` severity files as medium: a finding nothing
 * ranked is not low priority but unranked, and an unranked follow-up cannot
 * be worked in order (M9, priority and category at birth).
 */
import {
  CANONICAL_SEVERITIES,
  SEVERITY_UNKNOWN,
} from "../../../shared/review-threads/ladder.ts";

/**
 * The priority each severity token files at. A blocker is urgent, since
 * ranking it below high would understate the one severity that should never
 * have been deferred at all; `unknown` is medium.
 */
export const SEVERITY_TO_PRIORITY: Readonly<Record<string, number>> = {
  [SEVERITY_UNKNOWN]: 3, // Medium
  low: 4,
  medium: 3,
  high: 2,
  blocker: 1, // Urgent
};

// Fails closed at import time when the key set drifts from the severity
// vocabulary: a token with no row would file with no priority at all, the
// failure this mapping exists to prevent.
{
  const expected = new Set([...CANONICAL_SEVERITIES, SEVERITY_UNKNOWN]);
  const actual = new Set(Object.keys(SEVERITY_TO_PRIORITY));
  const missing = [...expected].filter((s) => !actual.has(s));
  const extra = [...actual].filter((s) => !expected.has(s));
  if (missing.length > 0 || extra.length > 0)
    throw new Error(
      `SEVERITY_TO_PRIORITY's keys no longer match the severity vocabulary` +
        `${missing.length > 0 ? `: missing [${missing.join(", ")}]` : ""}` +
        `${extra.length > 0 ? `: stale [${extra.join(", ")}]` : ""}`,
    );
}

/** The priority `severity` files at; throws on a token outside the vocabulary. */
export function severityPriority(severity: string): number {
  const priority = Object.hasOwn(SEVERITY_TO_PRIORITY, severity)
    ? SEVERITY_TO_PRIORITY[severity]
    : undefined;
  if (priority === undefined) throw new Error(`Unknown severity '${severity}'`);
  return priority;
}
