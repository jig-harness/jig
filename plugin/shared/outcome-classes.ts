/**
 * The closed list of outcome classes. An answer that fits more than one
 * takes the first in this order; one that fits none is `unknown`, carrying
 * its last state, so the list grows from the log, never from guesses.
 */
export const OUTCOME_CLASSES = [
  "converged",
  "merged",
  "quota wall",
  "sign-in failure",
  "startup breaker",
  "parked for a person",
  "arm pending",
  "stopped by person",
  "stalled",
  "died",
  "refused",
  "gates failed",
  "read failed",
  "tool failed",
  "double claim",
  "unknown",
] as const;
export type OutcomeClass = (typeof OUTCOME_CLASSES)[number];
