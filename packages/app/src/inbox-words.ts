// Scope: what an Inbox item is called, why it waits and what settles it, in
// words. The Hub sends one summary per item; one this app cannot take apart is
// shown as it came, so an older or newer Hub is still readable.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { words } from "./dom.ts";
import { asksHub, workOf } from "./hub-question.ts";
import { isUnread, roundNext, roundsStopped } from "./round-card.ts";
import { namedWork, standingWaitOf } from "./standing-wait-card.ts";

/** Each kind of item, told apart by its category, its ID and its summary. */
export const KINDS = [
  "question",
  "unknown-merge",
  "unknown-launch",
  "unknown-write",
  "publication",
  "changes-requested",
  "approval",
  "merge-decision",
  "merge-ready",
  "review-asked",
  "refused",
  "hold",
  "hold-result",
  "round",
  "base-red",
  "followup",
  "followup-manual",
  "away",
  "away-write",
  "exhausted",
] as const;
export type Kind = (typeof KINDS)[number];

/** Begins the ID of an item that this page makes of a review asked of the
 * person: inbox-pulls.ts. */
export const REVIEW_ASKED = "review-asked:";

/** A ready work row whose Inbox item was absent from the feed. */
export const READY_FROM_WORK = "merge-ready-row:";

/** Whether this page drew the item from the row of its pull request. */
export const isFromRow = (inboxId: string): boolean =>
  inboxId.startsWith(REVIEW_ASKED) || inboxId.startsWith(READY_FROM_WORK);

const reviewKind = (summary: string): Kind =>
  summary.startsWith("Changes requested")
    ? "changes-requested"
    : summary.startsWith("Approval needed")
      ? "approval"
      : "merge-decision";

const HANDED_OFF = [
  "refused",
  "hold",
  "round",
  "base-red",
  "away",
  "followup-manual",
  "followup",
  "exhausted",
] as const;

function handedOffKind(inboxId: string, summary: string): Kind | undefined {
  const kind = HANDED_OFF.find((prefix) => inboxId.startsWith(`${prefix}:`));
  // A stop gives up an unpublished result, but settles no write.
  if (kind === "away" && summary.startsWith("Machine away with a write "))
    return "away-write";
  if (kind === "hold" && summary.startsWith("Follow-up result held"))
    return "hold-result";
  return kind;
}

export function kindOf({
  category,
  inboxId,
  summary,
}: ViewerInboxItem): Kind | undefined {
  switch (category) {
    case "needs-decision":
      return "question";
    case "escalated-effect":
      if (inboxId.startsWith("merge-escalation:")) return "unknown-merge";
      return summary.startsWith("Agent launch ")
        ? "unknown-launch"
        : "unknown-write";
    case "review-ready":
      if (inboxId.startsWith(REVIEW_ASKED)) return "review-asked";
      return inboxId.startsWith("pull-review:")
        ? reviewKind(summary)
        : "publication";
    case "merge-ready":
      return "merge-ready";
    case "budget-exhausted":
      return handedOffKind(inboxId, summary);
  }
}

interface Words {
  readonly label: string;
  /** The title as a question about `name`; `lead` is how the summary began. */
  readonly ask: (name: string, lead: string) => string;
  readonly why: string;
  /** What to do, or what the press on this card leads to. */
  readonly next: string;
}

const lowerFirst = (text: string) =>
  `${text.slice(0, 1).toLowerCase()}${text.slice(1)}`;

const texts: Readonly<
  Record<Exclude<Kind, "question" | "round">, Words> & {
    /** Its other words depend on the item: round-card.ts. */
    round: Pick<Words, "label" | "ask">;
  }
