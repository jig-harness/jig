# Deferred threads — the review findings a pull request deferred to later

Read this from the deferred-findings check: every `**deferred**` reply
meant a follow-up item, and once a round finishes the resolved thread is
its only surviving record of the outcome. `<skill-dir>` stands for the
directory holding this skill's `SKILL.md`.

## The preview

`--resolved-summary` returns each resolved thread's `outcome`,
`trustedOutcome`, `markers` and the decision reply's own one-line
`outcomeSummary`, without dumping full multi-round comment history. A
`lastReplySummary` is the last reply, which may be an unrelated later
comment. Pass `--verify-authors`: without it no author is verified, so
`trustedOutcome` is `null` and `outcomeSummary` falls back to the latest
reply by anyone.

## Where the issue key comes from

Take a deferral's issue key from `outcomeSummary`, the reply that carries
the trusted outcome, and never treat a key in a different reply as the
deferral's. An `outcomeSummary` with no `trustedOutcome` is inconclusive:
re-run with `--verify-authors`, or read the pull request's comments for the
reply a verified writer posted, before using it.

Re-run the stream with `--include-resolved` when the preview does not name
the key, when `markersTruncated` is `true`, or when `commentsTruncated`
is `true`; that mode returns the resolved threads' full comment bodies.

## A finding in the reviewer's summary

It has no thread. Its answer is a comment on the pull request carrying a
`drive-pr-addressed` marker; read the pull request's comments for the
answers that start with `**deferred**`.

## Filing

File each missing item with the deferral step, through the tracker
interface, as `../resolve-review-comments/references/deferral-protocol.md`
says (for a pull request with no item, its issue-free form).

The thread stream's modes, the fields each returns and the checks each one
serves are in
[the thread stream](../../resolve-review-comments/references/thread-stream.md).
