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
  readQuery,
  refuse,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { canonicalJson } from "./records.ts";
import { foldReviewRead } from "./measurement/review.ts";
import { commitOf } from "./source-checks.ts";
import {
  appendEvent,
  eventBody,
  latestEvent,
  type Provenance,
  recordProvenance,
} from "./source-events.ts";
import { CHECKS_FAMILY, reportedFamilies } from "./source-facts.ts";
import { pageLimit } from "./source-items.ts";
import {
  isLinkRelation,
  replaceAssertions,
  retractItemLinks,
} from "./source-links.ts";
import {
  type CapturedTarget,
  COVERAGE_GAP_REASONS,
  type CoverageGap,
  type CoverageGapWrite,
  type CoverageGapReason,
  type LinkAssertion,
  type PendingSourceRefresh,
  type SourceTarget,
  type TrustedAbsence,
  type TrustedRead,
  type TrustedReadCommit,
} from "./source-model.ts";
import {
  recordPullReadiness,
  withholdPullReadiness,
} from "./pull-readiness.ts";
import { projectChecks, projectObservation } from "./source-projection.ts";
import { readRow } from "./source-row.ts";
import {
  addInvalidation,
  checkSourcePartition,
  observationEntity,
  type RecordedObservation,
  sourceEvidenceMatches,
  sourceKeys,
  type SourceObservation,
  sourceOperations,
  startedEvidenceMatches,
  type SourcePosition,
} from "./source.ts";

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

/** The target's newest watermark, or 0 when nothing was ever recorded. */
export function latestWatermark(
  db: Queries,
  { partition, target }: SourceTarget,
): number {
  const fence = first<{ latest: bigint }>(
    db,
    sql`SELECT latest FROM source_fence WHERE p=${partition} AND target=${target}`,
  );
  return fence ? storedInteger(fence.latest, "source_fence.latest", 1) : 0;
}

