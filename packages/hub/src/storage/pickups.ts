// Scope: what the eligibility evaluator knows of each issue marked for pickup,
// read at one moment, and what it decided about the ones it does not offer.
// Offers themselves are recorded in `offers.ts`, with the same record.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import {
  askedDispatch,
  claimable,
  dispatchAccepted,
  type PendingOffer,
  type PickupRecord,
  waitingDispatch,
} from "./offers.ts";
import { type DeclineReason, lastDecline } from "./offer-declines.ts";
import {
  type PlaceLook,
  placeNotes,
  placeWaitKeeper,
  settlePlaceWaits,
} from "./place-waits.ts";
import { coveredByTakeover } from "./pull-takeover.ts";
import {
  canonicalJson,
  type CheckedHost,
  hostGrantMatches,
  parseStoredJson,
  type QuarantineState,
  quarantineState,
} from "./records.ts";
import { readPosition } from "./recovery-position.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { sourceIneligibleUntil } from "./repo-hold-labels.ts";
import {
  dispatchReturned,
  ownClaimStands,
  returnedDispatch,
  returnedIssues,
} from "./returned-dispatch.ts";
import { sourceItemOperations } from "./source-items.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { latestWatermark, readUpToDate } from "./source-reads.ts";
import { checkSourcePartition } from "./source.ts";
import { controlInForce } from "./work.ts";

/** The Hub workflow states that `pickupWork` treats as open pickup candidates. */
export const OPEN_PICKUP_WORKFLOWS = new Set([
  "backlogged",
  "queued",
  "in-progress",
]);

export interface PickupQuery {
  readonly partition: string;
  /** The stable IDs of the repositories to look in. */
  readonly repositoryIds: readonly string[];
  /** The label that marks an issue for pickup, when automatic label pickup is enabled. */
  readonly label?: string | undefined;
  readonly workIdOf: (item: string) => string;
  readonly host?: Omit<CheckedHost, "nowMs">;
}

export interface PickupBlocker extends SourceItemRef {
  /** Undefined when the Hub never read it. */
  readonly state: string | null | undefined;
}

export interface PickupIssue {
  readonly item: SourceItemView;
  readonly workId: string;
  readonly target: string;
  readonly watermark: number;
  /** Its newest evidence is a trusted read. */
  readonly current: boolean;
  readonly blockers: readonly PickupBlocker[];
  readonly stopped: boolean;
  /** The try of a dispatch came back, so it needs no label and no allocation. */
  readonly dispatched?: boolean;
  /** Its tracker shows it as taken only by the claim of that dispatch. */
  readonly ownClaimStands?: boolean;
  /** A hold in force, and when the last one ends. */
  readonly hold?: { readonly untilMs: number | null };
  /** 0 before the first evaluation. */
  readonly evaluation: number;
  readonly remaining?: number;
  readonly record: PickupRecord;
  /** An offer its host can still claim. */
  readonly offer?: {
    readonly offerId: string;
    readonly evaluation: number;
    readonly expiresAtMs: number;
  };
  readonly attempt?: {
    readonly attempt: number;
    readonly leaseId: string;
    readonly expiresAtMs: number;
  };
}

export interface PickupWork {
  readonly nowMs: number;
  readonly quarantine: QuarantineState;
  /** The named host runs with its current grant. */
  readonly hostReady: boolean;
  readonly issues: readonly PickupIssue[];
}

export interface PickupStateQuery {
  readonly partition: string;
  /** Source item keys (for example `issueTarget(teamId, issueId)`) to inspect. */
  readonly items: readonly string[];
  readonly workIdOf: (item: string) => string;
}

export interface PickupWorkState
  extends Pick<
    PickupIssue,
    | "workId"
    | "watermark"
    | "stopped"
    | "hold"
    | "evaluation"
    | "remaining"
    | "record"
    | "offer"
    | "attempt"
  > {
  /** A pull request taken over for or closing this issue is open or merged. */
  readonly coveredByTakeover: boolean;
}

