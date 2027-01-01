import {
  fleetScopeOn,
  hostsOn,
  repositoriesWith,
} from "../../core/viewer/access.ts";
import { HubStorageError } from "../../storage/connection.ts";
// Scope: one row of work as a viewer reads it, the same one in a list, a detail,
// a snapshot and the feed. It shows a fact only when its source stated it, and
// an attempt's host and the items it is linked to only to whoever may see them.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { ViewerCapability } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type {
  LinkedItems,
  RecoveredHubStorage,
  SourceItemView,
  WorkItem,
} from "../../storage/index.ts";
import { standInStep } from "../../storage/launch-payer.ts";
import { trackerPartition } from "../../storage/records.ts";
import {
  attemptDeclineOf,
  attemptText,
  awaitedIssueText,
  awaitsApproval,
  controlText,
  followupWritesOf,
  failedReadText,
  isPublished,
  isSettled,
  minute,
  pausedLaneOf,
  pausedLaneText,
  placeText,
  repairText,
  restText,
  settledText,
  stateOf,
  time,
  uncapital,
} from "./attempt-facts.ts";
import {
  approvalFacts,
  blockersOf,
  type IssueSites,
  isOpenPull,
  linkTo,
  mergeSentences,
  mergeTargetOf,
  personSentences,
  readinessOf,
  sourceEnd,
} from "./merge-facts.ts";
import {
  askedRoundText,
  dueCard,
  heldBackText,
  redBaseSince,
  refusalText,
} from "./held-back-text.ts";
import type { TrackerKeys } from "../../storage/awaited-issue.ts";
import type { WorkRepository } from "../../storage/work-repositories.ts";
import { changeAreasOf } from "./change-area-row.ts";
import { askedRetryText } from "./retry-text.ts";
import { withoutNames } from "./shown-names.ts";
import { linkFacts } from "./work-links.ts";

type Row = ViewerRowUpdate;

/** A repository bound to this Hub, by its stable ID and its name. */
export interface BoundRepository {
  readonly repositoryId: string;
  /** `owner/name` in lower case, as grants name it. */
  readonly repoId: string;
  readonly workPartition?: string;
  readonly trackerWork?: boolean;
  /** What this native repository's mapped trackers know of issue prefixes. */
  readonly trackerKeys?: () => TrackerKeys;
  /** Where people open the issues of the trackers that name no link. */
  readonly issueSites?: IssueSites;
}

const MAX_REASON = 256;
const UNREADABLE =
  "Jig can't read a stored record of this item. Jig's log names it for the administrator.";
const ENDED = {
  merged: "Merged at its source.",
  closed: "Closed at its source.",
} as const;

const UNNAMED = "Its account may not pay for this work now";

/** The work as somebody reads it who does not see every machine: that an account
 * may not pay, and not which accounts there are. */
function withoutPayers(work: WorkItem): WorkItem {
  const { attempt, offeredTo, ...rest } = work;
  const hidden = <T extends { readonly payerRefusal?: string }>(said: T): T =>
    said.payerRefusal ? { ...said, payerRefusal: UNNAMED } : said;
  const { standIn: _standIn, ...ran } = attempt ?? {};
  const { unplaced, ...offered } = offeredTo ?? {};
  return {
    ...rest,
    ...(attempt ? { attempt: hidden(ran as typeof attempt) } : {}),
    ...(offeredTo
      ? {
          offeredTo: {
            ...(offered as typeof offeredTo),
            skipped: offeredTo.skipped.map(hidden),
            // The Hub's own refusals begin so, also where a host cut them off.
            ...(unplaced && !/\bAccount /.test(unplaced) ? { unplaced } : {}),
          },
        }
      : {}),
  };
}

const shownTo = (access: ViewerAccess, repoId: string, work: WorkItem) =>
  fleetScopeOn(access, repoId) === "all" ? work : withoutPayers(work);

/** Why the host of an open offer may not take it yet. A runner's name is the
 * host's, so only whoever may see the host reads it. */
