import { latestWatermark, trustedDelta } from "./source-fence.ts";
import {
  baseMovedWhileReading,
  baseMoveRevision,
  invalidateBase,
} from "./base-mergeability.ts";
// Scope: governed reads and their gaps. A read names the fence it started
// from, so a delivery that landed meanwhile refuses it instead of being
// certified by an older answer.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Mutate,
  type Queries,
  readHead,
  readQuery,
  refuse,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { observePlaceAfterRead } from "./drive-rounds.ts";
import { closingCut, closingKnown, closingUnread } from "./closing-unread.ts";
import { completeDeliveryRefresh } from "./delivery-receipts.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { checksReported } from "./measurement/checks.ts";
import { foldReviewRead } from "./measurement/review.ts";
import { commitOf } from "./source-checks.ts";
import {
  appendEvent,
  eventBody,
  latestEvent,
  type Provenance,
  recordProvenance,
} from "./source-events.ts";
import {
  epicWorkChildRead,
  keepEpicWork,
  overtakenEpicWork,
} from "./source-epic-work.ts";
import { CHECKS_FAMILY, reportedFamilies } from "./source-facts.ts";
import { pageLimit, sourceItemOperations } from "./source-items.ts";
import { isLinkRelation, replaceAssertions } from "./source-links.ts";
import {
  type CapturedTarget,
  COVERAGE_GAP_REASONS,
  type CoverageGap,
  type CoverageGapWrite,
  type CoverageGapReason,
  type LinkAssertion,
  type PendingSourceRefresh,
  type SourceItemRef,
  type SourceTarget,
  type TrustedAbsence,
  type TrustedRead,
  type TrustedReadCommit,
  UNSENT_READ_REASONS,
} from "./source-model.ts";
import {
  recordPullReadiness,
  withholdPullReadiness,
} from "./pull-readiness.ts";
import { noteReadinessAttempt } from "./readiness-attempt.ts";
import { projectChecks, projectObservation } from "./source-projection.ts";
import { readRow } from "./source-row.ts";
import {
  addInvalidation,
  checkSourcePartition,
  observationEntity,
  type RecordedObservation,
  newerTrustedWatermark,
  sourceEvidenceMatches,
  sourceKeys,
  type SourceObservation,
  sourceOperations,
  startedEvidenceMatches,
  type SourcePosition,
} from "./source.ts";

export { latestWatermark } from "./source-fence.ts";

const MAX_READS = 100;

function invalid(reason: string): never {
  throw new HubStorageError("invalid-input", reason);
}

function checkedTarget(input: SourceTarget): SourceTarget {
  return {
    partition: checkSourcePartition(input.partition),
    target: identifier(input.target),
  };
}

/** Check a capture a caller hands back with its write. */
export function checkedCapture(captured: CapturedTarget): CapturedTarget {
  return {
    ...checkedTarget(captured),
    watermark: safeInteger(captured.watermark, "captured watermark"),
    ...(captured.trackerRevision === undefined
      ? {}
      : {
          trackerRevision: safeInteger(
            captured.trackerRevision,
            "captured tracker revision",
          ),
        }),
    ...(captured.baseRevision === undefined
      ? {}
      : {
          baseRevision: safeInteger(
            captured.baseRevision,
            "captured repository revision",
          ),
        }),
  };
}

function observed(
  read: TrustedRead,
  coverage: TrustedReadCommit["coverage"],
  sourceRevision: number,
): SourceObservation {
  const provenance = { trust: "trusted", coverage } as const;
  switch (read.kind) {
    case "tracker":
      return {
        ...provenance,
        kind: read.kind,
        observation: { ...read.observation, sourceRevision },
      };
    case "forge":
      return {
        ...provenance,
        kind: read.kind,
        repositoryId: read.repositoryId,
        observation: { ...read.observation, sourceRevision },
      };
    case "ci":
      return {
        ...provenance,
        kind: read.kind,
        repositoryId: read.repositoryId,
        observation: { ...read.observation, sourceRevision },
      };
  }
}

function checkAnswerCount({ captured, coverage, reads }: TrustedReadCommit) {
  if (reads.length > MAX_READS)
    invalid("a trusted read carries at most 100 answers");
  if (
    reads.length === 0 &&
    (coverage !== "complete" || !commitOf(captured.target))
  )
    invalid("only a complete read of a commit can find nothing");
}