export interface PickupWorkStates {
  readonly nowMs: number;
  readonly quarantine: QuarantineState;
  readonly states: readonly PickupWorkState[];
}

export interface KeptPickup
  extends Pick<
    PickupIssue,
    "workId" | "target" | "watermark" | "evaluation" | "record"
  > {
  /** An offer that its issue no longer allows. */
  readonly withdrawn?: string;
}

function decodeRecord(body: string): PickupRecord {
  const value = parseStoredJson(body);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new HubStorageError(
      "invalid-database",
      "invalid stored pickup record",
    );
  return value;
}

function blockersOf(
  db: Queries,
  { partition, item }: SourceItemRef,
): readonly PickupBlocker[] {
  return db
    .all<{
      partition: string;
      item: string;
      state: string | null;
      known: bigint;
    }>(
      sql`SELECT DISTINCT e.peer_p AS partition,e.peer AS item,
          CASE WHEN b.item IS NULL THEN NULL
            WHEN b.source_state='closed' OR b.closed_ms IS NOT NULL
              OR b.workflow IN ('done','cancelled') THEN 'closed'
            ELSE b.source_state END AS state,
          b.item IS NOT NULL AS known
        FROM item_edge AS e LEFT JOIN source_item AS b ON b.p=e.peer_p AND b.item=e.peer
        WHERE e.p=${partition} AND e.item=${item} AND e.relation='blocked-by'
        ORDER BY e.peer_p,e.peer`,
    )
    .map(({ known, state, ...peer }) => ({
      ...peer,
      state: known ? state : undefined,
    }));
}

function controlsOf(
  db: Queries,
  workId: string,
  target: string,
  source: SourceItemRef,
  nowMs: number,
): Pick<PickupIssue, "stopped" | "hold"> {
  const controls = db.all<{ action: string; until: bigint | null }>(
    sql`SELECT action,json_extract(arguments,'$.args.holdUntilAtMs') AS until
      FROM control_request WHERE p='work' AND target IN (${workId},${target})
      AND ${controlInForce(nowMs)}`,
  );
  const holds = controls.filter(({ action }) => action === "hold");
  const ends = holds.flatMap(({ until }) =>
    until === null ? [] : [storedInteger(until, "hold deadline")],
  );
  const ineligibleUntil = sourceIneligibleUntil(db, workId, source, nowMs);
  const holdCount = holds.length + (ineligibleUntil === undefined ? 0 : 1);
  if (ineligibleUntil !== undefined) ends.push(ineligibleUntil);
  return {
    stopped: holds.length < controls.length,
    ...(holdCount === 0
      ? {}
      : {
          hold: {
            untilMs: ends.length < holdCount ? null : Math.max(...ends),
          },
        }),
  };
}

function openOffer(
  db: Queries,
  workId: string,
  nowMs: number,
): Pick<PickupIssue, "offer"> {
  const offer = db
    .all<
      PendingOffer & {
        offer_id: string;
        evaluation: bigint;
        expires_ms: bigint;
      }
    >(
      sql`SELECT work_id,offer_id,evaluation,expires_ms,host_id,boot,grant_rev,payload FROM offer
        WHERE p='work' AND work_id=${workId} AND status='pending' AND expires_ms>${nowMs}`,
    )
    .find((pending) => claimable(db, pending, nowMs));
  return offer
    ? {
        offer: {
          offerId: offer.offer_id,
          evaluation: storedInteger(offer.evaluation, "offer.evaluation", 1),
          expiresAtMs: storedInteger(offer.expires_ms, "offer.expires_ms"),
        },
      }
    : {};
}

function openAttempt(
  db: Queries,
  workId: string,
): Pick<PickupIssue, "attempt"> {
  const attempt = first<{
    attempt_no: bigint;
    lease_id: string;
    expires_ms: bigint;
  }>(
    db,
    sql`SELECT attempt_no,lease_id,expires_ms FROM attempt
      WHERE p='work' AND work_id=${workId} AND terminal IS NULL`,
  );
  return attempt
    ? {
        attempt: {
          attempt: storedInteger(attempt.attempt_no, "attempt.attempt_no", 1),
          leaseId: attempt.lease_id,
          expiresAtMs: storedInteger(attempt.expires_ms, "attempt.expires_ms"),
        },
      }
    : {};
}

