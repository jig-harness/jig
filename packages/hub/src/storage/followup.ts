import {
  issueSourceKind,
  JIRA_PUBLICATION,
  sourceKindOf,
} from "@jig/protocol/source-kind";
import type { GitHubParking } from "../../../../plugin/shared/tracker/github/parking.ts";
// Scope: the one follow-up that a merge of a pull request of this Hub is owed:
// whether it is due, whether an offered or a running one still stands, and what
// its attempt may change. All of it is decided again from the stored facts.
import type {
  PullFollowupRecords,
  PullReadinessFacts,
} from "../core/pull-readiness.ts";
import type { EffectTarget } from "@jig/protocol/contract";
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import { FOLLOWUP_WAIT, followupWaitUntil } from "./followup-waits.ts";
import { holdsWork, LAPSED } from "./lapse.ts";
import { pastDamage, tried } from "./past-damage.ts";
import {
  madeEffect,
  managedPulls,
  type OpenedPull,
  openingsIn,
  repoScopes,
} from "./publication.ts";
import { readinessFacts, storedReadinessBody } from "./pull-readiness.ts";
import {
  settlementIn,
  settlementOf,
  storedSettlementBody,
} from "./pull-settlement.ts";
import {
  CONFIGURED_MERGE_ACTOR,
  TAKEOVER_FAMILY as TAKEOVER,
  takeoverOf,
} from "./pull-takeover.ts";
import { ASKED } from "./question-record.ts";
import { canonicalJson, offerPayloadOf, parseStoredJson } from "./records.ts";
import {
  pullRepositoryId,
  type RepoHoldLabels,
  repoHoldLabels,
  sourceIneligibleUntil,
} from "./repo-hold-labels.ts";
import { completeMergeRead } from "./merge-evidence.ts";
import { hasRetrySlot } from "./retry-slot.ts";
import { sourceItemOperations } from "./source-items.ts";
import { failedReadOf, readUpToDate } from "./source-reads.ts";
import { eventBody } from "./source-events.ts";
import { readsClosed } from "./source-facts.ts";
import { observationEntity } from "./source.ts";
import type { SourceItemRef } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import type { WorkRepository } from "./work-repositories.ts";
import { RELEASED_BEFORE_START, UNFUNDED } from "./unstarted.ts";

/** Follow-ups of one merge that the Hub offers by itself. A person may ask for
 * another one. */
const FOLLOWUP_TRIES = 3;
/** How a follow-up ends that the tracker's rate limit kept from starting. It
 * costs no try, because the limit passes by itself. */
const THROTTLED = "released:tracker-rate-limited";
/** How a follow-up ends when the host's pre-launch read found the issue held. */
const INELIGIBLE = "released:source-ineligible";
/** How a follow-up ends whose host's process stopped under it. */
const INTERRUPTED = "released:host-shutdown";
/** How many ends in a row that never started an agent, and cost no try, before a
 * person looks. Each limit they waited for ended by itself, and the next one
 * came. */
const MAX_FREE_ENDS = 12;
/** How many such refusals in a row reach a person while the Hub's own reads show
 * neither a hold nor a close. */
const MAX_SOURCE_REFUSALS = 3;
/** What a follow-up settles: a comment on the issue and its end, and an issue
 * for everything the change left for later. */
export const FOLLOWUP_ARMS = ["tracker", "deferrals"] as const;

/** The merge that a follow-up is bound to. */
export interface Followup {
  readonly mergeSha: string;
  readonly prNumber: number;
  /** The work whose attempt opened the pull request, or that it was taken over
   * for. */
  readonly issue: string;
}

export type FollowupState =
  | { readonly kind: "due"; readonly followup: Followup; readonly repo: string }
  /** A request limit kept it from starting, and says until when. */
  | { readonly kind: "waiting"; readonly untilMs: number }
  /** The Hub tried often enough. `refused` says that machines keep finding the
   * issue held or closed, which the Hub's own reads do not show. */
  | { readonly kind: "person"; readonly refused?: true }
  | { readonly kind: "working" | "unsettled" | "held" | "done" };

const isHeldAtSource = (
  tx: Queries,
  { partition, item }: SourceItemRef,
  holdLabels: RepoHoldLabels,
) => {
  if (holdLabels === null) return true;
  const labels = tx
    .all<{ value_text: string }>(
      sql`SELECT value_text FROM item_facet WHERE p=${partition} AND item=${item}
        AND facet='issue-label'`,
    )
    .map(({ value_text }) => value_text);
  return matchedHoldLabel(labels, holdLabels) !== undefined;
};

