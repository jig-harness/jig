/**
 * Ready to merge, exactly: one pure predicate the merge-ready
 * announcement and the dispatcher's tick (`main`'s release) call, so the
 * board and the drive's own comment about one pull request cannot disagree (design/dispatch-board.md § Ready, exactly).
 *
 * It takes the facts of one pull request and places it: in Ready to merge,
 * lane **merge now**, **approve first** or **update next**; in Needs you,
 * with the person's act that settles it; in Coming, when a re-drive or the
 * pull request ahead of it settles it; or where it was, while the forge is
 * still computing. Each condition comes back met or not with the fact behind
 * it. The dispatcher's readiness label (`jig:ready`) is granted exactly when
 * this predicate places a pull request in Ready to merge, so the label, the
 * board and the announcement cannot disagree.
 *
 * A pull request reaches Ready to merge by one of two routes. On the drive
 * route its drive stopped converged at the head it verified. On the facts
 * route no drive verified the head (a pull request finished by hand, or one
 * whose drive parked and whose parked work was settled), and the caller
 * says no drive runs on it and no park or need waits on a person; the
 * merge command is then pinned to the head the facts were read at. A
 * person's hold label never keeps a pull request out of Ready to merge: it
 * stands the dispatcher down, and the card shows it as a fact. The CI hold
 * label does, since under it the required checks fail on purpose.
 *
 * Merge now never rests on the drive's ledger alone. The ledger is a comment
 * any collaborator can write, so the forge must witness a review of the head:
 * the reviewer app's own check run on it, where the repository names an app,
 * else a person's approving review of that head. A clean base merge can
 * carry an earlier app check once the caller independently confirms both the
 * Git history and the app check. A pull request from outside
 * the repository needs a person's approval whatever the app says, unless its
 * author is trusted automation and every rule of `trusted-automation.ts`
 * holds.
 *
 * The rows of the placement table are first match, and every blocker other
 * than an approval comes before the approval rows, so a pull request enters
 * approve first only once the other conditions the read covers hold. Nothing
 * here reads signature or deployment rules, so approve first never says an
 * approval is the only act left.
 */

/** The lanes of Ready to merge, in the order of the work they ask. */
import { readyCheckNote } from "@jig/protocol/ready-check-note";
import { VOUCHED_ASSOCIATIONS } from "../../../../../../plugin/shared/author-association.ts";
import type { VerifiedAuthor } from "../../../shared/trusted-authors.ts";
import type { Outcome } from "../../../../../../plugin/shared/outcome.ts";
import type { PullDiff } from "./pull-diff.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import {
  type AutomationFacts,
  type TrustedList,
  type TrustVerdict,
  trustedEntryFor,
  trustVerdict,
} from "../../../shared/drive/trusted-automation.ts";

const LANES = ["merge-now", "approve-first", "update-next"] as const;
export type Lane = (typeof LANES)[number];

/** The acts that settle a card that waits on a person: a closed list, the board's own words. */
const ACTS = [
  "merge",
  "approve",
  "request-review",
  "update-branch",
  "answer",
  "re-arm",
  "re-run-check",
  "mark-ready",
  "remove-label",
  "open-pr",
] as const;
export type Act = (typeof ACTS)[number];

/** Where a converged pull request goes: Ready to merge, Needs you, Coming, or the column it was in. */
export type Placement = "ready" | "needs-you" | "coming" | "stay";

/** What a card waits on: something already under way, or a person's act. */
export type WaitsOn =
  | { kind: "waiting"; for: string }
  | { kind: "person"; act: Act };

/** One check context on the head, as the forge reports it. */
export interface HeadCheck {
  name: string;
  /** The app that posted a check run; `null` for a commit status. */
  app: string | null;
  required: boolean;
  state: "pending" | "success" | "neutral" | "skipped" | "failure";
  /** Monotonic check-run attempt id; absent for commit statuses or unread ids. */
  id?: number | null;
  /** When an ordinary check attempt started; reviewer witnesses use their attempt ids. */
  startedAt: string | null;
  /** When it completed, to order ordinary attempts whose starts match. */
  completedAt?: string | null;
}