function skippedText(
  { attempt, offeredTo }: WorkItem,
  visibleHostIds: readonly string[],
  hostVisible: boolean,
): string[] {
  if (!offeredTo || !visibleHostIds.includes(offeredTo.hostId)) return [];
  const { skipped, unplaced } = offeredTo;
  // The row has room for each reason once.
  const ended = hostVisible ? attempt?.payerRefusal : undefined;
  const said = [unplaced, ended];
  const saidSteps = standInStep(ended);
  const steps = skipped
    .flatMap(({ payerRefusal }) => standInStep(payerRefusal))
    .filter((step) => !saidSteps.includes(step));
  return [
    ...(unplaced ? [unplaced] : []),
    ...skipped.flatMap(({ name, untilMs, payerRefusal }) => {
      if (payerRefusal)
        return said.some((text) => text?.includes(payerRefusal))
          ? []
          : [`Its machine skips ${name}: ${uncapital(payerRefusal)}.`];
      return untilMs === null
        ? `Its machine skips ${name}: the sign-in failed.`
        : `Its machine skips ${name} until ${time(untilMs)}: the limit is reached.`;
    }),
    ...new Set(steps),
  ];
}

function sourceText(
  work: WorkItem,
  ended: ReturnType<typeof sourceEnd>,
): string[] {
  if (work.baseChanged)
    return [
      ended === "merged"
        ? "Merged into a different base than the attempt recorded."
        : "The pull request targets a different base than the attempt recorded.",
    ];
  return ended && (work.item.kind === "issue" || !work.settled)
    ? [ENDED[ended]]
    : [];
}

function offerText(
  work: WorkItem,
  visibleHostIds: readonly string[],
): string[] {
  const { offeredUntilMs, offeredTo } = work;
  if (offeredUntilMs === undefined) return [];
  const hostVisible =
    offeredTo !== undefined && visibleHostIds.includes(offeredTo.hostId);
  return [
    hostVisible
      ? `Offered to a machine until ${time(offeredUntilMs)}.`
      : `Offered until ${time(offeredUntilMs)}.`,
  ];
}

/** What starts an issue that the Hub would not offer. An asked retry and the
 * rest of an issue have sentences of their own. */
function byHandText({ startsByHand, settled, askedRetry }: WorkItem): string[] {
  return startsByHand && !settled && !askedRetry
    ? ["Jig does not start it by itself. Choose Dispatch to start it."]
    : [];
}

function idleText(
  work: WorkItem,
  ended: ReturnType<typeof sourceEnd>,
  hostVisible: boolean,
  hasFleet: boolean,
): string[] {
  const { attempt, offeredUntilMs, order, item } = work;
  const idle = attempt?.terminal !== null;
  const exhausted =
    idle &&
    !isSettled(work) &&
    item.kind === "issue" &&
    order?.remaining === 0 &&
    !(hostVisible && isPublished(work));
  const unoffered =
    !attempt && offeredUntilMs === undefined && !ended && item.kind !== "pull";
  const noOffer = hasFleet
    ? "No offer to a machine is open"
    : "No offer is open";
  const stage = order?.waitingStage;
  return [
    ...refusalText(work),
    ...(exhausted ? ["No attempts remain."] : []),
    ...byHandText(work),
    ...(unoffered
      ? [
          stage
            ? `${noOffer}: no machine has room for a ${stage}.`
            : `${noOffer}.`,
        ]
      : []),
  ];
}

/** Why the work is where it is, for a person. */
function reasonOf(
  work: WorkItem,
  nowMs: number,
  visibleHostIds: readonly string[],
  hostVisible: boolean,
  hasFleet: boolean,
  repair: readonly string[],
  askedRetry: readonly string[],
): string[] {
  const ended = sourceEnd(work.item);
  const idle = idleText(work, ended, hostVisible, hasFleet);
  return [
    ...(work.lastDecline ? [`Last offer declined (${work.lastDecline}).`] : []),
    ...sourceText(work, ended),
    ...settledText(work),
    ...awaitedIssueText(work),
    ...restText(work),
    ...controlText(work, nowMs, hostVisible),
    ...askedRetry,
    ...attemptText(work, nowMs, hostVisible),
    ...offerText(work, visibleHostIds),
    ...skippedText(work, visibleHostIds, hostVisible),
    ...repair,
    ...idle.filter((line) => !line.startsWith("No offer")),
    ...mergeSentences(work, readinessOf(work, nowMs), nowMs),
    ...idle.filter((line) => line.startsWith("No offer")),
  ];
}

