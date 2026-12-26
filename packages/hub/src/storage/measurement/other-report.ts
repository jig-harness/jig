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

/** What a trimmed report counted for the other one, which was still stored. */
interface CountedFor {
  /** The revision of the other report. A later one says something new. */
  readonly revision: number;
  readonly parts: readonly Part[];
  /** How long the run took, if the other report asks this one and it says so. */
  readonly durationMs?: number;
}

/** What is left of a trimmed report. */
interface Left {
  readonly boundary: Evidence["boundary"];
  readonly countedFor: readonly CountedFor[];
}

/** What is known of one run under an event: its report, or what is left of it. */
interface Known {
  readonly runId: string | null;
  readonly stored?: Evidence;
  readonly left?: Left;
}

const storedUnder = (tx: Queries, row: Evidence) =>
  readEvidence(
    tx,
    sql`o.p='work' AND o.source=${row.source} AND o.event_id=${otherEvent(row)} AND ${newestSql}`,
  );

function leftUnder(tx: Queries, row: Evidence): Known[] {
  return tx
    .all<{ boundary: string; lineage: string | null }>(
      sql`SELECT boundary,lineage FROM trimmed_evidence
        WHERE p='work' AND source=${row.source} AND event_id=${otherEvent(row)} ORDER BY revision DESC`,
    )
    .flatMap(({ boundary, lineage }) => {
      const said = fields(lineage && parseStoredJson(lineage));
      // Rows from before the Hub kept lineage do not say which run it was.
      if (!said || said.unknown === true) return [];
      const { run } = fields(said.expired) ?? said;
      return [
        {
          runId: typeof run === "string" ? run : null,
          left: {
            boundary: storedBoundary(boundary),
            countedFor: Array.isArray(said.countedFor)
              ? (said.countedFor as CountedFor[])
              : [],
          },
        },
      ];
    });
}

/** Every run that the attempt's other event ever named, as its newest report
 * tells it. A stored report is newer than what is left of a trimmed one. */
function knownUnder(tx: Queries, row: Evidence): readonly Known[] {
  const newest = new Map<string | null, Known>();
  for (const known of [
    ...storedUnder(tx, row).map((stored) => ({ runId: stored.runId, stored })),
    ...leftUnder(tx, row),
  ])
    if (!newest.has(known.runId)) newest.set(known.runId, known);
  return [...newest.values()];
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
 * same run, or the only one there ever was. */
const proposalFor = (row: Evidence, known: readonly Known[]) =>
  row.details.resultKind === "terminal"
    ? (known.find(({ runId }) => runId === row.runId) ??
      (known.length === 1 ? known[0] : undefined))
    : undefined;

const durationMsIn = (proposal: Evidence) =>
  proposal.details.disputedBy === undefined
    ? nonNegative(fields(proposal.details.execution)?.durationMs)
    : null;

const countedBy = ({ left }: Known, { revision }: Evidence) =>
  left?.countedFor.find((counted) => counted.revision === revision);

/** The other report of a run, as far as it bears on what this one counts. */
export interface Other {
  /** The fact that counts this part instead, if the other report does. */
  readonly counts: (part: Part) => Evidence | undefined;
  /** How long the run took, as the proposal beside a terminal report says. */
  readonly durationMs: number | null;
}

export function otherOf(tx: Queries, row: Evidence): Other {
  const known = knownUnder(tx, row);
  const other = known.find(({ runId }) => runId === row.runId);
  const proposal = proposalFor(row, known);
  return {
    counts(part) {
      if (!other) return undefined;
      const { stored, left } = other;
      if (stored)
        return countsInstead(tx, stored, row, part) ? stored : undefined;
      return left && countedBy(other, row)?.parts.includes(part)
        ? { ...row, boundary: left.boundary }
        : undefined;
    },
    durationMs: proposal?.stored
      ? durationMsIn(proposal.stored)
      : ((proposal && countedBy(proposal, row)?.durationMs) ?? null),
  };
}

/** What a report that is about to be trimmed counts for those of the other
 * event that `stays` keeps. Also nothing is worth a record: a proposal that
 * gave no time still was one. */
export function countedFor(
  tx: Queries,
  report: Evidence,
  stays: (other: Evidence) => boolean,
): readonly CountedFor[] {
  if (report.kind !== "run") return [];
  return storedUnder(tx, report)
    .filter(stays)
    .map((row): CountedFor => {
      const parts =
        row.runId === report.runId
          ? PARTS.filter((part) => countsInstead(tx, report, row, part))
          : [];
      const asked = proposalFor(row, knownUnder(tx, row))?.stored;
      const durationMs =
        asked?.revision === report.revision ? durationMsIn(asked) : null;
      return {
        revision: row.revision,
        parts,
        ...(durationMs === null ? {} : { durationMs }),
      };
    });
}