/** A reviewer's latest review. */
export interface HeadReview {
  author: string;
  /** Whether the forge types the author as a user, not an app. */
  person: boolean;
  /** The author's association with the repository. */
  association: string;
  state: string;
  /** The commit the review was submitted against. */
  commit: string;
}

/** What the forge says of one pull request, at one head. */
export interface ForgeFacts extends VerifiedAuthor {
  /** Pull request identity and diff metadata for the dispatcher's direct merge. */
  delegated?: {
    id: string;
    branch: string;
    open: boolean;
    changedFiles: number;
    body: string;
    headBranch: string;
    closing: Array<{ number: number; repository: string }>;
    closingComplete: boolean;
  };
  number: number;
  head: string;
  base?: string;
  /** The size of its diff and its files, which no condition reads; absent when the caller did not ask for them, or they were not read. */
  diff?: PullDiff;
  draft: boolean;
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN`. */
  mergeable: string;
  /** The forge's merge state (`CLEAN`, `BLOCKED`, `BEHIND`, …). */
  mergeState: string;
  /** Whether its base requires a merge queue, whose own rules then decide. */
  mergeQueue: boolean;
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED` or `null`. */
  reviewDecision: string | null;
  /** Its author's association with the repository. */
  authorAssociation: string;
  /** Its author's login, a bot's as `<name>[bot]`; absent when not read. */
  author?: string;
  /** Whether its head is in a fork; `null` or absent when not read. */
  crossRepository?: boolean | null;
  /** The commit that branch pointed at when the forge computed the pull request's diff; absent when not read. */
  baseOid?: string;
  labels: string[];
  /** A truncated label connection cannot prove a pull request is outside the dispatch scope. */
  labelsPartial?: boolean;
  unresolvedThreads: number;
  checks: HeadCheck[];
  reviews: HeadReview[];
  /** The reviewers and teams a review is requested from. */
  requested: string[];
  /** The merge methods the repository allows. */
  methods: { squash: boolean; merge: boolean; rebase: boolean };
  /** Why part of it did not read (a connection longer than one page); `null` when it read whole. */
  partial: string | null;
}

/** What the dispatcher and the drive know of the pull request beside the forge. */
export interface MergeFacts extends ForgeFacts {
  /** The repository's slug, `owner/name`. */
  slug: string;
  /** Its drive ledger stopped converged. */
  converged: boolean;
  /** The head the drive verified. */
  verifiedSha: string;
  /** Earlier app review independently confirmed against the current Git history. */
  reviewCarriedFrom?: string;
  /** The historical review exists, but this reader has no checkout to prove its history. */
  reviewCarriedUnavailable?: true;
  /** A person's hold label stands the dispatcher down from it; shown as a fact, never a blocker. */
  held: boolean;
  /**
   * For the facts route: whether no drive runs on it and no park, line need
   * or steward need waits on a person, with the fact; absent where the
   * caller reads none, which leaves only the drive route.
   */
  settled?: { met: boolean; fact: string };
  /** A trusted bot's commits and files at the head, or why they did not read; absent when not read. */
  automation?: Outcome<AutomationFacts, "unreadable">;
}

/** The repository's rules the predicate applies. */
export interface ReadyRules {
  /** The reviewer app whose check run witnesses a review; `null` where the repository names none. */
  reviewerApp: string | null;
  /** The reviewer's posting check, by name. */
  reviewerCheck: RegExp;
  /** The CI hold label, under which required checks fail on purpose; `null` where none is configured. */
  ciHoldLabel: string | null;
  /** The bots whose pull requests count as the repository's own (`pull_requests.trusted_automation`), read from the default branch; absent for none. */
  trustedAutomation?: TrustedList;
  /** The check names `ci.required_checks` lists, which then decide what is required in place of the forge's own flag; absent or `null` where it is not set. */
  requiredChecks?: readonly string[] | null;
}

