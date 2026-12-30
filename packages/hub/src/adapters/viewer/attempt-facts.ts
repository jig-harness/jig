// Scope: what a row says about the newest attempt: whether it runs, whether a
// hold or a stop has reached it, and how far its result has come. Its lease,
// its result and how it ended are details of the host that ran it, for a viewer
// who may see that host.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { WeightedLane } from "../../core/eligibility/index.ts";
import type { WorkItem } from "../../storage/index.ts";
import type { AwaitedResult } from "../../storage/awaited-issue.ts";
import {
  MAX_ROUNDS,
  type RepairPlace,
  type RepairReadWait,
  type RoundDecision,
  type StandingWait,
} from "../../drives/round.ts";
import { standInStep } from "../../storage/launch-payer.ts";
import { isLiveAttempt, readinessOf, sourceEnd } from "./merge-facts.ts";

/** How an attempt ended is shown only while it is a short code. */
const SHORT_CODE = /^[a-z][a-z0-9:-]{0,63}$/;
/** The program of the dispatcher, as its host runs it. */
const DISPATCHER = "bun --no-env-file --no-install main.js";

/** Whether the newest attempt on a pull request followed up its merge. The
 * rounds of a pull request come before that, and each is one attempt. */
export const isFollowup = ({ item, settled, repair, attempt }: WorkItem) =>
  item.kind === "pull" &&
  !!settled?.followup &&
  (attempt?.number ?? 0) > (repair?.rounds ?? 0);

/** What a person calls the newest attempt: on a pull request it is a round, or
 * once it was merged the follow-up. */
function nameOf(work: WorkItem): string {
  const number = work.attempt?.number;
  if (isFollowup(work)) return `follow-up attempt ${number}`;
  if (work.item.kind !== "pull") return `attempt ${number}`;
  return resolvesConflict(work)
    ? `round ${number} (resolving a conflict)`
    : `repair round ${number}`;
}
const resolvesConflict = ({ repair }: WorkItem) =>
  repair?.newest?.task === "conflict.resolve";
/** Which round of its kind runs: each kind has a limit of its own. */
const roundText = (work: WorkItem) =>
  `${resolvesConflict(work) ? "Resolving a conflict" : "Repairing"}: round ${work.repair?.newest?.number ?? work.attempt?.number} of ${MAX_ROUNDS}`;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const FOLLOWUPS: Record<
  NonNullable<NonNullable<WorkItem["settled"]>["followup"]>,
  string
> = {
  due: "Its follow-up is next.",
  working: "Its follow-up is under way.",
  unsettled:
    "Its follow-up waits until it is known how an earlier write ended.",
  waiting:
    "Its follow-up waits: the tracker's request limit is used up, or its evidence could not be read.",
  held: "Its follow-up waits until the hold or stop is released.",
  person: "Its follow-up failed too often, so a person takes over or retries.",
  done: "Its follow-up is done.",
};

const FOLLOWUP_REFUSED =
  "Machines keep finding the issue of its follow-up held or closed, but Jig does not, so a person takes over or retries.";

/** How the pull request of this work ended, and where its follow-up stands. */
export function settledText({ settled, attempt }: WorkItem): string[] {
  if (!settled) return [];
  const { prNumber, settlement, followup, followupUntilMs } = settled;
  const followupText =
    followup &&
    (settled.followupRefused ? FOLLOWUP_REFUSED : FOLLOWUPS[followup]);
  if (settlement.outcome !== "merged")
    return [`Pull request #${prNumber} was closed without a merge.`];
  return [
    `Pull request #${prNumber} was merged as ${settlement.mergeSha.slice(0, 12)}.`,
    ...(followup === "held" && attempt?.question
      ? ["Its follow-up waits for a person's answer."]
      : followupText
        ? [followupText]
        : []),
    ...(followupUntilMs === undefined
      ? []
      : [`No machine starts it before ${time(followupUntilMs)}.`]),
  ];
}