/** The holds and stops on the issue that a follow-up settles, also the hold
 * that a label asks for. They keep it from acting as much as its own do. */
export function issueControls(
  tx: Queries,
  { issue }: Followup,
  nowMs?: number,
  holdLabels: RepoHoldLabels = DEFAULT_HOLD_LABELS,
): readonly ("hold" | "stop")[] {
  const ref = sourceItemOf(issue);
  const target = ref ? canonicalJson([ref.partition, ref.item]) : issue;
  return [
    ...blockingControls(tx, issue, target, nowMs),
    ...(ref && isHeldAtSource(tx, ref, holdLabels) ? ["hold" as const] : []),
  ];
}

/** Merges adopted after repair was no longer possible also obey the pull's own
 * hold labels. Earlier work can use a label on a merge to retire its driver. */
export function followupControls(
  tx: Queries,
  workId: string,
  followup: Followup,
  nowMs?: number,
): readonly ("hold" | "stop")[] {
  const holdLabels = repoHoldLabels(tx, pullRepositoryId(workId));
  const controls = issueControls(tx, followup, nowMs, holdLabels);
  const ref = sourceItemOf(workId);
  if (!ref || takeoverOf(tx, ref)?.actor !== CONFIGURED_MERGE_ACTOR)
    return controls;
  const item = sourceItemOperations(tx).sourceItem(ref.partition, ref.item);
  // The managed base says what holds work, whichever base the pull had.
  return !item ||
    holdLabels === null ||
    matchedHoldLabel(item.labels, holdLabels)
    ? [...controls, "hold"]
    : controls;
}

/** Whether the newest read of an adopted merge covers the merge and all its
 * labels. A fresh read that missed some may have missed a hold. */
export function adoptedMergeWhole(tx: Queries, ref: SourceItemRef): boolean {
  const item = sourceItemOperations(tx).sourceItem(ref.partition, ref.item);
  return !!item && completeMergeRead(tx, item, 0, true) !== undefined;
}

/** A whole read covers the merge of a newly adopted pull, with no marker from
 * another dispatcher. Older work keeps its existing evidence rules. */
function adoptedMergeStands(
  tx: Queries,
  workId: string,
  mergeSha: string,
): boolean {
  const ref = sourceItemOf(workId);
  return (
    !ref ||
    takeoverOf(tx, ref)?.actor !== CONFIGURED_MERGE_ACTOR ||
    (adoptedMergeWhole(tx, ref) && !followedUpElsewhere(tx, ref, mergeSha))
  );
}

/** The merge that an attempt was claimed for, or undefined when it does other
 * work. */