function dispatchedOf(
  db: Queries,
  workId: string,
): Pick<PickupIssue, "dispatched"> {
  return returnedDispatch(db, workId) === undefined ? {} : { dispatched: true };
}

function evaluationOf(
  db: Queries,
  workId: string,
): Pick<PickupIssue, "evaluation" | "remaining" | "record"> {
  const work = first<{
    evaluation: bigint;
    remaining: bigint;
    eligibility: string;
  }>(
    db,
    sql`SELECT evaluation,remaining,eligibility FROM work_order
      WHERE p='work' AND work_id=${workId}`,
  );
  return work
    ? {
        evaluation: storedInteger(work.evaluation, "work_order.evaluation", 1),
        remaining: storedInteger(work.remaining, "work_order.remaining"),
        record: decodeRecord(work.eligibility),
      }
    : { evaluation: 0, record: {} };
}

/** What Work knows of idle work without an open offer. */
export interface Unoffered {
  readonly lastDecline?: DeclineReason;
  /** The Hub would not offer this issue as it stands, and a person may. */
  readonly startsByHand?: true;
}

/** Whether nothing but a person starts this issue, and a dispatch would. An
 * evaluation leaves no record of one that is not up for pickup. A dispatch that
 * waits for its next offer, or whose try just came back, has none either. */
function startsByHand(db: Queries, workId: string, nowMs: number): boolean {
  const unlisted = first(
    db,
    sql`SELECT 1 FROM work_order AS w WHERE w.p='work' AND w.work_id=${workId}
      AND w.eligibility='{}'
      AND NOT EXISTS (SELECT 1 FROM offer AS o WHERE o.p=w.p AND o.work_id=w.work_id
        AND ((${waitingDispatch}) OR (${askedDispatch})))
      AND NOT ${dispatchReturned(sql`w.work_id`)}`,
  );
  return unlisted !== undefined && dispatchAccepted(db, workId, nowMs);
}

export function unoffered(
  db: Queries,
  workId: string,
  nowMs: number,
): Unoffered {
  const decline = lastDecline(db, workId, nowMs);
  return {
    ...(decline ? { lastDecline: decline } : {}),
    ...(startsByHand(db, workId, nowMs) ? { startsByHand: true } : {}),
  };
}

/** Keep one record, and end the offer it withdraws, unless the issue has had
 * another generation since. Whether anything changed. */
function keep(tx: Queries, kept: KeptPickup): boolean {
  const { workId, target, watermark, evaluation, withdrawn } = kept;
  const stored = first<{ eligibility: string; evaluation: bigint }>(
    tx,
    sql`SELECT eligibility,evaluation FROM work_order WHERE p='work' AND work_id=${workId}`,
  );
  if (stored && stored.evaluation !== BigInt(evaluation)) return false;
  const manual = stored && decodeRecord(stored.eligibility).dispatchBaseRefusal;
  const record = canonicalJson({
    ...(manual ? { dispatchBaseRefusal: manual } : {}),
    ...kept.record,
  });
  if (!stored)
    tx.run(sql`INSERT INTO work_order (p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
      VALUES ('work',${workId},${target},${watermark},1,1,${record})`);
  else if (stored.eligibility !== record)
    tx.run(
      sql`UPDATE work_order SET eligibility=${record} WHERE p='work' AND work_id=${workId}`,
    );
  if (withdrawn !== undefined)
    tx.run(sql`UPDATE offer SET status='invalidated'
      WHERE p='work' AND offer_id=${withdrawn} AND status='pending'`);
  return stored?.eligibility !== record || withdrawn !== undefined;
}

