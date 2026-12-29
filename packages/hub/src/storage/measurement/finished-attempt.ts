// Scope: the single finished-attempt rule for model comparison and run records.
// Other Hub storage readers must not use this rule because workflow decisions
// distinguish completed work from lease releases such as released:completed
// and published.

const FINISHED_ATTEMPT_TERMINALS: ReadonlySet<string> = new Set([
  "completed",
  "published",
  "released:completed",
]);

/** Whether `terminal` records finished work for model comparison and run
 * records; other storage readers must not use this because workflow decisions
 * distinguish completed work from `released:completed` and `published`. */
export const isFinishedAttempt = (
  terminal: string | null | undefined,
): boolean => terminal != null && FINISHED_ATTEMPT_TERMINALS.has(terminal);