/** Why nobody follows up the merge of a listed author yet. */
export const AWAITED_RESULTS: Record<AwaitedResult, string> = {
  absent: "Jira showed no such issue.",
  unanswered: "Jira gave no usable answer.",
  unconfirmed: "Jira did not confirm the issue that once had this key.",
  elsewhere: "Jira has it, but not for this repository.",
};

export function awaitedIssueText({ followupAwaits }: WorkItem): string[] {
  if (!followupAwaits) return [];
  const { key, unsure, result, againAtMs } = followupAwaits;
  const last = result === undefined ? [] : [AWAITED_RESULTS[result]];
  if (againAtMs === null)
    return [
      `It names ${key}, and Jig could not tell in seven days which issue that is, so a person follows up.`,
      ...last,
    ];
  return [
    unsure
      ? `It names ${key}, which Jig has not read. If that is an issue of this repository, its follow-up waits for it.`
      : `Its follow-up waits for ${key}, which Jig has not read as an issue of this repository.`,
    ...last,
    ...(againAtMs === undefined
      ? []
      : [`It asks again after ${time(againAtMs)}.`]),
    "Unless Jig reads it within seven days of the merge, a person follows up.",
  ];
}

/** Whether a pull request that ended is the newest thing that happened to this
 * work. A later attempt that ended without one says more. */
export const isSettled = ({ settled }: WorkItem): boolean =>
  settled !== undefined && !settled.earlier;

/** What is left of an issue whose pull request ended while it stayed open. The
 * dashboard offers what a person can do by these two sentences. */
export function restText(work: WorkItem): string[] {
  const { item, attempt, settled, order } = work;
  if (
    item.kind !== "issue" ||
    !work.open ||
    !settled ||
    attempt?.terminal === null ||
    work.offeredUntilMs !== undefined
  )
    return [];
  if (settled.granted) return ["Another attempt is available."];
  if (settled.restWanted)
    return [
      "Another attempt is available.",
      "Choose Dispatch to start it. With the pickup label it starts by itself.",
    ];
  // A later attempt that its host gave back unspent leaves the rest open too.
  return (isSettled(work) || (order?.remaining ?? 0) > 0) && settled.restOpen
    ? ["The rest of the issue is still open."]
    : [];
}

/** What Work says of each reason that a repair round does not start for. A
 * reason that is new here also needs its recovery in "When work stops" of the
 * Hub's README. */
export const ROUND_WAITS: Record<
  Exclude<Extract<RoundDecision, { reason: string }>["reason"], "wait-expired">,
  string | undefined
> = {
  // The attempt itself says how far it is, and the merge sentences say that
  // the facts are being read again.
  working: undefined,
  evidence: "The next repair round waits for evidence about this commit.",
  unsettled:
    "The next repair round waits until it is known how an earlier change ended.",
  checks:
    "The next repair round waits until the checks of this commit have finished.",
  reviewer:
    "The next repair round waits until the reviewer of this commit has finished.",
  "reviewer-silent":
    "The next repair round waits for the repository’s reviewer to report again.",
  "round-limit": `Jig used its ${MAX_ROUNDS} rounds for this, so a person takes over.`,
  "comparison-refused":
    "This comparison was refused. The next repair waits until the head or base changes.",
  "conflict-gone":
    "GitHub reports a conflict on this head and base, but Jig found none. The next repair waits until the head or base changes.",
  "base-red":
    "The failed check also fails on the base branch, so the next repair round waits until it passes there.",
  "unrelated-check":
    "The failed check is outside this pull request's change and was already answered, so the next repair round waits for a new head or a failed retry.",
  "earlier-line":
    "Jig waits, because an earlier Jig release may still work on this pull request.",
  "no-progress":
    "Two repair rounds in a row left the commit as it was, so a person takes over.",
  "refused-at-source":
    "Machines keep finding this pull request held or closed on GitHub, but Jig does not, so a person takes over. To go on, push a commit, or set a hold label until Jig shows it and take it off.",
};