export function followupOfAttempt(
  tx: Queries,
  workId: string,
  attempt: number,
): Followup | undefined {
  const found = first<{ followup: string | null }>(
    tx,
    sql`SELECT json_extract(o.payload,'$.followup') AS followup FROM attempt_recovery AS r
      JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
      WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  )?.followup;
  return found ? (parseStoredJson(found) as Followup) : undefined;
}

/** Whether this pull's work is still running or already finished, how many
 * follow-up tries counted, and whether the newest one that did any work asked a
 * person: that gave its try back, also one that a person had granted. */
function attemptsOn(tx: Queries, workId: string) {
  const rows = tx.all<{
    terminal: string | null;
    isFollowup: bigint;
    launched: bigint;
    waited: bigint;
    granted_ms: bigint;
  }>(
    sql`SELECT a.terminal,a.granted_ms,json_extract(o.payload,'$.followup') IS NOT NULL AS isFollowup,
      EXISTS (SELECT 1 FROM effect AS e WHERE e.p=a.p AND e.work_id=a.work_id
        AND e.attempt_no=a.attempt_no AND e.effect_kind='launch')
        AND NOT ${RELEASED_BEFORE_START} AS launched,
      EXISTS (SELECT 1 FROM event_record AS v WHERE v.p='work' AND v.family=${FOLLOWUP_WAIT}
        AND v.entity=a.work_id AND v.revision=a.attempt_no) AS waited
      FROM attempt AS a
      JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
      JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
      WHERE a.p='work' AND a.work_id=${workId} ORDER BY a.attempt_no`,
  );
  const ends = rows.filter(({ isFollowup }) => isFollowup === 1n);
  const prior = rows.some(({ terminal }) => terminal === null)
    ? ("working" as const)
    : ends.some(({ terminal }) => terminal === "completed")
      ? ("done" as const)
      : undefined;
  const isFree = ({ terminal, launched, waited }: (typeof ends)[number]) =>
    launched !== 1n &&
    (waited === 1n ||
      [THROTTLED, INELIGIBLE, UNFUNDED].includes(terminal ?? ""));
  const worked = ends.filter((end) => !isFree(end));
  // Something outside cut these off: their host stopped, or their evidence
  // could not be read at the end. One costs no try, two in a row cost one, so
  // the last try is offered once more and never without end.
  const isCutOff = ({ terminal, launched }: (typeof ends)[number]) =>
    terminal === INTERRUPTED ||
    terminal === LAPSED ||
    (launched === 1n && terminal === THROTTLED);
  const tries = worked.filter((end, at) => {
    const before = worked[at - 1];
    return (
      end.terminal !== ASKED &&
      !(isCutOff(end) && !(before && isCutOff(before)))
    );
  }).length;
  const unstarted = ends.slice(
    ends.findLastIndex(({ launched }) => launched === 1n) + 1,
  );
  const refusedAtMs = unstarted
    .filter(({ terminal }) => terminal === INELIGIBLE)
    .at(-MAX_SOURCE_REFUSALS)?.granted_ms;
  return {
    prior,
    tries,
    freeEnds: unstarted.filter(isFree).length,
    asked: worked.at(-1)?.terminal === ASKED,
    /** When the first of the latest refusals at the source was tried, once
     * there are enough of them. */
    refusedSinceMs:
      refusedAtMs === undefined
        ? undefined
        : storedInteger(refusedAtMs, "attempt.granted_ms"),
  };
}

/** Whether a read of the Hub after `sinceMs` showed the issue held by a label,
 * or showed it closed when it was open before. A merge closes most issues, so
 * one that was closed all along explains no refusal. */
function issueSeenStoppedSince(
  tx: Queries,
  { issue }: Followup,
  sinceMs: number,
  holdLabels: RepoHoldLabels,
): boolean {
  const ref = sourceItemOf(issue);
  if (!ref) return false;
  const reads = sql`FROM observation WHERE p=${ref.partition} AND source='tracker'
    AND event_id=${observationEntity("trusted", ref.item)}`;
  const closed = readsClosed(sql`details`);
  const since = tx.all<{ closed: bigint; labels: string | null }>(
    sql`SELECT DISTINCT CASE WHEN ${closed} THEN 1 ELSE 0 END AS closed,
      json_extract(details,'$.observation.issueLabels') AS labels
      ${reads} AND observed_ms>${sinceMs}`,
  );
  const before = first<{ closed: bigint }>(
    tx,
    sql`SELECT CASE WHEN ${closed} THEN 1 ELSE 0 END AS closed
      ${reads} AND observed_ms<=${sinceMs} ORDER BY revision DESC LIMIT 1`,
  );
  const isHeld = ({ labels }: { labels: string | null }) => {
    const names = labels === null ? [] : parseStoredJson(labels);
    return (
      Array.isArray(names) &&
      holdLabels !== null &&
      matchedHoldLabel(names.map(String), holdLabels) !== undefined
    );
  };
  const wasOpen = [...(before ? [before] : []), ...since].some(
    (read) => read.closed === 0n,
  );
  return (
    since.some(isHeld) || (wasOpen && since.some((read) => read.closed === 1n))
  );
}

/** A report already reconciled by this Hub is evidence of one of this
 * follow-up's own writes. The remaining arms can still be retried. */
function publisherReportedElsewhere(
  tx: Queries,
  ref: SourceItemRef,
  reports: readonly string[],
): boolean {
  if (!reports.length) return false;
  return !!first(
    tx,
    sql`SELECT 1 FROM json_each(${JSON.stringify(reports)}) AS report
      WHERE NOT EXISTS (SELECT 1 FROM effect WHERE p='work' AND work_id=${workIdOf(ref) ?? ""}
        AND effect_kind='tracker.write' AND json_extract(target_body,'$.action')='comment'
        AND json_extract(target_body,'$.bodyDigest')=report.value AND ${madeEffect})
      LIMIT 1`,
  );
}

function publisherFollowupState(
  tx: Queries,
  ref: SourceItemRef,
  { publisherReports, publisherReportUnproven }: PullFollowupRecords,
): "done" | "person" | undefined {
  if (publisherReportedElsewhere(tx, ref, publisherReports ?? []))
    return "done";
  return publisherReportUnproven && "person";
}

/** Whether the earlier line took the follow-up of a pull request that was handed
 * over. It writes that on the merged pull request, so only a read of the merge
 * tells. Without a whole one a person looks. */
function followedUpElsewhere(
  tx: Queries,
  ref: SourceItemRef,
  mergeSha: string,
): "done" | "person" | undefined {
  if (!takeoverOf(tx, ref)) return undefined;
  const item = sourceItemOperations(tx).sourceItem(ref.partition, ref.item);
  const facts = item && readinessFacts(tx, item, 0, true);
  return withOwnReports(tx, ref, facts, mergeSha);
}

function earlierFollowup(
  facts: PullReadinessFacts | undefined,
  mergeSha: string,
) {
  if (facts?.mergeSha !== mergeSha || !facts.earlierLine) return "person";
  const { followedUp, followupUnproven } = facts.earlierLine;
  if (followedUp) return "done";
  return followupUnproven && "person";
}

/** An adopted merge also counts the publisher reports this Hub did not make. */
function withOwnReports(
  tx: Queries,
  ref: SourceItemRef,
  facts: PullReadinessFacts | undefined,
  mergeSha: string,
) {
  const earlier = earlierFollowup(facts, mergeSha);
  if (
    earlier === "done" ||
    facts?.mergeSha !== mergeSha ||
    !facts.earlierLine ||
    takeoverOf(tx, ref)?.actor !== CONFIGURED_MERGE_ACTOR
  )
    return earlier;
  return publisherFollowupState(tx, ref, facts.earlierLine) ?? earlier;
}

function linkedIssueReadable(tx: Queries, issueRef: SourceItemRef | undefined) {
  if (!issueRef) return false;
  const { partition, item } = issueRef;
  return (
    readUpToDate(tx, { partition, target: item }) &&
    sourceItemOperations(tx).sourceItem(partition, item)?.families.issueLabels
      ?.coverage === "complete"
  );
}

/** Whether the issue behind an adopted merge lacks a whole current read, so a
 * hold label on it could be missing. */
const adoptedIssueUnread = (
  tx: Queries,
  ref: SourceItemRef,
  workId: string,
  { issue }: Followup,
): boolean =>
  takeoverOf(tx, ref)?.actor === CONFIGURED_MERGE_ACTOR &&
  issue !== workId.replace(/^pull:/, "issue:") &&
  !linkedIssueReadable(tx, sourceItemOf(issue));

/** Whether a failed read holds the follow-up of an adopted merge, and its wait
 * is over. The regular reads pass over a merged pull request and a closed issue whose
 * last read failed, so the offer has to. */
export function failedReadDue(
  tx: Queries,
  workId: string,
  nowMs: number,
): boolean {
  const ref = sourceItemOf(workId);
  const takeover = ref && takeoverOf(tx, ref);
  if (takeover?.actor !== CONFIGURED_MERGE_ACTOR) return false;
  const failed = [ref, sourceItemOf(takeover.issue)].flatMap((item) => {
    const { failedRead } = item ? failedReadOf(tx, item) : {};
    return failedRead ? [failedRead] : [];
  });
  return (
    failed.length > 0 &&
    failed.every(({ holdUntilAtMs }) => (holdUntilAtMs ?? 0) <= nowMs)
  );
}

/** A hold or recent refusal of the issue also keeps the follow-up waiting. */
function followupHeld(
  tx: Queries,
  ref: SourceItemRef,
  workId: string,
  followup: Followup,
  nowMs: number,
) {
  const target = canonicalJson([ref.partition, ref.item]);
  const issueRef = sourceItemOf(followup.issue);
  const adopted = takeoverOf(tx, ref)?.actor === CONFIGURED_MERGE_ACTOR;
  if (adopted && !adoptedMergeWhole(tx, ref)) return true;
  if (adoptedIssueUnread(tx, ref, workId, followup)) return true;
  return (
    blockingControls(tx, workId, target, nowMs).length > 0 ||
    followupControls(tx, workId, followup, nowMs).length > 0 ||
    (issueRef !== undefined &&
      sourceIneligibleUntil(tx, workId, issueRef, nowMs) !== undefined)
  );
}

/** Whether a follow-up that a host is about to launch may go on, by what the
 * Hub has read of the merge and of the issue behind it. */
export const followupMayLaunch = (
  tx: Queries,
  ref: SourceItemRef,
  workId: string,
  followup: Followup,
  nowMs: number,
): boolean =>
  !followupHeld(tx, ref, workId, followup, nowMs) &&
  adoptedMergeStands(tx, workId, followup.mergeSha);

/** Whether an attempt may still act on its follow-up. One that does other work
 * always passes. */
export function followupRuns(
  tx: Queries,
  workId: string,
  attempt: number,
  nowMs: number,
  launching: boolean,
): boolean {
  const followup = followupOfAttempt(tx, workId, attempt);
  if (!followup) return true;
  if (followupControls(tx, workId, followup, nowMs).length) return false;
  if (!launching) return true;
  const ref = sourceItemOf(workId);
  return (
    adoptedMergeStands(tx, workId, followup.mergeSha) &&
    !(ref && adoptedIssueUnread(tx, ref, workId, followup))
  );
}

/** Whether the Hub hands the follow-up to a person: after enough tries, after
 * too many ends in a row that started nothing, or after enough refusals that its own reads do not explain. */
function followupHandover(
  tx: Queries,
  workId: string,
  followup: Followup,
  { tries, freeEnds, asked, refusedSinceMs }: ReturnType<typeof attemptsOn>,
): Extract<FollowupState, { kind: "person" }> | undefined {
  const isSpent =
    (tries >= FOLLOWUP_TRIES && !asked) || freeEnds >= MAX_FREE_ENDS;
  if (!isSpent && refusedSinceMs === undefined) return undefined;
  if (hasRetrySlot(tx, workId)) return undefined;
  if (isSpent) return { kind: "person" };
  const holdLabels = repoHoldLabels(tx, pullRepositoryId(workId));
  return refusedSinceMs === undefined ||
    issueSeenStoppedSince(tx, followup, refusedSinceMs, holdLabels)
    ? undefined
    : { kind: "person", refused: true };
}

/** Where the follow-up of a pull request stands. Undefined until a read found
 * it merged, and for one that the Hub does not look after. The offer sweep
 * needs only due work and can share its read of opening effects. */
export function followupState(
  tx: Queries,
  workId: string,
  nowMs: number,
  options?: {
    readonly openings: () => readonly OpenedPull[];
    readonly dueOnly?: boolean;
  },
): FollowupState | undefined {
  const ref = workId.startsWith("pull:") ? sourceItemOf(workId) : undefined;
  const settled = ref && settlementOf(tx, ref);
  if (settled?.outcome !== "merged" || !ref) return undefined;
  const attempts = attemptsOn(tx, workId);
  const { prior } = attempts;
  if (options?.dueOnly && prior) return undefined;
  const [opened] = managedPulls(tx, ref, options?.openings());
  if (!opened) return undefined;
  if (prior) return { kind: prior };
  const followup: Followup = {
    mergeSha: settled.mergeSha,
    prNumber: Number(workId.split(":").at(-1)),
    issue: opened.workId,
  };
  const elsewhere = followedUpElsewhere(tx, ref, settled.mergeSha);
  if (elsewhere) return { kind: elsewhere };
  const unsettled = first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND ${holdsWork} LIMIT 1`,
  );
  if (unsettled) return { kind: "unsettled" };
  if (followupHeld(tx, ref, workId, followup, nowMs)) return { kind: "held" };
  const handover = followupHandover(tx, workId, followup, attempts);
  if (handover) return handover;
  const untilMs = followupWaitUntil(tx, workId, nowMs);
  if (untilMs !== undefined) return { kind: "waiting", untilMs };
  return { kind: "due", followup, repo: opened.repoId.toLowerCase() };
}