/** Every answer must describe the one target whose fence was captured. */
function checkAnswers(input: TrustedReadCommit): ReadonlySet<string> {
  checkAnswerCount(input);
  const { captured, coverage, reads } = input;
  const entities = new Set<string>();
  for (const read of reads) {
    const { partition, target, entity } = sourceKeys(
      observed(read, coverage, 1),
    );
    if (partition !== captured.partition || target !== captured.target)
      invalid("a trusted answer is outside the captured target");
    if (entities.has(entity)) invalid("two trusted answers name one entity");
    entities.add(entity);
    if (read.kind === "tracker" && read.verifiedRepositoryId !== undefined)
      identifier(read.verifiedRepositoryId);
  }
  return entities;
}

function checkLinks(
  reads: readonly TrustedRead[],
  links: readonly LinkAssertion[],
) {
  if (links.length > 0 && reads.every(({ kind }) => kind === "ci"))
    invalid("only an issue or a pull has links");
  for (const { producer, scope, factFamily, relation, peers } of links) {
    for (const name of [producer, scope, factFamily]) identifier(name);
    if (!isLinkRelation(relation)) invalid("unknown link relation");
    for (const peer of peers) {
      checkSourcePartition(peer.partition);
      identifier(peer.item);
    }
  }
}

/** Forge timestamps have a one-second grain and two changes can share one, so
 * the Hub keeps its own rising revision that follows the source's clock. It
 * passes every revision of the target and of each answer's own record. The
 * events of a history count their own corrections and have no part in it. */
function allocateRevision(
  tx: Queries,
  { captured: { partition, target }, sourceUpdatedAtMs }: TrustedReadCommit,
  entities: ReadonlySet<string>,
): number {
  const keys = JSON.stringify(
    [...entities].flatMap((entity) => [
      entity,
      observationEntity("trusted", entity),
    ]),
  );
  const prior = first<{ revision: bigint | null }>(
    tx,
    sql`SELECT MAX(revision) AS revision FROM (
        SELECT revision FROM observation WHERE p=${partition} AND binding=${target}
          AND source IN ('tracker','forge','ci') AND substr(event_id,1,10)<>'connector:'
        UNION ALL
        SELECT revision FROM observation WHERE p=${partition}
          AND source IN ('tracker','forge','ci')
          AND event_id IN (SELECT value FROM json_each(${keys}))
        UNION ALL
        SELECT json_extract(body,'$.sourceRevision') FROM event_record
          WHERE p=${partition} AND family='trusted-confirmation' AND entity=${target})`,
  );
  const next = storedInteger(prior?.revision ?? 0, "observation.revision") + 1;
  return storedInteger(
    Math.max(sourceUpdatedAtMs, next),
    "next source revision",
    1,
  );
}

interface StoredAnswer {
  readonly observation: RecordedObservation;
  readonly delta: string;
}

function bindingOf(
  read: TrustedRead,
  { evidenceExpiresAtMs }: TrustedReadCommit,
) {
  return {
    repositoryId:
      read.kind === "tracker" ? (read.verifiedRepositoryId ?? null) : null,
    ...(evidenceExpiresAtMs === undefined ? {} : { evidenceExpiresAtMs }),
  };
}

/** Keep every answer as its own observation, all at one revision. */
function keepAnswers(
  tx: Queries,
  { captured: { partition }, coverage, reads }: TrustedReadCommit,
  revision: number,
): readonly StoredAnswer[] {
  const recorded: StoredAnswer[] = [];
  const checks: string[] = [];
  let checkedAtMs = 0;
  const source = sourceOperations(
    tx,
    (_partition, _alsoLock, decide) => decide(tx),
    (_tx, observation, delta) => {
      recorded.push({ observation, delta });
    },
    (_tx, _partition, eventId, observedAtMs) => {
      checks.push(eventId);
      checkedAtMs = Math.max(checkedAtMs, observedAtMs);
    },
  );
  for (const read of reads)
    source.recordSourceObservation(observed(read, coverage, revision));
  if (recorded.length !== reads.length)
    throw new HubStorageError(
      "invalid-database",
      "a stored observation is ahead of its target",
    );
  checksReported(tx, partition, checks, checkedAtMs);
  return recorded;
}

interface Confirmation {
  readonly kind: Provenance["kind"];
  readonly observedAtMs: number;
  readonly factFamilies: readonly string[];
  readonly delta: string;
}

/** What the read confirmed, named by its first answer. Finding no check leaves
 * no observation, so no work can be offered on it as evidence. */
