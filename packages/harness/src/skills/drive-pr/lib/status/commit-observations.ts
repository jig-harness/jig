/** REST observations of a commit, without reading the caller's reviewer settings. */
import { checkRunSummaryOf } from "../../../../../../../plugin/shared/reviewer-profiles.ts";
import { suiteIdOf } from "../ci-hold.ts";

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  app: string;
  title: string;
  /** The check run's output summary, at most its first 2000 characters; absent when it has none. */
  summary?: string;
  /** Whether the full output summary, before the cut, says the reviewer gave up. */
  summaryGaveUp?: true;
  id: number;
  /** ISO timestamp, or `null` for a queued attempt that has not started —
   * the same nullability `latestPerName`'s ordering comment already documents.
   * Read by the stranded-check-run bypass to floor how long an
   * `in_progress` run must have been running before its sticky is trusted,
   * distinguishing a genuine in-flight publish (seconds) from a stranded one
   * (measured: 3.5+ hours). */
  started: string | null;
  /** ISO timestamp; absent or `null` until it has completed. */
  completed?: string | null;
  /** How many annotations the check run carries; `null` when omitted. */
  annotationsCount?: number | null;
  /** The check suite of the workflow run behind it, when it names one. */
  suiteId?: number | null;
}

export function parsePages(raw: string): unknown[] | null {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  }
}

/** How many annotations a check run's output carries, or `null` when omitted. */
function annotationsCountOf(output: unknown): number | null {
  const count =
    typeof output === "object" && output !== null && !Array.isArray(output)
      ? (output as Record<string, unknown>).annotations_count
      : undefined;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
    ? count
    : null;
}

/** What ties a check-run to its workflow run and to when it ended. */
function jobTiming(c: Record<string, unknown>) {
  return {
    completed: typeof c.completed_at === "string" ? c.completed_at : null,
    annotationsCount: annotationsCountOf(c.output),
    suiteId: suiteIdOf(c.check_suite),
  };
}

/** A check run's output summary, bounded, when it carries one; `summaryGaveUp` reads all of it first. */
function summaryOf(output: unknown): {
  summary?: string;
  summaryGaveUp?: true;
} {
  return checkRunSummaryOf(output);
}

/** One check-run of a listing page, reduced to the fields the decision reads. */
export function checkRunOf(c: Record<string, unknown>): CheckRun {
  return {
    name: String(c.name ?? ""),
    status: String(c.status ?? ""),
    conclusion: c.conclusion === null ? null : String(c.conclusion ?? ""),
    app: String(((c.app as Record<string, unknown> | null)?.slug ?? "") || ""),
    title: String(
      ((c.output as Record<string, unknown> | null)?.title ?? "") || "",
    ),
    ...summaryOf(c.output),
    id: Number(c.id ?? 0),
    started: c.started_at === null ? null : String(c.started_at ?? "") || null,
    ...jobTiming(c),
  };
}
