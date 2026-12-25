// Scope: a question that an agent asked through the Hub (docs/adr/ADR-0036):
// what of it can be answered, who may, and what an answer leads to, in words.
// The agent's text is shown as the characters it is, and decides nothing.
import type {
  ViewerDecision,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import type { LiveState } from "./live-viewer.ts";

export type Option = ViewerDecision["framing"]["call"]["options"][number];

/** Whether the Hub takes the answer. A decision that a drive parked is
 * answered by a comment instead. */
export const asksHub = ({
  category,
  inboxId,
  decision,
}: ViewerInboxItem): boolean =>
  category === "needs-decision" &&
  (decision?.answerTo === "hub" || inboxId.startsWith("question:"));

/** The question as it can be answered, or why it cannot be here. */
export function hubDecision(
  item: ViewerInboxItem,
): { readonly decision: ViewerDecision } | { readonly fault: string } {
  const { decision } = item;
  if (!decision)
    return {
      fault:
        "Many questions wait, so Jig sends only the oldest in full. This one follows once some of those are answered.",
    };
  const { options, recommended } = decision.framing.call;
  const ids = new Set(options.map(({ id }) => id));
  return decision.answerTo === "hub" &&
    decision.occurrenceId === item.occurrenceId &&
    decision.questionDigest === item.questionDigest &&
    ids.size === options.length &&
    ids.has(recommended)
    ? { decision }
    : { fault: "The question's choices could not be verified." };
}

/** Whoever may operate the repository's work, as a person. */
export function mayAnswer({ authority }: LiveState): boolean {
  return (
    authority?.principalKind === "human" &&
    authority.capabilities.includes("work.operate") &&
    authority.capabilities.includes("work.read")
  );
}

/** Whether the page shows what the Hub holds now, so that a press can count. */
export const showsNow = ({ phase, current, kept }: LiveState): boolean =>
  phase === "live" && current && !kept;

/** What the asked work is called: the key of its issue, or the pull request
 * whose follow-up asks. */
export function workOf({ destination }: ViewerDecision): string | undefined {
  if (destination.kind === "pull") return `PR #${destination.prNumber}`;
  if (destination.kind !== "issue") return undefined;
  const { issueKey } = destination.issueRef;
  return /^\d+$/.test(issueKey) ? `#${issueKey}` : issueKey;
}

/** The attempt that ended with this question. */
export function askedBy({ key }: ViewerDecision): number | undefined {
  const [, number] = /^question-([1-9]\d*)$/.exec(key) ?? [];
  return number === undefined ? undefined : Number(number);
}

/** Whether an option keeps the work held in the name of whoever chooses it. */
export const holdsWork = ({ next = "pass" }: Option): boolean =>
  next !== "pass";

/** What sending the answer does, and what it does not. */
export function consequences(
  option: Option,
  item: ViewerInboxItem,
  row: ViewerRowUpdate | undefined,
): string[] {
  const work = (item.decision && workOf(item.decision)) ?? "this work";
  const others = (row?.holds ?? []).some(
    ({ holdId }) => holdId !== item.occurrenceId,
  );
  if (holdsWork(option))
    return [
      option.next === "person"
        ? `Jig records your answer and leaves the next step on ${work} to a person.`
        : `Jig records your answer and keeps ${work} on hold.`,
      "The hold is in your name. No attempt starts until someone releases it in Work, and the next one then gets your answer.",
    ];
  return [
    `Jig records your answer and ends this question’s hold. Another attempt on ${work} gets it once a machine is free and nothing else keeps the work back.`,
    others
      ? "Another hold or stop on this work stays, so nothing starts until that is released too."
      : "Nothing else on the work is released.",
  ];
}

/** Whether the question's own hold is in force, as the work's row says. */
export const stillHeld = (
  { occurrenceId }: ViewerInboxItem,
  row: ViewerRowUpdate | undefined,
): boolean => (row?.holds ?? []).some(({ holdId }) => holdId === occurrenceId);

const settled = new Set(["closed", "merged"]);

/** Why an open card's question no longer waits, as far as the Hub tells. */
export function endedText(
  { decision }: ViewerInboxItem,
  row: ViewerRowUpdate | undefined,
): string {
  // A follow-up asks about a merge, which nothing that happens later changes.
  if (decision?.destination.kind === "pull")
    return "This question no longer waits for an answer. It was answered elsewhere, someone released its hold, or it left your view. No answer from this page was recorded.";
  const why =
    row && !settled.has(row.state)
      ? "It was answered elsewhere, its issue changed, or someone released its hold."
      : "Its issue was closed or left your view.";
  return `This question no longer waits for an answer. ${why} No answer from this page was recorded.`;
}