function confirmationOf(
  { captured: { target }, coverage, sourceUpdatedAtMs }: TrustedReadCommit,
  lead: StoredAnswer | undefined,
  sourceRevision: number,
): Confirmation {
  if (lead) {
    const { input } = lead.observation;
    return {
      kind: input.kind,
      observedAtMs: input.observation.observedAtMs,
      factFamilies: reportedFamilies(input),
      delta: lead.delta,
    };
  }
  const kind = "ci";
  return {
    kind,
    observedAtMs: sourceUpdatedAtMs,
    factFamilies: [CHECKS_FAMILY],
    delta: canonicalJson({
      version: 1,
      kind,
      entity: target,
      sourceRevision,
      trust: "trusted",
      coverage,
    }),
  };
}

/** Whether the source already answered about this pull or issue at a later
 * time than this read says. Such an answer is older than what is kept, and the
 * reader must ask again. A commit's checks have no clock of their own. */
function answeredBefore(
  tx: Queries,
  { captured: { partition, target }, sourceUpdatedAtMs }: TrustedReadCommit,
): boolean {
  if (commitOf(target)) return false;
  const newest = first<{ at: bigint | null }>(
    tx,
    sql`SELECT MAX(json_extract(body,'$.sourceUpdatedAtMs')) AS at FROM event_record
      WHERE p=${partition} AND family='trusted-confirmation' AND entity=${target}`,
  );
  return newest?.at != null && sourceUpdatedAtMs < Number(newest.at);
}

/** A delayed read of the same head cannot undo a later failed observation. */
function overtakenReadiness(tx: Queries, read: TrustedReadCommit): boolean {
  if (!read.pullReadiness) return false;
  const observed = read.reads[0]?.observation.observedAtMs ?? 0;
  const gap = latestGap(tx, read.captured);
  return !!gap?.open && gap.observedAtMs > observed;
}

function provenMergeability({ reads, pullReadiness }: TrustedReadCommit) {
  const read = reads[0];
  if (read?.kind !== "forge") return false;
  const state = read.observation.mergeableState;
  return (
    !!state &&
    state !== "unknown" &&
    (!pullReadiness ||
      pullReadiness.mergeable === "MERGEABLE" ||
      pullReadiness.mergeable === "CONFLICTING")
  );
}

function learnMerge(
  tx: Queries,
  input: TrustedReadCommit,
  observedAtMs: number,
) {
  const read = input.reads[0];
  if (read?.kind !== "forge" || read.observation.state !== "merged") return;
  const { partition, target } = input.captured;
  const ref = read.observation.approvalEvidence?.baseRef;
  if (ref && readRow(tx, partition, target)?.columns.source_state === "open")
    invalidateBase(tx, partition, { ref }, observedAtMs);
}

/** Commit every answer, the links and one work obligation in one decision. */
function commitRead(
  tx: Queries,
  input: TrustedReadCommit,
  entities: ReadonlySet<string>,
  now: (() => number) | undefined,
) {
  const { captured, coverage, reads, links = [], sourceUpdatedAtMs } = input;
  const { partition, target, watermark } = captured;
  epicWorkChildRead(tx, input, () =>
    sourceItemOperations(tx).sourceItem(partition, target),
  );
  const sourceRevision = allocateRevision(tx, input, entities);
  const answers = keepAnswers(tx, input, sourceRevision);
  const { kind, observedAtMs, factFamilies, delta } = confirmationOf(
    input,
    answers[0],
    sourceRevision,
  );
  recordProvenance(
    tx,
    {
      partition,
      target,
      kind,
      trust: "trusted",
      coverage,
      sourceRevision,
      observedAtMs,
      factFamilies,
    },
    { sourceUpdatedAtMs, capturedWatermark: watermark },
  );
  learnMerge(tx, input, observedAtMs);
  const headSha = commitOf(target);
  if (headSha) projectChecks(tx, partition, headSha);
  else
    for (const [index, { observation }] of answers.entries()) {
      const read = reads[index];
      if (read) projectObservation(tx, observation, bindingOf(read, input));
    }
  replaceAssertions(
    tx,
    {
      partition,
      item: target,
      sourceRevision,
      observedAtMs,
      partial: coverage !== "complete",
    },
    links,
  );
  keepEpicWork(tx, input);
  recordPullReadiness(tx, input, now);
  foldReviewRead(tx, input);
  closeGap(tx, captured, observedAtMs);
  completeDeliveryRefresh(tx, captured, observedAtMs);
  const lead = reads[0];
  if (lead?.kind === "forge") {
    // Only an open pull can still land with what it closes.
    if (input.closingUnread && lead.observation.state === "open")
      closingCut(tx, captured, now?.() ?? observedAtMs);
    else closingKnown(tx, captured);
  }
  const {
    issueTypeUnread,
    issueType = issueTypeUnread && "",
    closedBy,
  } = input;
  const confirmed = canonicalJson({
    ...JSON.parse(delta),
    ...(provenMergeability(input) ? { mergeabilityResolved: true } : {}),
    // The type is no part of the observation, so an offer compares it here.
    // An empty name is a type the read could not see.
    ...(issueType === undefined ? {} : { issueType }),
    ...(closedBy === undefined
      ? {}
      : { closedBy: { atMs: observedAtMs, pulls: closedBy } }),
  });
  addInvalidation(tx, partition, target, confirmed);
  if (input.pullReadiness && coverage === "complete")
    observePlaceAfterRead(
      tx,
      { partition, item: target },
      now?.() ?? observedAtMs,
    );
}

