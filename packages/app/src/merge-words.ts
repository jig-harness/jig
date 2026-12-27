import type { MergeControl, MergeWish } from "@jig/protocol/contract";

export const waits = {
  evidence: "fresh facts from GitHub",
  draft: "the draft to be marked ready",
  "jig-working": "the agent to finish its change",
  checks: "checks to finish",
  "check-failed": "a failed check to be fixed",
  threads: "review",
  findings: "the reviewer’s severe findings to be answered",
  approval: "approval",
  review: "Jig’s reviewer to review this commit",
  conflict: "a conflict to be fixed",
  "behind-base": "an update from the base branch",
  dependency: "the pull request it depends on to merge",
  "merge-check": "an agent’s check",
  "earlier-merge": "the previous merge",
  host: "free capacity",
  "host-silent": "a fresh capacity report",
  hold: "someone to lift the hold",
  stop: "someone to lift the stop",
  "human-gate": "a decision",
  "changes-requested": "requested changes",
} satisfies Record<MergeControl["waitsFor"][number], string>;

/** What the Hub's last read could not see, as the object of "could not read". */
const unreadWords = {
  comparison: "a complete, trusted comparison with the base branch",
  pull: "the pull request’s state",
  checks: "the checks",
  policy: "the merge settings on the base branch",
  threads: "the review threads",
  findings: "the findings in the reviewer’s summary",
  reviews: "the reviews of this commit",
  mergeability: "whether GitHub can merge it",
  "branch-rules": "which branch rule on GitHub holds it back",
} satisfies Record<NonNullable<MergeControl["unread"]>[number], string>;

