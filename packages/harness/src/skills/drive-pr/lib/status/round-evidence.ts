/**
 * What one round's live findings contribute to the recorded round evidence:
 * the files they anchor to (`openThreadPaths`, for `structuralEscalationDue`
 * and the structural-churn brake) and whether any of them is `high` or
 * `blocker` (`roundSevere`, which keeps a round of real work from counting
 * toward the brake's same-file streak).
 *
 * The caller passes the findings already filtered (parked, held, left open
 * and standing provisional ones removed), so the two facts are read over
 * the same set.
 */
import {
  isSevereSeverity,
  readFindingGrounds,
  type SevereFindingGrounds,
} from "../../../../../../../plugin/shared/drive/finding-grounds.ts";
import { type LabelledRecord, severityOfRecord } from "../record-labels.ts";
import type { UnresolvedThread } from "./evidence.ts";

/** A summary-only finding as far as the round evidence reads it. */
interface SummaryFindingLike {
  path: string;
  severity: string;
  text?: string;
}

/** The finding text a thread carries: its first comment's body, or `null` when unreadable. */
function threadText(t: UnresolvedThread): string | null {
  const comments = t.comments;
  if (!Array.isArray(comments) || comments.length === 0) return null;
  const first: unknown = comments[0];
  if (typeof first !== "object" || first === null) return null;
  const body = (first as { body?: unknown }).body;
  return typeof body === "string" ? body : null;
}

/** The grounds reading of every severe finding in the round, in finding order. */
function severeGrounds(
  threads: readonly UnresolvedThread[],
  summary: readonly SummaryFindingLike[],
): SevereFindingGrounds[] {
  const grounds: SevereFindingGrounds[] = [];
  for (const t of threads) {
    const severity = severityOfRecord(t as LabelledRecord);
    if (!isSevereSeverity(severity)) continue;
    grounds.push({
      severity,
      ...readFindingGrounds(threadText(t)),
    });
  }
  for (const f of summary) {
    if (!isSevereSeverity(f.severity)) continue;
    grounds.push({
      severity: f.severity,
      ...readFindingGrounds(f.text),
    });
  }
  return grounds;
}

/**
 * The paths and the severity fact of one round's live findings.
 *
 * Set semantics, matching what `normalizeRoundPaths` will store: three
 * findings on one file in one round is one file. Non-string and empty
 * `path`s are dropped rather than stringified — a PR-level thread has
 * `path: null`, and `"null"` is not a file; an `unaccounted` summary
 * finding has `path: '(unknown)'`, a sentinel that names no file either.
 *
 * `.trim()` is used ONLY to detect a whitespace-only path, never to
 * transform the stored identity: two legitimate, distinct repository paths
 * can differ only by leading or trailing whitespace (`a.ts` vs ` a.ts`), and
 * trimming both would alias them to one recurrence key, arming
 * `structuralEscalationDue` on findings from two different files.
 *
 * A finding with no path still counts toward `severe`: a `high` finding on
 * the pull request as a whole is real work all the same. An unknown
 * severity cannot state that no finding was severe: `null` marks the round
 * unmeasured, so the brake fails closed rather than counting it toward a
 * streak as though it had read `severe: false`.
 */
export function roundEvidence(
  threads: readonly UnresolvedThread[],
  summary: readonly SummaryFindingLike[],
): {
  paths: string[];
  severe: boolean | null;
  grounds: SevereFindingGrounds[];
  loweredSevere: boolean | null;
} {
  const paths = [
    ...new Set([
      ...threads
        .map((t) => (t as { path?: unknown }).path)
        .filter((p): p is string => typeof p === "string" && p.trim() !== ""),
      ...summary
        .map((f) => f.path)
        .filter(
          (p): p is string =>
            typeof p === "string" && p.trim() !== "" && p !== "(unknown)",
        ),
    ]),
  ].sort((a, b) => {
    if (a < b) return -1;
    return a > b ? 1 : 0;
  });
  const severities = [
    ...threads.map((t) => severityOfRecord(t as LabelledRecord)),
    ...summary.map((f) => f.severity),
  ];
  const unknown = severities.includes("unknown");
  const grounds = severeGrounds(threads, summary);
  return {
    paths,
    severe: grounds.length > 0 ? true : unknown ? null : false,
    grounds,
    loweredSevere: loweredSeverity(grounds, unknown),
  };
}

/** Unknown severity or unreadable grounds can still keep the round severe. */
function loweredSeverity(
  grounds: readonly SevereFindingGrounds[],
  unknown: boolean,
): boolean | null {
  if (grounds.length === 0) return null;
  if (grounds.some((g) => g.severity === "blocker" || g.status !== "absent"))
    return true;
  return unknown ? null : false;
}

/**
 * Copy a round's evidence onto the status report. A recorded observation
 * only: the grounds beside a severe finding change no bucket, exit or brake.
 */
export function applyRoundEvidence(
  report: {
    openThreadPaths: string[] | null;
    roundSevere: boolean | null;
    roundGrounds: SevereFindingGrounds[] | null;
    roundLoweredSevere: boolean | null;
  },
  evidence: ReturnType<typeof roundEvidence>,
): void {
  report.openThreadPaths = evidence.paths;
  report.roundSevere = evidence.severe;
  report.roundGrounds = evidence.grounds;
  report.roundLoweredSevere = evidence.loweredSevere;
}