const lengthOf = (sentences: readonly string[]) => sentences.join(" ").length;

/** As many whole sentences as fit: those of `first`, then those of `last`, and
 * the others between them in the room that is left. */
function fitted(
  first: readonly string[],
  sentences: readonly string[],
  last: readonly string[],
): string {
  const kept: string[] = [];
  const keeps = (sentence: string) => {
    const fits = sentence !== "" && lengthOf([...kept, sentence]) <= MAX_REASON;
    if (fits) kept.push(sentence);
    return fits;
  };
  const start = first.filter(keeps);
  const end = last.filter(keeps);
  const isFull = sentences.findIndex(
    (sentence) => sentence !== "" && !keeps(sentence),
  );
  const middle = isFull < 0 ? sentences : sentences.slice(0, isFull);
  return [...start, ...middle, ...end].filter(Boolean).join(" ");
}

/** The facts the source stated. A field it never reported is left out, so a
 * reader can tell it from one the source reported as empty. */
function facts(item: SourceItemView): Partial<Row> {
  const { presence } = item;
  const known = <T>(name: string, value: T | null, field = name) =>
    value === null ? {} : { [field]: value };
  const nullable = <T>(name: string, value: T | null) =>
    value !== null || presence[name] === "null" ? { [name]: value } : {};
  const list = (name: string, values: readonly string[]) =>
    presence[name] === "absent" || presence[name] === undefined
      ? {}
      : { [name]: values };
  return {
    ...known("title", item.title),
    ...known("prNumber", item.prNumber),
    ...known("issueKey", item.issueKey),
    ...known("workflowState", item.workflow),
    ...nullable("priority", item.priority),
    ...nullable("epicId", item.epicId),
    ...nullable("closedAtMs", item.closedAtMs),
    ...nullable("assignee", item.assignee),
    ...nullable("assigneeId", item.assigneeId),
    ...list("assignees", item.assignees),
    ...known("author", item.author),
    ...known("isDraft", item.isDraft),
    ...known("commentCount", item.commentCount),
    ...known("unresolvedThreadCount", item.unresolvedThreadCount),
    ...known("mergeableState", item.mergeableState),
    ...known("ciStatus", item.ciStatus),
    ...known("additions", item.additions),
    ...known("deletions", item.deletions),
    ...known("changedFiles", item.changedFiles),
    ...(item.kind === "issue"
      ? list("issueLabels", item.labels)
      : {
          ...list("pullLabels", item.labels),
          ...list("requestedReviewers", item.requestedReviewers),
        }),
  };
}

function parentFacts(
  item: SourceItemView,
  repoId: string,
  names: ReadonlyMap<string, string>,
  granted: readonly string[],
): Pick<Row, "parentIssueId" | "parentIssueRef"> {
  const { parentIssueRef, parentId, presence, partition } = item;
  if (!parentIssueRef)
    return parentId !== null || presence.parentIssueId === "null"
      ? { parentIssueId: parentId }
      : {};
  const parentRepo = names.get(parentIssueRef.namespace);
  return parentRepo &&
    partition === trackerPartition(parentIssueRef.trackerInstanceId) &&
    granted.includes(repoId) &&
    granted.includes(parentRepo)
    ? { parentIssueRef }
    : {};
}

/** Health finds an unread pull request by these sentences. */
function notReadText({ pullJudgment }: WorkItem): string[] {
  const notRead = pullJudgment?.notRead;
  if (!notRead) return [];
  const { sinceMs, nextAtMs } = notRead;
  return [
    `Jig has not read the pull request since ${minute(sinceMs)}. The next try is due ${nextAtMs === null ? "soon" : `after ${minute(nextAtMs)}`}.`,
  ];
}