function markedIssues(query: PickupQuery) {
  const partition = checkSourcePartition(query.partition);
  const repositories = JSON.stringify(query.repositoryIds.map(identifier));
  const openInRepos = sql`i.source_kind='issue' AND i.closed_ms IS NULL
    AND i.source_state IS NOT 'closed'
    AND COALESCE(i.source_state='open' OR i.workflow IN ('backlogged','queued','in-progress'), 0)
    AND json_extract(i.item,'$[0]') IN (SELECT value FROM json_each(${repositories}))`;
  const returned = sql`${returnedIssues(partition)} AND ${openInRepos}`;
  if (query.label === undefined) return returned;
  return sql`SELECT i.p,i.item FROM item_facet AS f
    CROSS JOIN source_item AS i ON i.p=f.p AND i.item=f.item
    WHERE f.p=${partition} AND f.facet='issue-label' AND f.value_text=${query.label}
      AND ${openInRepos}
    UNION ${returned}`;
}

/** Read-only views of pickup state, for a preview that writes nothing. */
export function pickupReadOperations(read: Queries, now: () => number) {
  const { sourceItem } = sourceItemOperations(read);

  function workStateOf(
    partition: string,
    item: string,
    workId: string,
    nowMs: number,
  ) {
    const target = canonicalJson([partition, item]);
    return {
      workId,
      target,
      watermark: latestWatermark(read, { partition, target: item }),
      ...controlsOf(read, workId, target, { partition, item }, nowMs),
      ...dispatchedOf(read, workId),
      ...evaluationOf(read, workId),
      ...openOffer(read, workId, nowMs),
      ...openAttempt(read, workId),
    };
  }

  function issueOf(
    { partition, workIdOf }: PickupQuery,
    item: string,
    nowMs: number,
  ): PickupIssue {
    const view = sourceItem(partition, item);
    if (!view)
      throw new HubStorageError(
        "invalid-database",
        "a label without its issue",
      );
    const workId = identifier(workIdOf(item));
    const state = workStateOf(partition, item, workId, nowMs);
    return {
      item: view,
      current: readUpToDate(read, { partition, target: item }),
      blockers: blockersOf(read, { partition, item }),
      ...state,
      ...(state.dispatched && ownClaimStands(read, workId, view)
        ? { ownClaimStands: true }
        : {}),
    };
  }

  return {
    /** A number that rises with every decision of this Hub. */
    decisions: () =>
      readQuery(() =>
        storedInteger(readPosition(read)?.serial ?? 0, "recovery serial"),
      ),

    /** Stored controls, offers, attempts, and takeover status for explicit
     * source items, independent of the stored source snapshot's label or open
     * filter. */
    pickupWorkStates(query: PickupStateQuery): PickupWorkStates {
      const p = checkSourcePartition(query.partition);
      const items = [...new Set(query.items.map(identifier))];
      return readQuery(() => {
        const nowMs = safeInteger(now(), "Hub clock");
        return {
          nowMs,
          quarantine: quarantineState(read, nowMs),
          states: items.map((item) => {
            const workId = identifier(query.workIdOf(item));
            const { target: _target, ...state } = workStateOf(
              p,
              item,
              workId,
              nowMs,
            );
            return {
              ...state,
              coveredByTakeover: coveredByTakeover(read, workId),
            };
          }),
        };
      });
    },

    /** Dependencies the source has never named, in issue and dependency order.
     * The caller resolves only those in the same source partition. */
    unreadPickupBlockers(query: PickupQuery): readonly string[] {
      return readQuery(() => {
        const rows = read.all<{ item: string; peer: string }>(
          sql`SELECT DISTINCT i.item,e.peer FROM (${markedIssues(query)}) AS i
            CROSS JOIN item_edge AS e ON e.p=i.p AND e.item=i.item
              AND e.relation='blocked-by' AND e.peer_p=i.p
            WHERE NOT EXISTS (SELECT 1 FROM source_item AS b WHERE b.p=e.peer_p AND b.item=e.peer)
            ORDER BY i.item,e.peer`,
        );
        const unread = new Set<string>();
        let lastItem: string | undefined;
        let covered = false;
        for (const { item, peer } of rows) {
          if (item !== lastItem) {
            lastItem = item;
            covered = coveredByTakeover(
              read,
              identifier(query.workIdOf(storedIdentifier(item))),
            );
          }
          if (!covered) unread.add(peer);
        }
        return [...unread];
      });
    },

    /** The open issues with the label or with the returned try of a dispatch,
     * and everything that decides whether one may start, all read at one
     * moment. One behind a pull request that was taken over is not up for
     * pickup. */
    pickupWork(query: PickupQuery): PickupWork {
      const marked = markedIssues(query);
      const { host } = query;
      return readQuery(() => {
        const nowMs = safeInteger(now(), "Hub clock");
        return {
          nowMs,
          quarantine: quarantineState(read, nowMs),
          hostReady:
            host !== undefined &&
            hostGrantMatches(read, "work", { ...host, nowMs }),
          issues: read
            .all<{ item: string }>(
              sql`SELECT item FROM (${marked}) ORDER BY item`,
            )
            .map(({ item }) => issueOf(query, storedIdentifier(item), nowMs))
            .filter(
              ({ workId, dispatched, item }) =>
                (dispatched ||
                  (query.label !== undefined &&
                    item.labels.includes(query.label))) &&
                !coveredByTakeover(read, workId),
            ),
        };
      });
    },
  };
}

