/** Merge-conflict evidence: the live events and replay report a conflict check reads, and the verdicts drawn from them. */
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { parseMs } from "../../../../../plugin/shared/time.ts";

export interface LiveEvent {
  type: "merge_conflict";
  ts: string;
  commit: string;
  path: string;
  pr: number | null;
}
export interface ReplayEvidence {
  schema: "merge-conflicts/v1";
  shallow: boolean;
  merges: {
    commit: string;
    conflicted: boolean;
    pullRequest: number | null;
    date: string;
  }[];
}
export function liveEvent(value: unknown): value is LiveEvent {
  return (
    isRecord(value) &&
    value.type === "merge_conflict" &&
    typeof value.ts === "string" &&
    Number.isFinite(parseMs(value.ts)) &&
    typeof value.commit === "string" &&
    typeof value.path === "string" &&
    (value.pr === null || Number.isInteger(value.pr))
  );
}
export interface ConflictEvidence {
  report: ReplayEvidence | null;
  complete?: boolean;
  events: LiveEvent[];
}

export type CohortPr = { number: number; mergedAt: string };
export type Ancestry = { commits: Set<string>; merges: Set<string> } | null;

/** Direct PR marks remain useful even when its head has disappeared. */
export function directlyConflicted(
  pr: CohortPr,
  evidence: ConflictEvidence,
): boolean {
  return (
    evidence.events.some(
      (e) => e.pr === pr.number && parseMs(e.ts) <= parseMs(pr.mergedAt),
    ) ||
    (evidence.report?.merges ?? []).some(
      (m) =>
        m.conflicted &&
        m.pullRequest === pr.number &&
        parseMs(m.date) <= parseMs(pr.mergedAt),
    )
  );
}

export function historyConflicted(
  sample: { mergeCommitOid: string },
  ancestry: Ancestry,
  evidence: ConflictEvidence,
): boolean {
  const belongs = (commit: string) =>
    commit === sample.mergeCommitOid || ancestry?.commits.has(commit);
  return (
    evidence.events.some((e) => belongs(e.commit)) ||
    (evidence.report?.merges ?? []).some(
      (m) => m.conflicted && belongs(m.commit),
    )
  );
}

export function replayComplete(
  ancestry: Ancestry,
  evidence: ConflictEvidence,
  replayed: ReadonlySet<string>,
): boolean {
  return (
    ancestry !== null &&
    evidence.report !== null &&
    !evidence.report.shallow &&
    evidence.complete !== false &&
    [...ancestry.merges].every((oid) => replayed.has(oid))
  );
}

/**
 * A pull request's ancestry from `git rev-list --first-parent --parents`
 * over its head, less its merge's first parent (`listed`), and its merge
 * commit's own `--parents` row (`landed`); null when nothing was listed.
 */
export function ancestryFrom(listed: string, landed: string[]): Ancestry {
  if (listed.trim() === "") return null;
  const rows = listed
    .trim()
    .split("\n")
    .map((line) => line.split(" "));
  rows.push(landed);
  return {
    commits: new Set(rows.map((r) => r[0] as string)),
    merges: new Set(
      rows.filter((r) => r.length > 2).map((r) => r[0] as string),
    ),
  };
}