function isGapReason(value: unknown): value is CoverageGapReason {
  return COVERAGE_GAP_REASONS.some((reason) => reason === value);
}

function requestedAtForGap(
  input: CoverageGapWrite,
  observedAtMs: number,
): number | null | false {
  if (input.sent !== undefined && typeof input.sent !== "boolean")
    invalid("invalid coverage gap send flag");
  const requested = input.readinessRequestAtMs;
  if (requested === null || requested === false) return requested;
  if (requested !== undefined)
    return safeInteger(requested, "readiness request time");
  const sent = input.sent ?? !UNSENT_READ_REASONS.has(input.reason);
  return sent ? observedAtMs : null;
}

interface GapBody {
  readonly open: boolean;
  readonly reason: CoverageGapReason;
  readonly holdUntilAtMs: number | null;
  /** The target's fence when the gap was written: the changes it covers. */
  readonly watermark: number;
}

function gapBody(body: Readonly<Record<string, unknown>>): GapBody {
  const { status, reason, holdUntilAtMs, watermark } = body;
  if ((status !== "open" && status !== "closed") || !isGapReason(reason))
    throw new HubStorageError("invalid-database", "invalid stored Hub gap");
  return {
    open: status === "open",
    reason,
    holdUntilAtMs:
      holdUntilAtMs === null
        ? null
        : storedInteger(holdUntilAtMs, "coverage gap hold"),
    watermark: storedInteger(watermark, "coverage gap watermark"),
  };
}

export function latestGap(db: Queries, { partition, target }: SourceTarget) {
  const event = latestEvent(db, partition, "coverage-gap", target);
  return event && { ...gapBody(event.body), observedAtMs: event.occurredAtMs };
}

export type FailedRead = Pick<GapBody, "reason" | "holdUntilAtMs">;

/** Why the last read of an item failed, and until when the next one waits. A
 * change that came after it is read without that wait. */
export function failedReadOf(
  db: Queries,
  { partition, item }: SourceItemRef,
): { readonly failedRead?: FailedRead } {
  const gap = latestGap(db, { partition, target: item });
  if (!gap?.open) return {};
  const { reason, holdUntilAtMs, watermark } = gap;
  const changed = watermark < latestWatermark(db, { partition, target: item });
  return {
    failedRead: { reason, holdUntilAtMs: changed ? null : holdUntilAtMs },
  };
}

/** A failed read can hide a hold or a closed issue. Feed offers can resume
 * after a complete read confirms the same facts. Other offers require the
 * source position they were recorded with. */
export const offerEvidenceMatches = (
  tx: Queries,
  input: SourcePosition,
  feedOffer = false,
  addedLabel?: string,
) =>
  (feedOffer
    ? startedEvidenceMatches(tx, input, { addedLabel })
    : sourceEvidenceMatches(tx, input)) && !latestGap(tx, input)?.open;

/** Whether something was heard of this item that is still to be read, so that
 * nobody knows yet what changed. Not once a read of it failed: when the next
 * one comes is then open. */
export function readPending(db: Queries, item: SourceTarget): boolean {
  const watermark = latestWatermark(db, item);
  if (!watermark || sourceEvidenceMatches(db, { ...item, watermark }))
    return false;
  const gap = latestGap(db, item);
  return !gap?.open || gap.watermark < watermark;
}

