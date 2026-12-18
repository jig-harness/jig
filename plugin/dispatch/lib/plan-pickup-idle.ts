/** The idle clock and the stall need of a claimed pickup. */
import { isoFromMs } from "../../shared/time.ts";
import { endedHow } from "./actions/pickup-hold.ts";
import { type Carriage, readCarriage } from "./carried-pr.ts";
import { minutes } from "../../shared/machine-file/duration.ts";
import type { Holding } from "./holding.ts";
import { pickupNotice } from "./notices.ts";
import { latestPickupFor, pickupsOf } from "./pickup-host-fault.ts";
import { reportEvidence } from "./report-needs.ts";
import { relaunched, relaunchStep } from "./pickup-relaunch.ts";
import { recoverableClaimNeed } from "./plan-pickup-questions.ts";
import type { PickupInput, PickupPlan } from "./plan-pickups.ts";
import { inPrOpen, type LaunchPrReading, stallNote } from "./stalled-pr.ts";
import type { Action, ClaimedItem } from "./types.ts";

/** The carriage of an item a driven pull request may carry: none for one already in pr_open, which keeps its existing handling whichever pull request links it. */
export function carriageOf(
  item: ClaimedItem,
  input: PickupInput,
  pr: LaunchPrReading,
): Carriage {
  if (input.prOpen !== undefined && inPrOpen(item, input.prOpen)) {
    return { kind: "none" };
  }
  return readCarriage(
    item,
    input.prOpen?.carried,
    pr.read.kind === "open" ? pr.read.pr.number : undefined,
  );
}

/** A claimed item with no session and nothing to ask: quiet until `dispatch.stalled_after`, then relaunched in its tree or reported as stalled. */
export function planIdle(
  item: ClaimedItem,
  input: PickupInput,
  plan: PickupPlan,
  seen: {
    held: Holding;
    pr: LaunchPrReading;
    latest: ReturnType<typeof latestPickupFor>;
  },
): void {
  const since = input.idleSince.get(item.key) ?? input.nowMs;
  const idle = input.nowMs - since;
  if (idle < input.section.stalledAfterMs) {
    plan.quiet.push({
      target: item.key,
      class: "claimed-idle",
      why: `in ${item.state} with no running session for ${minutes(idle)}; reported as stalled after ${minutes(input.section.stalledAfterMs)}`,
    });
    return;
  }
  const unreadFor =
    input.prOpen?.prs === null
      ? input.nowMs - (input.prUnreadSince ?? input.nowMs)
      : null;
  if (unreadFor !== null && unreadFor < input.section.stalledAfterMs) {
    plan.quiet.push({
      target: item.key,
      class: "claimed-unread",
      standingNoticeKey: `${input.slug} ${stalledPickupKey(item.key, since)}`,
      why: "open pull requests did not read this tick; whether one carries the claim cannot be told",
    });
    return;
  }
  const step = relaunchStep(item, seen.latest, input);
  if (relaunched(step, item.key, plan)) return;
  plan.actions.push(
    stalledPickup(
      item,
      input,
      seen.held,
      since,
      seen.pr,
      step.kind === "stall" ? step.note : null,
      unreadFor,
    ),
  );
}

function stalledPickupKey(key: string, since: number): string {
  return `${key} stalled, idle since ${isoFromMs(since)}`;
}

/** The stall need of a claimed item idle past `dispatch.stalled_after`, naming its launch's pull request where one is open. */
export function stalledPickup(
  item: ClaimedItem,
  input: PickupInput,
  held: Holding,
  since: number,
  pr: LaunchPrReading,
  treeNote: string | null,
  unreadFor: number | null,
): Action {
  const idle = input.nowMs - since;
  const carriage = carriageOf(item, input, pr);
  const notes = [
    unreadFor === null
      ? stallNote(pr)
      : `open pull requests have been unread for ${minutes(unreadFor)}`,
    unreadFor === null && carriage.kind === "stall" ? carriage.note : null,
    treeNote,
  ].filter((n): n is string => n !== null);
  const note = notes.length === 0 ? null : notes.join("; ");
  const ended = recoverableClaimNeed(
    input.slug,
    item,
    latestPickupFor(item.key, input.launches),
    note,
  );
  if (ended !== null)
    return pr.read.kind === "open"
      ? {
          ...ended,
          evidence: { ...ended.evidence, pullRequest: pr.read.pr.url },
        }
      : ended;
  const latest = pickupsOf(item.key, input.launches).at(-1);
  const wait =
    latest?.record.testLockWait === undefined ? "" : `; ${endedHow(latest)}`;
  const reason = `stalled pickup: in ${item.state} with no running session for ${minutes(idle)} (dispatch.stalled_after ${minutes(input.section.stalledAfterMs)}); a person settles it${note === null ? "" : `; ${note}`}${wait}`;
  return {
    stage: "notify",
    target: item.key,
    record: "tracker",
    reason,
    evidence: {
      title: item.title,
      state: item.state,
      idleSince: isoFromMs(since),
      ...reportEvidence(latest?.report),
      ...(held.kind === "free" && held.evidence !== null
        ? { finishedSessions: held.evidence }
        : {}),
      ...(pr.read.kind === "open" ? { pullRequest: pr.read.pr.url } : {}),
      ...(item.updatedAt === undefined
        ? {}
        : { claimUpdatedAt: item.updatedAt }),
    },
    cause: "stalled",
    notice: pickupNotice(
      input.slug,
      stalledPickupKey(item.key, since),
      `${item.key} (${item.title}): ${reason}`,
    ),
  };
}