const isUnderWay = (db: Queries, workId: string, nowMs: number): boolean =>
  openAttempt(db, workId).attempt !== undefined ||
  openOffer(db, workId, nowMs).offer !== undefined;

export function pickupOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  return {
    ...pickupReadOperations(read, now),
    keepPlaceWaits: placeWaitKeeper(mutate, read, now, isUnderWay),

    keepDispatchBaseRefusal(
      { workId, target }: Pick<KeptPickup, "workId" | "target">,
      source: { partition: string; target: string },
      watermark: number,
      reason: string,
    ) {
      return mutate("work", [source.partition], (tx) => {
        if (latestWatermark(tx, source) !== watermark) return unchanged;
        const { evaluation, record } = evaluationOf(tx, workId);
        return keep(tx, {
          workId,
          target,
          watermark,
          evaluation,
          record: { ...record, dispatchBaseRefusal: reason },
        })
          ? changed
          : unchanged;
      });
    },

    /** Keep what one evaluation says of the issues it did not offer now. An
     * issue it does not name is not up for pickup, so it keeps no record. */
    keepPickups(
      kept: readonly KeptPickup[],
      offered: readonly string[],
      places: PlaceLook = placeNotes(),
    ) {
      for (const { workId, target, watermark } of kept) {
        identifier(workId);
        identifier(target);
        safeInteger(watermark, "work evidence revision", 1);
      }
      const named = JSON.stringify([
        ...kept.map(({ workId }) => workId),
        ...offered,
      ]);
      const dropped = sql`p='work' AND json_remove(eligibility,'$.dispatchBaseRefusal')<>'{}'
        AND work_id NOT IN (SELECT value FROM json_each(${named}))`;
      return mutate("work", [], (tx) => {
        const moved = kept.map((pickup) => keep(tx, pickup)).includes(true);
        const gone = first(
          tx,
          sql`SELECT 1 FROM work_order WHERE ${dropped} LIMIT 1`,
        );
        if (gone)
          tx.run(sql`UPDATE work_order SET eligibility=CASE WHEN json_type(eligibility,'$.dispatchBaseRefusal') IS NULL
            THEN '{}' ELSE '' || json_object('dispatchBaseRefusal',json_extract(eligibility,'$.dispatchBaseRefusal')) END
            WHERE ${dropped}`);
        const nowMs = safeInteger(now(), "Hub clock");
        const hasPlaces = settlePlaceWaits(
          tx,
          "pickups",
          places,
          nowMs,
          isUnderWay,
        );
        return moved || gone || hasPlaces ? changed : unchanged;
      });
    },
  };
}