/** Whether the Hub read this item after everything it heard of it. */
export function readUpToDate(db: Queries, item: SourceTarget): boolean {
  const watermark = latestWatermark(db, item);
  return watermark > 0 && offerEvidenceMatches(db, { ...item, watermark });
}

/** Whether a later read found another native type than the read an automatic
 * offer was made on. A type can make the issue an epic, as a label can. A
 * person's own dispatch goes ahead whatever the type. */
export const pickupTypeMoved = (
  tx: Queries,
  inputs: readonly SourcePosition[],
  automatic: boolean | undefined,
) =>
  automatic === true && inputs.some((position) => issueTypeMoved(tx, position));

function issueTypeMoved(tx: Queries, input: SourcePosition): boolean {
  const { partition, target, watermark } = input;
  const current = newerTrustedWatermark(tx, input);
  if (current === undefined) return false;
  const typeAt = (position: number) => {
    const read = first<{ delta: string }>(
      tx,
      sql`SELECT delta FROM invalidation
      WHERE p=${partition} AND target=${target} AND watermark=${position}`,
    );
    const delta = parseStoredJson(read?.delta) as
      | { issueType?: string | null }
      | undefined;
    return delta?.issueType ?? null;
  };
  return typeAt(watermark) !== typeAt(current);
}

/** Whether a dependency of the issue is not known to be closed. A delivery
 * since the last read can have opened it again. */
export const pickupBlocked = (tx: Queries, inputs: readonly SourceTarget[]) =>
  inputs.some(({ partition, target }) =>
    tx
      .all<
        SourceTarget & {
          state: string | null;
          workflow: string | null;
          closedMs: bigint | null;
        }
      >(
        sql`SELECT e.peer_p AS partition,e.peer AS target,b.source_state AS state,
            b.workflow AS workflow,b.closed_ms AS closedMs
          FROM item_edge AS e
          LEFT JOIN source_item AS b ON b.p=e.peer_p AND b.item=e.peer
          WHERE e.p=${partition} AND e.item=${target} AND e.relation='blocked-by'`,
      )
      .some(
        ({ state, workflow, closedMs, ...peer }) =>
          (state !== "closed" &&
            closedMs === null &&
            workflow !== "done" &&
            workflow !== "cancelled") ||
          !readUpToDate(tx, peer),
      ),
  );

function appendGap(
  tx: Queries,
  { partition, target }: SourceTarget,
  { open, reason, holdUntilAtMs }: Omit<GapBody, "watermark">,
  occurredAtMs: number,
) {
  appendEvent(tx, {
    partition,
    family: "coverage-gap",
    entity: target,
    binding: target,
    occurredAtMs,
    body: {
      status: open ? "open" : "closed",
      reason,
      holdUntilAtMs,
      watermark: latestWatermark(tx, { partition, target }),
    },
  });
}

export function closeGap(
  tx: Queries,
  target: SourceTarget,
  observedAtMs: number,
) {
  const gap = latestGap(tx, target);
  if (gap?.open)
    appendGap(
      tx,
      target,
      { open: false, reason: gap.reason, holdUntilAtMs: null },
      observedAtMs,
    );
}

/** Settle that the item is gone: its gap closes and the work partition is
 * told. The invalidation is trusted, so nothing is left to refresh. */
export function settleAbsence(
  tx: Queries,
  { partition, target }: SourceTarget,
  verifiedAtMs: number,
) {
  closeGap(tx, { partition, target }, verifiedAtMs);
  closingKnown(tx, { partition, target });
  completeDeliveryRefresh(
    tx,
    {
      partition,
      target,
      watermark: latestWatermark(tx, { partition, target }),
    },
    verifiedAtMs,
  );
  addInvalidation(
    tx,
    partition,
    target,
    canonicalJson({
      version: 1,
      kind: "deletion",
      entity: target,
      trust: "trusted",
    }),
  );
}

/** When the newest confirmed answer about a target was observed. */
function confirmedAt(tx: Queries, { partition, target }: SourceTarget): number {
  const row = first<{ observed: bigint | null }>(
    tx,
    sql`SELECT MAX(occurred_ms) AS observed FROM event_record
      WHERE p=${partition} AND family='trusted-confirmation' AND entity=${target}`,
  );
  return storedInteger(row?.observed ?? 0, "event_record.occurred_ms");
}

