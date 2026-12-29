// Scope: what a row says of a repair round that has been held back for an hour
// or more, and of the one more round that a person asked for. Each sentence
// about a round held back names the reason, since when, who can end it and how.
// None names a machine: whoever may read the row may read them all.
import { MAX_ROUNDS } from "../../drives/round.ts";
import type { HeldReason } from "../../storage/held-back.ts";
import type { WorkItem } from "../../storage/index.ts";
import type { AskedRoundView } from "../../storage/one-more-round.ts";
import { minute } from "./attempt-facts.ts";
import { isLiveAttempt } from "./merge-facts.ts";

/** The most that one of these sentences takes. A row has room for it beside
 * either the request for one more round or since when Jig has not read the pull
 * request. */
export const HELD_BACK_LENGTH = 120;

const askOr = (mayAsk: boolean, other: string) =>
  mayAsk ? `ask for one more or ${other}` : other;

/** A reason that is new here also needs its row in the Hub's README: in "What a
 * repair round can wait for" when a decision names it, else in "What else can
 * hold a repair round back". */
export const HELD_BACK: Readonly<
  Record<HeldReason, (since: string, mayAsk: boolean) => string>
> = {
  working: (since) =>
    `Another attempt has held the next repair round back since ${since}; a person can stop it in Work.`,
  unsettled: (since) =>
    `The next repair round has waited since ${since} to learn how a write ended; if Jig can’t, a person is asked.`,
  evidence: (since) =>
    `The next repair round has waited since ${since} for full evidence from GitHub; Jig keeps asking by itself.`,
  checks: (since) =>
    `The next repair round has waited since ${since} for this commit’s checks; a person can rerun them on GitHub.`,
  reviewer: (since) =>
    `The next repair round has waited since ${since} for this commit’s reviewer; a person can ask it on GitHub.`,
  "reviewer-silent": (since) =>
    `The next repair round has waited since ${since} for the reviewer to report; whoever runs it must repair it.`,
  "earlier-line": (since) =>
    `An earlier Jig release has held repair rounds back since ${since}; whoever runs it has to end its work here.`,
  "base-red": (since) =>
    `The next repair round has waited since ${since} for a check to pass on the base; somebody has to repair it.`,
  "unrelated-check": (since) =>
    `A failed check outside this change has held repairs back since ${since}; a person can run it again or push.`,
  "comparison-refused": (since) =>
    `A machine refused this head and base as moved; repairs have waited since ${since} for a person to push.`,
  "conflict-gone": (since) =>
    `GitHub reports a conflict that Jig can’t find; repairs have waited since ${since} for a person to push.`,
  "round-limit": (since, mayAsk) =>
    `Jig used its ${MAX_ROUNDS} rounds for this; since ${since} a person has to ${askOr(mayAsk, "push a commit")}.`,
  "no-progress": (since, mayAsk) =>
    `Two repair rounds left the commit as it was; since ${since} a person has to ${askOr(mayAsk, "push")}.`,
  "refused-at-source": (since) =>
    `Machines find this held or closed on GitHub, but Jig does not; since ${since} a person has to push a commit.`,
  due: (since) =>
    `A repair round is due since ${since}; whoever runs the machines has to free or connect one for it.`,
  "machines-outdated": (since) =>
    `Every machine has needed an update for this conflict since ${since}; whoever runs one has to install it.`,
  stop: (since) =>
    `A stop has held the next repair round back since ${since}; a person can release it in Work.`,
  hold: (since) =>
    `A hold has held the next repair round back since ${since}; a person can release it in Work.`,
  "hold-label": (since) =>
    `A hold label has held the next repair round back since ${since}; a person can take it off on GitHub.`,
  "hold-policy": (since) =>
    `Unreadable hold labels have held repairs back since ${since}; a person has to repair .config/jig.yaml.`,
  "other-base": (since) =>
    `The changed base branch has held repairs back since ${since}; a person can set the old one on GitHub.`,
};

