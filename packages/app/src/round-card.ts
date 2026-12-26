// Scope: the Inbox card of a pull request whose repair rounds stopped: why they
// stopped, and ONE pure rule deciding title, guidance, buttons, and receipt
// from item occurrence, request occurrence/state, Work row, access, and pause.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { namedWork, standingWaitOf, STOP_NEXT } from "./standing-wait-card.ts";

/** What a request for one more round names. The Hub sends it as the item's
 * occurrence only while one more round could start. */
export const oneMoreRoundOf = ({
  occurrenceId,
}: ViewerInboxItem): string | undefined =>
  occurrenceId?.startsWith("one-more-round:") ? occurrenceId : undefined;

/** Why the rounds stopped, by how the item's summary begins. A read that lacks
 * evidence can follow a limit, and the summary does not say so: those words
 * claim nothing about earlier repairs. */
const STOPPED: readonly (readonly [string, string])[] = [
  [
    "Two repair rounds made no progress",
    "The repair rounds stopped because two in a row left the commit as it was.",
  ],
  [
    "Repair limit reached",
    "The repair rounds stopped because this pull request used all the rounds it gets.",
  ],
  [
    "Machines find it held or closed",
    "The repair rounds stopped because machines keep finding this pull request held or closed on GitHub, but Jig does not.",
  ],
  [
    "The checks did not finish in time",
    "The repair rounds stopped because the checks of this commit did not finish in time.",
  ],
  [
    "The reviewer did not report in time",
    "The repair rounds stopped because the reviewer of this commit did not report in time.",
  ],
  [
    "Jig did not get enough evidence in time",
    "Jig could not read enough of this pull request from GitHub in time, so it cannot tell whether a repair is needed until it reads the pull request again.",
  ],
];
const NO_REASON = "The repair rounds stopped, and Jig recorded no reason.";

/** Since when Jig could not read enough, where that is the reason. */
const UNREAD =
  /^Jig could not read enough of it from GitHub since (\d{4}-\d\d-\d\d)T(\d\d:\d\d)[\d:.]*Z/;
const unreadSince = ({ summary }: ViewerInboxItem): string | undefined => {
  const [, day, minute] = UNREAD.exec(summary) ?? [];
  return day && `${day} ${minute} UTC`;
};

export const isUnread = (item: ViewerInboxItem): boolean =>
  unreadSince(item) !== undefined;

export function roundsStopped(item: ViewerInboxItem): string {
  const since = unreadSince(item);
  if (since)
    return `Jig could not read enough of this pull request from GitHub since ${since}, so it cannot tell whether a repair is needed until it reads the pull request again.`;
  return (
    STOPPED.find(([start]) => item.summary.startsWith(start))?.[1] ?? NO_REASON
  );
}

export const ROUND_NO_ACCESS =
  "Your access does not allow this here. Someone who may act on this repository has to.";

export const ROUND_PENDING =
  "Your request is waiting on Jig. Check its status below.";

export const ROUND_SETTLED =
  "Jig finished this request. Check its status below.";

export const ROUND_PAUSED =
  "Jig is paused and takes no requests until it recovers.";

export const ROUND_NOT_LIVE = "Waiting for Jig.";

export const ROUND_ROW_LOADING =
  "Waiting for this pull request’s work record from Jig.";

export const ROUND_ROW_MISSING =
  "This pull request’s work record is not available here. Open the pull request on GitHub, or reload the page.";

export const roundNext = (item: ViewerInboxItem): string =>
  oneMoreRoundOf(item)
    ? `One more round makes Jig read the pull request from GitHub again and, if this commit still needs a repair, offer exactly one more round. ${STOP_NEXT}`
    : `Jig cannot start another round as things stand. Open the pull request on GitHub, push a new commit, or stop the rounds. ${STOP_NEXT}`;

/** The two presses of this card, in the words of `HubActions`. */
export const ROUND_PRESSES = {
  retry: {
    open: "One more round",
    ask: "Ask Jig for exactly one more repair round for this commit? It reads the pull request from GitHub first, and starts no round if nothing needs a repair.",
    send: "Ask for one round",
  },
  stop: {
    open: "Stop here",
    ask: "Stop here? Jig starts no more work on this pull request and does not merge it until a person releases the stop in Work.",
    send: "Stop the rounds",
  },
} as const;

export type RoundRequestState =
  | "none"
  | "sending"
  | "unknown"
  | "recorded"
  | "applied"
  | "rejected"
  | "expired"
  | "superseded";

export type RoundWorkRowState = "not-loaded" | "missing" | "there";

export type RoundButton =
  | "One more round"
  | "Stop here"
  | "Repeat the same request"
  | "Check outcome";

