// Scope: the two reports of one attempt. A worker's proposal and its terminal
// report can both say what one run used, and each part is counted in only one
// of them. The one that counts a part can be trimmed before the other. What is
// left of it then says so, or the part would count again in the other.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import {
  type Evidence,
  fields,
  newestSql,
  nonNegative,
  readEvidence,
  storedBoundary,
} from "./model.ts";
import { learningSignals, tokenLines } from "./run-parts.ts";

/** Whether a report states a part that only one of the two counts. */
const STATES = {
  tokens: (tx: Queries, report: Evidence) => tokenLines(tx, report).length > 0,
  bundles: (_tx: Queries, { details }: Evidence) => details.bundles === true,
  signals: (tx: Queries, report: Evidence) =>
    learningSignals(tx, report).length > 0,
} as const;
export type Part = keyof typeof STATES;
const PARTS = Object.keys(STATES) as Part[];

export const statesTokens = STATES.tokens;

/** The event of the other report on the same attempt. */
export const otherReport = (
  workId: unknown,
  attempt: unknown,
  resultKind: unknown,
) =>
  canonicalJson([
    "result",
    workId,
    attempt,
    resultKind === "terminal" ? "proposal" : "terminal",
  ]);

const otherEvent = ({ workId, attempt, details }: Evidence) =>
  otherReport(workId, attempt, details.resultKind);

/** The reports stored under the other event, one for each run it names. */
const otherReports = (tx: Queries, row: Evidence) =>
  readEvidence(
    tx,
    sql`o.p='work' AND o.source=${row.source} AND o.event_id=${otherEvent(row)} AND ${newestSql}`,
  );

/** What a trimmed report counted for the other one, which was still stored. */
interface CountedFor {
  /** The revision of the other report. A later one says something new. */
  readonly revision: number;
  readonly parts: readonly Part[];
  /** How long the run took, or null if it did not say. Only of the proposal
   * that a terminal report asks for it. */
  readonly durationMs?: number | null;
}

/** The other report of a run, as far as it bears on what this one counts. */
export interface Other {
  /** The fact that counts this part instead, if the other report does. */
  readonly counts: (part: Part) => Evidence | undefined;
  /** How long the run took, as the proposal beside a terminal report says. */
  readonly durationMs: number | null;
}

/** The terminal report counts a part, unless only the proposal states it. */
function countsInstead(
  tx: Queries,
  other: Evidence,
  row: Evidence,
  part: Part,
) {
  const stated = STATES[part](tx, other);
  return stated === STATES[part](tx, row)
    ? row.details.resultKind === "proposal"
    : stated;
}

/** The proposal that says how long a terminal report's run took: that of the
 * same run, or the only one there is. */
const proposalFor = (row: Evidence, proposals: readonly Evidence[]) =>
  row.details.resultKind === "terminal"
    ? (proposals.find(({ runId }) => runId === row.runId) ??
      (proposals.length === 1 ? proposals[0] : undefined))
    : undefined;

const durationMsIn = (proposal: Evidence | undefined) =>
  !proposal || proposal.details.disputedBy !== undefined
    ? null
    : nonNegative(fields(proposal.details.execution)?.durationMs);

/** What is left of a trimmed report that counted something for this one. */
function trimmedOther(tx: Queries, row: Evidence) {
  const left = tx.all<{ boundary: string; lineage: string | null }>(
    sql`SELECT boundary,lineage FROM trimmed_evidence
      WHERE p='work' AND source=${row.source} AND event_id=${otherEvent(row)} ORDER BY revision DESC`,
  );
  for (const { boundary, lineage } of left) {
    const said = fields(lineage && parseStoredJson(lineage));
    const counted = said?.countedFor;
    const found = Array.isArray(counted)
      ? (counted as CountedFor[]).find(
          ({ revision }) => revision === row.revision,
        )
      : undefined;
    if (found)
      return {
        ...found,
        runId: said?.run ?? null,
        boundary: storedBoundary(boundary),
      };
  }
  return undefined;
}

export function otherOf(tx: Queries, row: Evidence): Other {
  const stored = otherReports(tx, row);
  const other = stored.find(({ runId }) => runId === row.runId);
  const left = other ? undefined : trimmedOther(tx, row);
  // Beside a later proposal, one of another run is no longer the only one.
  const isOnly = stored.length === 0 || left?.runId === row.runId;
  return {
    counts(part) {
      if (other) return countsInstead(tx, other, row, part) ? other : undefined;
      return left?.parts.includes(part)
        ? { ...row, boundary: left.boundary }
        : undefined;
    },
    durationMs:
      left?.durationMs === undefined
        ? durationMsIn(proposalFor(row, stored))
        : isOnly
          ? left.durationMs
          : null,
  };
}

/** What a report that is about to be trimmed counts for those of the other
 * event that `stays` keeps. */
export function countedFor(
  tx: Queries,
  report: Evidence,
  stays: (other: Evidence) => boolean,
): readonly CountedFor[] {
  if (report.kind !== "run") return [];
  return otherReports(tx, report)
    .filter(stays)
    .flatMap((row): CountedFor[] => {
      const parts =
        row.runId === report.runId
          ? PARTS.filter((part) => countsInstead(tx, report, row, part))
          : [];
      const proposal = proposalFor(row, otherReports(tx, row));
      const isAsked = proposal?.revision === report.revision;
      if (parts.length === 0 && !isAsked) return [];
      return [
        {
          revision: row.revision,
          parts,
          ...(isAsked ? { durationMs: durationMsIn(proposal) } : {}),
        },
      ];
    });
}