/** How a pull request reached Ready to merge: its drive converged at this head, or the facts read on it hold with no drive behind them. */
export type Route = "drive" | "facts";

/** One Ready condition, met or not, with the fact behind it. */
export interface ReadyCondition {
  name: string;
  /** `null` when it was not read. */
  met: boolean | null;
  fact: string;
}

/** The predicate's answer for one pull request. */
export interface Readiness {
  place: Placement;
  /** Which route it is placed by; `null` while neither applies. */
  route: Route | null;
  /** A person's hold label is on it: a fact on the card, which keeps nothing from Ready to merge. */
  held: boolean;
  /** Its lane, for a pull request in Ready to merge. */
  lane: Lane | null;
  /** What the card says, in the board's own words. */
  says: string;
  waitsOn: WaitsOn;
  conditions: ReadyCondition[];
  /** The checks failing on the head, by name: text the forge's apps wrote. */
  failing: string[];
  /** The reviewers or teams a review is requested from, as requested. */
  requested: string[];
  /** For merge now: the command pinned to the verified head, or on the facts route to the head the facts were read at; `null` when withheld. */
  command: string | null;
  /** Why the command is withheld; `null` when it is built or not wanted. */
  withheld: string | null;
}

/**
 * A reviewer check pattern as a case-insensitive `RegExp`, its POSIX
 * character classes (`[[:space:]]`, written for the shell's dialect) read as
 * JavaScript's.
 */
export function checkPattern(pattern: string): RegExp {
  return new RegExp(
    pattern
      .replaceAll("[[:space:]]", "\\s")
      .replaceAll("[[:digit:]]", "\\d")
      .replaceAll("[[:alpha:]]", "[A-Za-z]")
      .replaceAll("[[:alnum:]]", "[A-Za-z0-9]"),
    "i",
  );
}

/** Merge states under which branch protection lets it merge now; `UNSTABLE` is a failing check that is not required. */
const MERGES_NOW = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

/** The route a pull request is placed by: the drive's where it converged at this head, else the facts' where the caller says nothing waits. */
function routeOf(facts: MergeFacts): Route | null {
  if (facts.converged && facts.head === facts.verifiedSha) return "drive";
  return facts.settled?.met === true ? "facts" : null;
}

/** The head a merge command is pinned to: the verified head, or on the facts route the head read. */
function pinnedHead(facts: MergeFacts): string {
  return routeOf(facts) === "facts" ? facts.head : facts.verifiedSha;
}

/** Whether the timestamps prove that one ordinary attempt superseded another. */
function supersedes(a: HeadCheck, b: HeadCheck): boolean {
  const startA = parseMs(a.startedAt ?? "");
  const startB = parseMs(b.startedAt ?? "");
  if (!Number.isFinite(startA) || !Number.isFinite(startB)) return false;
  if (startA !== startB) return startA > startB;
  const endA = parseMs(a.completedAt ?? "");
  const endB = parseMs(b.completedAt ?? "");
  return Number.isFinite(endA) && Number.isFinite(endB) && endA > endB;
}

function isReviewerCheck(check: HeadCheck, rules: ReadyRules): boolean {
  return (
    rules.reviewerApp !== null &&
    check.app === rules.reviewerApp &&
    rules.reviewerCheck.test(check.name)
  );
}

/** Latest ordinary checks by name and posting app; unread order retains every possible blocker. */
function latestChecks(facts: ForgeFacts, rules: ReadyRules): HeadCheck[] {
  return facts.checks.filter((check) => {
    // The review witness has its own stricter ordering by attempt id.
    if (isReviewerCheck(check, rules)) return true;
    return !facts.checks.some(
      (other) =>
        other.name === check.name &&
        other.app === check.app &&
        // A skipped workflow job did not execute, so it cannot establish that
        // it replaced an earlier pending or failed attempt.
        other.state !== "skipped" &&
        supersedes(other, check),
    );
  });
}