/** Check a capture a caller hands back with its write. */
export function checkedCapture(captured: CapturedTarget): CapturedTarget {
  return {
    ...checkedTarget(captured),
    watermark: safeInteger(captured.watermark, "captured watermark"),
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

function checkLinks(links: readonly LinkAssertion[], onCommit: boolean) {
  if (links.length > 0 && onCommit)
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
  {
    captured: { partition, target },
    sourceUpdatedAtMs,
  }: {
    readonly captured: SourceTarget;
    readonly sourceUpdatedAtMs: number;
  },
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
  { coverage, reads }: TrustedReadCommit,
  revision: number,
): readonly StoredAnswer[] {
  const recorded: StoredAnswer[] = [];
  const source = sourceOperations(
    tx,
    (_partition, _alsoLock, decide) => decide(tx),
    (_tx, observation, delta) => {
      recorded.push({ observation, delta });
    },
  );
  for (const read of reads)
    source.recordSourceObservation(observed(read, coverage, revision));
  if (recorded.length !== reads.length)
    throw new HubStorageError(
      "invalid-database",
      "a stored observation is ahead of its target",
    );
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

/** Commit every answer, the links and one work obligation in one decision. */
function commitRead(
  tx: Queries,
  input: TrustedReadCommit,
  entities: ReadonlySet<string>,
  now: (() => number) | undefined,
) {
  const { captured, coverage, reads, links = [], sourceUpdatedAtMs } = input;
  const { partition, target, watermark } = captured;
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
  recordPullReadiness(tx, input, now);
  foldReviewRead(tx, input);
  closeGap(tx, captured, observedAtMs);
  addInvalidation(tx, partition, target, delta);
}

function isGapReason(value: unknown): value is CoverageGapReason {
  return COVERAGE_GAP_REASONS.some((reason) => reason === value);
}

interface GapBody {
  readonly open: boolean;
  readonly reason: CoverageGapReason;
  readonly holdUntilAtMs: number | null;
  /** The target's fence when the gap was written: the changes it covers. */
  readonly watermark: number;
  /** Since when a pull can close issues that the Hub does not know of. Null
   * when no closing reference is hidden. */
  readonly closingHiddenAtMs: number | null;
}

function gapBody(body: Readonly<Record<string, unknown>>): GapBody {
  const { status, reason, holdUntilAtMs, watermark, closingHiddenAtMs } = body;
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
    // A gap written before this was recorded does not state it.
    closingHiddenAtMs:
      closingHiddenAtMs == null
        ? null
        : storedInteger(closingHiddenAtMs, "hidden closing references"),
  };
}

export function latestGap(db: Queries, { partition, target }: SourceTarget) {
  const event = latestEvent(db, partition, "coverage-gap", target);
  return event && { ...gapBody(event.body), observedAtMs: event.occurredAtMs };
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
  { open, ...gap }: Omit<GapBody, "watermark">,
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
      ...gap,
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
      {
        open: false,
        reason: gap.reason,
        holdUntilAtMs: null,
        closingHiddenAtMs: null,
      },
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

/** Keep the closing references that a broken read of a pull did show. They
 * retract nothing. The pull is due even where no delivery named it since its
 * last whole read, because nothing else would ask for the rest. */
function keepSeenClosing(
  tx: Queries,
  captured: SourceTarget,
  closing: readonly LinkAssertion[],
  observedAtMs: number,
) {
  const { partition, target } = captured;
  const sourceRevision = allocateRevision(
    tx,
    { captured, sourceUpdatedAtMs: 0 },
    new Set(),
  );
  replaceAssertions(
    tx,
    { partition, item: target, sourceRevision, observedAtMs, partial: true },
    closing,
  );
  const due = first(
    tx,
    sql`SELECT 1 FROM source_fence AS f JOIN invalidation AS n
      ON n.p=f.p AND n.target=f.target AND n.watermark=f.latest
      WHERE f.p=${partition} AND f.target=${target} AND ${trustedDelta("n")} IS NOT 'trusted'`,
  );
  if (!due)
    addInvalidation(
      tx,
      partition,
      target,
      canonicalJson({ version: 1, kind: "incomplete-read", entity: target }),
    );
}

/** Since when a failed read leaves open which issues a pull closes: from this
 * failure, or from an earlier one that nothing newer than it was heard of. */
function closingHiddenSince(
  tx: Queries,
  target: SourceTarget,
  prior: GapBody | undefined,
  input: CoverageGapWrite,
): number | null {
  if (input.closing) return input.observedAtMs;
  if (!prior?.open || prior.closingHiddenAtMs === null) return null;
  return prior.watermark === latestWatermark(tx, target)
    ? prior.closingHiddenAtMs
    : input.observedAtMs;
}

/** When the newest confirmed answer about a target was observed. */
export function confirmedAt(
  tx: Queries,
  { partition, target }: SourceTarget,
): number {
  const row = first<{ observed: bigint | null }>(
    tx,
    sql`SELECT MAX(occurred_ms) AS observed FROM event_record
      WHERE p=${partition} AND family='trusted-confirmation' AND entity=${target}`,
  );
  return storedInteger(row?.observed ?? 0, "event_record.occurred_ms");
}

const trustedDelta = (alias: string) =>
  sql.raw(
    `CASE WHEN json_valid(${alias}.delta) THEN json_extract(${alias}.delta,'$.trust') END`,
  );

export const openGap = (alias: string) =>
  sql.raw(`${alias}.family='coverage-gap' AND json_extract(${alias}.body,'$.status')='open'
    AND ${alias}.revision=(SELECT MAX(g.revision) FROM event_record AS g
      WHERE g.p=${alias}.p AND g.family=${alias}.family AND g.entity=${alias}.entity)`);

export function sourceReadOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
  now?: () => number,
) {
  return {
    /** Take the target's fence before reading its source. */
    captureSourceTarget(input: SourceTarget): CapturedTarget {
      const target = checkedTarget(input);
      return readQuery(() => ({
        ...target,
        watermark: latestWatermark(db, target),
      }));
    },

    /** Commit what one governed read found. Refuses `stale-evidence` when the
     * fence moved since the capture, so the reader reads again. */
    recordTrustedRead(input: TrustedReadCommit): Result {
      const read = { ...input, captured: checkedCapture(input.captured) };
      safeInteger(read.sourceUpdatedAtMs, "source update time");
      if (read.evidenceExpiresAtMs !== undefined)
        safeInteger(read.evidenceExpiresAtMs, "evidence expiry");
      const entities = checkAnswers(read);
      checkLinks(
        read.links ?? [],
        read.reads.every(({ kind }) => kind === "ci"),
      );
      return mutate(
        read.captured.partition,
        read.pullReadiness ? ["work"] : [],
        (tx) => {
          if (latestWatermark(tx, read.captured) !== read.captured.watermark)
            return refuse("stale-evidence");
          if (answeredBefore(tx, read) || overtakenReadiness(tx, read))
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
        // A broken read can have left links of an item that has no row.
        retractItemLinks(tx, {
          partition,
          item: target,
          sourceRevision: allocateRevision(
            tx,
            { captured, sourceUpdatedAtMs: 0 },
            new Set(),
          ),
          observedAtMs: verifiedAtMs,
        });
        settleAbsence(tx, captured, verifiedAtMs);
        return changed;
      });
    },

    /** Targets whose newest change no trusted read has confirmed and whose read
     * is due. Those nobody tried since their newest change come first, oldest
     * untried change first; the rest follow by their last attempt. A target is
     * left out while the hold of its last attempt lasts, so that it never
     * takes the place of one that can be read. `offset` selects a later page
     * of the same order. */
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
      // invalidation the partition ever wrote.
      return readQuery(() =>
        db
          .all<{ target: string; gap: string | null }>(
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
                  ON e.p=${p} AND e.entity=s.target AND ${openGap("e")}),
              due AS (
                SELECT target,seen,CASE WHEN seen<latest THEN NULL ELSE gap END AS gap,
                  CASE WHEN seen<latest THEN NULL ELSE attempted_ms END AS attempted_ms
                FROM attempted)
              SELECT d.target,d.gap FROM due AS d LEFT JOIN invalidation AS untried
                ON untried.p=${p} AND untried.target=d.target AND untried.watermark=d.seen+1
              WHERE COALESCE(json_extract(d.gap,'$.holdUntilAtMs'),0)<=${now}
              ORDER BY d.attempted_ms NULLS FIRST,untried.rowid,d.target
              LIMIT ${size} OFFSET ${from}`,
          )
          .map(({ target, gap }) => ({
            partition: p,
            target: storedIdentifier(target),
            holdUntilAtMs:
              gap === null ? null : gapBody(eventBody(gap)).holdUntilAtMs,
          })),
      );
    },

    /** Record that a target, or the scan of a whole scope, could not be read.
     * No fact changes, except that a pull keeps the closing references its
     * broken read did show. */
    recordCoverageGap(input: CoverageGapWrite): Result {
      const target = checkedTarget(input);
      const { reason, holdUntilAtMs } = input;
      if (!isGapReason(reason)) invalid("unknown coverage gap reason");
      if (holdUntilAtMs !== null) safeInteger(holdUntilAtMs, "retry time");
      const observedAtMs = safeInteger(input.observedAtMs, "gap time");
      const { watermark, closing } = input;
      if (watermark !== undefined) safeInteger(watermark, "gap watermark");
      if (closing) checkLinks(closing, !!commitOf(target.target));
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
        if (repeated || known > observedAtMs) return unchanged;
        withholdPullReadiness(tx, target);
        const closingHiddenAtMs = closingHiddenSince(tx, target, prior, input);
        if (closing) keepSeenClosing(tx, target, closing, observedAtMs);
        appendGap(
          tx,
          target,
          { open: true, reason, holdUntilAtMs, closingHiddenAtMs },
          observedAtMs,
        );
        return changed;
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
