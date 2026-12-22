import type { GitHubParking } from "../../../../plugin/shared/tracker/github/parking.ts";
// Scope: the one follow-up that a merge of a pull request of this Hub is owed:
// whether it is due, whether an offered or a running one still stands, and what
// its attempt may change. All of it is decided again from the stored facts.
import type { EffectTarget } from "@jig/protocol/contract";
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import type { PullFollowupRecords } from "../core/pull-readiness.ts";
import { holdsWork } from "./lapse.ts";
import { madeEffect, managedPulls, type OpenedPull } from "./publication.ts";
import { readinessFacts } from "./pull-readiness.ts";
import { settlementOf } from "./pull-settlement.ts";
import { CONFIGURED_MERGE_ACTOR, takeoverOf } from "./pull-takeover.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import {
  pullRepositoryId,
  type RepoHoldLabels,
  repoHoldLabels,
  sourceIneligibleUntil,
} from "./repo-hold-labels.ts";
import { hasRetrySlot } from "./retry.ts";
import { sourceItemOperations } from "./source-items.ts";
import { readUpToDate } from "./source-reads.ts";
import type { SourceItemRef } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

/** Follow-ups of one merge that the Hub offers by itself. A person may ask for
 * another one. */
const FOLLOWUP_TRIES = 3;
/** How a follow-up ends that the tracker's rate limit kept from starting. It
 * costs no try, because the limit passes by itself. */
const THROTTLED = "released:tracker-rate-limited";
/** How a follow-up ends when the host's pre-launch read found the issue held. */
const INELIGIBLE = "released:source-ineligible";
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
  /** `person` says that the Hub tried often enough. */
  | {
      readonly kind: "working" | "unsettled" | "held" | "person" | "done";
    };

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

/** A read still covers the merge of a newly adopted pull, with no marker from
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
    (readUpToDate(tx, { partition: ref.partition, target: ref.item }) &&
      !followedUpElsewhere(tx, ref, mergeSha))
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

/** Whether this pull's work is still running or already finished, and how
 * many follow-up tries counted. */
function attemptsOn(tx: Queries, workId: string) {
  const rows = tx.all<{
    terminal: string | null;
    isFollowup: bigint;
    launched: bigint;
  }>(
    sql`SELECT a.terminal,json_extract(o.payload,'$.followup') IS NOT NULL AS isFollowup,
      EXISTS (SELECT 1 FROM effect AS e WHERE e.p=a.p AND e.work_id=a.work_id
        AND e.attempt_no=a.attempt_no AND e.effect_kind='launch') AS launched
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
  const tries = ends.filter(
    ({ terminal, launched }) =>
      terminal !== THROTTLED && !(terminal === INELIGIBLE && launched !== 1n),
  ).length;
  return { prior, tries };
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
  const taken = takeoverOf(tx, ref);
  if (!taken) return undefined;
  const item = sourceItemOperations(tx).sourceItem(ref.partition, ref.item);
  const facts = item && readinessFacts(tx, item, 0, true);
  if (facts?.mergeSha !== mergeSha || !facts.earlierLine) return "person";
  const { followedUp, followupUnproven } = facts.earlierLine;
  if (followedUp) return "done";
  const reported =
    taken.actor === CONFIGURED_MERGE_ACTOR
      ? publisherFollowupState(tx, ref, facts.earlierLine)
      : undefined;
  return reported ?? (followupUnproven && "person");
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
  if (
    adopted &&
    !readUpToDate(tx, { partition: ref.partition, target: ref.item })
  )
    return true;
  if (
    adopted &&
    followup.issue !== workId.replace(/^pull:/, "issue:") &&
    !linkedIssueReadable(tx, issueRef)
  )
    return true;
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
  return (
    !followup ||
    (!followupControls(tx, workId, followup, nowMs).length &&
      (!launching || adoptedMergeStands(tx, workId, followup.mergeSha)))
  );
}

/** Where the follow-up of a pull request stands. Undefined until a read found
 * it merged, and for one that the Hub does not look after. The offer sweep
 * needs only due work and can share its read of opening effects. */
export function followupState(
  tx: Queries,
  workId: string,
  nowMs: number,
  sweepOpenings?: (workId: string) => readonly OpenedPull[],
): FollowupState | undefined {
  const ref = workId.startsWith("pull:") ? sourceItemOf(workId) : undefined;
  const settled = ref && settlementOf(tx, ref);
  if (settled?.outcome !== "merged" || !ref) return undefined;
  const { prior, tries } = attemptsOn(tx, workId);
  if (sweepOpenings && prior) return undefined;
  const [opened] = managedPulls(tx, ref, sweepOpenings?.(workId));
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
  if (tries >= FOLLOWUP_TRIES && !hasRetrySlot(tx, workId))
    return { kind: "person" };
  return { kind: "due", followup, repo: opened.repoId.toLowerCase() };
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

function withinPickupClaim(workId: string, target: TrackerTarget): boolean {
  if (!workId.startsWith("issue:") || workId.startsWith("issue:github.com:"))
    return false;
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
  if (source !== "github.com")
    return state.length > 0 && removeLabels.length === 0;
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
  if (source !== "github.com")
    return targetState.length > 0 && removeLabels.length === 0;
  return (
    authorized !== undefined &&
    targetState === authorized.targetState &&
    sameLabelSet(removeLabels, authorized.removeLabels)
  );
}

/** A follow-up launches nothing but a follow-up, pushes nothing, and writes to
 * the tracker only what is listed here, on the issue whose change was merged.
 * A pickup attempt for an external tracker (such as Linear) may also perform
 * an idempotent claim write (state move or assignee) on its own issue. */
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
  if (!followup) return withinPickupClaim(workId, target);
  const issue = issueTargetOf(followup);
  if (
    target.sourceInstanceId !== issue.sourceInstanceId ||
    target.itemId !== issue.itemId
  )
    return false;
  switch (target.action) {
    case "comment":
    case "operator-comment":
      return true;
    case "park-issue":
      return mayPark(issue.sourceInstanceId, target, authorized?.parking);
    case "state-transition":
      return mayMoveTo(
        issue.sourceInstanceId,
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