/** The latest attempt per reviewer check name; unread attempt order withholds the witness. */
function reviewerRuns(
  facts: ForgeFacts,
  rules: ReadyRules,
): HeadCheck[] | null {
  const grouped = new Map<string, HeadCheck[]>();
  for (const check of facts.checks) {
    if (!isReviewerCheck(check, rules)) continue;
    const attempts = grouped.get(check.name) ?? [];
    attempts.push(check);
    grouped.set(check.name, attempts);
  }
  const latest: HeadCheck[] = [];
  for (const attempts of grouped.values()) {
    if (attempts.length > 1 && attempts.some((r) => r.id == null)) return null;
    attempts.sort((a, b) => (b.id ?? -1) - (a.id ?? -1));
    latest.push(...attempts.slice(0, 1));
  }
  return latest;
}

/** Whether a person of the repository's own approved the head: an approval from any other account is no witness. */
function approvedHere(facts: ForgeFacts): boolean {
  return facts.reviews.some(
    (r) =>
      r.person &&
      VOUCHED_ASSOCIATIONS.has(r.association) &&
      r.state === "APPROVED" &&
      r.commit === facts.head,
  );
}

/** The witness of a review of the head: the reviewer app's check, else a person's approval. */
function witness(
  facts: MergeFacts,
  rules: ReadyRules,
  runs: HeadCheck[] | null,
): { met: boolean; fact: string; byApp: boolean } {
  if (rules.reviewerApp === null)
    return approvedHere(facts)
      ? { met: true, fact: "a person approved this head", byApp: false }
      : {
          met: false,
          fact: "no reviewer app is named and no person approved this head",
          byApp: false,
        };
  if (
    facts.reviewCarriedFrom !== undefined &&
    facts.verifiedSha === facts.head &&
    runs?.every((run) => run.state === "success" || run.state === "neutral")
  )
    return {
      met: true,
      fact: `the clean base merge preserved the change reviewed at ${facts.reviewCarriedFrom.slice(0, 7)}`,
      byApp: true,
    };
  if (runs === null || runs.length === 0)
    return {
      met: false,
      fact:
        runs === null
          ? `${rules.reviewerApp}'s review attempt order on this head could not be read`
          : facts.reviewCarriedUnavailable
            ? "the carried review could not be verified without a checkout"
            : `${rules.reviewerApp} posted no review check on this head`,
      byApp: true,
    };
  const met = runs.every(
    (run) => run.state === "success" || run.state === "neutral",
  );
  return {
    met,
    fact: runs
      .map(
        (run) =>
          `${rules.reviewerApp}'s ${run.name} check on this head is ${run.state}`,
      )
      .join("; "),
    byApp: true,
  };
}

/** Whether the associated author has verified repository write access. */
function ownAuthor(facts: ForgeFacts): boolean {
  return (
    VOUCHED_ASSOCIATIONS.has(facts.authorAssociation) &&
    facts.authorRepositoryWriter === true
  );
}

/** Whether condition 8 already holds through a verified writer or a qualifying approval. */
export function authorSatisfied(facts: ForgeFacts): boolean {
  return ownAuthor(facts) || approvedHere(facts);
}

/** What every row and condition reads of one pull request. */
interface Read {
  facts: MergeFacts;
  route: Route | null;
  /** The required checks `ci.required_checks` lists that the head has not posted. */
  missing: string[];
  seen: ReturnType<typeof witness>;
  ciHeld: boolean;
  failing: HeadCheck[];
  requiredPending: boolean;
  optional: HeadCheck[];
  /** The forge's merge state, `null` where a merge queue decides instead. */
  state: string | null;
  own: boolean;
  /** A trusted bot's verdict; `null` when the author is not a listed bot. */
  trusted: TrustVerdict | null;
  approved: boolean;
  /** Whether the repository explicitly told this reader which required checks to expect. */
  requiredChecksKnown: boolean;
}

/** Whether branch protection lets it merge now: `null` while the forge is computing. */
function protection(r: Read): boolean | null {
  if (r.state === null || MERGES_NOW.has(r.state)) return true;
  return r.state === "UNKNOWN" ? null : false;
}

