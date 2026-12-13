# The thread stream — unresolved, resolved and raw

Read this when a check needs a resolved thread's outcome, or a bot
comment's body as written: the stream returns unresolved threads in full
by default, and its modes widen it. `<skill-dir>` stands for the directory
holding this skill's `SKILL.md`.

## `--resolved-summary`

Widens the stream with compact index records for resolved threads (`path`,
`line`, `outcome`, `trustedOutcome`, `outcomeUnverified`, `markers`,
`humanParticipated`, `openingSummary`, `lastReplySummary`,
`outcomeSummary`), while keeping unresolved threads full. The index is a
preview: open the full thread whenever its previews leave the outcome or
the construct uncertain. `outcomeSummary` is the outcome reply's leading
lines within 200 characters, so the key a deferral filed is in it even
when that key sits on a later line than the outcome token, unless the
preview was cut; `outcomeUnverified` marks a record whose trusted outcome
a later reply, with an author permission that could not be read, may have
superseded.

A record stands for its thread only without `fullReadRequired`. When it
is `true`, `fullReadReasons` says why and the previews are not evidence:
read the whole thread before using any of them, even to decide whether
the thread holds a deferral at all.

| Reason | What the previews may miss |
|---|---|
| `comments-truncated` | Replies after the first page; read the thread on the pull request |
| `markers-truncated` | A marker too long to keep |
| `outcome-unverified-author` | The decision of a verified writer: no outcome reply was verified |
| `later-unverified-outcome` | A later reply, of unreadable author permission, that may supersede the decision |
| `outcome-preview-cut` | The rest of the decision reply, a key it filed included |
| `person-reply-not-shown` | A person's words that bind without an outcome token |

## `--include-resolved`

Returns full comment bodies for resolved threads as well, each line
carrying `isResolved`, and each thread's `commentsTruncated`. Use it when
the preview above leaves the outcome uncertain or the record carries
`fullReadRequired`. It does not complete a
thread whose `commentsTruncated` is `true`: read that thread on the pull
request.

## `--raw-bodies`

Turns off the stripping of collapsible bot walkthroughs and duplicated
AI-agent prompt blocks that both the full and the resolved stream apply to
bot-authored comments by default. A block is stripped only when the
comment still states something outside it, and one holding a severity
token, a category, a suggestion or a fence is kept, so the default stream
never returns a bot comment emptied of its finding. Set it when a stripped
body cannot establish the finding or the prior decision the reader needs.

## Where the resolved modes may be used

Only for checks that read a finished round's record: the reversal check in
the [triage rubric](triage-rubric.md) § Contradictory findings,
`drive-pr`'s human-thread check, and `followup`'s deferral tracking. Once
a round finishes, the resolved thread is the only surviving record of its
outcome.

Never on a counting path: `await-round.ts` and `converge.ts` measure open
work by line count, and a resolved thread is not open work.
