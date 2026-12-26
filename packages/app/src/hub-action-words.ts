// Scope: the words, quick-press prompts, outcomes, and refusal explanations of
// `HubActions` (OP-VIEW-09 to OP-VIEW-13).
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { type NamedHold, namedHolds } from "./hold-choice.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import { isRunning } from "./record-presentation.ts";

export type Verb = "retry" | "hold" | "release" | "stop";
export type StopScope = "drive" | "attempt" | "pickup" | "followup" | "steward";

export const labels: Record<Verb, string> = {
  hold: "Hold",
  stop: "Stop",
  release: "Release a hold or stop",
  retry: "Evaluate again",
};

// A host learns of a hold or stop from its lease, so neither may read as if it
// ended the work at once.
export const running =
  "An attempt that is already running goes on until its machine renews its lease or the lease ends.";

export const notes: Record<Verb, string> = {
  hold: `Blocks new work until someone releases it. ${running}`,
  stop: `Blocks new work until a person releases it. ${running}`,
  release: "Lets Jig consider this work again. It may not start at once.",
  retry: "Asks Jig to check this work again. It may not start at once.",
};

export const reasonUse =
  "Jig keeps the reason to explain this request later. Its administrator can remove the text. Leave out passwords and personal details.";

/** The reason the Hub keeps where a person gives none. */
export const NO_REASON = "Asked from the dashboard";

export const quick: Record<
  "stop" | "hold" | "release" | "retry",
  { readonly open: string; readonly ask: string; readonly send: string }
> = {
  stop: {
    open: "Stop attempt",
    ask: "Its machine ends it when it next renews its lease, or when the lease ends. Nothing starts again until a person releases it.",
    send: "Stop it",
  },
  hold: {
    open: "Hold",
    ask: "Hold this work? Its machine ends the attempt when it next renews its lease, or when the lease ends. Nothing starts again until someone releases it.",
    send: "Hold it",
  },
  retry: {
    open: "Retry follow-up",
    ask: "Ask Jig for another follow-up attempt?",
    send: "Retry it",
  },
  release: {
    open: "Release",
    ask: "Release this work? Jig may offer it to a machine again.",
    send: "Release it",
  },
};

export type Quick = keyof typeof quick;

const noAttemptsLeft = ({ reason = "" }: ViewerRowUpdate): boolean =>
  /\bNo attempts remain\./.test(reason);

/** What a release leads to once no hold or stop is left. */
function afterRelease(row: ViewerRowUpdate): string {
  const { state, prNumber, reason = "" } = row;
  if (noAttemptsLeft(row))
    return "No attempts remain, so this starts no new attempt. Ask for a retry afterwards if you want one.";
  if (state === "merged" || /\bfollow-up\b/i.test(reason)) {
    if (/\bfollow-up is done\b/i.test(reason))
      return "The follow-up is already done, so this starts no new attempt.";
    return /\bfollow-up failed too often\b/i.test(reason)
      ? "Automatic follow-ups are exhausted, so this starts no new attempt. Ask for a retry afterwards if you want one."
      : "If none is left, Jig may go on with the follow-up while attempts remain.";
  }
  if (prNumber === undefined)
    return "If none is left, Jig may offer this work to a machine again.";
  return /\bused its \d+ rounds\b|Two repair rounds in a row/i.test(reason)
    ? "Automatic repair rounds are exhausted, so this starts no new round by itself."
    : "If none is left, Jig may offer another repair round while the pull request needs one and rounds remain.";
}

export const scopes: Record<StopScope, string> = {
  drive: "This drive",
  attempt: "The newest attempt",
  pickup: "Pickup stage",
  followup: "Follow-up stage",
  steward: "Steward stage",
};

export const NO_ATTEMPT =
  "Jig names no attempt of this work, so there is none to ask this about.";
export const OTHER_ATTEMPT =
  "Another attempt has started since you chose. Choose again.";
export const OTHER_COMMIT =
  "A new commit was pushed while this question was open, so it closed and nothing was sent.";

export const outcomes: Record<string, string> = {
  recorded: "recorded. Jig has not applied it yet.",
  applied: "applied.",
  superseded: "replaced by a later change.",
  rejected: "rejected. Review the latest evidence.",
  expired: "expired without taking effect.",
};

const named =
  "Jig refused this: it did not take what this page named. Reload the page and look again.";

/** What a refusal means and what to do about it. */
const refusals: Readonly<Record<string, string>> = {
  "not-found":
    "Nothing to change: this work was never offered to a machine, or Jig does not take this request yet.",
  "invalid-request": named,
  "stale-revision":
    "Jig refused this: the work changed since this page showed it. Look at it again.",
};