/** Who wrote it, and who approved it. */
function authorFact(r: Read): string {
  if (r.trusted?.met === true) return r.trusted.fact;
  if (ownAuthor(r.facts)) return "the author has repository write access";
  if (r.trusted !== null && !r.approved) return r.trusted.fact;
  return r.approved
    ? "outside author, approved by a person"
    : VOUCHED_ASSOCIATIONS.has(r.facts.authorAssociation)
      ? r.facts.authorRepositoryWriter === false
        ? "the author lacks repository write access"
        : "the author's repository write access could not be verified"
      : `outside author (${r.facts.authorAssociation})`;
}

/** Which hold label stands, if any: a person's is a fact, never a blocker. */
function holdFact(r: Read): string {
  const person = r.facts.held
    ? "; a person's hold label stands the dispatcher down, and the merge stays a person's"
    : "";
  return `${r.ciHeld ? "the CI hold label" : "no CI hold label"}${person}`;
}

/** What the first condition says of the route. */
function routeFact(r: Read): string {
  if (r.route === "drive") return "its drive stopped converged at this head";
  if (r.route === "facts")
    return `finished by hand: ${r.facts.settled?.fact ?? "nothing waits on a person"}`;
  if (r.facts.settled?.met === false) return r.facts.settled.fact;
  return r.facts.converged
    ? "its drive converged at another head"
    : "its drive has not converged";
}

/** The Ready conditions, each a function of the read, in the design's order. */
const CONDITIONS: Array<(r: Read) => ReadyCondition> = [
  (r) => ({
    name: "converged",
    met: r.route !== null,
    fact: routeFact(r),
  }),
  ({ facts, route }) => ({
    name: "verified head",
    met: route === "facts" || facts.head === facts.verifiedSha,
    fact:
      route === "facts"
        ? `the facts were read at head ${facts.head.slice(0, 7)}, which no drive verified`
        : `head ${facts.head.slice(0, 7)}, verified ${facts.verifiedSha.slice(0, 7) || "none"}`,
  }),
  ({ seen }) => ({ name: "review witnessed", met: seen.met, fact: seen.fact }),
  ({ facts }) => ({
    name: "mergeable",
    met: facts.mergeable === "UNKNOWN" ? null : facts.mergeable === "MERGEABLE",
    fact: `mergeable ${facts.mergeable}`,
  }),
  ({ facts }) => ({
    name: "not a draft",
    met: !facts.draft,
    fact: facts.draft ? "a draft" : "ready for review",
  }),
  ({ facts }) => ({
    name: "no unresolved thread",
    met: facts.unresolvedThreads === 0,
    fact: `${facts.unresolvedThreads} unresolved`,
  }),
  (r) => ({
    name: "protection lets it merge",
    met: protection(r),
    fact:
      r.state === null
        ? "its base requires a merge queue"
        : `merge state ${r.state}`,
  }),
  (r) => ({
    name: "own author or approved",
    met: r.own || r.approved,
    fact: authorFact(r),
  }),
  (r) => ({
    name: "not held",
    met: !r.ciHeld,
    fact: holdFact(r),
  }),
];

/** The strict forms a merge command's values must pass. */
const FORMS = {
  number: (n: number) => Number.isSafeInteger(n) && n > 0,
  slug: (s: string) => /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(s),
  sha: (s: string) => /^[0-9a-f]{40}$/.test(s),
};

/** The merge command pinned to the verified head, or which value withheld it. */
export function mergeCommand(facts: MergeFacts): {
  command: string | null;
  withheld: string | null;
} {
  if (!FORMS.number(facts.number))
    return { command: null, withheld: "the pull request's number" };
  if (!FORMS.slug(facts.slug))
    return { command: null, withheld: "the repository's name" };
  const head = pinnedHead(facts);
  if (!FORMS.sha(head))
    return {
      command: null,
      withheld:
        routeOf(facts) === "facts" ? "the head read" : "the verified head",
    };
  const base = `gh pr merge ${facts.number} --repo ${facts.slug} --match-head-commit ${head}`;
  if (facts.mergeQueue) return { command: base, withheld: null };
  const method = (["squash", "merge", "rebase"] as const).find(
    (m) => facts.methods[m],
  );
  return method === undefined
    ? {
        command: null,
        withheld: "the merge method: the repository allows none",
      }
    : { command: `${base} --${method}`, withheld: null };
}