> = {
  "unknown-merge": {
    label: "Unknown merge",
    ask: (name) => `Did ${name} merge?`,
    why: "Jig could not confirm whether this merge completed on GitHub.",
    next: "Open it in Merge to check GitHub and acknowledge the outcome.",
  },
  "unknown-launch": {
    label: "Unknown launch",
    ask: (name) => `Is the agent for ${name} still running?`,
    why: "Jig could not confirm whether this agent stopped.",
    next: "Wait for its machine to reconnect and verify it, or ask whoever runs the hub to revoke the machine and resolve it with resolve-effect.",
  },
  "unknown-write": {
    label: "Unknown write",
    ask: (name, lead) => `Did the ${lowerFirst(lead)} for ${name} arrive?`,
    why: "The connection ended before Jig heard whether this write succeeded. Until that is settled, Jig holds this work and sends nothing twice.",
    next: "Jig looks at the destination again and shows you what is there. Your answer is recorded with your name. If it did not arrive, Jig may offer the same write to a machine once more.",
  },
  publication: {
    label: "Needs approval",
    ask: (name, lead) =>
      lead.startsWith("Conflict resolution")
        ? `Publish the conflict resolution for ${name}?`
        : lead.startsWith("Repair round")
          ? `Publish the repair of ${name}?`
          : `Publish ${name}?`,
    why: "An agent prepared this change. It stays on its machine until a person approves it.",
    next: "After you press Publish, the machine that prepared it pushes this commit and opens a draft pull request. Nothing is merged.",
  },
  "changes-requested": {
    label: "Changes requested",
    ask: (name) => `Settle the changes requested on ${name}?`,
    why: "A reviewer requested changes on this pull request and no automatic repair is running.",
    next: "Open it in Merge to review the feedback.",
  },
  approval: {
    label: "Approval needed",
    ask: (name) => `Approve ${name}?`,
    why: "This pull request needs an approval on GitHub before it can merge.",
    next: "Open it in Merge to review and approve it.",
  },
  "merge-decision": {
    label: "Merge needs decision",
    ask: (name) => `May ${name} merge?`,
    why: "This pull request is blocked on a person’s decision before it can merge.",
    next: "Open it in Merge to inspect it.",
  },
  "merge-ready": {
    label: "Ready to merge",
    ask: (name) => `Merge ${name}?`,
    why: "Its checks and review requirements are met for this commit.",
    next: "If this commit can be merged now, a Merge button stands below. It shows the commit and asks you to confirm. Jig then asks a machine to merge it on GitHub.",
  },
  "review-asked": {
    label: "Review requested",
    ask: (name) => `Review ${name}?`,
    why: "Your review was asked for on this pull request.",
    next: "Open it on GitHub to review it. Once GitHub no longer waits for your review, it leaves this list.",
  },
  refused: {
    label: "Publication refused",
    ask: (name) => `Release ${name}?`,
    why: "Its machine could not publish the result and a person has to decide. Jig holds this work until then.",
    next: "After you press Release, this hold ends and any other hold or stop stays. If none is left, Jig may offer this work to a machine again.",
  },
  hold: {
    label: "Follow-up on hold",
    ask: (name) => `Release ${name}?`,
    why: "This pull request is merged, and a person’s hold stops its follow-up from starting.",
    next: "After you press Release, this hold ends and any other hold or stop stays. If none is left, Jig may let a machine begin the follow-up.",
  },
  "hold-result": {
    label: "Follow-up on hold",
    ask: (name) => `Release ${name}?`,
    why: "This pull request is merged, and a person’s hold stops its finished follow-up result from being published.",
    next: "After you press Release, this hold ends and any other hold or stop stays. If none is left, its machine can publish the finished follow-up result.",
  },
  round: {
    label: "Repair handed off",
    ask: (name) => `Repairs stopped on ${name}`,
  },
  // standing-wait-card.ts names the check and the branch where it can.
  "base-red": {
    label: "Check red on the base branch",
    ask: (name) => `Fix the base branch of ${name}?`,
    why: "A check fails on the base branch too, so Jig waits for it to pass there. As far as Jig knows, nothing is wrong with the pull request itself.",
    next: "Get the check to pass on the base branch. There is nothing to press here.",
  },
  away: {
    label: "Machine away",
    ask: (name) => `Wait for the machine that holds ${name}?`,
    why: "This machine finished work that it has not published, and its lease on the work ended over an hour ago. Only that machine holds the result, so Jig starts nothing in its place.",
    next: "Bring the machine back. If this item stays, the result can only be given up: open the work, choose Stop under More requests, and release the stop once Work shows that the attempt ended. Jig can then try again while attempts remain.",
  },
  "away-write": {
    label: "Machine away",
    ask: (name) => `Wait for the machine that worked on ${name}?`,
    why: "Jig could not confirm whether a write of this machine succeeded, and its lease on the work ended over an hour ago. Until that write is settled, Jig starts nothing more for this work, and its pull request gets no repair.",
    next: "Bring the machine back. If it never returns, ask whoever runs the hub to revoke the machine and then resolve the write with resolve-effect. Stop does not settle the write.",
  },
  "followup-manual": {
    label: "Follow-up handed off",
    ask: (name) => `Check the follow-up of ${name}?`,
    why: "The follow-up needs a person to check what happened.",
    next: "Open it in Work to review the evidence.",
  },
  followup: {
    label: "Follow-up handed off",
    ask: (name) => `Retry the follow-up of ${name}?`,
    why: "Automatic follow-up retries are exhausted.",
    next: "After you press Retry, Jig may offer one more attempt to a machine. It may not start at once.",
  },
  exhausted: {
    label: "Attempts spent",
    ask: (name) => `Try ${name} again?`,
    why: "No automatic attempts remain for this item.",
    next: "After you press Retry, Jig may offer one more attempt to a machine. It may not start at once.",
  },
};