interface MergeProof extends SourceItemRef {
  readonly settlement: string | null;
  readonly readiness: string | null;
  readonly attempted: bigint;
  readonly taken: bigint;
}

/** Matches a merged pull request whose follow-up is over: one of its attempts
 * was a follow-up and completed, and none is open. `followupState` says "done"
 * for each of these. Nearly every pull request of a hub's history is one, so
 * the statement that finds the managed pulls leaves them out. One that no
 * proven opening effect leads to, such as one that was handed over, stays in. */
const followedUp = (isPast: boolean) => sql`(typeof(i.number)='text'
  AND json_extract(i.settlement,'$.version')=1
  AND EXISTS (SELECT 1 FROM effect AS e CROSS JOIN attempt AS a
      ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
    WHERE e.rowid=i.opener AND json_extract(e.target_body,'$.repo')<>'')
  AND NOT EXISTS (SELECT 1 FROM attempt AS a
    WHERE a.p='work' AND a.work_id=i.work_id AND a.terminal IS NULL)
  AND EXISTS (SELECT 1 FROM attempt AS a
      CROSS JOIN attempt_recovery AS r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
      CROSS JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
    WHERE a.p='work' AND a.work_id=i.work_id
      AND a.terminal='completed'
      AND json_extract(${isPast ? offerPayloadOf(sql`i.work_id`, true) : sql`o.payload`},'$.followup') IS NOT NULL))`;

