// Scope: storing one measured fact. A fact is stored once for each revision.
// The same statement again changes nothing, a lower revision is ignored, and
// another statement under the same revision leaves the fact disputed. This also
// holds for a fact whose evidence has been trimmed since.
import { sql } from "drizzle-orm/sql";
import { HubStorageError, type Queries, storedInteger } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import {
  type BoundaryReader,
  boundaryKey,
  boundaryReader,
  workBoundary,
} from "./boundary.ts";
import { isPurged, wasErasedTrackerEvent } from "./erased.ts";
import {
  contentDigest,
  countedAt,
  type Evidence,
  type Fields,
  fields,
  kindOf,
  readEvidence,
} from "./model.ts";
import { oldWorkAdded } from "./old-work.ts";
import { type Change, changeOf, evidenceChanged } from "./publish.ts";

export type Fact = Omit<
  Evidence,
  | "kind"
  | "boundary"
  | "principalId"
  | "workId"
  | "attempt"
  | "hostId"
  | "runId"
  | "parentRunId"
  | "externalActorId"
  | "generation"
> &
  Partial<
    Pick<
      Evidence,
      | "workId"
      | "attempt"
      | "hostId"
      | "runId"
      | "parentRunId"
      | "externalActorId"
    >
  > & { readonly generation?: number };

/** What became of a fact that was handed in. */
export type Kept = "stored" | "repeat" | "older" | "disputed" | "purged";

/** Insert a fact at its revision. A fact about work keeps the repositories that
 * its inputs have now, whatever becomes of the work later. No verified link
 * from a source account to a Hub principal exists yet, so `principal_id` stays
 * null. */
export function insertFact(tx: Queries, fact: Fact) {
  const boundary =
    fact.partition === "work"
      ? boundaryKey(workBoundary(tx, fact.workId ?? null))
      : null;
  tx.run(sql`INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,
      work_id,attempt_no,generation,host_id,run_id,parent_id,external_actor_id,principal_id,boundary,details)
    VALUES (${fact.partition},${fact.source},${fact.eventId},${fact.revision},${fact.binding},${fact.occurredAtMs},
      ${fact.observedAtMs},${fact.coverage},${fact.workId ?? null},${fact.attempt ?? null},${fact.generation ?? null},
      ${fact.hostId ?? null},${fact.runId ?? null},${fact.parentRunId ?? null},${fact.externalActorId ?? null},NULL,
      ${boundary},${canonicalJson(fact.details)})`);
  if (fact.partition === "work") oldWorkAdded(tx, countedAt(fact));
}

type Named = Pick<Fact, "partition" | "source" | "eventId">;

interface Trimmed {
  readonly revision: number;
  readonly digest: string;
  readonly boundary: string;
  readonly countedAtMs: number;
  /** Only for a report whose own day has expired: the run it named. */
  readonly expired: Fields | undefined;
}

/** What is left of a fact after its evidence was trimmed, newest first. */
export function trimmedFacts(
  tx: Queries,
  { partition, source, eventId }: Named,
): Trimmed[] {
  return tx
    .all<{
      revision: bigint;
      digest: string;
      boundary: string;
      counted_ms: bigint;
      lineage: string | null;
    }>(
      sql`SELECT revision,digest,boundary,counted_ms,lineage FROM trimmed_evidence
        WHERE p=${partition} AND source=${source} AND event_id=${eventId} ORDER BY revision DESC`,
    )
    .map((row) => ({
      revision: storedInteger(row.revision, "trimmed_evidence.revision", 1),
      digest: row.digest,
      boundary: row.boundary,
      countedAtMs: storedInteger(row.counted_ms, "trimmed_evidence.counted_ms"),
      expired: fields(
        fields(row.lineage && parseStoredJson(row.lineage))?.expired,
      ),
    }));
}

/** The trimmed events of one item. Their names begin with the item's own. */
export function trimmedEventsOf(
  partition: string,
  source: string,
  item: string,
) {
  const stem = canonicalJson([item]).slice(0, -1);
  return sql`p=${partition} AND source=${source} AND event_id>=${`${stem},`} AND event_id<${`${stem}-`}`;
}

const REVISIONS = {
  all: sql.raw("o.revision DESC"),
  newest: sql.raw("o.revision DESC LIMIT 1"),
  "newest-two": sql.raw("o.revision DESC LIMIT 2"),
  oldest: sql.raw("o.revision LIMIT 1"),
};