const person = (act: Act): WaitsOn => ({ kind: "person", act });
const waiting = (what: string): WaitsOn => ({ kind: "waiting", for: what });

/** A merge command, or which value withheld it. */
type Command = { command: string | null; withheld: string | null };

/** One row's placement: where, what settles it, what the card says, its lane in Ready to merge, and for merge now its command. */
type Row = [Placement, WaitsOn, string, Lane?, Command?];

/** Whether an approval is still owed: by the forge, or because the witness or the author asks for one. */
function approvalOwed(r: Read): { byForge: boolean; byRule: boolean } {
  const required = r.facts.reviewDecision === "REVIEW_REQUIRED";
  return {
    // A merge queue's base is placed by the queue, but a required review it reports is still owed.
    byForge: required && (r.state === "BLOCKED" || r.facts.mergeQueue),
    byRule: !r.approved && (!r.seen.byApp || !r.own),
  };
}

const UNREAD_RULES =
  "the board has not read the repository's other protection rules (signatures, deployments), and the forge may ask for more once an approval is given";

/** The rows before any person's act: what the drive and the forge must settle first. */
const SETTLED_FIRST: Array<(r: Read) => Row | null> = [
  ({ facts, route }) =>
    facts.converged || route !== null
      ? null
      : [
          "stay",
          waiting("its drive"),
          facts.settled?.fact ?? "its drive has not converged",
        ],
  ({ facts }) =>
    facts.partial === null
      ? null
      : [
          "stay",
          waiting("the next read"),
          `not read in full: ${facts.partial}; open the pull request`,
        ],
  ({ facts, route }) =>
    route !== null || facts.head === facts.verifiedSha
      ? null
      : [
          "coming",
          waiting("a re-drive"),
          "its head moved past the head the drive verified, so the dispatcher re-drives it",
        ],
  ({ facts }) =>
    facts.mergeable !== "CONFLICTING"
      ? null
      : [
          "coming",
          waiting("a re-drive"),
          "it conflicts with its base, so the dispatcher re-drives it",
        ],
  ({ facts }) =>
    facts.settled?.met !== false
      ? null
      : ["needs-you", person("answer"), facts.settled.fact],
];

