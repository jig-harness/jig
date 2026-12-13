# The thread stream — unresolved, resolved and raw

Read this when a check needs a resolved thread's outcome, or a bot
comment's body as written: the stream returns unresolved threads in full
by default, and its modes widen it. `<skill-dir>` stands for the directory
holding this skill's `SKILL.md`.

## `--resolved-summary`

Widens the stream with compact index records for resolved threads (`path`,
`line`, `outcome`, `trustedOutcome`, `markers`, `humanParticipated`,
`openingSummary`, `lastReplySummary`, `outcomeSummary`), while keeping
unresolved threads full. The index is a preview: open the full thread
whenever its first-line previews leave the outcome or the construct
uncertain.

## `--include-resolved`

Returns full comment bodies for resolved threads as well, each line
carrying `isResolved`. Use it when the preview above leaves the outcome
uncertain.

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