/** Why a taken-over pull request holds one of the bounded repair places. */
const PLACE_TEXT: Record<RepairPlace, string> = {
  attempt: "Its running attempt holds one of the repair places.",
  checks:
    "The checks of its head hold one of the repair places while they run.",
  round: "Its due repair round holds one of the repair places.",
  read: "Its recent wait for the next round holds one of the repair places.",
};

/** Why a taken-over pull request holds one of the bounded repair places. A
 * row keeps it however long its other sentences are. */
export function placeText({ repair }: WorkItem): string[] {
  return repair?.place ? [PLACE_TEXT[repair.place]] : [];
}

export const ROUND_WAIT_EXPIRED: Record<RepairReadWait | StandingWait, string> =
  {
    checks: "The checks did not finish in time",
    reviewer: "The reviewer did not report in time",
    evidence: "Jig did not get enough evidence in time",
    "base-red":
      "The failed check also fails on the base branch and did not pass there in time",
    "unrelated-check":
      "The failed check is outside the pull request's change and did not run again in time",
    "comparison-refused":
      "A machine refused this head and base as moved, and neither changed in time",
    "conflict-gone":
      "GitHub reported a conflict on this head and base, but Jig found none, and neither changed in time",
  };

/** Why a pull request gets no repair round now, although something asks for
 * one. `isSaid` leaves that out where another sentence says it. */
export function repairText({ repair }: WorkItem, isSaid = false): string[] {
  const decision = repair?.decision;
  const text =
    !isSaid && decision && "reason" in decision
      ? decision.reason === "wait-expired"
        ? `${ROUND_WAIT_EXPIRED[decision.waitingFor]}, so a person takes over.`
        : ROUND_WAITS[decision.reason]
      : undefined;
  return [
    ...(text ? [text] : []),
    ...(repair?.reviewPermissionSkipped
      ? [
          "A review comment was skipped because its author’s repository write access could not be verified.",
        ]
      : []),
  ];
}

export const time = (atMs: number) =>
  Temporal.Instant.fromEpochMilliseconds(atMs).toString();

export const minute = (atMs: number) =>
  `${time(atMs).slice(0, 16).replace("T", " ")} UTC`;

type GapReason = NonNullable<WorkItem["failedRead"]>["reason"];
const READ_FAILURES: Partial<Record<GapReason, string>> = {
  "access-missing": "GitHub refused it",
  "incomplete-read": "the answer was incomplete",
  "invalid-reply": "the answer was not usable",
  "not-visible": "GitHub did not show the pull request",
  "server-fault": "GitHub had a fault",
  unreachable: "GitHub did not answer",
  "deadline-passed": "GitHub did not answer in time",
  "quota-wait": "GitHub’s request limit is reached",
  "budget-exhausted": "Jig’s request budget is spent",
  "source-moved": "the pull request changed meanwhile",
  "stale-evidence": "the pull request changed meanwhile",
};

/** Which read keeps a pull request at checking, and when the next one may be. */
export function failedReadText(
  { failedRead }: WorkItem,
  nowMs: number,
): string[] {
  if (!failedRead) return [];
  const { reason, holdUntilAtMs } = failedRead;
  const why = READ_FAILURES[reason] ?? "Jig could not finish it";
  const next =
    holdUntilAtMs !== null && holdUntilAtMs > nowMs
      ? `after ${time(holdUntilAtMs)}`
      : "soon";
  return [
    `The last read of the pull request failed: ${why}. Jig tries again ${next}.`,
  ];
}