/** The rows that wait on a person's act other than an approval, then on what is still running. */
const BLOCKERS: Array<(r: Read) => Row | null> = [
  ({ facts }) =>
    facts.draft
      ? [
          "needs-you",
          person("mark-ready"),
          "converged as a draft: marking it ready summons the reviewers that skip drafts",
        ]
      : null,
  ({ ciHeld }) =>
    ciHeld
      ? [
          "needs-you",
          person("remove-label"),
          "held by the CI hold label, never failing: the drive removes it as it converges, so it was added again after; removing it runs the checks again on the same head",
        ]
      : null,
  ({ facts }) =>
    facts.unresolvedThreads > 0
      ? [
          "needs-you",
          person("answer"),
          `${facts.unresolvedThreads} review thread(s) opened after the drive converged: answer them, or re-arm the drive`,
        ]
      : null,
  ({ seen, route }) =>
    seen.byApp && !seen.met
      ? [
          "needs-you",
          person("re-arm"),
          route === "facts"
            ? `no review of this head is witnessed: ${seen.fact}`
            : `the review the ledger reports is not witnessed on this head: ${seen.fact}`,
        ]
      : null,
  ({ facts }) => {
    if (facts.reviewDecision !== "CHANGES_REQUESTED") return null;
    const who = facts.reviews
      .filter((r) => r.state === "CHANGES_REQUESTED")
      .map((r) => r.author);
    const by = who.length === 0 ? "" : ` by ${who.join(", ")}`;
    return [
      "needs-you",
      person("re-arm"),
      `changes were requested${by}: that reviewer re-reviews, or the drive is re-armed to address them`,
    ];
  },
  ({ failing, state }) =>
    // A failure that is not required withholds nothing while the forge lets it merge; a stale CLEAN merge state cannot override a current required failure.
    failing.some((c) => c.required) ||
    (failing.length > 0 && (state === null || state === "BLOCKED"))
      ? [
          "needs-you",
          person("re-run-check"),
          `a check failed on this head (${failing.map((c) => c.name).join(", ")}): re-run it, or re-arm the drive`,
        ]
      : null,
  ({ requiredPending }) =>
    requiredPending
      ? ["stay", waiting("the checks running"), "the checks are still running"]
      : null,
  ({ missing }) =>
    missing.length > 0
      ? [
          "stay",
          waiting("the required checks"),
          `the required checks have not posted on this head (${missing.join(", ")})`,
        ]
      : null,
  // An unset required-check list cannot explain a block until the facts we do
  // know (holds, review state, failed and pending checks) have had precedence.
  ({ state, requiredChecksKnown }) =>
    state === "BLOCKED" && !requiredChecksKnown
      ? [
          "stay",
          waiting("the required checks"),
          "branch protection blocks this pull request, but the required checks are not configured here; it is not safe to infer that they have completed",
        ]
      : null,
  ({ facts, state }) =>
    state === "UNKNOWN" || facts.mergeable === "UNKNOWN"
      ? [
          "stay",
          waiting("the forge"),
          "not read: the forge is still computing whether it can merge",
        ]
      : null,
];

/** The lanes of Ready to merge before merge now, and the merge the forge blocks for a reason the read cannot tell. */
const LANE_ROWS: Array<(r: Read) => Row | null> = [
  (r) => {
    if (r.state !== "BEHIND") return null;
    const owed = approvalOwed(r);
    const still =
      owed.byForge || owed.byRule ? "; an approval is still owed" : "";
    return [
      "ready",
      person("update-branch"),
      `the repository requires an up-to-date branch: updating moves its head, which costs a re-drive (a review round and a CI run)${still}`,
      "update-next",
    ];
  },
  (r) => {
    const owed = approvalOwed(r);
    if (!owed.byForge && !(owed.byRule && protection(r) === true)) return null;
    const requested = r.facts.requested;
    return requested.length > 0
      ? [
          "ready",
          person("approve"),
          `waits on an approval; requested from ${requested.join(", ")}; ${UNREAD_RULES}`,
          "approve-first",
        ]
      : [
          "ready",
          person("request-review"),
          `needs a review and approval from someone other than its author, and nobody is asked; ${UNREAD_RULES}`,
          "approve-first",
        ];
  },
  (r) =>
    protection(r) === true
      ? null
      : [
          "needs-you",
          person("open-pr"),
          `the forge blocks the merge (${r.facts.mergeState}) on a rule the board cannot tell, such as signed commits or a deployment: open the pull request`,
        ],
];

/** The placement table's rows, first match: every blocker before the approval rows. */
const ROWS = [...SETTLED_FIRST, ...BLOCKERS, ...LANE_ROWS];

const NO_COMMAND: Command = { command: null, withheld: null };

/** Merge now: every row passed. */
function mergeNow(
  facts: MergeFacts,
): Row & { 4: ReturnType<typeof mergeCommand> } {
  const built = mergeCommand(facts);
  const what =
    routeOf(facts) === "facts"
      ? "finished by hand, witnessed and mergeable at the head read"
      : "converged, witnessed and mergeable at the verified head";
  const says =
    built.command === null
      ? `${what}; the merge command is withheld: ${built.withheld} does not pass its form`
      : what;
  return ["ready", person("merge"), says, "merge-now", built];
}

/**
 * A trusted bot's verdict for the pull request: `null` when its author is
 * a person, or a bot the list does not name; a verdict that is not met
 * when the list itself does not read.
 */
