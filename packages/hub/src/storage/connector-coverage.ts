import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import {
  borneOut,
  type HistoryInput,
  isDisputed,
  openDispute,
  restate,
  statedHistory,
  statedMerge,
} from "./connector-disputes.ts";
import { canonicalJson } from "./records.ts";
import { historyOf } from "./source-history.ts";
import { projectDisputedHistory } from "./source-projection.ts";
import type { SourceObservation } from "./source.ts";

type HistoryCheck = "consistent" | "missing-transition" | "disputed";

/** Compare a report with the retained events: connector claims the source has
 * not since failed to bear out, and events confirmed by trusted reads. */
function compareHistory(
  tx: Queries,
  p: string,
  target: string,
  input: HistoryInput,
): HistoryCheck {
  const history = historyOf(input);
  if (!history) return "consistent";
  const { family, rows, stated, confirmed } = statedHistory(input);
  const source = `${input.kind}-history`;
  if (history.coverage === "complete") {
    const omitted = first<{ workflow: bigint }>(
      tx,
      sql`
  SELECT MAX(CASE WHEN json_extract(e.body,'$.eventKind')='workflow' THEN 1 ELSE 0 END) AS workflow
  FROM event_record AS e WHERE e.p=${p} AND e.family=${family} AND ${rows}
  AND e.entity NOT IN (SELECT json_extract(value,'$[0]') FROM json_each(${stated}))
  AND ${borneOut} HAVING COUNT(*)>0`,
    );
    const confirmedOmitted = first<{ workflow: bigint }>(
      tx,
      sql`
  SELECT MAX(CASE WHEN json_extract(o.details,'$.event.eventKind')='workflow' THEN 1 ELSE 0 END) AS workflow
  FROM observation AS o WHERE o.p=${p} AND o.binding=${target} AND o.source=${source}
  AND o.event_id NOT IN (SELECT json_extract(value,'$[0]') FROM json_each(${confirmed}))
  HAVING COUNT(*)>0`,
    );
    if (omitted || confirmedOmitted)
      return omitted?.workflow === 1n || confirmedOmitted?.workflow === 1n
        ? "missing-transition"
        : "disputed";
  }
  const regression = first(
    tx,
    sql`
 SELECT 1 FROM json_each(${stated}) AS item
 WHERE EXISTS (SELECT 1 FROM event_record AS e
 WHERE e.p=${p} AND e.family=${family} AND e.entity=json_extract(item.value,'$[0]')
 AND e.revision>json_extract(item.value,'$[1]') AND ${borneOut}) LIMIT 1`,
  );
  if (regression) return "disputed";
  const confirmedRegression = first(
    tx,
    sql`
 SELECT 1 FROM json_each(${confirmed}) AS item
 WHERE EXISTS (SELECT 1 FROM observation AS o
 WHERE o.p=${p} AND o.binding=${target} AND o.source=${source}
 AND o.event_id=json_extract(item.value,'$[0]')
 AND json_extract(o.details,'$.event.revision')>json_extract(item.value,'$[1]') LIMIT 1)`,
  );
  return confirmedRegression ? "disputed" : "consistent";
}

// A pull has one merge. Keep distinct claims for reconciliation, but never
// let an equal correction revision rewrite a previously recorded event.
function mergeClaim(
  tx: Queries,
  p: string,
  target: string,
  input: HistoryInput,
) {
  const landed = input.kind === "forge" ? input.observation.landed : undefined;
  if (!landed) return undefined;
  const entity = canonicalJson([target, landed.eventId]);
  const body = canonicalJson(landed);
  const { rows } = statedMerge(target, input);
  const contradicting = first(
    tx,
    sql`SELECT 1 FROM event_record AS e WHERE e.p=${p} AND e.family='connector-merge'
 AND ${rows} AND (e.entity<>${entity} OR e.revision>${landed.revision}) AND ${borneOut} LIMIT 1`,
  );
  const prior = first<{ revision: bigint }>(
    tx,
    sql`SELECT revision FROM event_record
 WHERE p=${p} AND family='connector-merge' AND entity=${entity} ORDER BY revision DESC LIMIT 1`,
  );
  const latest = prior ? storedInteger(prior.revision, "merge revision", 1) : 0;
  return {
    disputed: !!contradicting,
    record() {
      if (latest >= landed.revision) {
        const same = first<{ body: string }>(
          tx,
          sql`SELECT body FROM event_record
 WHERE p=${p} AND family='connector-merge' AND entity=${entity} AND revision=${landed.revision}`,
        );
        if (same && same.body !== body)
          throw new HubStorageError(
            "invalid-input",
            "conflicting merge correction",
          );
        return;
      }
      tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
 VALUES (${p},'connector-merge',${entity},${landed.revision},${target},${landed.occurredAtMs},${body})`);
    },
  };
}

// Preserve the source's claim in the nested observation. Only a trusted read
// settles a dispute, even if a connector later repeats the missing events.
export function checkHistory(
  tx: Queries,
  partition: string,
  target: string,
  input: SourceObservation,
) {
  if (input.kind === "ci")
    return {
      effective: input,
      record: (_newest: boolean) => undefined,
    };
  const merge = mergeClaim(tx, partition, target, input);
  const check = compareHistory(tx, partition, target, input);
  const disputed =
    merge?.disputed ||
    check === "disputed" ||
    isDisputed(tx, partition, input.kind, target);
  const effective: SourceObservation = disputed
    ? { ...input, coverage: "unknown" }
    : input;
  return {
    effective,
    /** `newest` says the report became the target's newest from its source. */
    record(newest: boolean) {
      if (check === "missing-transition")
        throw new HubStorageError(
          "invalid-input",
          "missing retained workflow transition",
        );
      merge?.record();
      const recorded = { partition, target, input };
      if (merge?.disputed) openDispute(tx, recorded, "merge");
      if (check === "disputed") openDispute(tx, recorded, "history");
      if (!newest) return;
      restate(tx, partition, statedHistory(input));
      restate(tx, partition, statedMerge(target, input));
      if (disputed) projectDisputedHistory(tx, recorded);
    },
  };
}
