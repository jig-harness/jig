# Deferred threads — the review findings a pull request deferred to later

Read this from the deferred-findings check: every `**deferred**` reply
meant a follow-up item, and once a round finishes the resolved thread is
its only surviving record of the outcome. `<skill-dir>` stands for the
directory holding this skill's `SKILL.md`.

## The preview

`--resolved-summary` returns each resolved thread's `outcome`,
`trustedOutcome`, `markers` and the decision reply's own `outcomeSummary`
— its leading lines within 200 characters — without dumping full
multi-round comment history. A `lastReplySummary` is the last reply, which
may be an unrelated later comment. Pass `--verify-authors`: without it no
author is verified, so `trustedOutcome` is `null` and `outcomeSummary`
falls back to the latest reply by anyone.

## Where the issue key comes from

First set aside every record that carries `fullReadRequired`: its previews
cannot say whether the thread holds a deferral at all, so read that whole
thread before deciding, whatever its `outcome` reads
([thread stream](../../resolve-review-comments/references/thread-stream.md#--resolved-summary)
names each of its `fullReadReasons`). For the others, take a deferral's
issue key from `outcomeSummary`, the reply that carries
the trusted outcome, and never treat a key in a different reply as the
deferral's. Inside that preview, the key the reply *filed* is the
deferral's (`Filed ENG-11 for this finding.`); a key it only depends on
(`depends on ENG-10`) is not, and a reply that names neither leaves the
key to the full thread. A record with no `trustedOutcome`, with
`outcomeUnverified`, with a cut preview or with a person's reply the
previews leave out carries `fullReadRequired`, so it never reaches this
step on its previews.

Re-run the stream with `--include-resolved` when the preview does not name
the key or the record carries `fullReadRequired`; that mode returns the
resolved threads' full comment bodies. It does not complete a thread whose
`commentsTruncated` is `true`: the listing reads one page of replies, so a
deferral posted after that page stays out of the stream either way, and
whether the thread was deferred, and under which key, has to come from the
thread's every reply on the pull request.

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
