// A branch change retires the comparison, before any follow-up forge read.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Mutate,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { canonicalJson } from "./records.ts";
import {
  appendEvent,
  decodeEvent,
  decidingRevision,
  latestEvent,
  type StoredEvent,
} from "./source-events.ts";
import type { CapturedTarget } from "./source-model.ts";
import { addInvalidation, latestWatermark } from "./source-fence.ts";

const FAMILY = "base-move";
const REPOSITORY = "repository";
const PUBLISHED_FAMILY = "publisher-base-move";

export interface BaseMove {
  readonly ref: string;
}

export const MERGEABILITY_PAGE = 50;

type OpenPull = {
  readonly item: string;
  readonly base_sha: string | null;
  readonly head_sha: string | null;
  readonly approval_base_ref: string | null;
  readonly mergeable_state: string | null;
  readonly pr_number: bigint;
  readonly approval_observed_ms: bigint | null;
};

type Comparison = {
  readonly number: number;
  readonly base: string;
  readonly head: string;
  readonly ref: string;
  readonly state: string;
};

export type MergeabilityAnswer =
  | Comparison
  | {
      readonly number: number;
      readonly ended: "closed" | "merged";
      readonly ref?: string;
    }
  | null;

const ATTEMPT = "mergeability-attempt";
const UNANSWERED_MS = 600_000;
const SLOW_MS = 900_000;
const LOOKED_AT_MS = 600_000;

type Check = {
  readonly watermark: number;
  readonly since: number;
  readonly next: number;
  readonly unanswered: boolean;
  readonly asked: number;
};

function lastCheck(db: Queries, target: CapturedTarget) {
  const prior = latestEvent(db, target.partition, ATTEMPT, target.target);
  return prior?.body as Check | undefined;
}

function knownSince(db: Queries, captured: CapturedTarget, watermark: number) {
  return !!first(
    db,
    sql`SELECT 1 FROM invalidation
    WHERE p=${captured.partition} AND target=${captured.target} AND watermark>${watermark}
      AND json_extract(delta,'$.mergeabilityResolved')=1 LIMIT 1`,
  );
}

function checkOf(db: Queries, target: CapturedTarget) {
  const check = lastCheck(db, target);
  return check?.watermark === target.watermark ? check : undefined;
}

export function unansweredMergeability(
  db: Queries,
  partition: string,
  target: string,
) {
  const capture = { partition, target, watermark: 0 };
  const check = lastCheck(db, capture);
  return check?.unanswered && !knownSince(db, capture, check.watermark)
    ? check.asked
    : undefined;
}

function retire(
  db: Queries,
  partition: string,
  target: string,
  state: string,
  movement?: BaseMove & { readonly at: number },
  comparison?: string,
) {
  db.run(sql`UPDATE source_item SET mergeable_state=${state},
    presence=json_set(presence,'$.mergeableState','value') || '',
    readiness_expires=NULL, evidence_rev=${decidingRevision(db, partition)}
    WHERE p=${partition} AND item=${target}`);
  addInvalidation(
    db,
    partition,
    target,
    canonicalJson({
      version: 1,
      kind: "mergeability",
      ...(movement ? { baseRef: movement.ref, since: movement.at } : {}),
      ...(comparison ? { comparison } : {}),
    }),
  );
}

export function invalidateBase(
  db: Queries,
  partition: string,
  move: BaseMove,
  observedAtMs: number,
) {
  const pulls = db.all<{ item: string }>(sql`SELECT item FROM source_item
    WHERE p=${partition} AND closed_ms IS NULL AND source_kind='pull' AND source_state='open'
    AND (approval_base_ref=${move.ref} OR approval_base_ref IS NULL)`);
  appendEvent(db, {
    partition,
    family: FAMILY,
    entity: REPOSITORY,
    binding: REPOSITORY,
    occurredAtMs: observedAtMs,
    body: { ref: move.ref },
  });
  for (const { item } of pulls)
    retire(db, partition, item, "unknown", { ...move, at: observedAtMs });
  return true;
}

export function baseMoveRevision(db: Queries, partition: string) {
  return latestEvent(db, partition, FAMILY, REPOSITORY)?.revision ?? 0;
}

/** A read can be in flight before the pull has a row to retire. Compare the
 * repository fence as well, once the returned comparison identifies its ref. */
export function baseMovedWhileReading(
  db: Queries,
  captured: CapturedTarget,
  ref: string,
) {
  return !!first(
    db,
    sql`SELECT 1 FROM event_record
    WHERE p=${captured.partition} AND family=${FAMILY} AND entity=${REPOSITORY}
      AND revision>${captured.baseRevision ?? 0} AND json_extract(body,'$.ref')=${ref}
    LIMIT 1`,
  );
}

