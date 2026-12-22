import type { MergeControl, MergeWish } from "@jig/protocol/contract";

export const waits = {
  evidence: "fresh facts from GitHub",
  draft: "the draft to be marked ready",
  "jig-working": "the agent to finish its change",
  checks: "checks to finish",
  "check-failed": "a failed check to be fixed",
  threads: "review",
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

export const unavailable = {
  "not-permitted": "Merging needs permission. Ask the owner for access.",
  "no-merge-identity": "This Hub is not set up to merge. Merge on GitHub.",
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
    "The Hub was restored from a backup. Review it again if you still want to merge.",
} satisfies Record<NonNullable<MergeWish["endReason"]>, string>;

export const stages = {
  waiting: "In line",
  checking: "Checking",
  sending: "In line",
  verifying: "Checking GitHub",
  "needs-person": "Needs a person",
  merged: "Merged",
  ended: "Not merged",
} satisfies Record<MergeWish["stage"], string>;

export const changedConfirmation =
  "This request changed. Close this window and review it again.";

const tryAgain = "The Hub could not take this. Nothing merged. Try again.";
const noAccess =
  "You can no longer merge here. Nothing merged. Ask the owner for access.";
const busy = "The Hub is busy. Nothing merged. Try again soon.";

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
    "The Hub is recovering. Wait for it to reconnect before checking this request.",
  "internal-defect":
    "The Hub could not confirm what happened. Check the request here before trying again.",
  "deadline-passed":
    "The Hub could not confirm what happened. Check the request here before trying again.",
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
    "The host could not read this pull request on GitHub. It tries again.",
  "permission-unread":
    "GitHub did not confirm that the requester may merge here. Check their access on GitHub.",
  "rules-unread":
    "The host could not read the branch rules on GitHub. Check what its merge sign-in may read.",
  "not-open": "GitHub shows this pull request as closed. Open it on GitHub.",
  draft: "GitHub shows this as a draft. Mark it ready on GitHub.",
  conflict: "GitHub reports a merge conflict. Fix it on the branch.",
  "github-computing":
    "GitHub is still working out whether this can merge. The host tries again.",
  "rules-blocked":
    "A branch rule on GitHub is not met yet: a review, a check or an update from the base. Open the pull request on GitHub to see which.",
  moved:
    "GitHub shows a newer commit or base than the Hub. Waiting for fresh facts from GitHub.",
  "threads-open": "A review thread is still open on GitHub. Resolve it there.",
  "hold-label": "A hold label is on the pull request. Remove it to merge.",
  "method-unreadable":
    "The merge method in .config/jig.yaml on the base branch can’t be read. Fix `pull_requests.merge.method`.",
  "methods-unknown":
    "GitHub did not say which merge methods this repository allows. The host tries again.",
  "method-not-allowed":
    "The repository or a branch rule doesn’t allow the merge method in .config/jig.yaml. Change one of them.",
  "no-method":
    "Neither a merge commit nor a squash is allowed here, by the repository’s settings or by a branch rule on GitHub. Allow one of them.",
  "issue-unread":
    "The host could not read the issues that this merge would close. Check that its publisher sign-in may read issues.",
  "operator-steps":
    "Merging would close an issue that may still owe a step outside the code. Say `Refs` in place of `Closes` for it in the pull request and its commits, or finish the step.",
};

export function hostWaitText({
  reason,
  host,
}: NonNullable<MergeWish["waitReason"]>): string {
  return Object.hasOwn(hostWaits, reason)
    ? (hostWaits[reason] ?? "")
    : `The host ${host} holds this back for a reason this page doesn’t know (${reason}). Ask the host’s owner.`;
}