/** A retry always names its attempt, so these are about the work itself. */
const retryRefusals: Readonly<Record<string, string>> = {
  "work-stopped":
    "A hold or stop blocks this retry. In Work, use Release a hold or stop, or release a related or wider control at its source (or ask whoever runs the hub). If a label holds the issue, remove it in the tracker, or ask the repository administrator to fix an invalid hold-label policy. Only a person can release a stop. Then choose Evaluate again or retry from Inbox.",
  "budget-exhausted":
    "Jig gives no further attempt now: one is open or running already, or the issue or its pull request has moved on. Look at it again in Work.",
  "hub-busy": "Jig was busy and did not take this. Press again in a moment.",
};

export function refusedText(error: unknown, verb: Verb | undefined): string {
  const code = error instanceof ViewerError ? error.code : "";
  return (
    (verb === "retry" ? retryRefusals[code] : undefined) ??
    (verb !== "retry" && code === "work-stopped" ? named : refusals[code]) ??
    diagnostic(error, "Jig refused this.")
  );
}

export const RETRY_PRESS = {
  open: "Retry",
  ask: "Ask Jig for another attempt?",
};
export const REST_PRESS = {
  open: "Resume the rest",
  ask: "Ask Jig for another attempt at the rest of this issue? It starts when you dispatch it, or by the pickup label.",
};

/** One quick button, and the hold, the attempt or the round it is about. */
export interface Choice {
  readonly verb: Quick;
  readonly hold?: NamedHold;
  readonly attempt?: number;
  /** What a request for one more round names: the commit shown then. */
  readonly oneMore?: string;
}

export const releasesOf = ({
  holds = [],
}: ViewerRowUpdate): readonly Choice[] =>
  namedHolds(holds).map((hold) => ({ verb: "release", hold }));

/** `verb` on the row's newest attempt, where the Hub says which one that is. */
const onAttempt = (
  verb: "stop" | "retry",
  { attempt }: ViewerRowUpdate,
): readonly Choice[] => (attempt === undefined ? [] : [{ verb, attempt }]);

/** Several releases say on the button what each one lifts. */
export const openText = ({ verb, hold }: Choice, several: boolean): string =>
  hold && several ? `Release ${hold.name}` : quick[verb].open;

export function askText(
  { verb, hold, attempt }: Choice,
  row: ViewerRowUpdate,
): string {
  if (hold)
    return `Release ${hold.name}? Any other hold or stop stays. ${afterRelease(row)}`;
  return verb === "stop"
    ? `Stop attempt ${attempt}? ${quick.stop.ask}`
    : quick[verb].ask;
}

/** An issue whose attempts are spent and that nothing holds. */
export const isSpent = (row: ViewerRowUpdate): boolean =>
  row.state === "blocked" && row.prNumber === undefined && noAttemptsLeft(row);

/** An issue that stays open after its pull request was merged, where nothing
 * holds it and no attempt is left. */
export const isRestOpen = (row: ViewerRowUpdate): boolean =>
  row.prNumber === undefined &&
  /\bThe rest of the issue is still open\./.test(row.reason ?? "");

export const blocked = ({ blockerKinds = [] }: ViewerRowUpdate): boolean =>
  blockerKinds.includes("stopped") || blockerKinds.includes("hold");

/** What one press can ask for where the work stands now. The Hub takes a stop
 * and a release from a person alone. */
export function quickChoices(
  row: ViewerRowUpdate,
  human: boolean,
): readonly Choice[] {
  if (isRunning(row))
    return [...(human ? onAttempt("stop", row) : []), { verb: "hold" }];
  if (blocked(row)) return human ? releasesOf(row) : [];
  return isSpent(row) ||
    (human && isRestOpen(row)) ||
    (row.state === "merged" &&
      /\bFollow-up attempt \d+ failed\./.test(row.reason ?? ""))
    ? onAttempt("retry", row)
    : [];
}

export const sameChoice = (
  a: Choice | undefined,
  b: Choice | undefined,
): boolean =>
  a?.verb === b?.verb &&
  a?.hold?.holdId === b?.hold?.holdId &&
  a?.attempt === b?.attempt &&
  a?.oneMore === b?.oneMore;

/** Whether the row itself shows what was asked, which says it best. */
export function isShown(
  { verb, holdId }: { readonly verb: Verb; readonly holdId?: string },
  row: ViewerRowUpdate,
): boolean {
  if (verb === "release")
    return row.holds
      ? !row.holds.some((hold) => hold.holdId === holdId)
      : !blocked(row);
  if (verb === "retry") return false;
  return !!row.blockerKinds?.includes(verb === "stop" ? "stopped" : "hold");
}