/** The next step on a ready pull request's card once the Hub's answer brings
 * no button. */
export const mergeWithheld = {
  stated:
    "There is no Merge button for this commit now. What stands below says why.",
  facts:
    "Jig has no fresh facts from GitHub about this pull request, so there is no Merge button now. Until they are read, look on GitHub.",
};

/** What such a card is called in place of its question. */
export function withheldTitleOf(
  item: ViewerInboxItem,
  why: keyof typeof mergeWithheld,
): string {
  const { ref, title } = parts(item.summary) ?? { ref: item.summary };
  const name = title ? `“${title}”` : ref;
  return why === "facts"
    ? `${name} waits for fresh facts from GitHub`
    : `${name} can’t be merged here now`;
}

const ROUND_NEXT =
  "After you press Publish, the machine that prepared it pushes this commit to the pull request and posts its replies, if it has any.";

/** `lead: PR #7 · title`, `lead outcome unknown for #7 · title` or
 * `Publication refused — reason (#7 · title)`, each also without a title. */
function parts(summary: string) {
  const read =
    /^(Publication refused) — .+? \(((?:PR #\d+|\S+)(?: · .+)?)\)$/s.exec(
      summary,
    ) ?? /^(.+?)(?: outcome unknown for |: )(.+)$/s.exec(summary);
  if (!read) return undefined;
  const [, lead = "", name = ""] = read;
  return { lead, title: undefined, ...namedWork(name) };
}

/** Why the host refused to publish, where the item says so. */
export const refusalOf = (item: ViewerInboxItem): string | undefined =>
  kindOf(item) === "refused"
    ? /^Publication refused — (.+?) \((?:PR #\d+|\S+)(?: · .+)?\)$/s.exec(
        item.summary,
      )?.[1]
    : undefined;

export function titleOf(item: ViewerInboxItem): string {
  const kind = kindOf(item);
  if (kind === undefined) return item.summary;
  if (kind === "question")
    return item.decision?.framing.call.question ?? item.summary;
  const wait = standingWaitOf(item);
  if (wait) return wait.title;
  const read = parts(item.summary);
  if (kind === "round" && read && isUnread(item))
    return `Jig could not read ${read.title ? `“${read.title}”` : read.ref} in full`;
  return read
    ? texts[kind].ask(read.title ? `“${read.title}”` : read.ref, read.lead)
    : item.summary;
}

const LABEL_MAX = 60;

export function labelOf(item: ViewerInboxItem): string {
  const kind = kindOf(item);
  if (kind === undefined) return "Decision";
  if (kind === "round" && isUnread(item)) return "Not fully read from GitHub";
  const label = standingWaitOf(item)?.label;
  if (label) return label;
  if (kind !== "question") return texts[kind].label;
  const named = words(item.decision?.framing.class ?? "Decision");
  // An agent may name the kind of its question as it likes.
  return named.length > LABEL_MAX ? `${named.slice(0, LABEL_MAX)}…` : named;
}

/** What the item is called beside its label: its question's name, or the
 * number of its work. */
export function refOf(item: ViewerInboxItem): string | undefined {
  const wait = standingWaitOf(item);
  if (wait) return wait.ref;
  if (item.category !== "needs-decision") return parts(item.summary)?.ref;
  // The Hub names a question after its attempt; a person knows the issue
  // or the pull request.
  return item.decision && asksHub(item)
    ? workOf(item.decision)
    : item.decision?.key;
}

export function whyOf(item: ViewerInboxItem): string | undefined {
  const kind = kindOf(item);
  if (kind === undefined) return undefined;
  const wait = standingWaitOf(item);
  if (wait) return wait.why;
  if (kind === "round") return roundsStopped(item);
  return kind === "question"
    ? item.decision?.framing.call.why
    : texts[kind].why;
}

/** Plain-language next step for an item that is not a structured question. */
export function nextOf(item: ViewerInboxItem): string {
  if (item.inboxId.startsWith(READY_FROM_WORK))
    return "Open it in Merges to review the exact commit and merge it.";
  const kind = kindOf(item);
  if (kind === undefined || kind === "question")
    return "Open the source to settle this one.";
  const next = standingWaitOf(item)?.next;
  if (next) return next;
  if (kind === "round") return roundNext(item);
  // Only an issue's own result opens a pull request.
  return kind === "publication" && item.workId.startsWith("pull:")
    ? ROUND_NEXT
    : texts[kind].next;
}
