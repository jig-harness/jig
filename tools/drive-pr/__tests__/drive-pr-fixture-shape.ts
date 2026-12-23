import type {
  StickyBacklog,
  StickyBacklogEntry,
} from "./drive-pr-sticky-fixture.ts";

/** A fixture check-run's output: its title (default `No findings`) and its summary when set. */
export function checkRunOutput(c: { title?: string; summary?: string }): {
  title: string;
  summary?: string;
} {
  return {
    title: c.title ?? "No findings",
    ...(c.summary === undefined ? {} : { summary: c.summary }),
  };
}

/**
 * The shape of one scripted probe's fixture: every field `writeFixture`
 * writes a stubbed forge answer for, as the drive-pr test harness's
 * probes spell it out. Held in its own module to keep the harness file
 * within the size ratchet (ADR-0007); the harness re-exports it, so
 * tests keep importing it from there.
 */

export interface Fixture {
  prState?: string;
  /** The pull request's node id, as the closing-reference update names it. */
  pullRequestId?: string;
  /** The pull request's description; empty when unset. */
  body?: string;
  /** The pull request's head branch name. */
  headRefName?: string;
  /** The forge's closing references, as `{number, repository}`. */
  closingIssuesReferences?: Array<{ number: number; repository?: string }>;
  /** Model a closing-references connection with another page behind it. */
  closingReferencesIncomplete?: boolean;
  /** Move the description on the second closing-reference read. */
  closingReferenceMovesOnce?: boolean;
  head?: string;
  createdAt?: string;
  ciHeld?: boolean;
  /** Create an untracked file during set-verified's first exact PR snapshot. */
  dirtyOnFinalVerify?: boolean;
  /** Add no successful required-check runs: `checkRuns` holds all of them. */
  withoutRequiredSuccess?: boolean;
  /** check-runs on `head`. Omit the reviewer entry to model modes 2 and 4. */
  checkRuns?: Array<{
    name: string;
    status: string;
    conclusion: string | null;
    app: string;
    /** ISO timestamp, or null for a queued attempt that has not started. */
    started?: string | null;
    completed_at?: string;
    /** Links the check to its workflow run in `workflow-runs.json`. */
    check_suite?: { id: number };
    /** The run's `output.title`; default `No findings`. */
    title?: string;
    /** The run's `output.summary`; absent by default. */
    summary?: string;
  }>;
  /** Pull-request reviews (`pulls/{n}/reviews`), as the forge lists them. */
  reviews?: Array<{
    id: number;
    user: { login: string };
    state: string;
    commit_id: string;
    submitted_at?: string;
    body?: string;
  }>;
  statuses?: Array<{ context: string; state: string; description: string }>;
  /** Statuses reachable only on a SECOND API page — i.e. only with --paginate. */
  statusesPage2?: Array<{
    context: string;
    state: string;
    description: string;
  }>;
  /** Owner of the PR head repository; differs from base for a fork PR. */
  headRepoOwner?: string;
  /** Make the commit-status API unreadable, as a timeout or 403 would. */
  statusesUnreadable?: boolean;
  /**
   * Fail the FIRST `graphql` call of the whole invocation and succeed every
   * one after — targeting the reconciliation sweep's own thread listing
   * specifically, since the sweep issues it before `evaluate` ever runs
   * (SKILL.md § 1: "the gate reconciles it for you, before it evaluates
   * anything"). Models a sweep whose own enumeration failed (a transient
   * timeout, an auth blip) while `evaluate`'s later, independent listing —
   * graphql call #2 — succeeds normally, letting a `threads: []` fixture
   * still reach zero unresolved threads despite the sweep itself having run
   * and failed.
   */
  sweepThreadListingFailsOnce?: boolean;
  /**
   * Make the check-runs API unreadable, the same way — by removing the
   * fixture. On a MERGEABLE head that is INDETERMINATE; on a conflicting one
   * every consumer of it is skipped, so it must not block `PR_CONFLICTING`.
   */
  checkRunsUnreadable?: boolean;
  /** The check-runs read never answers, so its deadline cuts it short. */
  checkRunsHang?: boolean;
  /** The check-runs read answers this many times, then never again. */
  checkRunsHangAfter?: number;
  /** The check-runs listing's first page links a second that never answers. */
  checkRunsSecondPageHangs?: boolean;
  /**
   * The mergeability GitHub reports changes between the first `gh pr view`
   * read and later ones — the window `announce-merge-ready.ts` closes with its
   * last-moment re-read. Rides the same counter as `headMovesTo`.
   */
  mergeableMovesTo?: string;
  /**
   * Same mechanism, for `state`: models the last-moment re-read coming back
   * with a missing/null or unrecognized value on an otherwise-successful
   * response, distinct from `prState` (which would also change what
   * `drive-status.ts`'s OWN two reads see, and a non-OPEN prState there stops
   * the pass before it ever reaches CONVERGED). `null` models the field coming
   * back absent; any other string models a value that is not one of
   * OPEN/MERGED/CLOSED.
   */
  stateMovesTo?: string | null;
  /** Sticky-comment SHA. `null` posts no reviewer comment at all. */
  reviewedSha?: string | null;
  threads?: Array<{
    id: string;
    /**
     * Optional so a fixture can model a PR-LEVEL thread — GitHub answers
     * `path: null` for one, and `openThreadPaths` must not turn that into a
     * pseudo-path that then "recurs" every round. Serialised as
     * `null`, not omitted: the two are different wire shapes, and `null` is
     * the one GitHub actually sends.
     */
    path?: string;
    bot: boolean;
    /** `authorAssociation` of the thread's first comment. Default 'NONE'. */
    authorAssociation?: string;
    /** GitHub's `isResolved`. Default false — every listing reads open threads. */
    isResolved?: boolean;
    /**
     * The thread's comments, replacing the default single `a finding` one.
     * Only the reconciliation sweep reads bodies and per-comment
     * associations — every other consumer here cares about the thread's
     * existence, so the default stays a one-comment thread rather than making
     * every existing fixture spell out a comment list it never looks at.
     */
    comments?: Array<{
      author?: string;
      authorAssociation?: string;
      authorRepositoryWriter?: boolean;
      body: string;
      bot?: boolean;
      /** The forge's comment id, which its permalink then ends in. Default: a permalink without one. */
      id?: number;
    }>;
  }>;
  addressed?: string[];
  /** Durable answers with an outcome needed by a status-classification probe. */
  durableAddressed?: Array<{
    fingerprint: string;
    outcome: "rejected" | "wont-fix" | "deferred";
  }>;
  /** `author_association` for the addressed-marker comments. Default OWNER. */
  addressedBy?: string;
  /**
   * A trusted FIX-DEPENDENT marker naming a specific head — the
   * `<fingerprint>@<sha>` shape `answer-summary-finding.ts --pushed-sha`
   * writes, as opposed to `addressed`'s durable (no-`@sha`) shape. Posted as
   * an OWNER comment, exactly what a real driver's answer looks like.
   */
  fixDependentAddressed?: Array<{
    fingerprint: string;
    sha: string;
    outcome?: "accepted" | "moot";
    /**
     * The `#<round>` suffix a real answer stamps. Omitted writes a roundless
     * marker (the shape a roundless sticky produces); one behind the sticky's
     * own round models an answer posted in an earlier round.
     */
    round?: number;
  }>;
  /**
   * Anchored paths — a path here is treated as having an inline comment. The
   * round each was posted in defaults to the sticky's round, i.e. current.
   */
  anchored?: string[];
  /** Round stamped on the anchored inline comments (sticky is always 7). */
  anchoredRound?: number;
  /** Drop the sticky's own `ai-review-round` marker, as a regression would. */
  stickyRound?: null;
  /**
   * The sticky comment's own `updated_at` (ISO). Defaults to
   * `DEFAULT_STICKY_UPDATED_AT` — old enough to clear the stranded-bypass age
   * floor, and later than the `started` every bypass fixture uses, so probes
   * that are not about the sticky's dating are unaffected by it.
   */
  stickyUpdatedAt?: string;
  /**
   * Another actor pushes MID-EVALUATION: every head read after the first
   * answers with this SHA instead. Models the window between `evaluate()`'s
   * opening head read and its terminal one.
   */
  headMovesTo?: string;
  /** How many head reads still answer truthfully before the move. Default 1. */
  headMovesAfter?: number;
  /**
   * A head-carrying `gh pr view` read becomes UNREADABLE (non-zero exit) after
   * this many have already answered truthfully. Models a timeout or a 403 on
   * the confirmation read, as distinct from `headMovesTo` modelling a read that
   * succeeds but reports a change.
   */
  prViewUnreadableAfter?: number;
  /**
   * The PR MERGES (or closes) mid-evaluation: every `state` read after the
   * first answers with this, while the head stays exactly where it was. Models
   * the window between `evaluate()`'s opening liveness check and its terminal
   * return — invisible to a head-only witness, because a merge moves no ref.
   */
  stateChangesTo?: string;
  /** How many state reads still answer OPEN before the change. Default 1. */
  stateChangesAfter?: number;
  /** Extra reviewer comments that are NOT the sticky (no ai-code-review marker). */
  decoyReviewerComments?: string[];
  backlog?: StickyBacklog;
  /** Exact sticky backlog entries, for entry-level protocol probes. */
  backlogEntries?: StickyBacklogEntry[];
  unanchoredSummary?: number;
  /**
   * GitHub's mergeability verdict: `MERGEABLE`, `CONFLICTING`, or `UNKNOWN`
   * while it recomputes. Defaults to `MERGEABLE`.
   */
  mergeable?: string;
  /** `DIRTY`, `CLEAN`, `BEHIND`, … Evidence only; never decides a state. */
  mergeStateStatus?: string;
  /**
   * The PR is still a draft, which no reviewer arm looks at. `null` models the
   * field coming back WITH a null value on an otherwise-successful read — the
   * shape that would coerce to "Ready for review" and silently disarm the
   * gate, so it must be INDETERMINATE rather than a pass. Defaults to `false`.
   * For the field coming back OMITTED entirely (a distinct wire shape from
   * `null`), see `isDraftAbsent`.
   */
  isDraft?: boolean | null;
  /**
   * Omits `isDraft` from the `gh pr view` response entirely, rather than
   * answering it with `null` — the genuinely-absent-key shape `isDraft: null`
   * cannot model, since JSON.stringify always serialises a `null` value's key.
   * `evaluate()` reads both the same way (`typeof draft !== 'boolean'`), so
   * this and `isDraft: null` are expected to reach the identical
   * INDETERMINATE outcome.
   */
  isDraftAbsent?: boolean;
  /**
   * The PR is converted (back) to a draft mid-evaluation: every `isDraft`-
   * carrying read after the first answers `true` instead of `false`. Rides the
   * same read counter as `headMovesTo` — `still_on_head` reads `isDraft`
   * together with `state`, `headRefOid` and `baseRefOid` in one call.
   */
  isDraftMovesTo?: boolean;
  /**
   * `gh pr view --json` rejects the `mergeable` field, so a read that still
   * goes through it (the CI hold's mergeability read) fails; the push must wait
   * rather than proceed unheld.
   */
  mergeabilityUnreadable?: boolean;
  /** The PR's base branch tip SHA. Defaults to `BASE`. */
  base?: string;
  /**
   * The pull request's recorded base commit (`baseRefOid`), when it lags the
   * base branch's live head (`base`) because GitHub has not refreshed it after
   * another pull request merged. Defaults to `base`.
   */
  baseRecorded?: string;
  /**
   * Another actor pushes to the BASE branch mid-evaluation, head unchanged.
   * Same mechanism as `headMovesTo` — the stub's read counter is shared,
   * since `still_on_head` reads head and base together.
   */
  baseMovesTo?: string;
  /** How many head/base reads still answer truthfully before the move. */
  baseMovesAfter?: number;
  /**
   * `baseRefName` comes back `null` even though the read otherwise succeeds —
   * drive.ts must report "unavailable", never guess a fallback branch name.
   */
  baseRefNameMissing?: boolean;
  /**
   * `mergeStateStatus` comes back `null` on an otherwise successful read. Like
   * `baseRefName` it is reported, never branched on, so it must NOT block the
   * state it merely annotates.
   */
  mergeStateStatusMissing?: boolean;
  /**
   * Every `gh pr view` call fails with a TRANSIENT error — a network blip, a
   * timeout, a rate limit. Must report INDETERMINATE (exit 1) and stay
   * retryable, never be mistaken for a prerequisite failure.
   */
  transientMergeabilityFailure?: boolean;
  /** Every `gh` call is refused for the spent rate limit: the pull request's reads (`reads`), or the repository's too (`all`). */
  forgeRateLimited?: "reads" | "all";
  /**
   * ONLY the reconciliation sweep's own liveness probe fails — the `--json
   * state` (exact field, nothing else) read drive-status.ts makes immediately
   * ahead of the sweep. Every other `gh pr view` succeeds, so `evaluate()`
   * still reaches a verdict normally.
   *
   * That is the precise reachable path a fail-closed SKIP would have opened:
   * probe blips, sweep silently does not run, evaluation succeeds and returns
   * a verdict that does NOT re-arm — leaving nothing to retry the sweep ever
   * again.
   */
  liveProbeFails?: boolean;
  /**
   * The sweep's own liveness probe answers `CLOSED` the FIRST time and `OPEN`
   * thereafter — the reopen window. `evaluate()`'s snapshot asks for a
   * comma-joined field list, so it is unaffected and sees the PR as open,
   * which is precisely the disagreement the skip-retraction exists to catch.
   */
  liveProbeSaysClosedOnce?: boolean;
  /**
   * `evaluate()`'s own fuller snapshot (its REST read of the pull document,
   * and any comma-joined `--json` field list) fails with a 502, every time,
   * while the sweep's single-field `state` probe still answers. Each snapshot
   * request is logged to `snapshot-reads`. Pairs
   * with `liveProbeSaysClosedOnce` to model the two reads disagreeing in the
   * one way that has to terminate rather than loop.
   */
  snapshotUnreadable?: boolean;
  /**
   * The pull document the evaluation reads carries this ETag, and a read that
   * sends it back is answered `304 Not Modified`. Each of those reads is
   * logged to `pull-reads` as `<status> <caller>`.
   */
  pullEtag?: string;
  /**
   * The sweep's liveness probe answers `CLOSED` on EVERY call while
   * `evaluate()`'s snapshot keeps reporting the PR open — a persistent
   * disagreement between the two reads, as opposed to
   * `liveProbeSaysClosedOnce`'s single-shot one. Only this shape reaches the
   * skip retraction repeatedly, which is what its own bound is about.
   */
  liveProbeSaysClosedAlways?: boolean;
}