export type RoundReceiptKind =
  | "none"
  | "recorded"
  | "applied"
  | "rejected"
  | "expired"
  | "superseded"
  | "decision-receipt";

export interface RoundCardInput {
  readonly item: ViewerInboxItem;
  /** The occurrence shown by the item (defaults to occurrenceId ?? inboxId). */
  readonly itemOccurrence?: string | undefined;
  /** The occurrence the tracked request was sent for, if any. */
  readonly requestOccurrence?: string | undefined;
  /** State of that tracked request (`unknown` and `recorded` are waiting). */
  readonly requestState: RoundRequestState;
  /** Availability of the item's Work row. */
  readonly workRow: RoundWorkRowState;
  /** Viewer may operate this repository as a human principal. */
  readonly mayOperate: boolean;
  /** Hub is currently paused. */
  readonly hubPaused: boolean;
  /** Live stream is ready to take requests (default true). */
  readonly live?: boolean | undefined;
  /** Hub supports `request.show` for `Check outcome` (default true). */
  readonly canCheckOutcome?: boolean | undefined;
  /** Item is saved on device, not yet confirmed by the Hub (default false). */
  readonly kept?: boolean | undefined;
  /** Item left the Inbox and is shown under Recent outcomes (default false). */
  readonly over?: boolean | undefined;
}

export interface RoundCardPresentation {
  /** True only when the title asks and both round buttons are shown and pressable. */
  readonly ask: boolean;
  /** Exact title for both the Inbox list row and the opened card heading. */
  readonly title: string;
  /** Exact guidance line (undefined when `kept` or `over`). */
  readonly guidance: string | undefined;
  /** Exact buttons shown and pressable right now (never disabled). */
  readonly buttons: readonly RoundButton[];
  /** Whether quick round buttons (`One more round` / `Stop here`) are shown. */
  readonly showQuick: boolean;
  /** Whether the tracked request belongs to `itemOccurrence`. */
  readonly requestMatches: boolean;
  /** Receipt / recorded outcome belonging to `itemOccurrence`. */
  readonly receipt: RoundReceiptKind;
}

/** Map a HubActions intent state string to a typed `RoundRequestState`. */
export function toRoundRequestState(
  state: string | undefined,
): RoundRequestState {
  switch (state) {
    case "sending":
    case "unknown":
    case "recorded":
    case "applied":
    case "rejected":
    case "expired":
    case "superseded":
      return state;
    default:
      return "none";
  }
}

/** A Work row may reflect a pending stop as applied only while the request is
 * still waiting (`recorded` or `unknown`), never while `sending` and never over
 * an explicit terminal outcome from the Hub. */
export const canRowReflectIntent = (state: string): boolean =>
  state === "recorded" || state === "unknown";

/** What a stopped-repair card is called, across all four `round:` variants. */
export function roundItemTitle(
  item: ViewerInboxItem,
  ask: boolean,
  canStart: boolean,
): string {
  const wait = standingWaitOf(item, { ask, canStart });
  if (wait) return wait.title;
  const read = /^(.+?)(?: outcome unknown for |: )(.+)$/s.exec(item.summary);
  if (!read) return item.summary;
  const [, , rawName = ""] = read;
  const { ref, title } = namedWork(rawName);
  const name = title ? `“${title}”` : ref;
  const asks = ask && canStart;
  if (isUnread(item))
    return asks ? `Read ${name} again?` : `Jig could not read ${name} in full`;
  return asks
    ? `Repairs stopped on ${name}: one more round, or stop?`
    : `Repairs stopped on ${name}`;
}

function roundActionGuidance(item: ViewerInboxItem, canStart: boolean): string {
  if (canStart)
    return `One more round makes Jig read the pull request from GitHub again and, if this commit still needs a repair, offer exactly one more round. ${STOP_NEXT}`;
  return (
    standingWaitOf(item, { ask: false, canStart: false })?.next ??
    `Jig cannot start another round as things stand. Open the pull request on GitHub, push a new commit, or stop the rounds. ${STOP_NEXT}`
  );
}

