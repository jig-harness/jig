// Scope: the single rule for whether an attempt ended as finished work,
// shared across every SQL and TypeScript reader.
import { type SQL, sql } from "drizzle-orm/sql";

/** How an attempt on an issue ended whose host opened its pull request and went
 * away before it reported the end. */
export const PUBLISHED = "published";

/** Terminal states that record finished work (`packages/hub/README.md`). */
const FINISHED_ATTEMPT_TERMINALS = [
  "completed",
  PUBLISHED,
  "released:completed",
] as const;

const FINISHED_SET: ReadonlySet<string> = new Set(FINISHED_ATTEMPT_TERMINALS);

/** Comma-separated SQL string literals for IN / NOT IN predicates. */
export const FINISHED_ATTEMPT_SQL = FINISHED_ATTEMPT_TERMINALS.map(
  (value) => `'${value}'`,
).join(",");

/** Whether `terminal` records finished work. */
export const isFinishedAttempt = (
  terminal: string | null | undefined,
): boolean => terminal != null && FINISHED_SET.has(terminal);

/** SQL predicate: `column` records finished work. */
export const finishedAttempt = (column: string): SQL =>
  sql.raw(`${column} IN (${FINISHED_ATTEMPT_SQL})`);