/** The managed pulls of every listed repository in one statement, without those
 * whose follow-up is over. Finding the openings reads every effect, so it is
 * done once for all of them. */
export function managedProofs(
  tx: Queries,
  repositoryIds: readonly WorkRepository[],
) {
  const partitions = repositoryIds.flatMap((binding) =>
    typeof binding === "string" ? [] : [binding.partition],
  );
  const ids = repositoryIds.flatMap((binding) =>
    typeof binding === "string" ? [binding] : [],
  );
  const scopeFilter =
    partitions.length && ids.length
      ? sql`(p IN (SELECT value FROM json_each(${JSON.stringify(partitions)}))
          OR repo IN (SELECT value FROM json_each(${JSON.stringify(ids)})))`
      : partitions.length
        ? sql`p IN (SELECT value FROM json_each(${JSON.stringify(partitions)}))`
        : sql`repo IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  const scopes = sql`SELECT * FROM (${repoScopes}) WHERE ${scopeFilter}`;
  const isPast = pastDamage(tx) !== undefined;
  return tx.all<MergeProof>(sql`
    WITH scopes AS MATERIALIZED (${scopes}),
    managed AS MATERIALIZED (
      SELECT p,forge,repo,number,MAX(opener) AS opener FROM (
        SELECT p,forge,repo,number,effect AS opener FROM (${openingsIn(sql`SELECT * FROM scopes`, isPast)})
        UNION ALL
        SELECT s.p,s.forge,s.repo,CAST(json_extract(t.entity,'$[1]') AS TEXT),NULL
          FROM scopes AS s CROSS JOIN event_record AS t ON t.p=s.p AND t.family=${TAKEOVER}
      ) GROUP BY p,forge,repo,number
    ),
    found AS MATERIALIZED (
      SELECT m.*,i.item,i.pr_number,i.source_state,
        'pull:' || m.forge || ':' || m.repo || ':' || i.pr_number AS work_id,
        ${storedSettlementBody} AS settlement
      FROM managed AS m
      CROSS JOIN source_item AS i ON i.p=m.p AND i.repo=m.repo
        AND i.pr_number=CAST(m.number AS INTEGER)
        AND CAST(i.pr_number AS TEXT)=CAST(m.number AS TEXT)
    )
    SELECT i.p AS partition,i.item,i.settlement,${storedReadinessBody} AS readiness,
      CAST(i.pr_number AS TEXT) IN (SELECT CAST(json_extract(entity,'$[1]') AS TEXT)
        FROM event_record WHERE p=i.p AND family=${TAKEOVER}) AS taken,
      EXISTS (SELECT 1 FROM attempt a WHERE a.p='work' AND a.work_id=i.work_id) AS attempted
    FROM found AS i
    WHERE CASE WHEN json_extract(i.settlement,'$.outcome')='merged'
      THEN NOT ${followedUp(isPast)} ELSE i.source_state IS NOT 'closed' END
    ORDER BY i.p,i.forge,i.repo,i.number
  `);
}

/** Read the proofs for managed pulls directly from their openings. The hub
 * keeps a pull until it closes without a merge or completes its follow-up. */
export function managedPullRoster(
  tx: Queries,
  repositoryIds: readonly WorkRepository[],
  nowMs: number,
) {
  const members: string[] = [];
  const inbox: string[] = [];
  let needsFreshSource = false;
  for (const proof of managedProofs(tx, repositoryIds)) {
    const id = workIdOf(proof);
    if (!id) continue;
    // One whose records are damaged isn't known to be done.
    const state = tried(
      tx,
      () => rosterFollowup(tx, id, proof, nowMs),
      () => undefined,
    );
    if (state !== "done") {
      members.push(id);
      needsFreshSource ||= proof.attempted !== 0n && state !== undefined;
    }
    if (state === "person") inbox.push(id);
  }
  return { members, inbox, needsFreshSource };
}

function rosterFollowup(
  tx: Queries,
  id: string,
  proof: MergeProof,
  nowMs: number,
) {
  // Any attempt can change precedence or exhaust the retry budget. Ask the
  // same decision that would offer the follow-up in that case.
  if (proof.attempted) return followupState(tx, id, nowMs)?.kind;
  const settled = settlementIn(
    proof.settlement ? eventBody(proof.settlement) : undefined,
  );
  if (!proof.taken || settled?.outcome !== "merged") return undefined;
  const facts =
    proof.readiness &&
    (eventBody(proof.readiness).facts as PullReadinessFacts | undefined);
  return withOwnReports(tx, proof, facts || undefined, settled.mergeSha);
}

/** Whether an offered follow-up can still be claimed. */
export function followupStands(
  tx: Queries,
  workId: string,
  { mergeSha }: Followup,
  nowMs: number,
): boolean {
  const state = followupState(tx, workId, nowMs);
  return state?.kind === "due" && state.followup.mergeSha === mergeSha;
}

/** An issue as a tracker write names it: the forge and the issue's number. */
function issueTargetOf({ issue }: Followup) {
  const [, sourceInstanceId, , itemId] = issue.split(":");
  return { sourceInstanceId, itemId };
}

/** The one thing a tracker write does. An issue is filed once for its title. */
function writeName(target: EffectTarget): string | undefined {
  if (!("sourceInstanceId" in target)) return undefined;
  return target.action === "create-followup"
    ? target.titleDigest
    : target.action;
}

export const isTrackerWrite = (target: EffectTarget): boolean =>
  writeName(target) !== undefined;

/** Matches the effects that do the same thing to the tracker. */
export const sameTrackerWrite = (target: EffectTarget) =>
  sql`coalesce(json_extract(target_body,'$.titleDigest'),json_extract(target_body,'$.action'))=${writeName(target) ?? null}`;

/** A pull request has one recorded merge. An applied write stays spent
 * across its attempts, including a close that a person has since undone. */
export function appliedFollowupWrite(
  tx: Queries,
  workId: string,
  attempt: number,
  target: EffectTarget,
): boolean {
  if (!workId.startsWith("pull:") || !isTrackerWrite(target)) return false;
  return !!first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no<${attempt}
      AND effect_kind='tracker.write' AND ${madeEffect}
      AND json_extract(target_body,'$.action')=${(target as TrackerTarget).action} LIMIT 1`,
  );
}