/** The revisions stored of a fact, newest first, or only the ones asked for. */
export function storedFacts(
  tx: Queries,
  { partition, source, eventId }: Named,
  which: keyof typeof REVISIONS = "all",
): Evidence[] {
  return readEvidence(
    tx,
    sql`o.p=${partition} AND o.source=${source} AND o.event_id=${eventId} ORDER BY ${REVISIONS[which]}`,
  );
}

/** Keep the first statement and name the other one. */
function dispute(tx: Queries, kept: Evidence, other: string) {
  if (kept.details.disputedBy !== undefined) return;
  tx.run(sql`UPDATE observation SET coverage='unknown',
      details=${canonicalJson({ ...kept.details, disputedBy: other })}
    WHERE p=${kept.partition} AND source=${kept.source} AND event_id=${kept.eventId} AND revision=${kept.revision}`);
}

/** A trimmed fact is contradicted, so nothing may rest on what it said. */
function disputeTrimmed(tx: Queries, fact: Named, revision: number) {
  tx.run(sql`UPDATE trimmed_evidence SET disputed=1 WHERE p=${fact.partition} AND source=${fact.source}
    AND event_id=${fact.eventId} AND revision=${revision} AND disputed=0`);
}

/** Whether a purge ended the time this fact belongs to. */
export const isErased = (tx: Queries, fact: Fact) =>
  wasErasedTrackerEvent(tx, fact) ||
  isPurged(
    tx,
    boundaryReader(tx).of({ ...fact, workId: fact.workId ?? null }),
    countedAt(fact),
  );

/** The newest revision known of a fact, stored or trimmed. */
export function newestOf(tx: Queries, boundaries: BoundaryReader, fact: Named) {
  const [stored] = storedFacts(tx, fact, "newest");
  const [trimmed] = trimmedFacts(tx, fact);
  if (stored && stored.revision >= (trimmed?.revision ?? 0))
    return {
      stored,
      revision: stored.revision,
      digest: contentDigest(stored),
      boundary: boundaryKey(boundaries.of(stored)),
      countedAtMs: countedAt(stored),
    };
  return trimmed && { stored: undefined, ...trimmed };
}

interface Arrival {
  /** When the Hub learned of it, if that is later than its observation. */
  readonly nowMs?: number;
  /** The source left out something it can no longer report, which disputes
   * nothing. */
  readonly partial?: boolean;
  /** Takes what the fact changes, for a caller that keeps several facts and
   * brings the totals up to date once. */
  readonly changed?: (changes: readonly Change[]) => void;
}

/** Compare a fact with what is known of it, and store what it adds. */
function settle(
  tx: Queries,
  fact: Fact,
  known: ReturnType<typeof newestOf>,
  partial: boolean,
): Kept {
  if (!known || known.revision < fact.revision) {
    insertFact(tx, fact);
    return "stored";
  }
  if (known.revision > fact.revision) return "older";
  const digest = contentDigest({
    ...fact,
    externalActorId: fact.externalActorId ?? null,
  });
  if (partial || known.digest === digest) return "repeat";
  if (known.stored) dispute(tx, known.stored, digest);
  else disputeTrimmed(tx, fact, known.revision);
  return "disputed";
}

/** Store a fact that carries its source's own revision. */
export function keepFact(
  tx: Queries,
  fact: Fact,
  { nowMs = fact.observedAtMs, partial = false, changed }: Arrival = {},
): Kept {
  const kind = kindOf(fact.source, fact.eventId);
  if (!kind || kind === "report")
    throw new HubStorageError("invalid-input", "expected measured evidence");
  if (isErased(tx, fact)) return "purged";
  const boundaries = boundaryReader(tx);
  const known = newestOf(tx, boundaries, fact);
  const kept = settle(tx, fact, known, partial);
  if (kept === "repeat" || kept === "older") return kept;
  // A dispute changes the stored statement, so only a new one is a plain move.
  const adds =
    kept === "stored" ? storedFacts(tx, fact, "newest")[0] : undefined;
  const changes: Change[] = [
    {
      ...changeOf(boundaries, { ...fact, workId: fact.workId ?? null }),
      ...(adds ? { move: { adds } } : {}),
    },
  ];
  if (known)
    changes.push({
      atMs: known.countedAtMs,
      boundary: known.boundary,
      ...(adds && known.stored ? { move: { removes: known.stored } } : {}),
    });
  if (changed) changed(changes);
  else evidenceChanged(tx, fact.partition, [kind], changes, nowMs);
  return kept;
}
