// Scope: whether a finished pickup still publishes after a person edited its
// issue while the agent worked. Before the launch the agent must see what the
// issue says, so `currentAttemptEvidence` holds the work to every fact; once
// the result is proposed, only a change that ends the work stops it.
import type { PublicationRefusalCode } from "@jig/protocol/publication-preview";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, readHead } from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import { repoHoldLabels } from "./repo-hold-labels.ts";
import {
  appliedSource,
  type ClaimedField,
  type ClaimedTrackerFields,
  matchesTrackerEvidence,
  newerTrustedWatermark,
  observed,
  type Observed,
  OPEN_WORKFLOWS,
  type SourcePosition,
  trackerFacts,
} from "./source.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { holds } from "./source-facts.ts";
import { latestGap } from "./source-reads.ts";
import { appliedClaimFields, decodeOffer } from "./work.ts";

/** What a person may change in an issue while its agent works. None of it says
 * that the work is no longer wanted. */
const EDITABLE = [
  "title",
  "issueLabels",
  "priority",
  "assignee",
  "assigneeId",
  "assignees",
  "parentIssueId",
  "epicId",
] as const;

/** What in an issue stops the finished result of its agent. */
type EditStop =
  | "issue-closed"
  | "issue-held"
  | "issue-unmarked"
  | "issue-reassigned"
  | "issue-changed";

/** Why the latest read of an issue stops a finished result, or undefined when
 * the result may still publish. The issue must be stated open, with all its
 * labels and no hold label among them, and say what it said at the admission
 * apart from what a person may edit and what the claim wrote. An edited fact
 * still counts as stated or not: a fact the read no longer states is not known
 * to be unchanged. */
function editStop(
  admittedRaw: string,
  currentRaw: string,
  claims: ClaimedTrackerFields | undefined,
  readRevision: number,
  holdLabels: readonly string[],
  pickupLabels: readonly string[],
): EditStop | undefined {
  // A read older than a write of the claim shows the field before it.
  const shown = (field?: ClaimedField) =>
    field && field.revision <= readRevision ? field.value : undefined;
  const stateMoved = shown(claims?.stateMoved);
  const assignedTo = shown(claims?.assignedTo);
  const admitted = observed(admittedRaw);
  const current = observed(currentRaw);
  if (!admitted || !current) return "issue-changed";
  // A close must be stated: an omitted one is unknown.
  if (
    typeof current.closedAtMs === "number" ||
    (current.workflowState !== undefined &&
      !OPEN_WORKFLOWS.has(String(current.workflowState)))
  )
    return "issue-closed";
  // So must the labels.
  const labels = current.issueLabels;
  const before = admitted.issueLabels;
  if (!Array.isArray(labels) || !Array.isArray(before)) return "issue-changed";
  if (labels.some((label) => holds(holdLabels, String(label))))
    return "issue-held";
  // A pickup label taken off withdraws the start.
  if (pickupLabels.some((one) => holds(before, one) && !holds(labels, one)))
    return "issue-unmarked";
  // The claim gave the issue to the Hub, and a person took it back.
  if (assignedTo !== undefined && current.assigneeId !== assignedTo)
    return "issue-reassigned";
  if (
    current.closedAtMs !== null ||
    (stateMoved !== undefined && current.state !== stateMoved)
  )
    return "issue-changed";
  const kept = (raw: string, observation: Observed) => {
    const { parentIssueRef, ...copy } = observation;
    if (parentIssueRef !== undefined) copy.parentIssueId = true;
    for (const fact of EDITABLE) if (fact in copy) copy[fact] = true;
    if (stateMoved !== undefined) {
      delete copy.state;
      delete copy.workflowState;
    }
    return canonicalJson({
      ...(parseStoredJson(raw) as object),
      observation: copy,
    });
  };
  return kept(admittedRaw, admitted) === kept(currentRaw, current)
    ? undefined
    : "issue-changed";
}

interface EditTerms {
  readonly claimed?: ClaimedTrackerFields | undefined;
  readonly holdLabels: readonly string[];
  readonly pickupLabels: readonly string[];
}

/** Why the trusted read at `current` stops a result admitted on `admitted`. */
function editStopAt(
  tx: Queries,
  { partition, target }: SourcePosition,
  { claimed, holdLabels, pickupLabels }: EditTerms,
  admitted: string,
  current: number,
): EditStop | undefined {
  const latest = trackerFacts(tx, partition, target, current);
  return latest
    ? editStop(
        admitted,
        latest.facts,
        claimed,
        latest.revision,
        holdLabels,
        pickupLabels,
      )
    : "issue-changed";
}

/** What a person changed in an issue that stops its finished result, by the
 * rule of `editStop`. Undefined when no such change is known: no later trusted
 * read shows one, or the facts of the admission are gone. The result may be
 * refused all the same, which `editedEvidenceMatches` decides. */
function editStopOf(
  tx: Queries,
  input: SourcePosition,
  terms: EditTerms,
): EditStop | undefined {
  const { partition, target, watermark } = input;
  const current = newerTrustedWatermark(tx, input);
  const admitted = trackerFacts(tx, partition, target, watermark)?.facts;
  return current === undefined || admitted === undefined
    ? undefined
    : editStopAt(tx, input, terms, admitted, current);
}

/**
 * Whether a finished result may still be published although its issue was
 * read again since the admission. The newer read must be as complete as for an
 * offer. It may differ in the title, the labels, the priority, the assignee and
 * the parent, which a person sorts while the agent works, and in what this
 * attempt's claim wrote. A closed issue, one of `holdLabels`, one of
 * `pickupLabels` taken off, an assignee other than the claim's, or any other
 * change stops the result.
 */
function editedEvidenceMatches(
  tx: Queries,
  input: SourcePosition,
  terms: EditTerms,
): boolean {
  return matchesTrackerEvidence(
    tx,
    input,
    (admitted, current) =>
      editStopAt(tx, input, terms, admitted, current) === undefined,
  );
}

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

/** Why the Hub admitted no push or draft of an attempt that ended because its
 * issue had changed, from what the Hub knows of the issue now. Undefined when
 * nothing it knows stops the result any more, or it is no pickup. */
export function issueStop(
  tx: Queries,
  workId: string,
  attempt: number,
  pickupLabels: readonly string[],
): PublicationRefusalCode | undefined {
  const offer = first<{ payload: string }>(
    tx,
    sql`SELECT offer.payload FROM attempt_recovery AS r
    JOIN offer ON offer.p=r.p AND offer.offer_id=r.offer_id
    WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  );
  if (!offer) return undefined;
  const { inputs, round, followup } = decodeOffer(offer.payload);
  if (round || followup) return undefined;
  const claimed = appliedClaimFields(tx, workId, attempt);
  const stops = inputs.map((position) => {
    const gap = latestGap(tx, position);
    // Behind a failed read nothing is known of the issue.
    if (gap?.open)
      return gap.reason === "access-missing" || gap.reason === "not-visible"
        ? "issue-hidden"
        : "issue-unread";
    const holdLabels = holdLabelsFor(tx, position);
    const stop = editStopOf(tx, position, {
      claimed,
      pickupLabels,
      holdLabels: holdLabels ?? [],
    });
    return stop ?? (holdLabels ? undefined : "hold-settings-invalid");
  });
  const stop = stops.find((one) => one && one !== "issue-changed");
  return (
    stop ?? (startWithdrawn(tx, workId, attempt) ? "issue-unmarked" : undefined)
  );
}
