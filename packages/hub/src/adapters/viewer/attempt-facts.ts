// Scope: what a row says about the newest attempt: whether it runs, whether a
// hold or a stop has reached it, and how far its result has come. Its lease,
// its result and how it ended are details of the host that ran it, for a viewer
// who may see that host.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { WorkItem } from "../../storage/index.ts";
import { MAX_ROUNDS, type RoundDecision } from "../../drives/round.ts";
import { isLiveAttempt, readinessOf, sourceEnd } from "./merge-facts.ts";

/** How an attempt ended is shown only while it is a short code. */
const SHORT_CODE = /^[a-z][a-z0-9:-]{0,63}$/;
/** The program of the dispatcher, as its host runs it. */
const DISPATCHER = "bun --no-env-file --no-install main.js";

/** What a person calls the newest attempt: on a pull request it is a round. */
const nameOf = (work: WorkItem) => {
  const { item, attempt } = work;
  if (item.kind !== "pull") return `attempt ${attempt?.number}`;
  return resolvesConflict(work)
    ? `round ${attempt?.number} (resolving a conflict)`
    : `repair round ${attempt?.number}`;
};
const resolvesConflict = ({ repair }: WorkItem) =>
  repair?.task === "conflict.resolve";
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const ROUND_WAITS: Record<
  Extract<RoundDecision, { reason: string }>["reason"],
  string | undefined
> = {
  // The attempt itself says how far it is, and the merge sentences say that
  // the facts are being read again.
  working: undefined,
  evidence: undefined,
  unsettled:
    "The next repair round waits until it is known how an earlier change ended.",
  checks:
    "The next repair round waits until the checks of this commit have finished.",
  reviewer:
    "The next repair round waits until the reviewer of this commit has finished.",
  "round-limit": `Jig used its ${MAX_ROUNDS} rounds for this, so a person takes over.`,
  "no-progress":
    "Two repair rounds in a row left the commit as it was, so a person takes over.",
};

/** Why a pull request gets no repair round now, although something asks for
 * one. */
export function repairText({ repair }: WorkItem): string[] {
  const decision = repair?.decision;
  const text =
    decision && "reason" in decision ? ROUND_WAITS[decision.reason] : undefined;
  return text ? [text] : [];
}

export const time = (atMs: number) =>
  Temporal.Instant.fromEpochMilliseconds(atMs).toString();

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
  if (hostVisible && isPublished(work)) return "waiting";
  return order?.remaining === 0 ? "blocked" : "waiting";
}

export function controlText(work: WorkItem, nowMs: number): string[] {
  const { controls } = work;
  const live = isLiveAttempt(work, nowMs);
  if (live && controls.length)
    return [
      `Asked to ${controls.includes("stop") ? "stop" : "hold"}. The host has not confirmed it yet.`,
    ];
  return [
    ...(controls.includes("stop")
      ? ["Stopped until a person releases it."]
      : []),
    ...(controls.includes("hold") ? ["On hold."] : []),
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
  const name = nameOf(work);
  if (publication.state === "opened")
    return [
      ...approval,
      `Attempt ${number} opened draft pull request #${publication.pullNumber}.`,
    ];
  if (work.controls.length) return [];
  if (publication.state === "publishing")
    return [...approval, `The host is publishing the result of ${name}.`];
  if (approval.length) return [...approval, "Waiting for its host to publish."];
  return [
    `${capital(name)} waits for the owner's approval.`,
    `In its host's dispatcher folder, \`proposals\` shows it and this publishes it: \`${DISPATCHER} approve ${publication.approvalId} --state <dir>\`.`,
    // The Hub does not know the directory, and other viewers must not see it.
    "<dir>: its `state`, or ~/.jig/dispatcher.",
  ];
}

function endText(
  work: WorkItem,
  terminal: string,
  hostVisible: boolean,
): string[] {
  if (hostVisible && isPublished(work)) return resultText(work);
  return [
    hostVisible && SHORT_CODE.test(terminal)
      ? `${capital(nameOf(work))} ended: ${terminal}.`
      : `${capital(nameOf(work))} ended.`,
  ];
}

/** Where the newest attempt stands. */
export function attemptText(
  work: WorkItem,
  nowMs: number,
  hostVisible: boolean,
): string[] {
  const { attempt } = work;
  if (!attempt) return [];
  const { number, terminal, leaseExpiresAtMs, publication } = attempt;
  const name = nameOf(work);
  if (terminal !== null) return endText(work, terminal, hostVisible);
  const lease = hostVisible ? ` at ${time(leaseExpiresAtMs)}` : "";
  if (hostVisible && publication?.approvedBy && !work.controls.length)
    return resultText(work);
  if (!isLiveAttempt(work, nowMs))
    return [
      hostVisible && publication
        ? `The lease of ${name} ended${lease} before its result was published.`
        : `${capital(name)} has no result, and its lease ended${lease}.`,
    ];
  const result = hostVisible ? resultText(work) : [];
  if (result.length) return result;
  const running =
    work.item.kind === "pull"
      ? `${resolvesConflict(work) ? "Resolving a conflict" : "Repairing"}: round ${work.repair?.rounds ?? number} of ${MAX_ROUNDS} is running`
      : `Attempt ${number} is running`;
  return [hostVisible ? `${running}; its lease ends${lease}.` : `${running}.`];
}