function list(parts: readonly string[]): string {
  return parts.length > 1
    ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`
    : (parts[0] ?? "");
}

/** The sentences that name what a wait is about, where the Hub says. */
export function waitDetails({
  waitsFor,
  failedChecks,
  openFindings,
  unread,
}: Pick<
  MergeControl,
  "waitsFor" | "failedChecks" | "openFindings" | "unread"
>): string[] {
  const known = (unread ?? []).filter((fact) =>
    Object.hasOwn(unreadWords, fact),
  );
  return [
    ...(waitsFor.includes("check-failed") && failedChecks?.length
      ? [`Failed checks: ${failedChecks.join(", ")}.`]
      : []),
    ...(waitsFor.includes("findings") && openFindings?.length
      ? [`Open findings: ${openFindings.join(", ")}.`]
      : []),
    ...(waitsFor.includes("evidence") && known.length
      ? [`Jig could not read ${list(known.map((fact) => unreadWords[fact]))}.`]
      : []),
  ];
}

/** The act that settles a wait only a person can settle. */
const personActs = {
  draft: "mark it ready",
  hold: "lift the hold",
  stop: "lift the stop",
  approval: "approve it",
  "human-gate": "make the decision",
  "behind-base": "update the branch",
  "changes-requested": "answer the requested changes",
  threads: "answer the review threads",
  findings: "answer the reviewer’s findings on GitHub",
  "check-failed": "re-run the failed check or re-arm the drive",
  conflict: "fix the conflict",
} satisfies Partial<Record<MergeControl["waitsFor"][number], string>>;

/** Waits the agent settles itself while it works on the pull request. */
const agentFixes: ReadonlySet<string> = new Set([
  "changes-requested",
  "threads",
  "findings",
  "check-failed",
  "conflict",
]);

/** Waits that settle without anybody: Jig, its agents, GitHub or a host. */
const settlesAlone: ReadonlySet<string> = new Set([
  "evidence",
  "checks",
  "review",
  "jig-working",
  "earlier-merge",
  "host",
  "host-silent",
]);

type Facts = {
  readonly waitsFor: MergeControl["waitsFor"];
  readonly unread: MergeControl["unread"] | undefined;
  readonly asked: boolean;
};

/** Who settles one wait: a person's act, `null` where it settles by itself,
 * or `undefined` where the page cannot say (another pull request). A branch
 * rule the read cannot list is opened on GitHub. An agent's check settles
 * by itself once a request is in line; before that the pane offers no
 * control that starts it, so it names nobody. */
function actOf(
  reason: MergeControl["waitsFor"][number],
  { waitsFor, unread, asked }: Facts,
): string | null | undefined {
  if (waitsFor.includes("jig-working") && agentFixes.has(reason)) return null;
  if (reason === "evidence")
    return unread?.includes("branch-rules")
      ? "open the pull request on GitHub"
      : null;
  if (reason === "merge-check") return asked ? null : undefined;
  if (Object.hasOwn(personActs, reason))
    return personActs[reason as keyof typeof personActs];
  return settlesAlone.has(reason) ? null : undefined;
}

/** Who acts next on a waiting pull request: a person, with each act that
 * settles it once, in the order of the waits, or nobody, because every wait
 * settles by itself. A wait on another pull request with no person's act,
 * or any wait this page does not know, names nobody. */
export function nextActor({
  wish,
  button,
  unavailable: cannot,
  waitsFor,
  unread,
}: Pick<
  MergeControl,
  "wish" | "button" | "unavailable" | "waitsFor" | "unread"
>): string | undefined {
  if (button === "merge" || cannot || !waitsFor.length) return undefined;
  if (wish && wish.stage !== "waiting") return undefined;
  if (!waitsFor.every((reason) => Object.hasOwn(waits, reason)))
    return undefined;
  const facts = { waitsFor, unread, asked: !!wish };
  const settled = waitsFor.map((reason) => actOf(reason, facts));
  const acts = [...new Set(settled.filter((act) => typeof act === "string"))];
  if (acts.length) return `A person acts next: ${list(acts)}.`;
  return settled.every((act) => act === null)
    ? "Nobody needs to act: this settles by itself."
    : undefined;
}

/** The failed checks of the current read, beside a merge that a failed check
 * ended earlier: they may differ from those that ended it. */
export function failingNow({
  waitsFor,
  failedChecks,
}: Pick<MergeControl, "waitsFor" | "failedChecks">): string[] {
  return waitsFor.includes("check-failed") && failedChecks?.length
    ? [`Failing now: ${failedChecks.join(", ")}.`]
    : [];
}

export const unavailable = {
  "not-permitted": "Merging needs permission. Ask the owner for access.",
  "no-merge-identity":
    "Merging through Jig is off for this repository. Merge this pull request on GitHub.",
  held: "A person must lift the hold before this can merge.",
  "failed-check": "Fix these problems, then check the next commit.",
  "needs-computer": "Use a computer to merge.",
  "protected-paths": "Read the protected files before merging.",
  "too-many-protected-paths":
    "Too many protected files to show here. Merge on GitHub.",
  "pull-closed": "Closed on GitHub.",
} satisfies Record<NonNullable<MergeControl["unavailable"]>, string>;

export const ends = {
  withdrawn: "You switched off this request.",
  "check-failed": "A required check failed.",
  conflict: "This pull request has a merge conflict.",
  "head-moved": "The commit changed. Review the new commit.",
  "pushed-by-other":
    "Someone pushed a new commit. Review it before switching on again.",
  "protected-paths":
    "This change now touches protected files. Read them before merging.",
  "changes-requested":
    "A reviewer requested changes. Review those changes first.",
  hold: "Someone put this on hold. Lift the hold before merging.",
  stop: "Someone stopped this work. Lift the stop before merging.",
  "human-gate":
    "This now needs a decision. Open the decision before trying again.",
  "issue-closed": "The linked issue was closed. Check it before trying again.",
  "pull-closed":
    "The pull request was closed or merged on GitHub. Open it to see the result.",
  "base-changed": "The base changed. Review the new comparison.",
  "made-draft": "This is now a draft. Mark it ready on GitHub before merging.",
  "check-blocked": "Fix these problems, then check the next commit.",
  "check-unfinished": "The agent could not finish its check. Try again.",
  "policy-changed":
    "This repository changed its merge rules. Review the new rules.",
  "access-ended":
    "The requester can no longer merge here. Ask the owner for access.",
  "time-limit":
    "This request expired. Review it again if you still want to merge.",
  "forge-refused":
    "GitHub refused the merge. Open the pull request to see what is in the way.",
  "hub-restored":
    "Jig was restored from a backup. Review it again if you still want to merge.",
} satisfies Record<NonNullable<MergeWish["endReason"]>, string>;

export const stages = {
  waiting: "Queued",
  checking: "Checking",
  sending: "Queued",
  verifying: "Checking GitHub",
  "needs-person": "Needs a person",
  merged: "Merged",
  ended: "Not merged",
} satisfies Record<MergeWish["stage"], string>;

export const changedConfirmation =
  "This request changed. Close this window and review it again.";

const tryAgain = "Jig could not take this. Nothing merged. Try again.";
const noAccess =
  "You can no longer merge here. Nothing merged. Ask the owner for access.";
const busy = "Jig is busy. Nothing merged. Try again soon.";

const refusals: Readonly<Record<string, string>> = {
  "stale-revision": changedConfirmation,
  "effect-forbidden":
    "This cannot merge from here. Review the current state before trying again.",
  "exclusivity-held":
    "Someone already asked to merge this. Follow that request here.",
  "work-stopped": "A person must lift the hold before this can merge.",
  "already-consumed":
    "Too late to cancel. The merge may have been sent. Wait for GitHub’s answer.",
  unauthorized: noAccess,
  "outside-scope": noAccess,
  "token-revoked": noAccess,
  "grant-stale": noAccess,
  "csrf-failed":
    "This page is out of date. Reload it and try again. Nothing merged.",
  "not-found": "This pull request is no longer tracked here. Return to Work.",
  "rate-limited": busy,
  "hub-busy": busy,
  "recovery-paused":
    "Jig is recovering. Wait for it to reconnect before checking this request.",
  "internal-defect":
    "Jig could not confirm what happened. Check the request here before trying again.",
  "deadline-passed":
    "Jig could not confirm what happened. Check the request here before trying again.",
  "invalid-request": tryAgain,
  "key-reused": tryAgain,
};

export function refusalText(code: string): string {
  return Object.hasOwn(refusals, code)
    ? (refusals[code] ?? tryAgain)
    : tryAgain;
}

/** Why the host that was offered a merge leaves it waiting, and what a person
 * can do. The publisher names each with a wait code. */
const hostWaits: Readonly<Record<string, string>> = {
  "github-unread":
    "The machine could not read this pull request on GitHub. It tries again.",
  "permission-unread":
    "GitHub did not confirm that the requester may merge here. Check their access on GitHub.",
  "rules-unread":
    "The machine could not read the branch rules on GitHub. Check what its merge sign-in may read.",
  "not-open": "GitHub shows this pull request as closed. Open it on GitHub.",
  draft: "GitHub shows this as a draft. Mark it ready on GitHub.",
  conflict: "GitHub reports a merge conflict. Fix it on the branch.",
  "github-computing":
    "GitHub is still working out whether this can merge. The machine tries again.",
  "rules-blocked":
    "A branch rule on GitHub is not met yet: a review, a check or an update from the base. Open the pull request on GitHub to see which.",
  moved:
    "GitHub shows a newer commit or base than Jig. Waiting for fresh facts from GitHub.",
  "threads-open": "A review thread is still open on GitHub. Resolve it there.",
  "hold-label": "A hold label is on the pull request. Remove it to merge.",
  "method-unreadable":
    "The merge method in .config/jig.yaml on the base branch can’t be read. Fix `pull_requests.merge.method`.",
  "methods-unknown":
    "GitHub did not say which merge methods this repository allows. The machine tries again.",
  "method-not-allowed":
    "The repository or a branch rule doesn’t allow the merge method in .config/jig.yaml. Change one of them.",
  "no-method":
    "Neither a merge commit nor a squash is allowed here, by the repository’s settings or by a branch rule on GitHub. Allow one of them.",
  "issue-unread":
    "The machine could not read the issues that this merge would close. Check that its publisher sign-in may read issues.",
  "operator-steps":
    "Merging would close an issue that may still owe a step outside the code. Say `Refs` in place of `Closes` for it in the pull request and its commits, or finish the step.",
};

export function hostWaitText({
  reason,
  host,
}: NonNullable<MergeWish["waitReason"]>): string {
  return Object.hasOwn(hostWaits, reason)
    ? (hostWaits[reason] ?? "")
    : `The machine ${host} holds this back for a reason this page doesn’t know (${reason}). Ask the machine’s owner.`;
}