type TrackerTarget = Extract<EffectTarget, { sourceInstanceId: string }>;

/** Whether this attempt opened its pull request, as its proof or its owner says. */
const openedPull = (tx: Queries, workId: string, attempt: number): boolean =>
  !!first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND effect_kind='forge.write' AND json_extract(target_body,'$.action')='pr-open'
      AND ${madeEffect} LIMIT 1`,
  );

/** What a pickup may write on its own Jira issue. An attempt makes a write of
 * one name once, and a Jira one moves the status and comments twice. So the
 * claim uses `assign`, `state-transition` and `comment`, and the publication,
 * after the pull request was opened, the names of `JIRA_PUBLICATION`. */
function withinJiraPickup(
  tx: Queries,
  workId: string,
  attempt: number,
  target: TrackerTarget,
): boolean {
  const [, site, project, item, ...rest] = workId.split(":");
  if (
    !project ||
    !item ||
    rest.length ||
    target.sourceInstanceId !== site ||
    target.itemId !== item
  )
    return false;
  switch (target.action) {
    case "assign":
      return !!target.assignee?.trim() && !openedPull(tx, workId, attempt);
    case "state-transition":
      return (
        !!target.targetState.trim() &&
        !target.removeLabels?.length &&
        !openedPull(tx, workId, attempt)
      );
    case "comment":
      return !openedPull(tx, workId, attempt);
    case JIRA_PUBLICATION.status:
      return (
        !!target.targetState.trim() &&
        !target.removeLabels.length &&
        openedPull(tx, workId, attempt)
      );
    case JIRA_PUBLICATION.link:
      return openedPull(tx, workId, attempt);
    case "label-set":
    case "create-followup":
      return false;
  }
}

function withinPickupClaim(
  tx: Queries,
  workId: string,
  attempt: number,
  target: TrackerTarget,
): boolean {
  const kind = issueSourceKind(workId);
  if (kind === "jira") return withinJiraPickup(tx, workId, attempt, target);
  if (kind !== "linear") return false;
  const [, sourceInstanceId, , itemId] = workId.split(":");
  if (target.sourceInstanceId !== sourceInstanceId || target.itemId !== itemId)
    return false;
  if (target.action === "assign")
    return target.assignee !== null && target.assignee.length > 0;
  return (
    target.action === "state-transition" &&
    target.targetState.length > 0 &&
    !target.removeLabels?.length
  );
}

/** Hub-read managed-branch label policies for GitHub follow-up transitions. */
export interface GitHubFollowupPolicy {
  readonly parking?: GitHubParking;
  readonly closeLabels?: readonly string[];
}

function sameLabelSet(
  requested: readonly string[],
  authorized: readonly string[],
): boolean {
  return (
    requested.length === authorized.length &&
    new Set(requested).size === requested.length &&
    requested.every((label) => authorized.includes(label))
  );
}

/** A generic GitHub state transition is a close, and any removed labels must
 * match the Hub's own managed-branch policy. Parking has its own effect. */
export function mayMoveTo(
  source: string,
  state: string,
  removeLabels: readonly string[] = [],
  authorizedRemoveLabels?: readonly string[],
): boolean {
  const kind = sourceKindOf(source);
  if (kind !== "github")
    return kind === "linear" && state.length > 0 && removeLabels.length === 0;
  if (state !== "closed") return false;
  if (removeLabels.length === 0) return true;
  return (
    authorizedRemoveLabels !== undefined &&
    sameLabelSet(removeLabels, authorizedRemoveLabels)
  );
}

/** The Hub's own managed-branch read must authorize each GitHub label in the move. */
export function mayPark(
  source: string,
  { targetState, removeLabels }: GitHubParking,
  authorized: GitHubParking | undefined,
): boolean {
  const kind = sourceKindOf(source);
  if (kind !== "github")
    return (
      kind === "linear" && targetState.length > 0 && removeLabels.length === 0
    );
  return (
    authorized !== undefined &&
    targetState === authorized.targetState &&
    sameLabelSet(removeLabels, authorized.removeLabels)
  );
}

/** The trackers that a host may write to. */
const WRITABLE: ReadonlySet<string> = new Set(["github", "linear"]);

/** A follow-up launches nothing but a follow-up, pushes nothing, and writes to
 * the tracker only what is listed here, on the issue whose change was merged.
 * A pickup attempt for an external tracker (such as Linear) may also perform
 * an idempotent claim write (state move or assignee) on its own issue, and one
 * for Jira what `withinJiraPickup` lists. */
export function withinFollowup(
  tx: Queries,
  workId: string,
  attempt: number,
  target: EffectTarget,
  authorized?: GitHubFollowupPolicy,
): boolean {
  const followup = followupOfAttempt(tx, workId, attempt);
  if ("workflow" in target)
    return (target.workflow === "followup.execute") === !!followup;
  if (!("sourceInstanceId" in target)) return !followup;
  if (!followup) return withinPickupClaim(tx, workId, attempt, target);
  return mayWrite(issueTargetOf(followup), target, authorized);
}

/** Whether the follow-up of a merge may make this write on its issue. */
export function mayWrite(
  issue: ReturnType<typeof issueTargetOf>,
  target: TrackerTarget,
  authorized?: GitHubFollowupPolicy,
): boolean {
  if (
    target.sourceInstanceId !== issue.sourceInstanceId ||
    target.itemId !== issue.itemId ||
    !WRITABLE.has(sourceKindOf(target.sourceInstanceId))
  )
    return false;
  switch (target.action) {
    case "comment":
    case "operator-comment":
      return true;
    case "park-issue":
      return mayPark(target.sourceInstanceId, target, authorized?.parking);
    case "state-transition":
      return mayMoveTo(
        target.sourceInstanceId,
        target.targetState,
        target.removeLabels,
        authorized?.closeLabels,
      );
    case "create-followup":
      return !target.assignee && !target.labels?.length;
    case "assign":
    case "label-set":
      return false;
  }
}
