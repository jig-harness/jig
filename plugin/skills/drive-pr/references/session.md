# drive-pr: handoff, session budget, merge-readiness, deadlines and the mailbox

## Contents

- [Handing off before you degrade](#handing-off-before-you-degrade)
- [Session-budget honesty](#session-budget-honesty)
- [Announcing merge-readiness](#announcing-merge-readiness)
- [Deadlines](#deadlines)
- [The drive mailbox](#the-drive-mailbox)

What a session does as its context or budget runs down, how merge-readiness is announced, the drive's deadlines, and the drive mailbox. [`SKILL.md`](../SKILL.md) links here. Commands write this skill's directory, the one holding `SKILL.md`, as `<skill-dir>`: replace it with that absolute path before running one.

## Handing off before you degrade

**judgment** — Assess context pressure against the configured dial; the turn-budget guard and fresh-state recovery remain mandatory.

**Hand off when the driving session's context passes `$DRIVE_PR_HANDOFF_AT`,
rather than degrading past it.** The threshold is a dial, set per drive:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive 123 --handoff-at 50         # the DEFAULT. alias: careful
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive 123 --handoff-at 75         # alias: eager
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive 123 --handoff-at never      # continuous. alias: continuous
```

`50` is the default because it is the safest point, not the only sensible one.
`75` trades some late-session quality for fewer session boundaries. `never` ends
handoffs entirely: the drive runs through compaction and leans on the durable
state and `.context/pr-drive-<PR>.md` to survive it — which is why `drive.ts`
refuses that setting unless the durable held batch is available (§ 3).

**This dial is agent-judged, not measured — it is the softest thing in this
skill.** Nothing here can read a session's context usage, so `drive.ts` exports
the setting and *you* act on it, exactly as with `$DRIVE_PR_REFLECT_DUE`. No
script enforces it and none pretends to; the same refusal to fake an
unobservable quantity as § Session-budget honesty's stance on *pacing* below.
(That section's other half is measured — a quota wall is detected after the
fact, from the vendor's own record. Detection is not pacing, and neither one
tells you anything about context usage.) If the harness ever
exposes a programmatic context measure, that is the upgrade path — this becomes
a real guard and the paragraph goes away.

**The turn budget is the one neighbouring quantity that *is* measured, and it is
not this dial.** The harness caps agentic turns (API round-trips) per user
message and, on reaching it, aborts the session outright — `Claude Code error:
Reached maximum number of turns (1000)` — mid-action, with no handoff written.
Under Claude Code, the plugin's turn-budget hook
(`<plugin-dir>/hooks/turn-budget-guard.ts`, run before every tool call) counts
round-trips off the transcript and injects a wrap-up instruction some turns
short of the cap. Under Codex it counts distinct response ids from token
usage records since the task-start event and reports the count for information
([plugin README § Codex notes](../../../README.md#codex-notes)). Codex has no
turn cap. Keep working within the pass deadline. **When Claude Code receives
a wrap-up warning, finish only the step in flight, run `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state handoff
[PR]`, report, and end the turn** — do not open another triage-fix-validate
cycle inside that margin. Why the counting is an approximation:
[terminal-states.md](terminal-states.md) § The turn budget.

Under `drive.ts` every round is a fresh agent process, so context resets per
round by construction. The dial therefore bites only where that is not true: a
single round big enough to strain one context, the interactive `/loop /jig:drive-pr --interactive`
path where one session spans rounds, and `--handoff-at never`, whose whole point
is surviving compaction *within* a round.

`.context/pr-drive-<PR>.md` is the resumption point in each of those. `drive.ts`
refreshes its machine half every round — round count, phase, last verified SHA,
the Refocus intent chain (§ 3), every parked item with the decision it needs,
and the held batch — and
everything below the `narrative below this line` marker is yours and is
preserved across regenerations. Keep the narrative **short**: what this round
changed, which arbiter verdicts were taken and why, what the next round should
look at. It is a resumption aid, not a log.

**Resuming after a compaction is the harder case, and the machine block says so
in the file.** A fresh successor session has nothing but that file; a compacted
one still holds a degraded version of its own round and will prefer it if you
let it. Against your own recollection the file wins, unconditionally — it is
regenerated on every state-mutating command, a compacted memory of the round is
not.

**It is not claimed to be a transactional mirror of the JSON state; chasing
that is asymptotic, and this skill does not try.** The state write and the
handoff write are two separate `mv`s; a kill
in the narrow window between them is a real gap that no amount of locking
closes — locking only serialises writers against each other, never against the
process being killed mid-sequence. So treat the file as what it honestly is: an
**orientation** aid, current as of its last regeneration, not a dispatch
source. Before acting on anything in it that matters — the held batch above
all — re-read it fresh: `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state held [PR]` / `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state get [PR]` /
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state parked-keys [PR]`. Step 6's `finish-round.ts` already does exactly this for
the held batch — it reads `held` back from state, never from memory. The same
discipline applies to every other field the file displays.

## Session-budget honesty

**exact** — Use the vendor-evidence and driver decisions documented here; do not invent advance pacing or a successor behind the same quota wall.

**The agent cannot introspect Claude's 5-hour usage window *in advance*.**
There is no API for it, so this skill does not pace against it. It does
**detect** the wall after the fact, because the wall announces itself with a
reset time: a Claude Code pass's transcript records
`{"error":"rate_limit","apiErrorStatus":429,…}` whose text reads
`You've hit your session limit · resets 3:20am (UTC)` (a short window) or
`You've hit your weekly limit · resets Nov 27, 11am (UTC)` (a weekly window,
with the dated reset it states), and Codex
writes `used_percent`, `window_minutes` and an absolute `resets_at` epoch on
every turn. `lib/quota/` reads it, one adapter per vendor, and the driver acts
on the answer:

- a **short** window, with a reset it can resolve inside the sleep bound
  (`$DRIVE_PR_QUOTA_MAX_SLEEP_SEC`, default 6h): **sleep through it and
  resume**, locks held and refreshing. Stopping here would cost a re-arm
  nobody is awake to perform;
- anything else — a **weekly** window, one that cannot be classified, a reset
  that cannot be resolved or that lands beyond the bound: **exit `16`,
  QUOTA_PARKED**, and say so as a clock rather than as a fault;
- a refused **sign-in** at the pass's startup (an API error record whose
  `error` is `authentication_failed` or whose text opens on a recognised
  sign-in phrase, `shared/sign-in-phrase.ts`, before the pass's first model
  turn; a later one is an ordinary failed pass): the same stop, with the park's
  window `unauthorized`, re-armable once the account is signed in again or
  on another account. A review pass and a repair pass (conflict, CI repair,
  CI diagnosis, backlog verification) both read it; a repair pass refused
  this way did no work, so it is not charged to its repair budget. It is
  the only subscription-account wall a repair pass reads.

On an OpenCode provider account, the driver reads refusals from the pass's
JSON output. `provider.rate-limit` and `provider.go-limit` are usage limits.
The driver sleeps through a reported reset within the sleep bound, or records
a quota park and exits `16`. Only a failed pass's refusal counts: one a pass
printed and then recovered from before exiting successfully is not a wall.
A spent-credit refusal outranks a later rate limit in the same pass, because
waiting does not clear it. A credit refusal or a credential refusal at
startup also parks the drive; a repair pass refused at startup is not charged
to its repair budget, like the transcript-read sign-in above. A
conflict-resolution pass's wall is slept through only while its repair budget
has another attempt — once that is spent the drive parks instead, so a re-arm
after the reset starts a fresh budget rather than holding this drive's locks
through the wait. The same quota handling applies after a failed review or
repair pass.

The asymmetry is deliberate and every uncertainty resolves toward stopping:
sleeping when we should have stopped strands a drive — and its locks, and
its worktree — for days, where stopping when we could have slept costs a
re-arm. An unclassified window is therefore treated exactly like a weekly one.
**Do not dispatch a successor session on the same account in this state**,
and that is the point of distinguishing it at all: a successor on the same
subscription is behind the same wall, so handing off converts one parked
drive into two, and `drive.ts` refuses that re-arm itself (exit `16`). A
successor whose pass bills another account may pick the drive up now; the
exit names the wall's account and prints the command ([§ Picking up a stopped
drive](running.md#picking-up-a-stopped-drive)). (The
`.context/pr-drive-<PR>.md` file is unaffected — it is refreshed at the top of
every round as a resumption aid, and having it current is exactly what makes
the eventual re-arm cheap. The thing being suppressed is the decision to hand
the work to someone else *now*, not the trail that makes picking it up
possible.)

**Whose wall was it?** A vendor's usage wall is account-wide even though its
transcript is per-session, so recognising a wall is only half the answer — the
other half is proving it belongs to the pass this driver just spawned.
Matching the record's `cwd` narrows it to this worktree and no further, and a
human's interactive Claude or Codex session sitting in that same worktree is
common while a drive runs: the drive locks exclude other
*drivers*, not a chat. Left there, that session's
weekly wall could park a pass that failed for its own reasons, its short wall
could sleep the drive for hours, and — the Codex case — its later healthy
telemetry could clear the failed pass's real wall. So `drive.ts` binds the
evidence before the spawn:

- `snapshotQuotaSessions()` records every session file its walk reaches — the
  Claude adapter's `candidateFiles()` walks through
  `<project>/<session-id>/subagents/agent-*.jsonl`, with a directory-depth
  bound and one aggregate entry and time budget for the whole tree. The
  snapshot and detection share that walk. When the pass carries a session id,
  detection also reads `<project>/<session-id>.jsonl` and its `subagents/`
  by name, so a tree too large to walk within those bounds usually cannot
  hide the pass's own wall. The by-name lookup has its own bounds (20,000
  entries and five seconds), so a projects tree large or slow enough to
  exhaust them can still hide the transcript. A pass failure whose walk was
  cut short before it found a wall says so in the drive's closing report
  (cause `unknown`), since "no wall found" was then not a finding; that
  Claude scan's part of that warning is withheld when the by-name lookup read
  the pass's session whole, because the pass's own transcript was then
  checked. The pre-spawn walk runs before the final check of the mailbox and claims.
  A review pass is charged only after that check. For a resumed session
  or a transcript that may predate the pass, a wall counts only if its
  timestamp is later than the spawn millisecond. An ambiguous wall leaves
  the pass as an ordinary failure. Another adapter's truncated scan (Codex)
  still raises its own warning.
  Subagent records carry the parent
  session id and use the same exact-id correlation below. Both vendors
  create a session's file when the session starts, so anything
  appearing afterwards is a session started during the pass — and, absent the
  exact-id correlation below, anything in the snapshot is treated as somebody
  else's, however recently it was appended to. That treatment is not
  universally true of the underlying file: a pass invoked with an exact
  `--resume <id>` appends new records to a transcript that necessarily
  existed in the snapshot too, and `prepareQuotaSpawn()`'s exact-id
  correlation is exactly what recovers evidence from that file despite the
  blanket exclusion — see the bullet below. This covers every vendor and
  closes the dominant case, since a chat almost always predates the pass
  beside it. It is not a pure win on the Codex side, and the
  adapter says so where it applies: `rate_limits` is *account*-scoped, so a
  stranger's newer healthy reading was real evidence the account had
  recovered, and discarding it can leave a stale wall of ours standing that
  the stranger's reading would have cleared — a stop becoming a sleep, bounded by
  the window's own reset and again by `$DRIVE_PR_QUOTA_MAX_SLEEP_SEC`.
- `prepareQuotaSpawn()` goes further where the vendor allows it. Claude Code
  accepts a caller-supplied `--session-id`, so its adapter mints one, and the
  adapter then matches only records carrying that id — exact, including
  against a session that starts inside the spawn window. `codex exec` has no
  equivalent flag, so that vendor relies on the snapshot alone; isolating it
  via a per-pass `CODEX_HOME` would work but relocates `auth.json` with it,
  and is deferred until the residual is measured as worth that risk.

An adapter the correlation does not name is **not** suppressed — a pass may
spawn another agent tool's command line (for example `codex exec`) beneath
it, so a Codex wall can be the genuine
cause of a Claude pass's failure. Amending the pass argv is also the one thing
here that could break a pass that would otherwise have run, so an adapter only
claims a command whose basename *is* its CLI (never a wrapper). Even a
correctly-recognised command is never amended with a fresh `--session-id` once
it already selects a session of its own (`--resume`, `--continue`, a caller's
own `--session-id`) — "claims" and "injects a fresh id" are different
questions, and the exceptions below answer the first one `yes` for several of
these forms while the second stays `no` for every one of them. The exceptions,
all without injecting anything: the Claude adapter still *claims* a command
carrying an unambiguous long-form `--resume <value>`/`--resume=<value>` (no
`--fork-session` alongside it, which mints a new id instead of reusing the
resumed one) or a caller-supplied `--session-id <value>`/`--session-id=<value>`,
correlating on that exact id directly rather than minting one, since the CLI's
long-form syntax hands it an explicit, unambiguous target either way. It also claims a
long-form `--continue`, and a bare/ambiguous long-form `--resume` it could not
read a value from (again, neither paired with `--fork-session`) — both
unambiguously confirm the vendor and that this exact command deliberately
continues or resumes an existing session, just without an exact id to
correlate on, so the correlation carries `sessionId: null` instead. The short `-c`/`-r` forms and a standalone
`--fork-session` still leave the command fully unclaimed: this loop cannot tell
an actual short flag from a value character that merely happens to match one
without the CLI's own undocumented option
table, and `--fork-session` mints a genuinely new transcript file rather than
appending to an existing one, so there is nothing for it to correlate against
in the first place. `DRIVE_PR_QUOTA_NO_SPAWN_PREP=1` turns the amendment off
wholesale.

What the skill still does about the budget it cannot see:

- the per-round handoff file makes a budget-exhaustion interruption cheap to
  resume — a successor picks up parked decisions, the held batch and the
  verified SHA, not a blank PR;
- prefer `drive.ts` (fresh process per round) for long converges, so an
  exhausted window costs one round, not the drive;
- run the expensive phases — a remote test box, the full gates — at most **once per round**,
  against step 5's emitted cumulative plan. Once per round is the whole saving;
  the plan's *breadth* is not a budget lever, and narrowing it with `--delta` to
  buy time is exactly the trade step 5 refuses.

## Announcing merge-readiness

**exact** — Announce only through the guarded script after verified convergence.

On verified convergence only:

**exact** — Where the session runs in an Orca workspace (or another workspace
manager that links a workspace to a pull request) and the pull request was
driven in this worktree, make the workspace point at it before announcing.
In Orca this is the command below: it reads the workspace's linked pull
request and sets it only when it is missing or names another one, prints
what it did, does nothing outside Orca, and only warns (exit `0`) when Orca
fails. Skip it for a pull request driven from a different worktree, whose
workspace is not this one.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr workspace-pr-link <PR>
```

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun "<skill-dir>/../../shared/command.ts" --stdin-file followups.md -- bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr announce-merge-ready [PR]
```

It re-checks `drive-status.ts` itself and refuses unless the state is
`CONVERGED` **and** the non-reviewer CI verdict is exactly `green` **and** this
worktree is clean — an announcement is the artefact a human is most likely to
act on without re-deriving it, so it is gated harder than the loop's own exit.
That verdict counts a completed `neutral` or `skipped` run as not-failing, and
the posted wording says so rather than claiming every check passed. The
clean-tree gate exists because the first two are claims about the remote:
neither sees an edit no round shipped, and a merge is exactly when an unshipped
local edit dies silently with the worktree.

It posts once per head: the announcement is a claim per pull request and head
of the shared forge-claims module, posted only while its merge-readiness checks
hold. The pre-post sweep settles every sequential re-run; the concurrent case
it cannot (two drivers both pass the sweep before either posts) is settled by
the claim's read-back instead — comment ids are monotonic, so the earliest
trusted announcement of the head wins and every other driver withdraws its
**own** comment. A read-back that never lists the comment it posted withdraws
it and exits `1`.

It re-reads the PR's `state` **and** head at each of the points below, and the
same condition means the same thing at every one: a PR that is no longer `OPEN`
exits `5` (the merge decision this comment exists to inform has already been
taken), a moved head exits `4`, and an unreadable answer refuses. The reads are
up front — before any path that can exit claiming success, including "already
announced" — immediately before posting, and immediately after. The last two
also carry **mergeability**, which state and head cannot witness: a base branch
advancing flips the PR to `CONFLICTING` with the head untouched, so a head-only
check would announce, or keep standing, a "Safe to merge" on a PR that no longer
merges. That last read withdraws the comment this process just wrote before
exiting, because the `GET` and the `POST` are separate operations and narrowing that
window is not closing it.

Each run also retracts announcements the PR has **demonstrably moved past** —
a head that is a strict ancestor of the live one. Not "a head I do not
recognise": nothing can read the head atomically with the `DELETE`, so an
unfamiliar head may be a *newer* one another driver validly announced, and
deleting it would destroy the correct artefact. `--dry-run` retracts nothing.

That retraction runs **before** the convergence and CI gates, not after. Those
gates are about whether *this* run may announce; a stale "Safe to merge" left by
an interrupted earlier run is wrong regardless, and gating cleanup behind them
would leave it standing for the whole of the next head's review — exactly the window in
which a human is most likely to read it and act.

Write follow-ups (deferred issue links, wont-fix items worth a human glance)
to the input file with the file editor **only when they exist**. Otherwise run
`announce-merge-ready.ts` directly without the input-file wrapper. With empty stdin the section is omitted
entirely — no "Follow-ups: none" boilerplate, because a standing empty section
trains readers to skip the block where the non-empty case needs their eyes.

The wording is "safe to merge from the driver's perspective". Marking a PR ready
and merging it stay human steps.

On top of those gates it asks the Ready predicate (`harness:skills/drive-pr/lib/merge-ready.ts`,
the one the dispatcher's tick places the pull request with) about
the live head: the forge must witness a review of it (the reviewer app's check
run, or a person's approval where no app is named), an outside author's pull
request needs a person's approval (unless its author is a bot the default
branch's `pull_requests.trusted_automation` lists and every rule of that
setting holds), and branch protection must let it merge. It
posts only in merge now or approve first, the second worded "an approval is
still required", and otherwise refuses with the predicate's reason (exit `4`,
or `1` when the forge's facts did not read). And it waits (exit `4`) until
each reviewer `review.draft_skipping_reviewers` names has a check run on the
head that started after the pull request was last marked Ready, so it never
vouches for a head such a reviewer has not looked at since. A drive waits for
the same condition before it reports convergence.

## Deadlines

**exact** — Retain the documented deadline guarantees; tune a knob only for an evidenced slow operation.

`--timeout` bounds the waiting **between** `drive-status.ts` polls and, from a
poll's second evaluation on, its opening and terminal pull-request requests
(every request of a poll's first evaluation keeps its own call deadline); nothing else. A connection that is accepted but never completes is only ever noticed
*between* calls, so it outlives every deadline the driver advertises — and an
unattended loop has nobody to notice it has stopped (mode 13 in
`references/terminal-states.md`). Every outbound call therefore carries its own:

| Knob | Default | Bounds |
|------|---------|--------|
| `GH_CALL_TIMEOUT` | 30s | one `gh` call, and one page of a head's check-runs listing (the whole listing: four times this) |
| `DRIVE_PR_HELPER_TIMEOUT` | 120s | one helper subprocess (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-status --once`, `list-unresolved-threads.ts`, `summary-findings.ts`, `resolve-thread.ts`) |
| `DRIVE_PR_PUSH_TIMEOUT` | 3600s | the `git push` itself, pre-push gates included |
| `DRIVE_PR_PASS_TIMEOUT` | 5400s | one whole pass (`--pass-timeout`; `0` disables) |
| `DRIVE_PR_FOREGROUND_WAIT_TIMEOUT` | 5400s | one command launched through `foreground-wait.ts` (a whole `finish-round.ts`, not just its push); an unusable value is refused at launch |

`drive.ts`'s own `drive-status.ts` spawn is the one deliberate exception: it
forwards `--timeout` and is *supposed* to poll for as long as the driver asked.

**GraphQL spend.** The token's hourly GraphQL bucket is shared by every
drive on the machine, so the resolution of `gh repo view` — a value that never
changes for a checkout — goes through `lib/gh-conditional.ts`'s `cachedRepoView`
rather than one GraphQL call per script per round. The cache key is the
checkout's remotes, `gh repo set-default` and `$GH_REPO`, read from the same
`cwd`/`env` the `gh` call receives (so `ghRepoEnv()`'s "the repository *at* `cwd`"
guarantee is preserved, and the remote-URL verification in `base-sync.ts` /
`self-inflicted.ts` still runs against the value `gh` resolved). Only a
successful, non-empty answer is cached. The reads that want a PR's state
and nothing else — `drive-status.ts`'s sweep liveness probe and `evaluate()`'s
`closedSinceOpen` recheck — go through `lib/pr-state.ts`'s `readPrState`, a
conditional REST read (an unchanged PR answers `304`, which the GraphQL bucket
never sees) that fails closed to "cannot read" and, for a URL or branch argument
with no REST path, falls back to `gh pr view`. The probe passes its remaining
`--timeout` through, so the read is bounded by the poll budget: every stage
(scope resolution, the API call, the `gh pr view` fallback) debits it and none
starts once it is spent. The evaluation's field-rich read of the pull
request (state, draft, head and base commit and branch, `mergeable` and the
merge state) and `stillOnHead`'s recheck of it are one conditional REST read
of the pull document, `lib/status/pr-snapshot.ts`'s `readPrSnapshot`: an
unchanged PR answers `304` and the kept reading is reused, and both reads
take every compared value from that one document, so no guard compares a
REST value with a GraphQL one. A failed conditional read, or a kept reading
that is not a whole pull document, is followed by one full read (not after a
rate limit, an auth failure or a missing pull request, which a second request
cannot clear). From the second evaluation on, the opening read and the terminal recheck
each run within what remains of the invocation's `--timeout`, and either is refused
once it is spent; every request of the first evaluation keeps its own call deadline. A `null`
`mergeable`, which GitHub sends while it computes mergeability, reads as
`UNKNOWN`. `drive-status.ts` resolves a URL or branch argument to its number
once, before the first evaluation. `await-round.ts`
(the `resolve-review-comments` skill) documents the conditional-REST polling of
PR state and checks; `JIG_GH_CACHE` / `JIG_GH_CACHE_DIR` control the
cache, and it is off under `NODE_ENV=test` unless a directory is given.
The paged REST reads an evaluation only observes (issue comments, reviews,
review comments, check runs, commit statuses, workflow runs) go through
`lib/paged-read.ts`: within one `evaluate()` every reader shares one reading
per resource, and across evaluations each page is asked again with its ETag,
so an unchanged pull request costs `304`s; any failure reads the resource
whole. A read that guards a write, a resolve, a ledger write or an
announcement (the ledger's comment listing, the re-arm read of a person's
answers, the summary-findings marker check) never takes that shared reading:
it walks the pages itself, each asked with its kept ETag (`guarding`), so
what it authorizes rests on GitHub's `304` or `200` in that call. The
check-run, status and workflow-run listings behind a CI-green proof are read
whole with no validator (`fresh`).

**The pass itself is bounded too.** Every other stop in this loop fires only
*between* rounds (`--max-rounds`, the stall streak — [`STALLED`](../../../protocol/drive-exits.md), which counts
**completed** no-op rounds — and the status poll's own `--timeout`), and the
driver's claim heartbeat keeps refreshing from a timer, so a pass that never
returns would look *live* and healthy indefinitely. `DRIVE_PR_PASS_TIMEOUT`
(90 minutes) is the backstop against that wedge, not a budget: widen it if a
real round ever reaches it; do not tighten it to make the loop feel faster.
The prompt of each documented pass the driver spawns under a deadline
states the deadline it enforces on that spawn, after the wall-clock cap's
cut, as a duration from the pass's start, on the line after the pass role (a
person's own pass command, and a spawn with no deadline, get no line): plan
long steps (the validation, the push) to finish before it, and do not pace the
round to it. **To check the time left, run the `time-left` command that line
gives, exactly as written.** It ends in the deadline as epoch milliseconds and
prints the whole seconds left, zero or less once the deadline has passed. Run
it before stopping a validation or skipping a step for lack of time, and go by
its answer: the line names no clock time, and the local date or time zone a
runtime reports says nothing about what is left. A witnessed kill is restarted from, up to `drive.pass_deadline_retries` per
drive (§ Running it). Past that budget it stops with [`PASS_DEADLINE`](../../../protocol/drive-exits.md), because
"ran out of wall clock" and "the pass is broken" call for different next
actions — and because a killed pass strands whatever it was doing, so the
stop names the recovery checks
(`bun "<skill-dir>/../../shared/command.ts" -- git status --short`, and `bun "<skill-dir>/../../shared/command.ts" -- git rev-list --count 'refs/remotes/<remote>/<head-branch>..HEAD'`).

A fired deadline is an ordinary non-zero exit, and every caller treats it as an
**unreadable** answer: a killed `gh pr view` is never "the PR is not open" and
never permission to push. Widen a knob if a slow link makes one fire routinely;
do not remove it.

The deadline is implemented once per script family. `shared/drive/proc.ts`
is the chokepoint for this skill's scripts — the timer runs in the process that
spawned the child. On Windows, tree enumeration uses the native process
provider through PowerShell. The
resolve-review-comments scripts the loop invokes (`await-round.ts`,
`converge.ts`, `reply-to-thread.ts`, `list-unresolved-threads.ts`,
`resolve-thread.ts`) are TypeScript too and get the same guarantee from the
shared chokepoints their scripts import (`shared/review-threads/gh.ts`,
`shared/drive/proc.ts`). Every deadline ends
the process **group** on POSIX, or the captured process identities on Windows:
the caller is waiting on the pipe, not on the command,
so a surviving descendant keeps it blocked no matter what happened to the
process the deadline signalled.

That group isolation is also why a **cancellation** has to be forwarded rather
than merely delivered. A deadlined child leads its own group, so a signal sent
to the driver — `kill <pid>`, a supervisor shutting a worker down — never
reaches it, and the call runs to completion after the operator believes it was
cancelled. `shared/drive/proc.ts` installs a `SIGINT`/`SIGTERM`/`SIGHUP` handler
(and `SIGBREAK` on Windows) at import time (the
only point early enough to run before `drive.ts`'s and `lock.ts`'s own
handlers, which exit) that TERMs every live group it detached, escalates to
`SIGKILL`, and then gets out of the way: a caller's own handler still runs and owns
the outcome, and with no caller handler the signal is re-raised so the process
dies from it exactly as it would have on POSIX. Windows exits with the
corresponding status after cleanup because POSIX signal re-raising is unavailable. A child the caller detached itself or
took a `RunHandle` on is excluded — `drive.ts`'s pass orders its own `stop()`
against the lock release, and that ordering must not be pre-empted. The reach
is the whole tree: a nested script's own `spawnSync` grandchild dies with it.

## The drive mailbox

**judgment** — Choose the authorized note/directive for the situation; directive enforcement and the exact CLI forms are fixed.

`lib/state/mailbox.ts` and its CLI (`mailbox.ts`) are a small, one-way-per-file
channel from a live session — a human, the orchestrating session that
spawned this drive, or `drives.ts`'s stop — toward a running `drive.ts`, in
the same working tree: the one way to steer or stop a running headless drive.
Append-only JSON Lines logs live
under the ignored `.context/drive-mailbox/`: `inbox.jsonl` (any sender may
append a `note` or a `directive`) and `outbox.jsonl` (the drive's side appends
acknowledgements and responses to it, and the driver an `ack` of each
directive it acted on). `drive.ts` folds directive state at round
boundaries. Notes stay in the inbox until a pass chooses to read them with
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox check` (§ below); they do not control the drive.

The [mailbox chapter](../../../protocol/mailbox.md) defines the directives,
message fields and outbox statuses. The examples below choose directives
for the operations this step performs; the driver enforces them without
any action from a pass. They act at
different points, which is the distinction worth stating precisely rather than
naming one of them "the" mechanically enforced directive:

**`hold-push` gates the push itself, from inside a pass — at two points.**
The driver starts the pass with a command guard. When it refuses a direct
push, complete the round through the guarded push. A refusal of a
pull-request merge command leaves the merge to the authorized actor.
`guarded-push.ts` checks it at the same last-possible-moment point as its
session-lease fences, immediately before the actual `git push`: a live
`hold-push` directive refuses the push (exit `17`, recoverable, not one of the
terminal codes above) before the pre-push hook chain, which can run for tens
of minutes, even starts. A hold sent *during* that chain is caught by the
second check: `guarded-push.ts` arms the push it spawns
(`$DRIVE_PR_HOLD_RECHECK_PR`, and `$DRIVE_PR_HOLD_RECHECK_DESTINATION` for
the push's destination), and `push-hold-recheck.ts`, run as the last
command of the repository's `pre-push` hook, re-reads the directive and
re-proves for that destination that the repository is still unmanaged
(`OP-ID-11`) — the harness form below installs the guard it asks — aborting
the push before git transfers anything when either check fails;
`guarded-push.ts` then reports a hold as exit `17` too. Neither check holds the mailbox lock across the hook,
so `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox send` never blocks on a running push. The one window left is
git's own gap between the hook exiting and the transfer starting. The second
check exists only where the repository wires it in: its hook manager runs
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr push-hold-recheck` after every other `pre-push`
command, and the hooks are installed in the clone. The script exits before
reading the mailbox when `$DRIVE_PR_HOLD_RECHECK_PR` is unset (a push nobody
wrapped). It is unarmed for a push not made through `guarded-push.ts`.
After a pass's push is refused, the driver stops and witnesses what that
pass left running before it waits for the
`hold-push` to clear — the same bounded wait a mailbox `pause` gets
(`$DRIVE_PR_PAUSE_MAX_SEC`) — then re-runs the round instead of stopping;
past that bound it exits `27` ([`PUSH_HOLD_TIMEOUT`](../../../protocol/drive-exits.md)).
A pass process that cannot be witnessed gone keeps the locks instead of
being re-run beside a descendant or released on timeout.
A hold stays in force until a matching
`resume --target hold-push` clears it:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox send <pr> --kind directive --from <you> --command hold-push
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox send <pr> --kind directive --from <you> --command resume --target hold-push
```

**`pause` and `stop` control the driver's round loop, from `drive.ts` itself.**
`pause` holds the driver's locks and heartbeat while it polls for
`resume --target pause`; `stop` takes precedence and exits at the next
checkpoint. A `stop` may name a **driver generation**: the number each
driver draws at its start, prints (`driver generation <n>`) and carries in
its lock's claim, which `drives.ts` lists. A stop naming a generation ends
that driver alone, and a later driver ignores it. A stop naming none ends
every later driver in the tree too, until `resume --target stop`, which also
withdraws every addressed stop. The driver appends an `ack` of the stop or
pause it acted on to the outbox, which the `outbox` command below prints. A running pass is allowed to complete, including its post-round
Ready transition, before the next checkpoint — the driver checks before a
status gate, after that gate, immediately before any pass dispatch, during a
quota wait, after every completed pass regardless of its outcome (including a
repeated Ready-mark failure, `PR_NOT_OPEN`, and a witnessed `PASS_DEADLINE` —
never before a successful pass has reached its own Ready-mark handling), and
before reporting convergence. A pass's internal triage, validation and push
remain one in-flight phase; use `hold-push` for a push gate. An unreadable
mailbox stops the drive with exit `1`, never treating unknown directives as
clear. The pause wait is bounded by `$DRIVE_PR_PAUSE_MAX_SEC` (default 1800
seconds, valid range 1–86400); on expiry the drive exits `19` and releases its
locks. A graceful stop exits `18`. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --stop <PR>` sends the live driver a `stop` addressed to
its generation and marked `now`: the driver cancels its active pass at once,
acknowledges the stop, and releases its locks only once termination is
witnessed.

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox send <pr> --kind directive --from <you> --command stop --generation <n>
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox send <pr> --kind directive --from <you> --command stop
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox send <pr> --kind directive --from <you> --command resume --target stop
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox outbox <pr>
```

A pass may run `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox check <pr>` to read unseen notes — optional,
advisory, and never a reason to change what a round does on its own; it
exists for a human or orchestrator to leave context a pass can choose to
read, not to inject instructions a pass must obey. `check` is a pure read
and acknowledges nothing itself; a pass that wants a note marked seen calls
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mailbox ack <pr> --id ID` explicitly, once it has actually acted on it —
see `mailbox.ts`'s own doc comment for why acking is not folded into
`check` automatically.