const ASKED: Readonly<Record<AskedRoundView["state"], string>> = {
  started: "has started",
  ended: "has started and ended",
  read: "waits until Jig has read the pull request from GitHub again",
  machine: "waits for a machine to take it",
  "other-attempt": "waits until another attempt has ended",
  held: "waits until what holds the pull request is lifted",
  waits: "has not started yet",
  "not-needed":
    "is not needed: Jig read the pull request again and found nothing to repair",
  "new-commit": "did not start, because a new commit came first",
  unstarted: "ended without a start",
  stopped: "did not start, because a stop came first",
};

/** Where the one more round stands that a person asked for. */
export function askedRoundText({ repair }: WorkItem): string[] {
  const asked = repair?.asked;
  if (!asked) return [];
  const again =
    asked.state === "unstarted" && repair.oneMoreRound !== undefined
      ? "; a person can ask again"
      : "";
  return [
    `One more round, asked for at ${minute(asked.atMs)}, ${ASKED[asked.state]}${again}.`,
  ];
}

/** Why no machine may take the work now, where its order says so. */
const refusalOf = ({ attempt, offeredUntilMs, order }: WorkItem) =>
  attempt?.terminal !== null && offeredUntilMs === undefined
    ? order?.baseRefusal
    : undefined;

const OUTDATED = "Every machine needs an update before it can take this";
const SETTINGS = "Jig could not use base-branch settings";
const DUE_TEXT = "No machine took the repair round that is due";
/** What holds a due round back, for Work, Merge and the Inbox card. */
export function dueCard(work: WorkItem, max?: number, full?: string) {
  const { heldBack, repair } = work;
  const isDue =
    heldBack?.reason === "due" || heldBack?.reason === "machines-outdated";
  if (!isDue || repair?.asked?.state === "read") return undefined;
  if (max !== undefined && (!full || full.length <= max)) return undefined;
  const at = (card: string, who: string) =>
    max ? `${card} since ${minute(heldBack.sinceMs)}; ${who}` : card;
  const cause = refusalOf(work);
  if (cause?.includes("needs an update"))
    return at(OUTDATED, "whoever runs one has to install it.");
  if (cause?.includes("allowed_providers serves"))
    return "No agent allowed by dispatch.allowed_providers serves this";
  if (cause) return at(SETTINGS, "a person can check .config/jig.yaml.");
  return heldBack.reason === "machines-outdated" ? OUTDATED : DUE_TEXT;
}
const heldBackCause = (work: WorkItem) => dueCard(work) && refusalOf(work);

/** The refusal by itself, unless it stands with what holds the round back. */
export function refusalText(work: WorkItem): string[] {
  const refusal = heldBackCause(work) ? undefined : refusalOf(work);
  return refusal ? [refusal] : [];
}

/** What has held the next round back for an hour or more. The line of an
 * attempt that runs says that itself, and so does a request that waits for a
 * read. */
export function heldBackText(work: WorkItem, nowMs: number): string[] {
  const { heldBack, repair } = work;
  if (
    !heldBack ||
    repair?.asked?.state === "read" ||
    (heldBack.reason === "working" && isLiveAttempt(work, nowMs))
  )
    return [];
  const { reason, sinceMs } = heldBack;
  const cause = heldBackCause(work);
  if (cause) return [`${cause} Repairs have waited since ${minute(sinceMs)}.`];
  return [
    HELD_BACK[reason](minute(sinceMs), repair?.oneMoreRound !== undefined),
  ];
}

/** The same after the sentence with which a wait for the base branch goes to a
 * person. The Inbox knows that wait by its sentence. */
export const redBaseSince = ({ heldBack }: WorkItem): string[] =>
  heldBack?.reason === "base-red"
    ? [
        `It has waited since ${minute(heldBack.sinceMs)}; somebody has to repair the base.`,
      ]
    : [];