export const openGap = (alias: string) =>
  sql.raw(`${alias}.family='coverage-gap' AND json_extract(${alias}.body,'$.status')='open'
    AND ${alias}.revision=(SELECT MAX(g.revision) FROM event_record AS g
      WHERE g.p=${alias}.p AND g.family=${alias}.family AND g.entity=${alias}.entity)`);

function overtakenBase(db: Queries, { captured, reads }: TrustedReadCommit) {
  const answer = reads[0];
  const ref =
    answer?.kind === "forge"
      ? answer.observation.approvalEvidence?.baseRef
      : undefined;
  return ref !== undefined && baseMovedWhileReading(db, captured, ref);
}

interface RefreshPage {
  readonly operationId: string | null;
  readonly sequence: number;
  readonly size: number;
  readonly since: number;
  readonly until: number;
  readonly rows: readonly PendingSourceRefresh[];
}

function pageStillDue(
  page: RefreshPage | undefined,
  head: ReturnType<typeof readHead>,
  size: number,
  now: number,
): page is RefreshPage {
  return (
    !!page &&
    !!head &&
    page.size === size &&
    page.sequence === head.sequence &&
    page.operationId === head.operationId &&
    now >= page.since &&
    now < page.until
  );
}

export function sourceReadOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
  now?: () => number,
) {
  const firstPages = new Map<string, RefreshPage>();
  return {
    /** Take the target's fence before reading its source. */
    captureSourceTarget(input: SourceTarget): CapturedTarget {
      const target = checkedTarget(input);
      return readQuery(() => {
        const baseRevision = target.target.startsWith('["pull",')
          ? baseMoveRevision(db, target.partition)
          : 0;
        return {
          ...target,
          watermark: latestWatermark(db, target),
          ...(baseRevision ? { baseRevision } : {}),
          ...(target.partition.startsWith("tracker:")
            ? { trackerRevision: readHead(db, target.partition)?.sequence ?? 0 }
            : {}),
        };
      });
    },

    /** Commit what one governed read found. Refuses `stale-evidence` when the
     * fence moved since the capture, so the reader reads again. */
    recordTrustedRead(input: TrustedReadCommit): Result {
      const read = { ...input, captured: checkedCapture(input.captured) };
      safeInteger(read.sourceUpdatedAtMs, "source update time");
      if (read.readinessRequestAtMs != null)
        safeInteger(read.readinessRequestAtMs, "readiness request time");
      if (read.evidenceExpiresAtMs !== undefined)
        safeInteger(read.evidenceExpiresAtMs, "evidence expiry");
      const entities = checkAnswers(read);
      checkLinks(read.reads, read.links ?? []);
      return mutate(
        read.captured.partition,
        read.pullReadiness ? ["work"] : [],
        (tx) => {
          if (latestWatermark(tx, read.captured) !== read.captured.watermark)
            return refuse("stale-evidence");
          if (
            answeredBefore(tx, read) ||
            overtakenReadiness(tx, read) ||
            overtakenBase(tx, read) ||
            overtakenEpicWork(tx, read)
          )
            return refuse("stale-evidence");
          commitRead(tx, read, entities, now);
          return changed;
        },
      );
    },

    /** Commit that a direct read proved an item absent of which no row is kept,
     * so a change to it does not wait for a read for ever. Only a scan removes
     * a row, so a kept one refuses as `revision-conflict`. */
    recordTrustedAbsence(input: TrustedAbsence): Result {
      const captured = checkedCapture(input.captured);
      const verifiedAtMs = safeInteger(input.verifiedAtMs, "verification time");
      const { partition, target } = captured;
      return mutate(partition, [], (tx) => {
        if (latestWatermark(tx, captured) !== captured.watermark)
          return refuse("stale-evidence");
        if (readRow(tx, partition, target)) return refuse("revision-conflict");
        settleAbsence(tx, captured, verifiedAtMs);
        return changed;
      });
    },

    /** Targets whose newest change no trusted read has confirmed, and pull
     * requests not known to be closed whose last read failed, or did not show
     * every issue they close, though nothing changed. Those nobody tried since
     * their newest change come first, oldest untried change first; the rest
     * follow by their last attempt. A target is left out while the hold of its
     * last attempt lasts, so that it never takes the place of one that can be
     * read. `offset` selects a later page of the same order. */
    pendingSourceRefreshes(
      partition: string,
      limit: number,
      nowMs: number,
      offset = 0,
    ): readonly PendingSourceRefresh[] {
      const p = checkSourcePartition(partition);
      const size = pageLimit(limit);
      const now = safeInteger(nowMs, "nowMs");
      const from = safeInteger(offset, "page offset");
      // The cross join keeps SQLite on one fence per target, instead of every
      // invalidation the partition ever wrote. The entity range
      // holds every pull request, of which only the newest gap is read whole.
      return readQuery(() => {
        // Every change to these rows also advances this partition's durable
        // head. Holds can end independently as wall time advances.
        const head = from === 0 ? readHead(db, p) : undefined;
        const saved = firstPages.get(p);
        if (pageStillDue(saved, head, size, now)) return saved.rows;
        const [hold, ...page] = db.all<{
          target: string;
          gap: string | null;
          next_at: number | bigint | null;
        }>(
          sql`WITH stale AS (
                SELECT f.target,f.latest,COALESCE((SELECT t.watermark FROM invalidation AS t
                    WHERE t.p=f.p AND t.target=f.target AND ${trustedDelta("t")}='trusted'
                    ORDER BY t.watermark DESC LIMIT 1),0) AS confirmed
                FROM source_fence AS f CROSS JOIN invalidation AS n
                  ON n.p=f.p AND n.target=f.target AND n.watermark=f.latest
                WHERE f.p=${p} AND ${trustedDelta("n")} IS NOT 'trusted'),
              attempted AS (
                SELECT s.target,s.latest,e.body AS gap,e.occurred_ms AS attempted_ms,
                  MAX(s.confirmed,COALESCE(json_extract(e.body,'$.watermark'),0)) AS seen
                FROM stale AS s LEFT JOIN event_record AS e
                  ON e.p=${p} AND e.entity=s.target AND ${openGap("e")}
                WHERE EXISTS (SELECT 1 FROM invalidation AS k
                  WHERE k.p=${p} AND k.target=s.target AND k.watermark>s.confirmed
                    AND json_extract(k.delta,'$.kind') IS NOT 'mergeability')),
              due AS (
                SELECT target,seen,CASE WHEN seen<latest THEN NULL ELSE gap END AS gap,
                  CASE WHEN seen<latest THEN NULL ELSE attempted_ms END AS attempted_ms
                FROM attempted
                UNION ALL
                SELECT e.entity,NULL,e.body,e.occurred_ms
                FROM (SELECT entity,MAX(revision) AS revision FROM event_record
                    WHERE p=${p} AND family='coverage-gap'
                      AND entity>='["pull",' AND entity<'["pull"-'
                    GROUP BY entity) AS last
                  CROSS JOIN event_record AS e ON e.p=${p} AND e.family='coverage-gap'
                    AND e.entity=last.entity AND e.revision=last.revision
                  LEFT JOIN source_item AS i ON i.p=e.p AND i.item=e.entity
                WHERE json_extract(e.body,'$.status')='open'
                  AND COALESCE(i.source_state,'open')='open'
                  AND e.entity NOT IN (SELECT target FROM stale)
                UNION ALL
                SELECT c.entity,NULL,c.body,c.occurred_ms FROM event_record AS c
                WHERE c.p=${p} AND c.family='closing-unread'
                  AND json_extract(c.body,'$.holdUntilAtMs') IS NOT NULL
                  AND c.entity NOT IN (SELECT target FROM stale)
                  AND NOT EXISTS (SELECT 1 FROM event_record AS e
                    WHERE e.p=c.p AND e.entity=c.entity AND ${openGap("e")})),
              timed AS (
                SELECT target,gap,attempted_ms,seen,
                  COALESCE(json_extract(gap,'$.holdUntilAtMs'),0) AS hold_until
                FROM due),
              page AS (
                SELECT d.target,d.gap,d.attempted_ms,untried.rowid AS untried_at
                FROM timed AS d LEFT JOIN invalidation AS untried
                  ON untried.p=${p} AND untried.target=d.target AND untried.watermark=d.seen+1
                WHERE d.hold_until<=${now}
                ORDER BY d.attempted_ms NULLS FIRST,untried_at,d.target
                LIMIT ${size} OFFSET ${from})
              SELECT target,gap,attempted_ms,untried_at,NULL AS next_at FROM page
              UNION ALL
              SELECT NULL,NULL,NULL,NULL,MIN(hold_until) FROM timed WHERE hold_until>${now}
              ORDER BY attempted_ms NULLS FIRST,untried_at,target`,
        );
        // The first row is the earliest future hold, with a null target. A
        // real target sorts after it and always names an item or commit.
        const rows = page.map(({ target, gap }) => ({
          partition: p,
          target: storedIdentifier(target),
          holdUntilAtMs:
            gap === null ? null : gapBody(eventBody(gap)).holdUntilAtMs,
        }));
        if (head)
          firstPages.set(p, {
            ...head,
            size,
            since: now,
            until:
              hold?.next_at == null
                ? Infinity
                : storedInteger(hold.next_at, "next refresh"),
            rows,
          });
        return rows;
      });
    },

    /** Record that a target, or the scan of a whole scope, could not be read.
     * No fact changes. */
    recordCoverageGap(input: CoverageGapWrite): Result {
      const target = checkedTarget(input);
      const { reason, holdUntilAtMs } = input;
      if (!isGapReason(reason)) invalid("unknown coverage gap reason");
      if (holdUntilAtMs !== null) safeInteger(holdUntilAtMs, "retry time");
      const observedAtMs = safeInteger(input.observedAtMs, "gap time");
      const askedAtMs = requestedAtForGap(input, observedAtMs);
      const { watermark } = input;
      if (watermark !== undefined) safeInteger(watermark, "gap watermark");
      return mutate(target.partition, [], (tx) => {
        if (
          watermark !== undefined &&
          latestWatermark(tx, target) !== watermark
        )
          return refuse("stale-evidence");
        const prior = latestGap(tx, target);
        const repeated =
          prior?.open &&
          prior.reason === reason &&
          prior.holdUntilAtMs === holdUntilAtMs &&
          prior.observedAtMs === observedAtMs;
        // A failure older than what is known now says nothing new.
        const known = Math.max(
          prior?.observedAtMs ?? 0,
          confirmedAt(tx, target),
        );
        if (known > observedAtMs) return unchanged;
        const recorded =
          askedAtMs !== false &&
          noteReadinessAttempt(tx, target, {
            atMs: observedAtMs,
            askedAtMs,
            failed: true,
            nextAtMs: holdUntilAtMs,
          });
        if (repeated) return recorded ? changed : unchanged;
        withholdPullReadiness(tx, target);
        closingUnread(tx, target, observedAtMs);
        appendGap(
          tx,
          target,
          { open: true, reason, holdUntilAtMs },
          observedAtMs,
        );
        return changed;
      });
    },

    /** Record one full readiness read of a pull that did not confirm it,
     * without writing a coverage gap: a background budget refusal holds no
     * pending refresh. */
    recordReadinessAttempt(
      input: CapturedTarget & {
        readonly atMs: number;
        readonly sent: boolean;
        readonly askedAtMs?: number;
        /** When the next read is due, or null when nothing holds it. */
        readonly holdUntilAtMs?: number | null;
      },
    ): Result {
      const captured = checkedCapture(input);
      const atMs = safeInteger(input.atMs, "readiness attempt time");
      if (typeof input.sent !== "boolean") invalid("invalid readiness attempt");
      if (input.askedAtMs !== undefined)
        safeInteger(input.askedAtMs, "readiness request time");
      const nextAtMs = input.holdUntilAtMs ?? null;
      if (nextAtMs !== null) safeInteger(nextAtMs, "retry time");
      return mutate(captured.partition, [], (tx) => {
        if (latestWatermark(tx, captured) !== captured.watermark)
          return refuse("stale-evidence");
        return noteReadinessAttempt(tx, captured, {
          atMs,
          askedAtMs: input.askedAtMs ?? (input.sent ? atMs : null),
          failed: true,
          nextAtMs,
        })
          ? changed
          : unchanged;
      });
    },

    openCoverageGaps(partition: string, limit: number): readonly CoverageGap[] {
      const p = checkSourcePartition(partition);
      const size = pageLimit(limit);
      return readQuery(() =>
        db
          .all<{ entity: string; occurred_ms: bigint; body: string }>(
            sql`SELECT e.entity,e.occurred_ms,e.body FROM event_record AS e
              WHERE e.p=${p} AND ${openGap("e")}
              ORDER BY e.occurred_ms,e.entity LIMIT ${size}`,
          )
          .map((row) => {
            const { reason, holdUntilAtMs } = gapBody(eventBody(row.body));
            return {
              partition: p,
              target: storedIdentifier(row.entity),
              reason,
              holdUntilAtMs,
              observedAtMs: storedInteger(
                row.occurred_ms,
                "event_record.occurred_ms",
              ),
            };
          }),
      );
    },
  };
}