const NO_ANSWER = "The forge gave no answer.";

function unansweredText(work: WorkItem): readonly string[] {
  if (work.pullJudgment?.unansweredSinceMs === undefined) return [];
  const at = work.pullJudgment.unansweredAtMs;
  return [
    NO_ANSWER,
    ...(at === undefined ? [] : [`Last asked ${minute(at)}.`]),
    ...notReadText(work),
  ];
}

/** What a row says of a pull request that the forge did not answer for. When
 * it was last asked gives way to what holds a repair round back. */
function unansweredReason(
  work: WorkItem,
  unanswered: readonly string[],
  held: readonly string[],
): string {
  const unread = notReadText(work);
  const isSaid = unread.length > 0 && work.heldBack?.reason === "evidence";
  const said = [...(isSaid ? [] : held), ...askedRoundText(work)];
  const place = placeText(work);
  const whole = [...unanswered, ...said, ...place];
  const lead = [NO_ANSWER, ...unread];
  const short = dueCard(work, MAX_REASON - lengthOf(lead) - 1, said[0]);
  if (short) said[0] = short;
  return lengthOf(whole) <= MAX_REASON
    ? whole.join(" ")
    : fitted([...lead, ...said], [], place);
}

/** The first sentence of a wait that reached a person, and what follows it. The
 * Inbox tells by it whether the wait for the base is the only one, so what a
 * person must do stands with it and is left out only together. */
function expiredWait(
  work: WorkItem,
  repair: readonly string[],
  is: {
    readonly isRedBase: boolean;
    readonly isSaid: boolean;
    readonly nowMs: number;
  },
) {
  const person =
    is.isRedBase && isOpenPull(work.item)
      ? personSentences(work, is.nowMs)
      : [];
  const [wait = "", ...notes] = is.isSaid ? ["", ...repair] : repair;
  return { lead: [wait, ...person].join(" "), notes, person };
}

function rowReason(
  work: WorkItem,
  nowMs: number,
  visibleHosts: ViewerAccess["visibleHostIds"],
  hostVisible: boolean,
  fleetVisible: boolean,
  lastSentence: string,
  /** What depends on the repositories that the reader may see. */
  scoped: {
    readonly epicWork: readonly string[];
    readonly askedRetry: readonly string[];
  },
) {
  const place = placeText(work);
  const decision = work.repair?.decision;
  const timedOut =
    decision?.kind === "person" && decision.reason === "wait-expired";
  const unanswered = unansweredText(work);
  const held = heldBackText(work, nowMs);
  if (unanswered.length && !timedOut)
    return unansweredReason(work, unanswered, held);
  const unread = notReadText(work);
  // The Inbox tells by its first sentence that a pull request waits for the
  // base. While Jig cannot read it, the row does not claim that.
  const isRedBase =
    timedOut &&
    decision.waitingFor === "base-red" &&
    !(held.length && unread.length);
  const asked = askedRoundText(work);
  const isSaid =
    !isRedBase && (held.length > 0 || work.repair?.asked?.state === "read");
  const repair = repairText(work, isSaid);
  const context = [
    ...pausedLaneText(work),
    ...scoped.epicWork,
    ...reasonOf(
      work,
      nowMs,
      visibleHosts,
      hostVisible,
      fleetVisible,
      timedOut ? [] : repair,
      scoped.askedRetry,
    ),
  ];
  const failed = failedReadText(work, nowMs);
  if (!timedOut)
    return fitted([...held, ...asked], context, [
      ...failed,
      ...place,
      lastSentence,
    ]);
  const read = failed.length || unread.length ? failed : unanswered;
  const { lead, notes, person } = expiredWait(work, repair, {
    isRedBase,
    isSaid,
    nowMs,
  });
  return fitted(
    [lead, ...(isRedBase ? redBaseSince(work) : held), ...unread, ...asked],
    [
      ...notes,
      ...read,
      ...context.filter((sentence) => !person.includes(sentence)),
      lastSentence,
    ],
    place,
  );
}