function openPulls(db: Queries, partition: string, after: string) {
  // recent_done indexes (p, closed_ms, item). An open pull has no landing date,
  // so this seeks past previous pages and skips the landed history.
  return db.all<OpenPull>(sql`SELECT item,base_sha,head_sha,approval_base_ref,mergeable_state,pr_number,approval_observed_ms
    FROM source_item WHERE p=${partition} AND closed_ms IS NULL AND item>${after}
    AND source_kind='pull' AND source_state='open' ORDER BY item LIMIT ${MERGEABILITY_PAGE}`);
}

/** The work settlement and its obligation commit together. The repository
 * advances its own cursor in the same decision that retires the evidence. */
export function enqueuePublishedBaseMove(
  db: Queries,
  partition: string,
  move: BaseMove,
  at: number,
) {
  appendEvent(db, {
    partition: "work",
    family: PUBLISHED_FAMILY,
    entity: partition,
    binding: partition,
    occurredAtMs: at,
    body: { ref: move.ref },
  });
}

function publishedThrough(db: Queries, partition: string) {
  const through = latestEvent(db, partition, PUBLISHED_FAMILY, REPOSITORY)?.body
    .through;
  return typeof through === "number" ? through : 0;
}

export function publisherBasePending(
  db: Queries,
  partition: string,
  ref?: string,
) {
  if (!ref) return false;
  return !!first(
    db,
    sql`SELECT 1 FROM event_record
    WHERE p='work' AND family=${PUBLISHED_FAMILY} AND entity=${partition}
      AND revision>${publishedThrough(db, partition)} AND json_extract(body,'$.ref')=${ref}
    LIMIT 1`,
  );
}

export function applyPublishedBaseMoves(db: Queries, partition: string) {
  const through = publishedThrough(db, partition);
  const queued =
    db.all<StoredEvent>(sql`SELECT revision,occurred_ms,body FROM event_record
    WHERE p='work' AND family=${PUBLISHED_FAMILY} AND entity=${partition}
    AND revision>${through} ORDER BY revision LIMIT 32`);
  const last = queued.at(-1);
  if (!last) return unchanged;
  const moves = new Set<string>();
  for (const row of queued) {
    const {
      body: { ref },
    } = decodeEvent(row);
    if (typeof ref === "string") moves.add(ref);
  }
  for (const ref of moves)
    invalidateBase(db, partition, { ref }, Number(last.occurred_ms));
  appendEvent(db, {
    partition,
    family: PUBLISHED_FAMILY,
    entity: REPOSITORY,
    binding: REPOSITORY,
    occurredAtMs: Number(last.occurred_ms),
    body: { through: Number(last.revision) },
  });
  return changed;
}

type View = { readonly at: number; readonly again: number };
type Selection = {
  readonly now: number;
  readonly views?: ReadonlyMap<number, View>;
};

function doubtfulSince(db: Queries, { partition, target }: CapturedTarget) {
  const value = first<{ since: bigint | null }>(
    db,
    sql`SELECT json_extract(delta,'$.since') AS since FROM invalidation
    WHERE p=${partition} AND target=${target}
    AND json_extract(delta,'$.kind')='mergeability'
    AND watermark>COALESCE((SELECT MAX(watermark) FROM invalidation
      WHERE p=${partition} AND target=${target} AND json_extract(delta,'$.trust')='trusted'),0)
    ORDER BY watermark DESC LIMIT 1`,
  )?.since;
  return value == null ? undefined : Number(value);
}

function watchedRecently(view: View | undefined, row: OpenPull, now: number) {
  return (
    view !== undefined &&
    view.at + LOOKED_AT_MS > now &&
    Number(row.approval_observed_ms ?? 0) + LOOKED_AT_MS <= now
  );
}

function isDue(
  db: Queries,
  capture: CapturedTarget & { number: number },
  row: OpenPull,
  { now, views }: Selection,
) {
  const view = views?.get(capture.number);
  const last = lastCheck(db, capture);
  if ((view?.again ?? 0) > (last?.asked ?? 0)) return true;
  const watched = watchedRecently(view, row, now);
  if (last?.watermark === capture.watermark)
    return last.next <= now && (last.since > 0 || watched);
  const since = doubtfulSince(db, capture);
  if (last?.unanswered && !knownSince(db, capture, last.watermark))
    return last.next <= now || (since ?? 0) > last.asked;
  return row.mergeable_state === "unknown" || since !== undefined || watched;
}

function unansweredSince(db: Queries, captured: CapturedTarget) {
  const prior = lastCheck(db, captured);
  return prior?.since && !knownSince(db, captured, prior.watermark)
    ? prior.since
    : undefined;
}