function trustOf(facts: MergeFacts, rules: ReadyRules): TrustVerdict | null {
  const list = rules.trustedAutomation;
  if (list === undefined) return null;
  if (!list.ok)
    return facts.author?.endsWith("[bot]") === true
      ? { met: false, fact: list.failure.reason }
      : null;
  const entry = trustedEntryFor(facts.author, list.value);
  if (entry === null) return null;
  if (rules.reviewerApp === null)
    return {
      met: false,
      fact: `${entry.login} is trusted automation, but no reviewer app is named, so a person's approval is the review witness and its commits and files were not read`,
    };
  return trustVerdict(facts, entry);
}

/** What every row and condition reads, worked out once. */
function readOf(given: MergeFacts, rules: ReadyRules): Read {
  const facts = requiredBy(given, rules.requiredChecks ?? null);
  const checks = latestChecks(facts, rules);
  const runs = reviewerRuns(facts, rules);
  const trusted = trustOf(facts, rules);
  const posted = new Set(facts.checks.map((c) => c.name));
  return {
    facts,
    route: routeOf(facts),
    missing: (rules.requiredChecks ?? []).filter((n) => !posted.has(n)),
    seen: witness(facts, rules, runs),
    ciHeld:
      rules.ciHoldLabel !== null && facts.labels.includes(rules.ciHoldLabel),
    failing: checks.filter(
      (c) => c.state === "failure" && !isReviewerCheck(c, rules),
    ),
    // Unread reviewer order cannot establish which pending attempts ended.
    requiredPending: checks.some(
      (c) =>
        c.required &&
        c.state === "pending" &&
        (runs === null || !isReviewerCheck(c, rules) || runs.includes(c)),
    ),
    optional: checks.filter((c) => !c.required && !isReviewerCheck(c, rules)),
    state: facts.mergeQueue ? null : facts.mergeState,
    own: ownAuthor(facts) || trusted?.met === true,
    trusted,
    approved: approvedHere(facts),
    requiredChecksKnown: rules.requiredChecks !== null,
  };
}

/** The facts with `ci.required_checks` deciding which checks are required, where it is set. */
function requiredBy(
  facts: MergeFacts,
  names: readonly string[] | null,
): MergeFacts {
  if (names === null) return facts;
  return {
    ...facts,
    checks: facts.checks.map((c) => ({
      ...c,
      required: names.includes(c.name),
    })),
  };
}

/** Place one pull request (design/dispatch-board.md § Ready, exactly). */
export function readiness(facts: MergeFacts, rules: ReadyRules): Readiness {
  const r = readOf(facts, rules);
  const matched = ROWS.map((row) => row(r)).find((row) => row !== null);
  const [place, waitsOn, says, lane = null, built = NO_COMMAND] =
    matched ?? mergeNow(facts);
  const note = place === "ready" ? readyCheckNote(r.optional, r.state) : "";
  return {
    place,
    route: r.route,
    held: facts.held,
    lane,
    says: note ? `${says}. ${note}` : says,
    waitsOn,
    ...built,
    conditions: CONDITIONS.map((condition) => condition(r)),
    failing: r.failing.map((c) => c.name),
    requested: facts.requested,
  };
}

/** A card of Ready to merge, for ordering within a lane. */
export interface Ordered {
  number: number;
  lane: Lane;
  /** When it entered its lane, or the best the records say. */
  since: string;
  /** The pull requests that wait behind it in a serialized area. */
  unblocks: number[];
}

/** The order within Ready to merge: by lane, then those that unblock others, then the longest wait first. */
export function readyOrder<T extends Ordered>(cards: readonly T[]): T[] {
  return [...cards].sort(
    (a, b) =>
      LANES.indexOf(a.lane) - LANES.indexOf(b.lane) ||
      Number(b.unblocks.length > 0) - Number(a.unblocks.length > 0) ||
      a.since.localeCompare(b.since) ||
      a.number - b.number,
  );
}