/** A completion claim also reveals something about every child repository. */
function epicWorkText(
  item: SourceItemView,
  names: ReadonlyMap<string, string>,
  granted: readonly string[],
): readonly string[] {
  return item.state === "open" &&
    item.verification === "current" &&
    item.epicWorkCompleteIn?.every((id) =>
      granted.includes(names.get(id) ?? ""),
    )
    ? ["Epic work is complete."]
    : [];
}

/** What a pull request's row says about merging it. */
function mergeRow(work: WorkItem, repoId: string, nowMs: number): Partial<Row> {
  const { item } = work;
  const target = work.baseChanged
    ? undefined
    : mergeTargetOf(item, repoId, item.evidenceRevision);
  const readiness = readinessOf(work, nowMs);
  const readySinceMs = work.pullJudgment?.readySinceMs;
  return {
    ...(work.outside && readiness ? { openedOutside: true } : {}),
    ...(readiness === "ready" && readySinceMs !== undefined
      ? { readySinceMs }
      : {}),
    ...(target ? { mergeTarget: target } : {}),
    ...(work.autoMergeUntilMs === undefined
      ? {}
      : { autoMergeUntilMs: work.autoMergeUntilMs }),
    ...approvalFacts(item, target),
    ...(readiness
      ? {
          mergeReadiness: readiness,
          checking: readiness === "checking",
          readinessExpiresAtMs:
            readiness === "ready" ||
            (work.pullJudgment?.checkedAtMs !== undefined &&
              !work.controls.length)
              ? item.readinessExpiresAtMs
              : null,
        }
      : {}),
  };
}

/** When the agent of the newest attempt ran, and since when its result waits.
 * A pull request without an attempt of its own tells of the one that opened
 * it in this repository. Times are the host's, so only whoever may see it reads them. */
function timesOf(
  work: WorkItem,
  { published }: LinkedItems,
  repoId: string,
  visibleHostIds: readonly string[],
  nowMs: number,
): Partial<Row> {
  const { item, attempt } = work;
  const opening =
    item.kind === "pull"
      ? published.findLast((link) => link.repoId === repoId)
      : undefined;
  const source = attempt ?? opening;
  if (!source?.hostId || !visibleHostIds.includes(source.hostId)) return {};
  const { agentRun } = source;
  const publication = attempt?.publication;
  return {
    ...(agentRun ? { agentStartedAtMs: agentRun.startedAtMs } : {}),
    ...(agentRun?.endedAtMs === undefined
      ? {}
      : { agentEndedAtMs: agentRun.endedAtMs }),
    ...(awaitsApproval(work, nowMs) &&
    publication?.state === "waiting" &&
    publication.askedAtMs !== undefined
      ? { approvalAskedAtMs: publication.askedAtMs }
      : {}),
  };
}

/** What a request about the row can name: its newest attempt, and what a
 * release of a held row can lift, which is nothing when only a label or a
 * control of related work holds it. */
const namesOf = (
  { attempt, holds = [] }: WorkItem,
  blockers: NonNullable<Row["blockerKinds"]>,
): Partial<Row> => ({
  ...(attempt ? { attempt: attempt.number } : {}),
  ...(blockers.includes("hold") || blockers.includes("stopped")
    ? { holds: [...holds] }
    : {}),
});

function runFactsOf(
  { attempt, repairRounds }: WorkItem,
  repoId: string,
  hostVisible: boolean,
): Partial<Row> {
  const fields: Partial<Row> = {};
  if (hostVisible && attempt) {
    const { model, account } = attempt.agentRun ?? {};
    if (model) fields.agentModel = model;
    if (account) fields.agentAccount = account;
    if (attempt.lastContactAtMs !== undefined)
      fields.lastContactAtMs = attempt.lastContactAtMs;
  }
  // A pull request of another repository may have the same number.
  if (repairRounds?.repoIds.includes(repoId))
    fields.repairRounds = repairRounds.count;
  return fields;
}