function keepAttempt(
  db: Queries,
  captured: CapturedTarget,
  at: number,
  failed: boolean,
  previous?: ReturnType<typeof checkOf>,
  sent = true,
) {
  const since = failed
    ? previous?.since ||
      unansweredSince(db, captured) ||
      doubtfulSince(db, captured) ||
      at
    : 0;
  const age = at - since;
  // Retry soon, at four minutes and at ten minutes. Keep a slow check after that.
  const next = !failed
    ? at + LOOKED_AT_MS
    : age >= UNANSWERED_MS
      ? at + SLOW_MS
      : Math.max(
          at + 60_000,
          since +
            (age < 60_000 ? 60_000 : age < 240_000 ? 240_000 : UNANSWERED_MS),
        );
  appendEvent(db, {
    partition: captured.partition,
    family: ATTEMPT,
    entity: captured.target,
    binding: captured.target,
    occurredAtMs: at,
    body: {
      watermark: latestWatermark(db, captured),
      since,
      next,
      asked: sent ? at : (previous?.asked ?? at),
      unanswered: failed && age >= UNANSWERED_MS,
    },
  });
}

function keepComparison(
  db: Queries,
  partition: string,
  captured: CapturedTarget,
  answer: Comparison,
) {
  const { target } = captured;
  const row = first<OpenPull>(
    db,
    sql`SELECT base_sha,head_sha,approval_base_ref,mergeable_state
    FROM source_item WHERE p=${partition} AND item=${target} AND source_state='open'
    AND pr_number=${answer.number}`,
  );
  if (!row) return false;
  const same =
    row.base_sha === answer.base &&
    row.head_sha === answer.head &&
    row.approval_base_ref === answer.ref;
  const comparison = canonicalJson([answer.ref, answer.base, answer.head]);
  const last = first<{ comparison: string | null }>(
    db,
    sql`SELECT json_extract(delta,'$.comparison') AS comparison
    FROM invalidation WHERE p=${partition} AND target=${target} AND watermark=${captured.watermark}`,
  )?.comparison;
  if (row.mergeable_state === answer.state && (same || last === comparison))
    return false;
  retire(db, partition, target, answer.state, undefined, comparison);
  return true;
}

function keepEnded(
  db: Queries,
  { partition, target }: CapturedTarget,
  outcome: "closed" | "merged",
) {
  retire(db, partition, target, "unknown");
  db.run(sql`UPDATE source_item SET source_state=${outcome}, approval_expires=NULL,
    presence=json_set(presence,'$.state','value') || ''
    WHERE p=${partition} AND item=${target}`);
}

type CheckedPull = CapturedTarget & { readonly answer: MergeabilityAnswer };

function keepCheckedPull(
  tx: Queries,
  captured: CheckedPull,
  merged: Set<string>,
  askedAt: number | undefined,
  sent: boolean,
) {
  const { partition, answer } = captured;
  if (answer && "ended" in answer) {
    keepEnded(tx, captured, answer.ended);
    if (answer.ended === "merged" && answer.ref) merged.add(answer.ref);
    return true;
  }
  const previous = checkOf(tx, captured);
  const updated = answer
    ? keepComparison(tx, partition, captured, answer)
    : false;
  if (askedAt === undefined) return updated;
  keepAttempt(
    tx,
    captured,
    askedAt,
    !answer || answer.state === "unknown",
    previous,
    sent,
  );
  return true;
}

export function baseMergeabilityOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
) {
  return {
    baseMoveRevision(partition: string) {
      return readQuery(() => baseMoveRevision(db, partition));
    },
    reconcilePublishedBaseMoves(partition: string) {
      const pending = readQuery(() => {
        const queued = latestEvent(db, "work", PUBLISHED_FAMILY, partition);
        return queued && queued.revision > publishedThrough(db, partition);
      });
      return pending
        ? mutate(partition, ["work"], (tx) =>
            applyPublishedBaseMoves(tx, partition),
          )
        : unchanged;
    },
    captureMergeability(
      partition: string,
      after: string,
      selection?: Selection,
    ) {
      return readQuery(() =>
        openPulls(db, partition, after).map((row) => {
          const target = { partition, target: row.item };
          const capture = {
            ...target,
            number: Number(row.pr_number),
            watermark: latestWatermark(db, target),
          };
          return {
            ...capture,
            due: !selection || isDue(db, capture, row, selection),
          };
        }),
      );
    },
    recordMergeability(
      partition: string,
      batch: readonly CheckedPull[],
      askedAt?: number,
      sent = true,
    ) {
      return mutate(partition, [], (tx) => {
        let updated = false;
        const merged = new Set<string>();
        for (const captured of batch) {
          if (
            captured.partition !== partition ||
            latestWatermark(tx, captured) !== captured.watermark
          )
            continue;
          updated =
            keepCheckedPull(tx, captured, merged, askedAt, sent) || updated;
        }
        for (const ref of merged)
          invalidateBase(tx, partition, { ref }, askedAt ?? 0);
        return updated ? changed : unchanged;
      });
    },
  };
}