/** The agents by the models they run, as a host's harness chooses them. */
const AGENTS: readonly (readonly [RegExp, string])[] = [
  [/^claude-/, "Claude"],
  [/^(?:gpt-|o[0-9]|codex-)/, "Codex"],
  [/^gemini-/, "Antigravity"],
  [/^[a-z][a-z0-9-]{0,63}\//, "OpenCode"],
];

/** Which agent and model the newest attempt runs, once that started. Only for
 * a viewer who may see its host. */
function agentOf({ attempt }: WorkItem): string {
  const model = attempt?.model;
  if (!model) return "";
  const [, agent] = AGENTS.find(([models]) => models.test(model)) ?? [];
  return ` (${agent ? `${agent}, ` : ""}${model})`;
}

export const isPublished = ({ attempt }: WorkItem): boolean =>
  attempt?.publication?.state === "opened";

/** Whether the next step is the host's owner's. A hold or a stop ends the
 * attempt, so there is nothing left to approve. */
export const awaitsApproval = (work: WorkItem, nowMs: number): boolean =>
  isLiveAttempt(work, nowMs) &&
  work.attempt?.publication?.state === "waiting" &&
  !work.attempt.publication.approvedBy &&
  work.controls.length === 0;

/** An attempt that was asked to stop is stopped only once it is over: its host
 * said so, or its lease ended and the Hub admits nothing from it any more. */
export function stateOf(
  work: WorkItem,
  nowMs: number,
  hostVisible: boolean,
): ViewerRowUpdate["state"] {
  const { item, attempt, controls } = work;
  const open = attempt?.terminal === null;
  const ended = open ? undefined : sourceEnd(item);
  if (ended) return ended;
  if (isLiveAttempt(work, nowMs))
    return hostVisible && awaitsApproval(work, nowMs) ? "waiting" : "running";
  if (controls.includes("stop")) return "stopped";
  if (open) return "checking";
  return idleState(work, nowMs, hostVisible);
}

/** The state of work that no attempt is open for and nobody stopped. */
function idleState(
  work: WorkItem,
  nowMs: number,
  hostVisible: boolean,
): ViewerRowUpdate["state"] {
  const { controls, order } = work;
  const readiness = readinessOf(work, nowMs);
  if (readiness) return readiness === "ready" ? "ready-to-merge" : readiness;
  if (controls.includes("hold")) return "waiting";
  if (work.offeredUntilMs !== undefined) return "queued";
  if (isSettled(work) && work.settled?.settlement.outcome === "merged")
    return "waiting";
  if (hostVisible && isPublished(work)) return "waiting";
  return order?.remaining === 0 || order?.baseRefusal ? "blocked" : "waiting";
}

const LANE_NAMES: Record<WeightedLane, string> = {
  core: "Core",
  tactical: "Tactical",
  peripheral: "Peripheral",
  "bug-other": "Other bugs",
};

/** The weighted priority lane whose pause holds the pickup, for any viewer. */
export function pausedLaneOf(work: WorkItem) {
  if (
    !work.open ||
    work.offeredUntilMs !== undefined ||
    work.attempt?.terminal === null
  )
    return {};
  const pausedLane = work.order?.pausedLane;
  return pausedLane ? { pausedLane } : {};
}

/** Why a pickup is held, while its weighted priority lane is paused. */
export function pausedLaneText(work: WorkItem): string[] {
  const { pausedLane: lane } = pausedLaneOf(work);
  return lane ? [`Held: the ${LANE_NAMES[lane]} priority lane is paused.`] : [];
}

export function controlText(
  work: WorkItem,
  nowMs: number,
  hostVisible = true,
): string[] {
  const { controls } = work;
  const live = isLiveAttempt(work, nowMs);
  if (live && controls.length)
    return [
      hostVisible
        ? `Asked to ${controls.includes("stop") ? "stop" : "hold"}. The machine has not confirmed it yet.`
        : `Asked to ${controls.includes("stop") ? "stop" : "hold"}. Waiting for confirmation.`,
    ];
  return [
    ...(controls.includes("stop")
      ? ["Stopped until a person releases it."]
      : []),
    ...(controls.includes("hold") ? ["On hold."] : []),
    ...(work.holdPolicyInvalid
      ? ["The repository's .config/jig.yaml hold labels are invalid."]
      : work.holdLabel
        ? [`Held by the label ${work.holdLabel}.`]
        : []),
  ];
}

/** How far the result of a live attempt has come, or the pull request that
 * any attempt opened. */
function resultText(work: WorkItem): string[] {
  const { attempt } = work;
  if (!attempt?.publication) return [];
  const { number, publication } = attempt;
  const approval = publication.approvedBy
    ? [
        `Approved by ${publication.approvedBy.actor} at ${time(publication.approvedBy.atMs)}.`,
      ]
    : [];
  const name = nameOf(work) + agentOf(work);
  if (publication.state === "opened")
    return [
      ...approval,
      `Attempt ${number}${agentOf(work)} opened draft pull request #${publication.pullNumber}.`,
    ];
  if (work.controls.length) return [];
  if (publication.state === "publishing")
    return [...approval, `The machine is publishing the result of ${name}.`];
  if (approval.length)
    return [...approval, "Waiting for its machine to publish."];
  return [
    `${capital(name)} waits for approval.`,
    `In its install folder, see \`proposals\`, then run \`${DISPATCHER} approve ${publication.approvalId} --state <dir>\`.`,
    // The Hub does not know the directory, and other viewers must not see it.
    "<dir>: its `state`, or ~/.jig/dispatcher.",
  ];
}

/** A decline belongs to viewers who may see the machine that reported it. */
export function attemptDeclineOf(work: WorkItem, hostVisible: boolean) {
  const attemptDecline = hostVisible && work.attempt?.attemptDecline;
  return attemptDecline ? { attemptDecline } : {};
}

/** What a follow-up wrote, for viewers who may see the machine that wrote it.
 * A completed one keeps them too: its result can leave out what an earlier try
 * wrote, and `reason` can be too short for the rest. */
export function followupWritesOf(work: WorkItem, hostVisible: boolean) {
  const { attempt } = work;
  return hostVisible && attempt?.followupWrites
    ? { followupWrites: [...attempt.followupWrites] }
    : {};
}

function refusalOf(work: WorkItem, hostVisible: boolean): string | undefined {
  return (
    (hostVisible ? work.attempt?.refusal : undefined) ??
    work.attempt?.publicationRefusal ??
    work.refusalHold?.reason
  );
}

/** Why a host gave an attempt back before its agent started, by the code of
 * its release. */
const NOT_STARTED: Readonly<Record<string, string>> = {
  "released:runner-budget-exhausted": "its agent's account had no budget left",
  "released:runner-tool-unavailable": "the tool its agent needs was missing",
  "released:refused-before-launch": "its machine refused to start it",
  "released:tracker-rate-limited":
    "the tracker's request limit was reached, or its evidence could not be read",
  "released:source-ineligible":
    "its machine found it held or closed at its source",
  "released:host-shutdown": "its machine shut down",
  "released:lease-lapsed": "its lease ended",
  "released:stopped": "it was stopped",
};

/** A sentence's words where they go on after a colon. */
export const uncapital = (text: string) =>
  text.charAt(0).toLowerCase() + text.slice(1);

/** An attempt given back before its agent started did no work, so it is
 * told apart from one that ended. Why is a detail of its host. */
function notStartedText(
  work: WorkItem,
  terminal: string,
  hostVisible: boolean,
): string[] {
  const payerRefusal = work.attempt?.payerRefusal;
  const why = !hostVisible
    ? undefined
    : payerRefusal
      ? uncapital(payerRefusal)
      : NOT_STARTED[terminal];
  return [
    `${capital(nameOf(work))} did not start${why ? `: ${why}` : ""}.`,
    ...standInStep(hostVisible ? payerRefusal : undefined),
  ];
}

/** What came of a question, once a person answered it: the receipt that Work
 * keeps. The option's own words are the agent's, so they stay on the card. */
const ANSWERED = {
  pass: ", whose answer goes to the next attempt",
  hold: ", who chose to wait",
  person: ", who takes the next step",
} as const;

function askedText(work: WorkItem, hostVisible: boolean): string {
  const { question, answeredNext } = work.attempt ?? {};
  const name = `${capital(nameOf(work))}${hostVisible ? agentOf(work) : ""}`;
  const since = answeredNext
    ? ANSWERED[answeredNext]
    : question
      ? " and waits for the answer"
      : "";
  return `${name} asked a person${since}.`;
}

/** How the newest attempt ended, when nothing more particular is known. A
 * failed repair round says whether it gave a reason, also to a client that
 * cannot show it; the reason is its own, never that of a round before it. One
 * that was recorded before reasons were kept only says that it failed. */
function endedText(
  work: WorkItem,
  terminal: string,
  hostVisible: boolean,
): string {
  const name = capital(nameOf(work));
  if (!hostVisible) return `${name} ended.`;
  if (terminal === "failed" && work.item.kind === "pull") {
    if (work.attempt?.attemptDecline)
      return `${name}${agentOf(work)} failed and gave a reason.`;
    if (work.attempt?.gaveNoReason)
      return `${name}${agentOf(work)} failed and gave no reason.`;
  }
  return SHORT_CODE.test(terminal)
    ? `${name}${agentOf(work)} ended: ${terminal}.`
    : `${name} ended.`;
}

function endText(
  work: WorkItem,
  terminal: string,
  hostVisible: boolean,
): string[] {
  const followupSummary = hostVisible && work.attempt?.followupSummary;
  if (followupSummary) return followupSummary.split("\n");
  const refusal = refusalOf(work, hostVisible);
  if (terminal === "failed" && isFollowup(work))
    return [`${capital(nameOf(work))} failed.`, ...(refusal ? [refusal] : [])];
  if (refusal) return [refusal];
  if (work.attempt?.releasedBeforeStart)
    return notStartedText(work, terminal, hostVisible);
  if (hostVisible && isPublished(work)) return resultText(work);
  if (terminal === "asked" && (hostVisible || work.attempt?.answeredNext))
    return [askedText(work, hostVisible)];
  return [endedText(work, terminal, hostVisible)];
}

const unattemptedText = ({ refusalHold }: WorkItem): string[] =>
  refusalHold ? [refusalHold.reason] : [];

/** An open attempt whose lease is over. Whether it has a result, or published
 * one, is a detail of its host, so other viewers read neither. */
function leaseOverText(
  work: WorkItem,
  { leaseExpiresAtMs, publication }: NonNullable<WorkItem["attempt"]>,
  hostVisible: boolean,
): string {
  const name = nameOf(work);
  if (!hostVisible)
    return `The lease of ${name} ended, and the attempt is still open.`;
  const at = time(leaseExpiresAtMs);
  if (publication?.state === "opened")
    return `The lease of ${name} ended at ${at} after it opened pull request #${publication.pullNumber}.`;
  return publication
    ? `The lease of ${name} ended at ${at} before its result was published.`
    : `${capital(name)} has no result, and its lease ended at ${at}.`;
}

/** Where the newest attempt stands. */
function attemptStateText(
  work: WorkItem,
  nowMs: number,
  hostVisible: boolean,
): string[] {
  const { attempt } = work;
  if (!attempt) return unattemptedText(work);
  const { terminal, leaseExpiresAtMs, publication } = attempt;
  const name = nameOf(work);
  if (terminal !== null) return endText(work, terminal, hostVisible);
  if (hostVisible && publication?.approvedBy && !work.controls.length)
    return resultText(work);
  if (!isLiveAttempt(work, nowMs))
    return [leaseOverText(work, attempt, hostVisible)];
  const result = hostVisible ? resultText(work) : [];
  if (result.length) return result;
  const running =
    work.item.kind === "pull" && !isFollowup(work)
      ? roundText(work)
      : capital(name);
  return [
    hostVisible
      ? `${running}${agentOf(work)} is running; its lease ends at ${time(leaseExpiresAtMs)}.`
      : `${running} is running.`,
  ];
}

export function attemptText(
  work: WorkItem,
  nowMs: number,
  hostVisible: boolean,
): string[] {
  const state = attemptStateText(work, nowMs, hostVisible);
  if (!hostVisible) return state;
  const { runnerChoice, standIn } = work.attempt ?? {};
  return [
    ...state,
    ...(standIn ? [`${standIn}.`] : []),
    ...(runnerChoice ? [runnerChoice] : []),
  ];
}