function requestPresentation(
  plainTitle: string,
  state: Exclude<RoundRequestState, "none">,
  hubPaused: boolean,
  live: boolean,
  canCheckOutcome: boolean,
): RoundCardPresentation {
  if (
    state === "applied" ||
    state === "rejected" ||
    state === "expired" ||
    state === "superseded"
  ) {
    return {
      ask: false,
      title: plainTitle,
      guidance: ROUND_SETTLED,
      buttons: [],
      showQuick: false,
      requestMatches: true,
      receipt: state,
    };
  }
  const receipt: RoundReceiptKind = state === "recorded" ? "recorded" : "none";
  if (hubPaused || !live) {
    return {
      ask: false,
      title: plainTitle,
      guidance: hubPaused ? ROUND_PAUSED : ROUND_NOT_LIVE,
      buttons: [],
      showQuick: false,
      requestMatches: true,
      receipt,
    };
  }
  const buttons: readonly RoundButton[] =
    state === "unknown"
      ? ["Repeat the same request"]
      : state === "recorded" && canCheckOutcome
        ? ["Check outcome"]
        : [];
  return {
    ask: false,
    title: plainTitle,
    guidance: ROUND_PENDING,
    buttons,
    showQuick: false,
    requestMatches: true,
    receipt,
  };
}

function openCardPresentation(
  item: ViewerInboxItem,
  plainTitle: string,
  canStart: boolean,
  workRow: RoundWorkRowState,
  hubPaused: boolean,
  live: boolean,
): RoundCardPresentation {
  if (hubPaused || !live || workRow !== "there") {
    const guidance = hubPaused
      ? ROUND_PAUSED
      : !live
        ? ROUND_NOT_LIVE
        : workRow === "not-loaded"
          ? ROUND_ROW_LOADING
          : ROUND_ROW_MISSING;
    return {
      ask: false,
      title: plainTitle,
      guidance,
      buttons: [],
      showQuick: false,
      requestMatches: false,
      receipt: "none",
    };
  }
  const title = roundItemTitle(item, canStart, canStart);
  return {
    ask: canStart && title !== plainTitle,
    title,
    guidance: roundActionGuidance(item, canStart),
    buttons: canStart ? ["One more round", "Stop here"] : ["Stop here"],
    showQuick: true,
    requestMatches: false,
    receipt: "none",
  };
}

/** Single pure rule for every stopped-repair (`round:`) Inbox card. Title,
 * guidance, buttons, receipt, and repaint checks all read this answer. */
export function roundCardState(input: RoundCardInput): RoundCardPresentation {
  const itemOccurrence =
    input.itemOccurrence ?? input.item.occurrenceId ?? input.item.inboxId;
  const canStart = itemOccurrence.startsWith("one-more-round:");
  const requestMatches =
    input.requestState !== "none" &&
    input.requestOccurrence !== undefined &&
    input.requestOccurrence === itemOccurrence;
  const activeState: RoundRequestState = requestMatches
    ? input.requestState
    : "none";
  const plainTitle = roundItemTitle(input.item, false, canStart);

  if (input.over) {
    return {
      ask: false,
      title: plainTitle,
      guidance: undefined,
      buttons: [],
      showQuick: false,
      requestMatches,
      receipt:
        requestMatches && activeState !== "sending" && activeState !== "unknown"
          ? "decision-receipt"
          : "none",
    };
  }
  if (input.kept) {
    return {
      ask: false,
      title: plainTitle,
      guidance: undefined,
      buttons: [],
      showQuick: false,
      requestMatches: false,
      receipt: "none",
    };
  }
  if (!input.mayOperate) {
    return {
      ask: false,
      title: plainTitle,
      guidance: ROUND_NO_ACCESS,
      buttons: [],
      showQuick: false,
      requestMatches: false,
      receipt: "none",
    };
  }
  const live = input.live ?? true;
  if (activeState !== "none") {
    return requestPresentation(
      plainTitle,
      activeState,
      input.hubPaused,
      live,
      input.canCheckOutcome ?? true,
    );
  }
  return openCardPresentation(
    input.item,
    plainTitle,
    canStart,
    input.workRow,
    input.hubPaused,
    live,
  );
}

/** Composite map key scoping stopped-repair intents and errors to one occurrence. */
export const roundIntentKey = (inboxId: string, occurrence: string): string =>
  `${inboxId}\0${occurrence}`;

/** Remove entries keyed by `roundIntentKey` whose item left the Inbox or moved
 * to another occurrence, skipping entries that `keep` preserves (e.g. in flight). */
export function pruneStaleRoundKeys<T>(
  map: Map<string, T>,
  inbox: ReadonlyMap<string, ViewerInboxItem>,
  keep: (value: T) => boolean = () => false,
): void {
  for (const [key, value] of map) {
    if (keep(value)) continue;
    const sep = key.indexOf("\0");
    if (sep === -1) continue;
    const inboxId = key.slice(0, sep);
    const occurrence = key.slice(sep + 1);
    const item = inbox.get(inboxId);
    if (!item || (item.occurrenceId ?? item.inboxId) !== occurrence)
      map.delete(key);
  }
}