export interface WorkRowOptions {
  readonly storage: Pick<RecoveredHubStorage, "linkedItems">;
  readonly repositories: readonly BoundRepository[];
}

export function repositoryNameOf(repositories: readonly BoundRepository[]) {
  const byPartition = new Map(
    repositories.flatMap((binding) =>
      binding.workPartition ? [[binding.workPartition, binding] as const] : [],
    ),
  );
  const byId = new Map(
    repositories
      .filter(({ workPartition }) => !workPartition)
      .map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );
  const trackers = new Map(
    repositories
      .filter(({ trackerWork }) => trackerWork)
      .map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );
  return ({
    partition,
    repositoryId,
  }: Pick<SourceItemView, "partition" | "repositoryId">) => {
    if (repositoryId === null) return undefined;
    const binding = byPartition.get(partition);
    if (binding?.repositoryId === repositoryId) return binding.repoId;
    return (
      (partition.startsWith("tracker:")
        ? trackers.get(repositoryId)
        : undefined) ?? byId.get(repositoryId)
    );
  };
}

export function repositoryScope(
  repositories: readonly BoundRepository[],
): WorkRepository[] {
  return repositories.map(
    ({ repositoryId, workPartition, trackerWork, trackerKeys }) =>
      workPartition
        ? {
            repositoryId,
            partition: workPartition,
            trackerWork: trackerWork ?? false,
            ...(trackerKeys ? { trackerKeys } : {}),
          }
        : repositoryId,
  );
}

type RowDetails = [
  nowMs: number,
  lastSentence?: string,
  loadedLinks?: LinkedItems,
];

