// Scope: the words of an Inbox card about a wait that no repair round can end:
// a check that is red on the base branch, a check that fails for a reason
// outside the change, and a commit or base that a machine found moved.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";

export const STOP_NEXT =
  "Stop here ends the rounds until a person releases the stop in Work.";

interface WaitWords {
  /** Undefined where the item's kind has the label: inbox-words.ts. */
  readonly label?: string;
  /** What the work is called beside the label, where the item says so. */
  readonly ref: string | undefined;
  readonly title: string;
  readonly why: string;
  /** Undefined while one more round could start: round-card.ts says that. */
  readonly next: string | undefined;
}

/** `PR #7 · title`, also without the title. */
export function namedWork(name: string): { ref: string; title?: string } {
  const [, ref, title] = /^(PR #\d+|\S+) · (.+)$/s.exec(name) ?? [];
  return ref && title ? { ref, title } : { ref: name };
}

/** The pull request that the end of the summary names. */
function workIn({ summary }: ViewerInboxItem) {
  const [, name] = / — needs a person: (.+)$/s.exec(summary) ?? [];
  const { ref, title } = name ? namedWork(name) : {};
  return { ref, name: title ? `“${title}”` : (ref ?? "this pull request") };
}

const blameless = (pulls: string) =>
  `As far as Jig knows, nothing is wrong with the ${pulls}.`;
const ENDS = "The wait ends by itself";

const RED =
  /^“(.+?)” also fails on (.+?) and did not pass there in time — needs a person: (.+)$/s;

function redBase({ summary }: ViewerInboxItem): WaitWords | undefined {
  const [, check, branch, name] = RED.exec(summary) ?? [];
  if (!check || !branch || !name) return undefined;
  // One card speaks for every pull request that waits for the check.
  const [several] = /^\d+ pull requests(?= wait)/.exec(name) ?? [];
  const ref = several ?? namedWork(name).ref;
  const waits = several
    ? `${several} wait. ${blameless("pull requests themselves")}`
    : `${ref} waits. ${blameless("pull request itself")}`;
  const passes = `${ENDS} once Jig reads that the check passes on ${branch}`;
  return {
    ref,
    title: `Fix “${check}” on ${branch}?`,
    why: `This check fails on ${branch} too, so ${waits} ${
      several
        ? `${passes}. A new commit ends the wait of its own pull request.`
        : `${passes}, or when the pull request gets a new commit.`
    }`,
    next: `Get the check to pass on ${branch}. There is nothing to press here.`,
  };
}

/** What a person can do about a wait whose card has the buttons of a round. */
const nextOf = (canStart: boolean, advice: string) =>
  canStart ? undefined : `${advice} ${STOP_NEXT}`;

const UNRELATED = "The failed check is outside the pull request's change";

function unrelatedCheck(
  item: ViewerInboxItem,
  ask: boolean,
  canStart: boolean,
): WaitWords {
  const [, checks] =
    / in time \((“.+?”)\) — needs a person/s.exec(item.summary) ?? [];
  const { ref, name } = workIn(item);
  const asks = ask && canStart;
  const subject = checks
    ? `${checks} failed outside the change on ${name}`
    : `A check failed outside the change on ${name}`;
  return {
    label: "Check outside the change",
    ref,
    title: asks ? `${subject}: one more round, or stop?` : subject,
    why: `An agent found that the failure has a cause outside this pull request's change, and nothing has run again since. ${blameless("pull request itself")} ${ENDS} once Jig reads that the check ran again, or when the pull request gets a new commit.`,
    next: nextOf(
      canStart,
      "Run the check again on GitHub, or push a new commit.",
    ),
  };
}

const REFUSED = "A machine refused this head and base as moved";

function refusedComparison(
  item: ViewerInboxItem,
  ask: boolean,
  canStart: boolean,
): WaitWords {
  const { ref, name } = workIn(item);
  const asks = ask && canStart;
  const subject = `Commit or base moved on ${name}`;
  return {
    label: "Commit or base moved",
    ref,
    title: asks ? `${subject}: one more round, or stop?` : subject,
    why: `A machine found that this commit or its base had moved and started no repair, and Jig has seen neither change since. ${blameless("pull request itself")} ${ENDS} when the pull request gets a new commit or its base branch moves.`,
    next: nextOf(
      canStart,
      "Look at the pull request on GitHub, and push a new commit if it needs one.",
    ),
  };
}

/** The words of such a wait, or undefined for any other item. */
export function standingWaitOf(
  item: ViewerInboxItem,
  options?: { readonly ask?: boolean; readonly canStart?: boolean },
): WaitWords | undefined {
  if (item.category !== "budget-exhausted") return undefined;
  if (isSharedWait(item)) return redBase(item);
  if (!item.inboxId.startsWith("round:")) return undefined;
  const ask = options?.ask ?? true;
  const canStart =
    options?.canStart ??
    item.occurrenceId?.startsWith("one-more-round:") === true;
  if (item.summary.startsWith(UNRELATED))
    return unrelatedCheck(item, ask, canStart);
  return item.summary.startsWith(REFUSED)
    ? refusedComparison(item, ask, canStart)
    : undefined;
}

/** Whether one card speaks for every pull request that waits for the check. */
export const isSharedWait = ({ category, inboxId }: ViewerInboxItem): boolean =>
  category === "budget-exhausted" && inboxId.startsWith("base-red:");

const WAITS_FOR_BASE =
  /^The failed check also fails on the base branch and did not pass there in time, so a person takes over\./;
/** The Hub says these right after the sentence above, or leaves out both.
 * Without fresh facts it does not know whether a person has to do more. */
const WAITS_FOR_PERSON =
  /\bWaiting for (?:a person’s decision|requested changes|fresh facts from GitHub)\./;

/** Whether the Hub's reason in Work says that the pull request waits for a
 * check of its base branch, and names nothing else that a person has to do. */
export const waitsOnlyForBase = ({ reason = "" }: ViewerRowUpdate): boolean =>
  WAITS_FOR_BASE.test(reason) && !WAITS_FOR_PERSON.test(reason);
