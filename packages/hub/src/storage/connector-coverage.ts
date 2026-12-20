import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { canonicalJson } from "./records.ts";
import type { SourceObservation } from "./source.ts";

type HistoryCheck = "consistent" | "missing-transition" | "disputed";

// The event key starts with the canonical subject followed by a comma.
// The next ASCII character bounds that exact prefix in the primary index.
function compareHistory(
  tx: Queries,
  p: string,
  input: SourceObservation,
): HistoryCheck {
  if (input.kind === "ci") return "consistent";
  const history =
    input.kind === "tracker"
      ? input.observation.deliveryHistory
      : input.observation.approvalEvidence;
  if (!history) return "consistent";
  const family =
    input.kind === "tracker" ? "connector-history" : "connector-approval";
  const subject =
    input.kind === "tracker"
      ? [input.observation.namespace, input.observation.itemId]
      : [input.observation.prNumber];
  const prefix = canonicalJson(subject).slice(0, -1);
  const incoming = canonicalJson(
    history.events.map((event) => [
      canonicalJson([...subject, event.eventId]),
      event.revision,
    ]),
  );
  if (history.coverage === "complete") {
    const omitted = first<{ workflow: bigint }>(
      tx,
      sql`
  SELECT MAX(CASE WHEN json_extract(body,'$.eventKind')='workflow' THEN 1 ELSE 0 END) AS workflow
  FROM event_record WHERE p=${p} AND family=${family}
  AND entity>=${`${prefix},`} AND entity<${`${prefix}-`}
  AND entity NOT IN (SELECT json_extract(value,'$[0]') FROM json_each(${incoming}))
  HAVING COUNT(*)>0`,
    );
    if (omitted)
      return omitted.workflow === 1n ? "missing-transition" : "disputed";
  }
  const regression = first(
    tx,
    sql`
 SELECT 1 FROM json_each(${incoming}) AS item
 WHERE EXISTS (SELECT 1 FROM event_record
 WHERE p=${p} AND family=${family} AND entity=json_extract(item.value,'$[0]')
 AND revision>json_extract(item.value,'$[1]')) LIMIT 1`,
  );
  return regression ? "disputed" : "consistent";
}

// A pull has one merge. Keep distinct claims for reconciliation, but never
// let an equal correction revision rewrite a previously recorded event.
function mergeClaim(
  tx: Queries,
  p: string,
  target: string,
  input: SourceObservation,
) {
  const landed = input.kind === "forge" ? input.observation.landed : undefined;
  if (!landed) return undefined;
  const entity = canonicalJson([target, landed.eventId]);
  const body = canonicalJson(landed);
  const other = first(
    tx,
    sql`SELECT 1 FROM event_record WHERE p=${p} AND family='connector-merge'
 AND binding=${target} AND entity<>${entity} LIMIT 1`,
  );
  const prior = first<{ revision: bigint }>(
    tx,
    sql`SELECT revision FROM event_record
 WHERE p=${p} AND family='connector-merge' AND entity=${entity} ORDER BY revision DESC LIMIT 1`,
  );
  const latest = prior ? storedInteger(prior.revision, "merge revision", 1) : 0;
  return {
    disputed: !!other || latest > landed.revision,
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

// Preserve the source's claim in the nested observation. Only authoritative
// reconciliation can clear a dispute, even if a connector later repeats it.
export function checkHistory(
  tx: Queries,
  p: string,
  target: string,
  input: SourceObservation,
) {
  if (input.kind === "ci") return { effective: input, record: () => undefined };
  const entity = canonicalJson([input.kind, target]);
  const merge = mergeClaim(tx, p, target, input);
  const check = merge?.disputed ? "disputed" : compareHistory(tx, p, input);
  const prior = first(
    tx,
    sql`SELECT 1 FROM event_record WHERE p=${p}
 AND family='connector-dispute' AND entity=${entity} LIMIT 1`,
  );
  const effective: SourceObservation =
    prior || check === "disputed" ? { ...input, coverage: "unknown" } : input;
  return {
    effective,
    record() {
      if (check === "missing-transition")
        throw new HubStorageError(
          "invalid-input",
          "missing retained workflow transition",
        );
      merge?.record();
      if (check !== "disputed" || prior) return;
      const { sourceRevision, observedAtMs } = input.observation;
      tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
 VALUES (${p},'connector-dispute',${entity},${sourceRevision},${target},${observedAtMs},'{}')`);
    },
  };
}