export type FixtureThread = NonNullable<Fixture["threads"]>[number];

/**
 * A thread's GraphQL comment nodes. Default — no `comments` given — is the
 * single `a finding` comment every older fixture assumed, at the
 * thread's own permalink; an explicit list gets a permalink PER comment,
 * because the reconciliation sweep keys a re-hold on the qualifying comment's
 * own url and one url shared across a thread could not tell "the same reply"
 * from "a different one" (same reason reconcile-replied-threads.test.ts builds
 * its fixtures that way).
 */
export function threadCommentNodes(
  t: FixtureThread,
  originalCommitOid: string,
): Array<Record<string, unknown>> {
  const cs: NonNullable<FixtureThread["comments"]> = t.comments ?? [
    { authorAssociation: t.authorAssociation ?? "NONE", body: "a finding" },
  ];
  return cs.map((c, i) => {
    const login =
      c.author ??
      (c.authorAssociation === "OWNER" ||
      c.authorAssociation === "MEMBER" ||
      c.authorAssociation === "COLLABORATOR"
        ? "example-user-2"
        : "example-review[bot]");
    // A thread's `bot` names who opened it; a reply is typed as GitHub types
    // its own author, so a person answering a bot's thread is a `User`.
    const bot = c.bot ?? (i === 0 ? t.bot : login.endsWith("[bot]"));
    return {
      url:
        t.comments === undefined
          ? `https://example.invalid/${t.id}`
          : `https://example.invalid/${t.id}/comment-${i}${c.id === undefined ? "" : `#discussion_r${c.id}`}`,
      author: { login, __typename: bot ? "Bot" : "User" },
      authorAssociation: c.authorAssociation ?? "NONE",
      createdAt: new Date(Date.UTC(2026, 8, 10, 10, 0, i)).toISOString(),
      lastEditedAt: null,
      body: c.body,
      originalCommit: { oid: originalCommitOid },
    };
  });
}
