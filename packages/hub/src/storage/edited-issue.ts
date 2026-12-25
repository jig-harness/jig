// Scope: whether a finished pickup still publishes after a person edited its
// issue while the agent worked. Before the launch the agent must see what the
// issue says, so `currentAttemptEvidence` holds the work to every fact; once
// the result is proposed, only a change that ends the work stops it.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readHead } from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import { repoHoldLabels } from "./repo-hold-labels.ts";
import {
  appliedSource,
  editedEvidenceMatches,
  observed,
  type SourcePosition,
  trackerFacts,
} from "./source.ts";
import { holds } from "./source-facts.ts";
import { latestGap } from "./source-reads.ts";
import { appliedClaimFields, decodeOffer } from "./work.ts";

/** The hold labels of the repository that the issue belongs to, or `null` when
 * its settings are invalid, which holds everything. */
function holdLabelsFor(tx: Queries, { partition, target }: SourcePosition) {
  const issue = first<{ repo: string | null }>(
    tx,
    sql`SELECT repo FROM source_item WHERE p=${partition} AND item=${target}`,
  );
  return repoHoldLabels(tx, issue?.repo);
}

/** Whether the proposed result of a pickup may still be pushed and opened as a
 * draft, although its issue was read again with other facts. The work must be
 * neither held nor stopped, its sources still kept and read without a failure
 * since, and its issue open, without a hold label, still marked for pickup and
 * assigned as the claim left it, and changed only in what a person edits. */
export function editedIssueAdmits(
  tx: Queries,
  workId: string,
  attempt: number,
  expectedRevision: number,
  nowMs: number,
  pickupLabels: readonly string[],
): boolean {
  const record = first<{ payload: string; target: string }>(
    tx,
    sql`
    SELECT offer.payload, work_order.target FROM attempt_recovery AS r
    JOIN work_order ON work_order.p=r.p AND work_order.work_id=r.work_id
    JOIN offer ON offer.p=r.p AND offer.offer_id=r.offer_id
    WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}
      AND work_order.evidence_rev=${expectedRevision}`,
  );
  if (!record || blockingControls(tx, workId, record.target, nowMs).length)
    return false;
  const { inputs, round, followup } = decodeOffer(record.payload);
  if (round || followup) return false;
  const claimed = appliedClaimFields(tx, workId, attempt);
  return inputs.every((position) => {
    const holdLabels = holdLabelsFor(tx, position);
    return (
      holdLabels !== null &&
      readHead(tx, position.partition) !== undefined &&
      // A failed read since can hide a hold or a close.
      !latestGap(tx, position)?.open &&
      editedEvidenceMatches(tx, position, { claimed, pickupLabels, holdLabels })
    );
  });
}

/** Whether a later read showed `label`, which a dispatch from the dashboard put
 * on the issue, and the latest one no longer does: somebody took it off. The
 * facts can then be those of the admission again. */
function addedLabelTakenOff(
  tx: Queries,
  { partition, target, watermark }: SourcePosition,
  label: string,
): boolean {
  const current = appliedSource(tx, partition, target)?.watermark ?? 0;
  const admitted = trackerFacts(tx, partition, target, watermark);
  const latest = trackerFacts(tx, partition, target, current);
  if (!admitted || !latest) return false;
  const labels = observed(latest.facts)?.issueLabels;
  if (Array.isArray(labels) && holds(labels, label)) return false;
  return tx
    .all<{ name: string }>(
      sql`SELECT DISTINCT label.value AS name FROM observation AS o,
      json_each(o.details,'$.observation.issueLabels') AS label
    WHERE o.p=${partition} AND o.source='tracker' AND o.binding=${target}
      AND o.revision>${admitted.revision} AND o.revision<${latest.revision}
      AND substr(o.event_id,1,10)<>'connector:'`,
    )
    .some(({ name }) => holds([name], label));
}

/** Whether a person took off the pickup label that the dispatch from the
 * dashboard put on the issue of this attempt, which withdraws the start. */
export function startWithdrawn(
  tx: Queries,
  workId: string,
  attempt: number,
): boolean {
  const offer = first<{ payload: string }>(
    tx,
    sql`SELECT offer.payload FROM attempt_recovery AS r
    JOIN offer ON offer.p=r.p AND offer.offer_id=r.offer_id
    WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  );
  if (!offer) return false;
  const { inputs, addedLabel } = decodeOffer(offer.payload);
  return (
    addedLabel !== undefined &&
    inputs.some((position) => addedLabelTakenOff(tx, position, addedLabel))
  );
}
