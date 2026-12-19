import { sql } from "drizzle-orm/sql";
import { first, HubStorageError, type Queries } from "./connection.ts";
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
  const check = compareHistory(tx, p, input);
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
      if (check !== "disputed" || prior) return;
      const { sourceRevision, observedAtMs } = input.observation;
      tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
 VALUES (${p},'connector-dispute',${entity},${sourceRevision},${target},${observedAtMs},'{}')`);
    },
  };
}