/** The rows of the repositories bound to this Hub. */
function withReadyNote(r: string, w: WorkItem, t: number) {
  const m = MAX_REASON - r.length - Number(!!r);
  const a = w.pullJudgment?.readyCheckNote?.find((s) => s.length <= m);
  return a && readinessOf(w, t) === "ready" ? (r ? `${r} ${a}` : a) : r;
}
export function workRows({ storage, repositories }: WorkRowOptions) {
  const names = new Map(
    repositories.map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );
  const nameOf = repositoryNameOf(repositories);
  const sites: IssueSites = Object.assign(
    {},
    ...repositories.map(({ issueSites }) => issueSites),
  );
  // Tracker relationships name native repositories. Connector bindings may
  // share their numeric IDs.
  const trackerNames = new Map(
    repositories
      .filter(({ trackerWork }) => trackerWork !== false)
      .map(({ repositoryId, repoId }) => [repositoryId, repoId]),
  );

  /** The bound repositories that this capability, or any of these, is given
   * for. */
  const given = (
    access: ViewerAccess,
    among: readonly string[] | undefined,
    ...capabilities: readonly ViewerCapability[]
  ) => {
    const held = repositoriesWith(access, ...capabilities);
    return repositories.filter(
      ({ repoId }) =>
        held.includes(repoId) && (among?.includes(repoId) ?? true),
    );
  };
  const allowed = (access: ViewerAccess, among?: readonly string[]) =>
    given(access, among, "work.read");
  const visible = (access: ViewerAccess, among?: readonly string[]) =>
    allowed(access, among).map(({ repositoryId }) => repositoryId);
  const scope = (
    access?: ViewerAccess,
    among?: readonly string[],
  ): WorkRepository[] =>
    repositoryScope(access ? allowed(access, among) : repositories);

  const canSeeFleet = (access: ViewerAccess, repoId: string) => {
    const fleetScope = fleetScopeOn(access, repoId);
    return fleetScope === undefined
      ? hostsOn(access, repoId).length > 0
      : fleetScope !== "none";
  };

  /** The row of work that the caller found within the viewer's repositories. */
  function rowOf(
    whole: WorkItem,
    access: ViewerAccess,
    nowMs: number,
    lastSentence = "",
    loadedLinks?: LinkedItems,
  ): Row | undefined {
    const repoId = nameOf(whole.item);
    if (!repoId) return undefined;
    const work = shownTo(access, repoId, whole);
    const { item, order, attempt } = work;
    const readable = repositoriesWith(access, "work.read");
    const askedRetry = askedRetryText(work, (pull) =>
      readable.includes(nameOf(pull) ?? ""),
    );
    const visibleHostIds = hostsOn(access, repoId);
    const hostVisible =
      attempt !== undefined && visibleHostIds.includes(attempt.hostId);
    const blockerKinds = [
      ...((hostVisible && awaitsApproval(work, nowMs)) ||
      work.repair?.decision.kind === "person"
        ? (["human-decision"] as const)
        : []),
      ...blockersOf(work, nowMs),
    ];
    const epicWork = epicWorkText(item, trackerNames, readable);
    const base = rowReason(
      work,
      nowMs,
      visibleHostIds,
      hostVisible,
      canSeeFleet(access, repoId),
      lastSentence,
      { epicWork, askedRetry },
    );
    const reason = withReadyNote(base, work, nowMs);
    // A request to the Hub about this work names the revision it was judged at.
    const evidenceRevision = order?.evidenceRevision ?? item.evidenceRevision;
    const linked = loadedLinks ?? storage.linkedItems(item, scope(access));
    return {
      workId: work.workId,
      repoId,
      ...facts(item),
      ...parentFacts(item, repoId, trackerNames, readable),
      ...(work.pullJudgment
        ? { ciStatus: work.pullJudgment.checks ?? "unknown" }
        : {}),
      ...linkTo(work.workId, repoId, item, sites),
      ...linkFacts(
        item,
        linked,
        nameOf,
        (peerRepoId, hostId) =>
          visibleHostIds.includes(hostId) &&
          hostsOn(access, peerRepoId).includes(hostId),
        sites,
      ),
      ...timesOf(work, linked, repoId, visibleHostIds, nowMs),
      ...runFactsOf(work, repoId, hostVisible),
      ...mergeRow(work, repoId, nowMs),
      ...changeAreasOf(work),
      state: stateOf(work, nowMs, hostVisible),
      evidenceRevision,
      updatedAtMs: Math.max(
        work.changedAtMs,
        work.pullJudgment?.checkedAtMs ?? 0,
      ),
      ...(reason ? { reason } : {}),
      ...pausedLaneOf(work),
      ...attemptDeclineOf(work, hostVisible),
      ...followupWritesOf(work, hostVisible),
      ...(item.verification === "stale-unverified" ? { checking: true } : {}),
      ...(blockerKinds.length ? { blockerKinds } : {}),
      ...namesOf(work, blockerKinds),
      // Null says that nobody has taken it. A host the viewer may not see is
      // left out instead.
      ...(attempt ? {} : { hostId: null }),
      ...(hostVisible ? { hostId: attempt.hostId } : {}),
    };
  }

  /** What the plain columns say of an item with a damaged record. */
  const unreadableRow = (
    { workId, item, changedAtMs }: WorkItem,
    repoId: string,
  ): Row => ({
    workId,
    repoId,
    ...facts(item),
    ...linkTo(workId, repoId, item, sites),
    state: sourceEnd(item) ?? "checking",
    checking: true,
    evidenceRevision: item.evidenceRevision,
    updatedAtMs: changedAtMs,
    reason: UNREADABLE,
  });

  return {
    names,
    nameOf,
    given,
    visible,
    scope,
    /** The row, made of what this reader may know of the work. */
    rowOf(work: WorkItem, access: ViewerAccess, ...more: RowDetails) {
      const repoId = nameOf(work.item);
      if (repoId === undefined) return undefined;
      return work.unreadable
        ? unreadableRow(work, repoId)
        : rowOf(withoutNames(work, access, repoId), access, ...more);
    },
  };
}

/** A row as it was copied. The server checks the whole reply once more. */
export function storedRow(body: string): ViewerRowUpdate {
  const row: unknown = JSON.parse(body);
  const isRow = (value: unknown): value is ViewerRowUpdate =>
    typeof value === "object" && value !== null && "workId" in value;
  if (isRow(row)) return row;
  throw new HubStorageError("invalid-database", "invalid stored snapshot row");
}
