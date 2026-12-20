// Scope: what a row says about the newest attempt: whether it runs, whether a
// hold or a stop has reached it, and how far its result has come. Its lease,
// its result and how it ended are details of the host that ran it, for a viewer
// who may see that host.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { WorkAttempt, WorkItem } from "../../storage/index.ts";
import { isLiveAttempt, readinessOf, sourceEnd } from "./merge-facts.ts";

/** How an attempt ended is shown only while it is a short code. */
const SHORT_CODE = /^[a-z][a-z0-9:-]{0,63}$/;
/** The program of the dispatcher, as its host runs it. */
const DISPATCHER = "bun --no-env-file --no-install main.js";

export const time = (atMs: number) =>
  Temporal.Instant.fromEpochMilliseconds(atMs).toString();

/** The agents by the models they run, as a host's harness chooses them. */
const AGENTS: readonly (readonly [RegExp, string])[] = [
  [/^claude-/, "Claude"],
  [/^(?:gpt-|o[0-9]|codex-)/, "Codex"],
];

/** An attempt's number, with its agent and model once that started. */
function named({ number, model }: WorkAttempt): string {
  if (!model) return `${number}`;
  const [, agent] = AGENTS.find(([models]) => models.test(model)) ?? [];
  return `${number} (${agent ? `${agent}, ` : ""}${model})`;
}

export const isPublished = ({ attempt }: WorkItem): boolean =>
  attempt?.publication?.state === "opened";

/** Whether the next step is the host's owner's. A hold or a stop ends the
 * attempt, so there is nothing left to approve. */
export const awaitsApproval = (work: WorkItem, nowMs: number): boolean =>
  isLiveAttempt(work, nowMs) &&
  work.attempt?.publication?.state === "waiting" &&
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
  const { publication } = attempt;
  const name = named(attempt);
  if (publication.state === "opened")
    return [
      `Attempt ${name} opened draft pull request #${publication.pullNumber}.`,
    ];
  if (work.controls.length) return [];
  if (publication.state === "publishing")
    return [`The host is publishing the result of attempt ${name}.`];
  return [
    `Attempt ${name} waits for approval.`,
    `In its dispatcher folder, \`proposals\` shows and this publishes it: \`${DISPATCHER} approve ${publication.approvalId} --state <dir>\`.`,
    // The Hub does not know the directory, and other viewers must not see it.
    "<dir>: its `state`, or ~/.jig/dispatcher.",
  ];
}

function endText(
  work: WorkItem,
  attempt: WorkAttempt,
  terminal: string,
  hostVisible: boolean,
): string[] {
  if (hostVisible && isPublished(work)) return resultText(work);
  return [
    hostVisible && SHORT_CODE.test(terminal)
      ? `Attempt ${named(attempt)} ended: ${terminal}.`
      : `Attempt ${attempt.number} ended.`,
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
  if (terminal !== null) return endText(work, attempt, terminal, hostVisible);
  const lease = hostVisible ? ` at ${time(leaseExpiresAtMs)}` : "";
  if (!isLiveAttempt(work, nowMs))
    return [
      hostVisible && publication
        ? `The lease of attempt ${number} ended${lease} before its result was published.`
        : `Attempt ${number} has no result, and its lease ended${lease}.`,
    ];
  const result = hostVisible ? resultText(work) : [];
  if (result.length) return result;
  return [
    hostVisible
      ? `Attempt ${named(attempt)} is running; its lease ends${lease}.`
      : `Attempt ${number} is running.`,
  ];
}
