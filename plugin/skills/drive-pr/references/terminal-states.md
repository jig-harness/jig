# Terminal states, exit codes, and the evidence behind each

`drive-status.ts` is the only thing in this skill entitled to say a PR has
converged. This file is the contract it implements: what each state means, what
evidence produced it, and — for the states that look identical from a thread
count alone — which measured failure each guard exists to prevent.

## Contents

- [Exit codes](#exit-codes)
- [The forge's spent rate limit](#the-forges-spent-rate-limit)
- [Repair rounds](#repair-rounds)
- [What convergence requires](#what-converged-requires)
- [Reviewer identity](#the-reviewer-is-identified-by-app-slug-not-by-check-name)
- [The stranded-check-run bypass](#the-stranded-check-run-bypass)
- [False convergence and its guards](#the-false-convergence-modes-and-the-guard-for-each)
- [State that outlives the session](#state-that-outlives-the-session)
- [Picking up a stopped drive](#picking-up-a-stopped-drive)
- [When the reviewer will not answer](#when-the-reviewer-will-not-answer-so-converged-is-unreachable)
- [The context-economy dial](#the-context-economy-dial---handoff-at)
- [The turn budget](#the-turn-budget-reached-maximum-number-of-turns-which-is-measured)

## Exit codes

The thread-resolution helper has a separate refusal: `resolve-thread.ts`
exits `6` (`REPLY_REQUIRED`) when the resolving login has no reply after the
last substantive reviewer comment, and `1` when that evidence cannot be read.
With the sibling drive installed, its canonical transparent bot follow-ups
after that reply require no further answer; standalone installs stay strict. Neither
resolves the thread. These helper exits are not drive terminal states.

`drive-status.ts` and `drive.ts` share one numbering, so a caller never parses
prose to know what happened. Each code `drive.ts` ends with also carries, in
the same table, what the closing report it writes under `jig dispatch` says
for it: the stop's own text, the `cause` and the suggested next step
(`report` in `terminal-states.ts`, printed in the
[protocol's chapter](../../../protocol/drive-exits.md#what-drivetss-closing-report-says-at-each-exit)). `drive.ts` maps a converged drive to its
[`CONVERGED`](../../../protocol/drive-exits.md) success code — after certifying its own working tree is clean, since that success code is the signal an operator merges on and an edit no round shipped would
otherwise die silently with the worktree — and leaves every other code
verbatim.

The [drive end states and exit codes](../../../protocol/drive-exits.md)
chapter defines the states, their producing scripts and their exit codes;
use it to interpret a round's report or a driver's stop. The recovery
sections below explain the work a stop leaves to the next round.

Infrastructure retry budgets accept integers from 0 through 100; invalid or
excessive values use the default. A base-sync refusal or unreadable report
stops recovery without an empty commit. A successful local base merge is
handed to the next review round, which runs the configured validation plan
before pushing it through `finish-round.ts`. Log classification keeps each
failed job tied to its workflow run and rejects unplaced negative evidence.
An empty recovery commit must retain the reviewed parent and tree; a changed
head or tree stops its direct push and needs a validated review round.

The JSON report (`--json`) carries `state`, `exit`, `reason`, the head pair, the
`base` block (`refName`, `oid`, `drift`), the `merge` pair (`mergeable`,
`stateStatus`), the reviewer's identity/status/reviewed-SHA, the work counts,
and a `ci` verdict (`green`, or `held:`, `failing:`, `pending:`, `cancelled:` or
`unknown:` with the names) with the failing names and runs behind it. A
[`FORGE_RATE_LIMITED`](../../../protocol/drive-exits.md) report also carries
`rateLimit`: `until`, when the forge's spent limit resets, and `reason`, the
refusal's own words.

A live CI hold's intentional failing check reads `held:`, using M13's job
shape or `ci.hold_sentinels`; it waits without repair and never counts as
passing. Advisory-only failures (`ci.advisory_checks`) park under
`reviewer-posture` with [`HITL_PARKED`](../../../protocol/drive-exits.md) before any repair. The framed options are Fix the
finding (one repair attempt), Waive it (a recorded human judgment that does
not bypass certification), and Leave it to me. Other failures alongside an
advisory one keep their ordinary repair path.

`base.drift` is the one field in the report that is **not** an input
to any verdict. It is measured once per _counting_ invocation — `--no-count`
re-reads (`finish-round.ts`'s head-sync wait, `announce-merge-ready.ts`) report
`null` and pay no network round-trip for it, the same rule the replied-thread
sweep uses and for the same reason: neither is a round that could act on drift.
Every failure — an unresolvable merge-base, a `gh` that never reported a base
ref, an unreadable worktree — also degrades to `null`, never to a zeroed
measurement, because a zero there is the positive claim "the base has not
moved". A failed `git fetch` is the one degradation that still produces a
measurement: it is carried in `drift.fetched: false`, and every line derived
from it says so, since the numbers were then read off a remote-tracking ref of
unknown age. In an ordinary round, `overlapCount` rather than `behind` is the
predicate for a piggyback base merge. A CI-repair round instead synchronizes
any advanced base before reproducing the failure, so its local validation uses
the same gates and configuration as CI. `shared/drive/base-drift.ts` defines
the fields.

Every count under `work` is **`null` when `evaluate()` never measured it**, and a
number only when it did. The liveness, head-sync and reviewer gates all return
before anything is enumerated, so a report from one of them has nothing to say
about open work — and `0` there is a claim, not a silence: initialised to
zero, an `AWAITING_REVIEWER` report would read `unresolvedThreads: 0` while
threads are live. A consumer that treats `null` as `0` reintroduces exactly
that.

[`HEAD_LAG`](../../../protocol/drive-exits.md) reports each head mismatch. Its reason distinguishes a
local head ahead without a push witness (run `guarded-push.ts`), a pushed head
whose API snapshot still lags (wait), a local head behind (update the tree),
and diverged history (inspect and reconcile). An unreadable ancestry or push
probe is reported as unknown rather than asserted as lag.

The [pull-request labels chapter](../../../protocol/pr-labels.md#which-stop-earns-which-label) defines
the stop-to-label mapping the drive and dispatcher share. Use it when
interpreting a pull request's state label.

Where the repository names `issue_tracker.states.blocked`, a stop whose
canonical ledger class projects to `parked` (not the `stale` or `re-armable`
label override) also moves the items the pull request links to `blocked`, and
`driving`, `converged` or `stale` moves them back
([configuration reference](../../../CONFIGURATION.md#issue_tracker)).

## The forge's spent rate limit

The outbound layer classifies a forge call the credential's spent rate limit
refused as `rate-limited`, with the reset it named, whether the forge refused
it or the shared budget held it back before sending. Nothing is sent for that
credential before the reset, so a read that met the limit is not a failure
to read, and a retry before the reset can only be refused again.

- `drive-status.ts` stops as soon as a read of its own met the limit and the
  reset is still ahead: [`FORGE_RATE_LIMITED`](../../../protocol/drive-exits.md)
  with the reset in its report, in place of the bounded retry that ends
  `INDETERMINATE`. A later call that succeeds clears what it met.
- `drive.ts` waits for a reset within `DRIVE_PR_RATE_LIMIT_WAIT` seconds
  (default 30 minutes, at most a day) and goes on: between rounds it keeps
  its ledger's lease and reads its mailbox while it waits; at the attach,
  before its first round, it waits and reads the pull request again. During
  the converged CI watch it waits for the reset before reading again. Each
  stage waits for at most three resets in a row.
- A reset further off stops the drive with the same exit. Its `stop` event
  records the reset (`until`), its closing report names it with cause
  `environment` and the line as owner, and `jig dispatch` re-drives the stop
  once the reset has passed, on any account, once per stop, an hour after
  the stop when it recorded no reset. A stop at the attach writes no ledger
  (the ledger lives on the forge the limit refuses): that launch spends no
  arm and no re-drive, and the dispatcher launches the drive again an hour
  after it ended, never handing it to a person for it.

## Repair rounds

These stops name work the loop can do itself, so `drive.ts` applies bounded
recovery before handing work off: **repair passes** for a red CI verdict and
a conflict, re-runs and head moves for checks that failed on the
infrastructure. The table describes recovery in `drive.ts` after a verdict from `drive-status.ts`.

| Trigger                                                                                                                                                                                                                              | Pass                                                                                                                                                                                 | Budget (env, `0` disables)                                                                                                                                                   | Falls back to                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Converged head, fresh exact-head verdict `failing: …`                                                                                                                                                                                | `ci-repair` (repair the failing checks)                                                                                                                                              | `drive.ci_repair_rounds` (`DRIVE_PR_CI_REPAIR_ROUNDS` for one run) per head and failing check, default 2                                                                     | A `ci-diagnose` session once per head after a positive budget is spent. A receipt naming an open park with no replacement push ends in [`HITL_PARKED`](../../../protocol/drive-exits.md). Other incomplete repairs end in [`CI_REPAIR_SPENT`](../../../protocol/drive-exits.md). [`INDETERMINATE`](../../../protocol/drive-exits.md) when the budget is `0` |
| The same, every failing check a job of a workflow run that concluded `cancelled`, no commit status failing, and a cancelled job that no run has replaced (a failed job in a cancelled run with no cancelled job is repaired instead) | none: the driver's cancelled-run recovery re-runs that run, spending no CI-repair budget                                                                                             | one re-run per head, shared across re-arms, and one more per person's "Re-run safely" answer; a cancellation a label write caused gets one re-run per run attempt outside it | [`HITL_PARKED`](../../../protocol/drive-exits.md), parked `cancelled-ci`; a read of the recovery that keeps failing in a way waiting can clear ends in [`NOT_SETTLED`](../../../protocol/drive-exits.md), naming the read and its failure class                                                                                                             |
| Converged head, a workflow job the runner stopped at its time limit (concluded `cancelled`, its check run annotated "exceeded the maximum execution time"), alone or beside failing checks                                           | `ci-repair`, its detail naming the job, its limit and its run time                                                                                                                   | the same `drive.ci_repair_rounds` per head and failing check                                                                                                                 | [`CI_REPAIR_SPENT`](../../../protocol/drive-exits.md); [`INDETERMINATE`](../../../protocol/drive-exits.md) when the budget is `0`                                                                                                                                                                                                                           |
| The same, every failing check failed on the infrastructure                                                                                                                                                                           | the driver re-runs failed jobs, or moves the head when a run cannot be re-run; a local base merge goes through a validated review round before pushing, spending no CI-repair budget | `DRIVE_PR_CI_INFRA_RERUNS` per head and `DRIVE_PR_CI_INFRA_HEAD_MOVES` per drive, default 2 each                                                                             | [`CI_INFRA_PERSISTED`](../../../protocol/drive-exits.md)                                                                                                                                                                                                                                                                                                    |
| `PR_CONFLICTING` with no workable finding                                                                                                                                                                                            | `conflict-resolve` (`base-sync.ts`, then resolve the conflict)                                                                                                                       | `DRIVE_PR_CONFLICT_REPAIR_ROUNDS`, default 1                                                                                                                                 | [`PR_CONFLICTING`](../../../protocol/drive-exits.md), with its `Fix:` command                                                                                                                                                                                                                                                                               |

The task reaches the pass in its **environment** (`DRIVE_PR_ROUND_TASK`,
`DRIVE_PR_ROUND_TASK_DETAIL`, and on a CI repair `DRIVE_PR_ROUND_FAILED_RUNS`,
`DRIVE_PR_ROUND_FAILED_STATUSES` and `DRIVE_PR_ROUND_REPAIR_SKILL`). A
diagnosing session also receives `DRIVE_PR_CI_DIAGNOSIS_HEAD` and
`DRIVE_PR_CI_DIAGNOSIS_REPORT` to bind its work and receipt to the failing head.
The driver passes these fields through the environment,
never by rewriting the argv after `--`: that argv belongs to whichever agent the
operator armed the drive with, and a driver editing it would be guessing at
another tool's command grammar. `SKILL.md` § 0 is the pass-side half.
`passEnv()` **deletes all of them before setting any**, so an ordinary review
round can never inherit a repair task — from this driver's environment or an
operator's shell — and skip triage believing itself a repair.

Before a repair, `ci.rerun_failed_once` (default `true`) retries failed workflow jobs once per head and check, without charging a repair. The forge confirms the exact head, completed run and open pull request without a CI hold. Held events, unreadable provenance and commit statuses receive no automatic retry. A shared workflow cannot retry a check twice on one head. Infrastructure recovery keeps its own bounds. The driver log and ledger name each retry and charged repair. A different head or check has its own repair allowance; returning to an earlier head retains its counts within the same driver process. A new drive starts fresh. Set `ci.rerun_failed_once: false` to disable retries independently of repairs.

An accepted retry holds every final CI verdict until the forge reports a newer
completed attempt of that run on the same head. The driver then gathers CI
evidence again before a repair or convergence. After
`DRIVE_PR_FINAL_CI_WITNESS_POLLS` polls without that witness, it stops with
[`INDETERMINATE`](../../../protocol/drive-exits.md); a setting of `0` uses 180 polls for this retry wait.

Properties worth stating because each closes a way this could go wrong:

- **A repair kind that cannot state its own task declines the budget.** On the
  CI side that is a verdict naming no failing check; on the conflict side it is
  an unreadable base ref name, where dispatching a pass would have to guess the
  base branch — the guess the operator-facing message deliberately does not
  make — one level further away where nobody can see it being made.
- **Only positively-named failures spend CI budget.** `failing: …` yes;
  `cancelled:`, `unknown:` and an unparseable report no, except for a job
  the runner stopped at its time limit, which is a failure under a
  `cancelled` conclusion. A commit status in
  state `error` whose description says the build was aborted is `cancelled:`,
  as a cancelled check run is. Those are absences of
  evidence, and a CI-repair pass handed no run and no check name has nothing to
  work from.
- **A CI repair is told which runs failed.** `DRIVE_PR_ROUND_FAILED_RUNS` holds
  the ids of the workflow runs behind the failing checks, so a pass does not
  re-run a cancelled sibling and leave the failed run on the head's check list.
  It omits a run created while the hold's label was on, since a re-run replays
  that event, and it is empty when the label's history cannot be read. While a
  run is being re-run its jobs that did not pass read as `pending:`, so a pass
  that re-ran it does not spend the next repair on the attempt it replaced.
  A CI service that reports as commit statuses has no run to name:
  `DRIVE_PR_ROUND_FAILED_STATUSES` holds each failing status as
  `{context, target_url}` JSON, the form `ci.log_command` reads, and
  `DRIVE_PR_ROUND_REPAIR_SKILL` names the skill the pass loads
  (`ci.repair_skill`).
- **A repair re-gates from the top, never re-checks in place.** A repair that
  pushed moved the head, staling `reviewedHead` and every witness gathered
  under it — the reviewer's own stamp included. Rebuilding that evidence is
  the loop head's job alone.
- **A failed repair pass falls straight through to the stop.** It does not
  retry, and it does not park: the operator gets the same stop a drive with
  no repair budget would give, one pass later.
- **A conflict-resolve pass leaves no merge behind.** A merge it started and
  did not conclude (its commit refused, its deadline reached) is aborted before
  the re-gate or the stop, and the driver log lists what it held:
  `base-sync.ts`, `finish-round.ts`, an attach over a moved head, convergence
  and the stop's own `Fix:` all refuse or fail on an open merge, so the next
  pass, a re-arm or a person starts that merge from a clean tree. A merge that
  cannot be aborted stays, and the stop names it. A merge the tree already held
  when the pass started is not the pass's to discard: `SKILL.md` § 0 has the
  pass finish it or start it over, and the stop names it if it does neither. A
  person's mailbox stop, or a pass that found the pull request closed, leaves
  the tree as it is.
- **The budgets are in-memory, so a re-armed drive gets fresh ones.** Same
  semantics as the `noopRounds` stall streak, and for the same reason: a
  `DriveState` field would be _refused_ by `isUsableState` on every file written
  before it existed, stopping every in-flight drive on the fleet at its next
  state read.

A repair pass deliberately does **not** get the usage-wall handling a review
round gets. One that dies on a subscription wall is an ordinary failed pass,
and the drive takes the fallback stop rather than parking — a deliberate
limit of the repair path, which leaves the review round's own quota handling
intact. The one wall it reads is a sign-in refused at the pass's startup,
before its first model turn: such a pass did no work,
so it comes back as not dispatched, charges no repair budget, and the drive
parks as [`QUOTA_PARKED`](../../../protocol/drive-exits.md) with the park's
window `unauthorized`, re-armable once the account is signed in again or on
another account.

## What `CONVERGED` requires

`drive-status.ts`'s [`CONVERGED`](../../../protocol/drive-exits.md) exit is the review verdict described below. The unattended
`drive.ts` deliberately has a stronger [`CONVERGED`](../../../protocol/drive-exits.md) contract: every required check
must have completed on the exact head, and if it applied the repository's CI
hold label during intermediate rounds, it must own the newest labelled
timeline event (adopting one it holds no record of), remove that label, and observe successful exact-head required
checks whose runs started after the `unlabeled` event and whose ids exceed the
pre-unlabel watermark, plus an overall green non-reviewer-CI verdict. Until
then the PR remains visibly held/non-green and
the PR-global `verifiedSha` does not advance. A label re-added by anyone is
adopted and removed the same way: the label is a CI cost setting, and a
person stops a drive with `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --stop <PR>`,
not with it.

All of these, simultaneously (1 and 2 only where the repository names an AI
reviewer, [below](#the-reviewer-is-identified-by-app-slug-not-by-check-name)):

1. The **posting reviewer's** check-run exists for the current PR head, with
   `status: completed` and a conclusion that is not a failure and not `skipped`
   — **or** the check-run is `in_progress` and the stranded-check-run bypass
   below applies. That is the one exception; every other non-`completed`
   status still blocks.
2. The reviewer's **recorded reviewed-SHA** equals that head — read from the
   `ai-reviewed-sha` marker in its own sticky comment, which must be **present**
   — or names the head it reviewed before skipping this one, when the pull
   request's diff is the same at both (§ The reviewer skips a head;
   `reviewedShaSource: "skip-notice"`). The check-run fallback below is enough
   to work a round on; it is not enough to declare one finished. A reviewer
   that submits pull-request reviews has its own witness instead (§ A reviewer
   that submits pull-request reviews).
3. **Zero** unresolved review threads (scoped by `--bots-only` when given).
4. **Zero** unaddressed summary-only findings.

If any parked item remains while 3 and 4 are otherwise satisfied, the state is
`HITL_PARKED`, not `CONVERGED`. That includes a standalone park, one that
names no thread or summary finding, such as a CI repair's decision on a rule.
A park whose thread has since been resolved still counts toward the hand-back.
A re-arm the dispatcher launches for a validated request settles it without
an answer when nobody left an answer, a condition note or an unreadable
history on it; a direct re-arm does not, so that park waits for its answer
like every other stored park, with one exception: at the `wide` autonomy
level a re-arm unparks parks of the class `escalated` that nobody answered
and hands them to the next round to decide provisionally. The exception is
all or none: one unanswered park of any other class that still waits after
the settlement above (a resolved thread's park a dispatcher re-arm settled
does not), any place an answer could be that the re-arm could not read, a dispute or an answer that does not
settle an item, or a condition note without an answer leaves every item
parked, the `escalated` ones too. Once every item is answered, resolved or
eligible for provisional handling, the re-arm unparks the whole set together.

### The final status re-read

Once the CI hold is released and its fresh evidence is established,
`drive.ts` reads the status once more (`--once --no-count`) before it trusts
the CI verdict, because a finding can land while CI runs. That re-read judges
the same view as the round gate: the drive's own `--bots-only` and
`--no-head-sync`, and its inherited head. A thread the view leaves out (a
person's, under `--bots-only`) is outside both reads, so it never reads as a
change between them. `--timeout` and `--interval` pace a polling read and are
not passed to a single one.

A re-read that reports a different head re-gates: the new head is the next
round's to judge. A re-read on the reviewed head (or one whose head did not
read) that is not `CONVERGED` re-gates too, as a new finding is owed a round,
but at most `DRIVE_PR_FINAL_REGATE_LIMIT` times in a row (default 3, `0` stops
on the first). The count starts again on a new head, after a pass, and once a
re-read agrees. Past the limit the drive stops with exit `1`, naming the
re-read's state and reason and the `drive-status.ts` command that shows it:
the two reads keep disagreeing, so the drive cannot tell which holds, and
another re-gate would only repeat them.

## The reviewer is identified by app slug, not by check name

The repository's `review.reviewer_app`
([README.md § Consumer configuration](../README.md#consumer-configuration)),
overridden by `DRIVE_PR_REVIEWER_APP`, names the GitHub App that posts
findings. Names are decoration and there are decoys: a repository can carry a
dormant reviewer workflow owned by `github-actions` whose `if:` gate is off,
so it concludes `SKIPPED` forever while matching every reasonable
reviewer-name pattern. The app slug separates the identity that actually posts
findings from every reviewer-_shaped_ check that does not.

The app slug alone is not the whole identity, though: one app may publish
several checks on a SHA, and a sibling's success must not attest a review the
posting check never performed. So the reviewer is the pair `(app, check name)`,
and `DRIVE_PR_REVIEWER_CHECK` is matched as an **anchored** regular expression
(default `^ai[ _-]?review(\s*\(.+\))?$`) that tolerates a parenthesised arm
suffix and nothing else. Unanchored it would be a substring match, so a sibling
named `AI review telemetry` would rejoin the very set the pair exists to split.

With neither an app nor a check pattern configured, **no reviewer is
expected**: every reviewer gate in this section is skipped, no reviewer
check run, sticky comment or stamp is read, and a check named like a reviewer's
is an ordinary check in the CI verdict. `CONVERGED` then needs only the zero
unresolved threads and zero unaddressed summary findings below, and says in its
reason that no reviewer was configured.

With no app configured but a check pattern, the name is the whole identity: a check run matching
`DRIVE_PR_REVIEWER_CHECK` from any app counts, and the reviewer's sticky
comment is accepted only from a login listed in `review.bots`. That cannot
separate the decoy above from the real reviewer, so configure the app wherever
the reviewer is one.

Override for another reviewer:

```bash
bun "<skill-dir>/../../shared/command.ts" --env DRIVE_PR_REVIEWER_APP some-other-review-app --env DRIVE_PR_SHA_MARKER reviewed-sha -- bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-status 123 --json
```

## The stranded-check-run bypass

Measured live: the posting reviewer's check-run for one head sat
`in_progress` for 3.5+ hours (a transient 503 on the completion `PATCH`), while
the review had already published — its sticky named that exact head, plus three
inline threads and a two-entry wind-down backlog. `drive-status.ts` reported
`AWAITING_REVIEWER` and kept reporting it: an unattended drive burns its
`--timeout` every round, never reaches a terminal state, and nothing
distinguishes "genuinely still reviewing" from "stuck" — the same
not-yet-vs-never gap as mode 4 above.

The fix does not invent a new trust assumption — but be precise about which
branch establishes the precedent, because it is **not** the no-check-run one.
That branch (`reviewer === null` in `evaluate.ts`) returns `AWAITING_REVIEWER`
immediately and never reads a sticky at all. The precedent is the **main-line
reviewed-SHA gate further down**, which resolves the reviewed head from the
sticky's `ai-reviewed-sha` marker (`reviewedShaSource: "comment-marker"`) and
which `CONVERGED` already certifies against — the marker is not a weaker
witness the gate distrusts, it is one already used, just never when a
check-run exists but is stuck. So when the check-run reads `in_progress`
specifically (never `queued`, which has not started at all — there is nothing
yet a marker could have overtaken), the gate reads the sticky and proceeds
past the block **only** when all of the following hold:

1. Its `ai-reviewed-sha` names **this exact head** — a prefix match is not
   enough, the same rule the main-line reviewed-SHA gate applies; a marker
   naming an _older_ head means the review really is still running, and the
   block stays.
2. Its `ai-review-round` is **strictly greater** than `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state rounds
<PR>` — the count of heads _this drive_ has already dispatched a round for.
   **This is weaker than it reads, and deliberately kept anyway.** The two
   counters answer different questions: `rounds` is per-drive and restarts at
   zero whenever a fresh drive starts on the PR, while `ai-review-round` is
   cumulative over the PR's **whole life** — the exact mismatch § "The
   reviewer stops after roughly thirteen or fourteen rounds" documents for
   `--max-rounds`. On any PR carrying pre-drive reviewer history (an earlier
   drive, `resolve-review-comments` passes, plain human pushes — the normal
   case) `sticky.round > counted` is close to always true, so this condition
   mostly just rejects a roundless or malformed sticky rather than proving
   the marker is fresher than something this drive has already consumed. Kept
   because it costs nothing when it does fire; conditions 1, 4 and 5 are what
   actually carry the safety margin.
3. Its `ai-reviewed-sha` and `ai-review-round` are read **off the same
   comment**, in one fetch (`reviewerStickyMarkers` in `lib/status/evidence.ts`,
   reused — not re-fetched — by the reviewed-SHA gate further down when the
   bypass ran), so an edited-in-place sticky (the reviewer edits its one
   sticky each round rather than posting a new one) cannot pair a fresh round
   from one read with a stale SHA from another, and the bypass's own snapshot
   can never disagree with what the gate below judges.
4. **The sticky itself** was last updated (`updated_at` on that same comment)
   at least `$DRIVE_PR_STALLED_MIN_AGE_SEC` ago. The default is
   `STALLED_MIN_AGE_SEC` in `lib/status/evaluate.ts`, which owns both the value
   and the reasoning for it; a non-positive or non-numeric setting falls back
   to that default rather than disabling the floor, because coercing an empty
   or negative value to `0` would switch the whole guard off while reading like
   it had set a bound.
   A review publishes its sticky and its inline threads as **separate,
   non-atomic** GitHub calls (publication is a multi-step sequence, not one
   atomic write). Reading between those steps
   would see a matching, round-advanced sticky with **zero** threads yet
   posted and reach a false `CONVERGED` — condition 2 cannot catch this,
   because a live review's round is legitimately newer than what this drive
   has counted. That window is seconds-to-low-minutes in the worst case; the
   measured incident this bypass exists for was 3.5+ hours stranded.

   The floor therefore has to age the **evidence**, not the run. Flooring the
   check-run's own `started_at` does
   not exclude that window at all: the stranded run is by definition hours
   old, so it clears any run-age floor no matter how recently the sticky was
   rewritten, which is precisely the read the floor was meant to reject. Because condition 5 forces the sticky to
   post-date the run's start, a sticky old enough to clear this floor implies
   a run at least as old — so the run-age guarantee is kept, not traded away.

5. That sticky **post-dates the current run's own `started_at`**. Condition 1's
   exact-SHA pin does not imply this, and this is the condition that binds the
   evidence to **this** check-run attempt: a re-run on an **unchanged** head
   never rewrites `ai-reviewed-sha`, so a sticky from an earlier,
   already-completed review of this very head still names it. With condition 2
   near-vacuous (above), such a stale sticky would satisfy every other
   condition the moment the re-run crossed the age floor, authorizing
   convergence on evidence the current attempt never produced. A run whose `started_at` is
   missing or unparseable fails this condition and keeps blocking — the
   fail-closed direction.

When the bypass fires, `evaluate()` proceeds exactly as it would with a
genuinely completed check-run — reaching `ROUND_READY` when work remains,
`CONVERGED` when it does not, or `HITL_PARKED` if every remaining item is
parked — and the terminal `reason` names the discrepancy explicitly (`…
check-run on <head> reads 'in_progress' (running Ns), but its sticky — last
updated Ms ago, after that run began — already records round N reviewing this
exact head (M round(s) counted so far) — trusting the comment-marker witness
over the stranded check-run`), so the operator can see which witness was used,
and how old it is relative to the run it overruled, rather than reading a
report identical to an ordinary clean completion.

Deliberately NOT covered: a check-run that is `in_progress` with no sticky at
all, one whose sticky names an earlier head, and one whose sticky predates the
run's own start (a re-run on an unchanged head), all keep blocking (see mode
2c in `drive-pr-status-convergence-evidence.test.ts`) — the bypass must not race a review
that is genuinely still running. Also not built: naming the stall itself (a
`REVIEWER_STALLED` state once a check-run has been `in_progress` past some
multiple of its observed duration). Opt-in `JIG_TRACE` spans record drive and
command durations, but a reviewer-stall policy still needs to distinguish a
slow reviewer from one that will never finish.

**And one residual the floor cannot close, stated rather than implied.**
Elapsed time is not a completion witness. Condition 4 proves the reviewer's
non-atomic publish sequence had _time_ to finish; it cannot distinguish "slow,
but will finish" from "the worker died after writing the sticky and will never
post its threads". In that second case `unresolvedThreads()` legitimately
returns zero, and a long-enough wait ends in a bypass over findings that were
orphaned rather than absent. What actually repairs it is the reviewer service,
not this drive: a reviewer service can publish through an
outbox, and a reconciliation pass reactivates a head still missing its
`posted` record. The floor's default is therefore derived from how long that
repair can take in the _worst_ case, so the drive waits for it instead of racing
it — the reactivation threshold, plus one full pass interval (the threshold is
only evaluated when a pass runs), plus one review's publication time (a
reactivated head has not rewritten its sticky or posted its threads until it
publishes). `STALLED_MIN_AGE_SEC` in `lib/status/evaluate.ts` owns that sum and
names each term; do not restate the number here. A shorter floor — one under
the threshold, or one that clears the threshold while dropping the other two
terms — leaves the same false convergence reachable later rather than closed.
Past that, a reviewer service whose repair fails permanently has to raise it to
a human; that alarm, not this constant, is what bounds the remaining case. A
reviewer deployed differently needs a floor derived from its own repair path.

## The false-convergence modes, and the guard for each

Each of these is an observed way for a status check to report [`CONVERGED`](../../../protocol/drive-exits.md)
"converged" while findings are live. Each has a
probe in the `drive-pr-*.test.ts` suite.

### 1. Summary-only findings create no thread

The reviewer emits findings it cannot anchor to a diff line in its sticky
comment — in the `ai-review-backlog` blob (its [sticky backlog](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#sticky-backlog)), or as body bullets whose path never
received an inline comment. Thread count is `0` while a real medium finding is
live, and there is no `threadId` to reply to.

**Guard**: `summary-findings.ts` enumerates them from the backlog blob, from
unanchored body bullets, and from the reviewer's own "N finding(s) without a
diff-anchorable line" declaration when it exceeds what was classified; and
`drive-status.ts` counts unaddressed ones as open work. Answered via
`answer-summary-finding.ts`, which writes a `drive-pr-addressed` marker the
enumerator reads back — addressed-ness is never inferred from prose. A
_fix-dependent_ marker (`accepted`, `moot`) is additionally scoped to the SHA its
change landed on and stops counting once the reviewer's review has moved past
that head — or merely reached it, for a finding the reviewer is not carrying
forward in its own backlog blob — so
a finding that reappears after an incomplete fix, a revert, or a later round
reintroducing the code is not retired by the answer that preceded it.
`collectAddressed` in `summary-findings.ts` states that rule.

A body bullet counts as anchored only when the reviewer's inline comments cover
its whole `path:line` group (falling back to bare-path slots left by outdated
anchors, per file, on the same all-or-nothing basis). `path:line` is a position,
not an identity, so a partial cover cannot say _which_ bullet was threaded — and
picking by document order hides the genuinely unthreaded one while duplicating
the threaded one as summary work.

### 2. A draft-parked or rate-limited external reviewer reports `success`

`CodeRabbit | success | Review skipped: draft pull request` — and later
`Review rate limited` — is a **success** status for a review that never ran.
Where this was measured, the rate-limited form was the standing state,
not an edge case, so a veto set built from "reviewer-shaped checks that are not
pending" settled within seconds of every push.

**Guard**: convergence consults exactly one reviewer — the one that posts
findings (§ The reviewer is identified by app slug). A non-posting reviewer's
verdict is not evidence either way.

The draft-parked form is the **routine** state for the first rounds of any
drive, not a rarity: drives run on drafts (§ A draft PR is reviewed, and then
marked Ready), so `Review skipped: draft pull request` is what a draft-skipping
reviewer reports on every head until the transition fires. That is precisely
why the transition exists — and why this guard is load-bearing rather than
defensive. The posting reviewer alone decides convergence, so a drive cannot
mistake another reviewer's skip-success for a review; and once the PR is
marked Ready, whether that reviewer has answered _yet_ is the ordinary
late-poster race this skill does not gate on, not a draft-specific
problem.

### 3. PR-head replication lag

Seconds after a push, `git ls-remote` shows the new tip but
`gh pr view` still reports the **previous** SHA in `headRefOid` — where all
checks had settled and all threads were resolved. Measured at ~40s to catch up.

**Guard**: `drive-status.ts` compares the API head against local `HEAD` and
returns `HEAD_LAG` until they agree. Disable only with `--no-head-sync`, and
only when the local tree genuinely is not the PR branch.

The guard cannot tell lag from a push that never happened: local commits on
top of the PR head read the same, and waiting on them cannot succeed. So
`drive.ts` counts, before every gate, the commits local HEAD has that the
head branch's remote ref lacks. With some, it names that HEAD to the gate
(`--inherited-head`), which accepts exactly it, ahead of an API head that is
its ancestor, and hands the round out to push them; commits that do not
contain the remote ref stop the drive with [`INDETERMINATE`](../../../protocol/drive-exits.md). With none, local HEAD
is the pushed head and the gate polls the lag as above; uncommitted edits a
pass left still name that HEAD, and owe the round that settles them once the
API head reaches it. The gate also polls the lag when the head branch's ref
on the drive's remote already contains the named head, or when that cannot
be read.

### 4. A satisfied non-posting reviewer masks the posting reviewer's missing check-run

Measured more than once: on a fresh head, `gh pr checks`
listed only a dormant `AI review` workflow (`SKIPPED`) and an external review
bot (`SUCCESS`), while `gh api` reading `.../commits/<SHA>/check-runs` showed the posting
reviewer's own `AI review (…)` check run had not been created yet. "Some live reviewer settled" was treated as "the reviewers
settled".

**Guard**: the check-runs API, queried by the exact SHA, for the posting app
only. An absent check-run is `AWAITING_REVIEWER` — never `settled`.

### 5. A stale reviewed-SHA marker

The checks can read settled while the newest reviewer comment still carries
an `ai-reviewed-sha` naming the _previous_ commit, with findings on it.

**Guard**: the marker must name the current head, except for a head the
reviewer skipped without changing the pull request's diff (§ The reviewer
skips a head). When the reviewer has never
stamped one, the report says so (`reviewedShaSource: "check-run"`) rather than
passing the weaker single witness off as corroborated — and that weaker witness
cannot reach `CONVERGED` at all. The zeroes convergence rests on are read out of the
sticky comment's neighbourhood (`summary-findings.ts` reads a missing sticky as
zero findings; a review that posted nothing leaves zero threads), so a completed
check-run with no published sticky makes "nothing left to say" and "nothing was
ever said" the same observation. That state reports [`AWAITING_REVIEWER`](../../../protocol/drive-exits.md).

### 6. HITL threads spin forever

Once the only unresolved threads await a human, the loop wakes, re-enumerates
the same undeferrable threads, discovers nothing it may act on, and burns turns.

**Guard**: `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state park` records the item under
one of the registry's decision classes (`--class`) with its checked `ParkedDecision` JSON on
stdin, and refuses a park without them; parked items stop counting as live
work, the drive works everything else to its end, and then reaches
`HITL_PARKED` and prints each decision in full. `drive.ts` does not wake
itself up. A re-arm unparks the items once every parked item is answered,
subject to the `wide` autonomy exception. A validated explicit dispatch
re-arm also accepts a resolved review thread with no answer evidence to
preserve. If the PR conflicts with its base, a re-arm may repair that
conflict while unanswered items stay parked.

### 7. Merged mid-loop

A PR that merges while the loop runs orphans every subsequent fix onto a branch
nothing will merge, silently. A push whose output prints `* [new branch]` has
already gone somewhere wrong.

**Guarded at both the start and the push, because either alone is not enough.** `drive.ts` checks liveness
**first** on every pass and reports [`PR_NOT_OPEN`](../../../protocol/drive-exits.md) before handing a round to an agent — that
stops the loop _starting_ work it cannot land. But the pass then triages, fixes,
gates and commits, which takes minutes, and a check taken before all that says
nothing about the moment of the push. So the push itself goes through
`guarded-push.ts`, which re-checks at that instant, refuses on a merged or
closed PR, and additionally fails loudly when the push **created** a ref rather
than advancing the PR's.

It also refuses to push somewhere the driver cannot name, and to push without
the gates. **Every** configured push destination must be the PR's head
repository — `remote.<remote>.pushurl` is multi-valued and a `git push` to `<remote>` (the drive's remote, `repository.remote`)
writes to all of them, so checking only the first leaves a second repository
advanced irreversibly by a push this guard called safe. And `--no-verify` is
rejected in the forwarded extra arguments: a successful guarded push is the
evidence on which held `accepted` threads are resolved, and that evidence is
worth exactly what the mandatory pre-push gates behind it are worth.

### 8. Unbounded spinning

**Guard**: `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive --max-rounds` (default `drive.max_rounds`, else 10). Hitting it reports [`MAX_ROUNDS`](../../../protocol/drive-exits.md) with an
explicit non-convergence report naming the state that was still live — not a
quiet stop that reads like success. The budget is `--max-rounds` plus the
rounds a re-arm granted (`roundsGranted`, `lib/state/round-grant.ts`): a
drive started with `--rearm-budget` on a spent budget is granted one more,
past the rounds it spent, once per such re-arm, so a re-armed drive stays
bounded. Above both sits the round ceiling (`drive.max_total_rounds`, default
8, at most 50): the distinct reviewed heads of the pull request across every
launch, re-arm and takeover, which no grant reaches past
(`lib/driver/circuit-breaker.ts`). The round check that counts a head past it,
a re-arm that finds it spent, or the optional wall-clock cap
(`drive.max_wall_clock_hours`, measured from `firstDrivenAt`) stops the drive
with [`HITL_PARKED`](../../../protocol/drive-exits.md) on a `round-ceiling`
decision; if the park cannot be recorded the drive stops with `MAX_ROUNDS`
instead. Only a person's override (`--past-ceiling`, or the park's
**Allow one more budget** answer) raises it, by one `--max-rounds` block.

**The divergence stop parks rounds that create work faster than they settle
it.** At each ROUND_READY gate the driver compares the open thread and
summary-finding keys with the previous gate's (`openFindings` in the drive
state): keys newly open are the round's `newFindings`, keys no longer open its
`fixedFindings`, kept for the last four rounds in `roundFindings`. The keys in
`work.summaryNotBlockingKeys` are left out first: unaddressed backlog entries
the reviewer renders in its not-blocking *Beyond this PR* section, matched by
path, line and the comment its backlog blob records (an abbreviated rendering
included), never one flagged `blocking: true`, one a fresh body bullet raises
again, or one the section renders ambiguously. Convergence still counts those
entries. A gate whose keys did not move records a round of no movement, which ends a streak of diverging rounds. Two diverging rounds
in a row (`newFindings > fixedFindings`; a tie does not diverge) with a
finding still open park `divergence-stop`
([`HITL_PARKED`](../../../protocol/drive-exits.md)).
**Continue driving** clears the count. **Allow one more budget** raises the
ceiling. Both choices take effect with or without a note, and the next pass
receives the note. A different choice or a free answer records
`circuitStop`. Every later launch stops with `INDETERMINATE` until a person
arms with `--past-ceiling`. The driver's closing report names the park and
the answer (`person_stop`) with cause `needs-person` and a next step that
carries the answer out or arms past the ceiling, not the tool-failure entry
of `INDETERMINATE`. Dispatch reports the exit as `stopped by person`.

**A second, earlier guard catches the spin `--max-rounds` only bounds**: the
stall stop ([`STALLED`](../../../protocol/drive-exits.md)). Each ROUND_READY gate fingerprints the observable
outcome surface — reviewed head, local head when measured, and the
unresolved-thread, summary-finding and parked **key arrays** (identity sets,
not counts — required fields, so a gate that measured counts but published no
keys cannot attest sameness) — and `$DRIVE_PR_STALL_ROUNDS` (default 2, `0`
disables) consecutive gates reading an identical fingerprint stop the drive,
because the only way between two gates is a completed pass, so sameness
indicts the pass that just ran: it exited 0 having resolved nothing, addressed
nothing and pushed nothing. That is the shape — a pass
standing down against its own parent driver ran 5 and 10 full no-op rounds on
two PRs with every round header looking healthy, and the first of them merged
over six live findings. The detector only ever stops on **positive evidence of
sameness**: a gate whose head or key arrays could not be measured produces no
fingerprint and resets the streak, so degraded telemetry falls back to the
plain `--max-rounds` bound rather than a guessed stop. Each pass's
`finish-round.ts` records how its round ended
(`lib/state/round-finish.ts`); when every stalled pass ended on the same
state other than `FINISHED`, the stop prints that state and the last reason,
and the closing report names them and takes its cause from the state
(`CI_HOLD_WAIT` reads `environment`) instead of `unknown`. The drive's `stop`
event records that state and reason as its `finish`, and the ledger's summary
names them. If every pass ended on `CI_HOLD_WAIT`, the local branch is
ahead of the pull request head, the gate's fresh CI read shows a required
check failed on that head and every required check has completed (none is
still queued, running, cancelled or unobserved), the stop records
`CI_HOLD_DEADLOCK` with cause `tool-failed`: the failed required check is what
kept the hold refusing the repair push. An optional failure, or a wait while
another required check is still queued, running or not yet completed — whose
stall clears on its own once the required checks finish — stays `CI_HOLD_WAIT`
and reads `environment`, so the dispatcher re-drives it.
Its report and the dispatcher's reason direct the
reader to re-arm on a build with the fix or push the local commits.
When the passes did not all end on one state, the stop prints how
they finished instead (`How those passes finished: …`): the last reasons they recorded,
newest last, and how many passes recorded none, a pass that never reached
`finish-round.ts` counted as missing its reason. The `stop` event keeps that
tally as `reasons`; the ledger's summary, the closing report of a stall whose
passes did not agree, and the dispatcher's `why` for the stall, which the
steward's digest carries, name it. A failed push's reason says why it failed (`lib/push-failure.ts`:
a pre-push gate, a remote's rejection, a connection, the push's timeout, an
unconfirmed head) and quotes the last lines `guarded-push.ts` wrote; a stall
whose every pass ended `PUSH_FAILED` sends a person to fix what refuses the
push before re-arming, and the dispatcher hands it to that person rather than
re-driving it onto the same refusal, until a push moves the pull request's
head.

What that rule turns on, each clause measured as a stall stop
firing over a pass that _had_ worked:

- **The local head is measured in the tree being driven.** `drive.ts` exports
  `$DRIVE_PR_WORKTREE` and `drive-status.ts` reads HEAD there, because a pass is
  an agent whose shell cwd persists across tool calls, and a directory it can
  wander into — the git common dir, say — reports the **main** worktree's
  HEAD (usually the default branch). Measured: after one `cd` there every later
  gate reported `HEAD_LAG` against a head that could never arrive, so the pass
  did nothing while the driver counted the round. With no anchor, a reading taken from
  inside a git _directory_ is refused rather than reported — unreadable beats
  wrong, since `unavailable` disarms the guard and produces no fingerprint
  where a confident wrong SHA wedges the drive.
- **The local head must be measured.** `head.local` carries a real SHA, or the
  gate attests nothing and no fingerprint is produced — `head.localSource` says
  where it came from (`git`, `flag`, `disabled`, `unavailable`) and rides in the
  fingerprint as evidence, but it cannot substitute for the measurement.
  Neither an attempted-and-failed read nor a deliberate `--no-head-sync` opt-out
  is an assertion that no local commit happened: under either, a pass can commit
  — or commit and push, while the API head this gate read is still stale — with
  every other field standing, and the report would then state, falsely, that
  nothing was pushed. Note what _measured_ excludes: a caller-supplied
  `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-status --head SHA` (`localSource: flag`) is an assertion about one
  instant, not a continuing measurement, so a driver forwarding one frozen value
  to every gate would see a local head that never moves however much the pass
  pushes. `drive.ts` therefore has no `--head` to forward — it drives the tree
  it runs in, and `$DRIVE_PR_WORKTREE` re-measures there every gate. A drive
  with no measurement at all keeps the `--max-rounds` bound and loses only this
  earlier stop.
- **Identities, not cardinalities.** `work.unresolvedThreadKeys`,
  `summaryUnaddressedKeys` and `parkedKeys` are fingerprinted rather than the
  counts beside them, because a count calls a _substitution_ unchanged: a pass
  resolves thread A while the reviewer posts thread B and the total stays 1
  across a round that did real work. Parking has the same shape twice over —
  parking a summary-only finding posts no marker, so both summary counts stand,
  and one parked item traded for another leaves the parked count alone.
  `work.unresolvedThreadVersions` pairs each open thread with its latest comment
  URL, so replying while leaving a human thread open also resets the stall streak.
  Missing or truncated comment versions disable the fingerprint for that gate.

Held summary findings stay out of recurrence evidence only in their own drive
review round. A later reviewed head puts an unaddressed finding's path back in
that evidence, including the first status read before the round is counted.
Repeated reads or reviewer reruns on the same head do not advance this local
round counter. An unreadable hold or round is counted conservatively.

**A third guard catches the spin the stall stop cannot see**: a drive whose
head keeps moving while it converges on nothing. Each counting
`ROUND_READY` gate records the round's live finding paths, whether any live
finding is `high` or `blocker`, and each path's blob at the reviewed head
(`lib/state/churn-facts.ts`), then judges the rounds recorded since the
brake last parked (`lib/state/churn.ts`). It parks the drive under the
`structural-churn` class and reports [`HITL_PARKED`](../../../protocol/drive-exits.md)
before the round's pass when one file drew findings in each of the last
`drive.churn_rounds` consecutive rounds (`DRIVE_PR_CHURN_ROUNDS`; default 4;
`0` off), none of them `high` or `blocker`, and was rewritten between each
(an unknown blob counts as rewritten, so a missing blob cannot hide churn);
or when a file's blob returned to an earlier value after a different one
(oscillation, whatever the severity). The park (the `park-churn` command of
`drive-state.ts`) and `churnAckRound`, which consumes the evidence up to that round, land in
one state update; a park that does not land, or a round whose evidence
`record-paths` did not record, ends the gate
[`INDETERMINATE`](../../../protocol/drive-exits.md). A
forge reread certifies the pull request's head and base before the gate
stores severity and blobs. An unanswered
`structural-churn` park reports `HITL_PARKED` even with live work, so a
re-arm without an answer runs no round; on a pull request that conflicts
with its base it reports [`PR_CONFLICTING`](../../../protocol/drive-exits.md)
first, as every park does, and never `ROUND_READY`. The decision offers deferring the
rest, constraining the scope and continuing; SKILL.md § 3, The
structural-churn park, says what the next pass does for each.

The counters below share that one bound, because neither covers the other's runaway
and **both are durable**. `rounds` counts distinct reviewed heads, so it cannot
see a pass that never pushes; `attempts` counts passes on the current head, and
resets when the head moves. A per-process attempt counter was the hole: on an
unchanged head `rounds` stays flat, so every restart of the driver started from
zero and granted another full `--max-rounds`, and any harness that restarts
`drive.ts` ran unbounded passes against a loop advertised as bounded.

## State that outlives the session

`drive-state.ts` keeps per-PR state in the drive's database (`SKILL.md`'s
"The drive's database" bullet; override its root with `$DRIVE_PR_STATE_DIR`): round count keyed on **head** rather than invocation,
the per-head attempt count above, the last green-verified SHA that bases an
opt-in `--delta` plan, the parked set, and the **held batch**. The handoff file
is written to `.context/pr-drive-<PR>.md` (override with
`$DRIVE_PR_HANDOFF_DIR`).

The state's resumable subset also lives on the PR, as the **drive ledger**
(`lib/state/ledger.ts`): one comment opening with [ledger marker](../../../protocol/comment-markers.md),
carrying the record envelope (`shared/records/envelope.ts`: kind
`drive-ledger`, version `v`, the PR as its key, the writer with its host and
boot as digests, and the time), `ledgerVersion`, a monotonic `generation`, the round, phase, last
counted and verified heads, the Ready mark, the parked items with their
decisions, the held items by key, outcome and pushed commit, the quota park
without its account,
the takeover records and the claims in force, an empty section for the
decisions taken unattended, the driver's tree, clone and
heartbeat, and the handoff narrative's last twenty lines, as JSON inside a
second HTML comment with every `<` and `>` escaped. A driver publishes itself
in `$DRIVE_PR_LEDGER_DRIVER` once it holds its locks, and `drive-state.ts`'s `handoff` (every round boundary, after a takeover, and as the driver stops)
and its `park` write the ledger from the state they hold, so a
session that is not a drive's child never writes one. `handoff` exits `0`
when it wrote the ledger or had nothing to write, `75`
(`LEDGER_NOT_WRITTEN_EXIT`) when a write was attempted and did not land, and,
for a caller that sets `DRIVE_PR_HANDOFF_TELLS_REFUSED=1`, `76`
(`LEDGER_REFUSED_EXIT`) when its guards refused the write: the drive then
labels no state, since the ledger is not its own. Each write is a
read-modify-write against the canonical comment: the comments are read, the
body built, and the comments read again just before the `PATCH`; a ledger
whose `updated_at` or body moved (the stamp has one-second precision, so the
body is compared too) is rebuilt from the newer read, up to three times. After
the `PATCH` the ledger is read back, and a write another writer replaced at
once is reported rather than counted. The forge has no compare-and-set on a
comment, so two writers can still interleave inside one request's latency,
which the per-round claim check below makes a driver that has been taken
over stop doing. Two creations that race leave two comments: the lower id is
canonical, and each writer deletes its own higher-id copy on its next write.
A ledger counts when its author is the drive's own login or has verified
repository write access. Other comments opening with the marker are ignored
and reported, as is a trusted comment opening with
it whose data does not read (a person's comment, a damaged body), which is
never taken for the ledger or overwritten. Nothing that identifies an account
is posted: neither the ledger nor a claim carries an account hash, and
email-shaped text and account identifiers in the narrative, the parked
reasons and the held findings' answers are replaced with `<redacted>`. A
write is made only for the driver acquisition that still holds the PR's
lock, so a child that outlived its driver writes nothing, and each write is
rebuilt from the state and the claims of the newest read. The driver's last
write marks it stopped, naming its exit, on a returned exit and on a thrown
refusal. Once a driver's shutdown begins it starts no new command but those
of a ledger write already under way and of that last write, which a signal
gives 10 seconds once the pass tree is witnessed gone. A signal that cuts
off a stop's write attempts its own last write once the pass tree is
witnessed gone, naming no exit. A driver that keeps its locks, since a pass
may still act, writes that instead and stays `running`; a write of that
answer that does not land keeps the retained decision in the driver record,
and the next `--stop` or `--doctor` publishes it. A person's stop is written from outside the driver
(`lib/ledger-stop.ts`): `drives.ts`'s `--stop` marks the ledger stopped once
the driver and its captured pass tree are witnessed gone. `--stop` or
`--doctor` against the driver record a driver marks released as it releases
its locks (in the drive database's `driver_records` table) does the same,
which is the recovery after a last write that did not land. `--doctor` therefore writes: it reconciles released
local acquisitions whose driver is gone, preserving any recorded person's
stop and leaving a successor's ledger untouched. It uses a temporary recovery
session and releases only that session's PR and tree leases when the write
finishes or fails; it never retains the calling interactive session's lease.
The dispatcher performs the same guarded recovery for a silent drive with
`--apply` and re-arms enabled, before planning it within the no-cause budget.
A lock alone is insufficient after an abrupt kill. New acquisitions persist
versioned observations bound to their exact lock token and shared driver
identity. A pending write precedes every review or repair pass spawn; observed
creation identities and POSIX process groups survive parent loss. Recovery
requires a readable local process table, no unfinished or uncertain launch,
and no surviving observed or registered work. Sampling retires identities only
when the shared liveness judge confirms death, and groups only when no live
member remains. Timezone-shifted creation times stay uncertain. A driver lock
carries the creation time on Windows too, unless it could not be read; then its
nonce, acquisition time and driver PID bind the separately captured driver
identity. It reserves the original PR
lock and commits the released witness in the same transaction, so a successor
cannot be replaced. Forge retries reserve the slot again. A temporary recovery
label binds its exact recorded acquisition; only a confirmed-dead recovery
with that binding can be reclaimed after an interruption.
Older untracked acquisitions retain the conservative released-witness rule.
This is the cooperative observation scope of ADR-0008, not containment of
unseen descendants. Observation files are removed when a released witness
replaces them, or with the PR's retired state family. Each writes only while
the ledger still names that driver as running (its tree, clone and run) with
no claim in force from another clone past its recorded position, its own
claim arbitrated as the live driver arbitrates it, re-checked against every
read the write is built from, and leaves any other ledger as it is, saying
so. Until one
runs in that clone, a dead driver's ledger keeps saying "running", and it
counts as dead once its heartbeat is past the [lease window](https://github.com/jig-harness/jig/blob/hub-1.0/GLOSSARY.md#lease-window), or at once for a
reader on the driver's own host that shows its run ended. The body is cut to the forge's 65,536 limit by dropping
held items' outcomes first, the narrative second and the visible list of
parked decisions third; a parked decision is never dropped from the data, so
a ledger that still does not fit is not written, and says so. A canonical
ledger in a `ledgerVersion` or envelope version this code does not read is
never overwritten; a ledger written before the envelope (`ledgerVersion: 1`
and no `kind`) still reads.

At arm, once its locks are held, `drive.ts` seeds this clone's state from a
trusted ledger whose generation is newer than the state's own
(`ledgerGeneration`, which a fresh state lacks): `drive-state.ts`'s `seed-ledger`
lays the resumable subset over the local state under the state lock and
regenerates the handoff, installing the ledger's narrative under its marker.
The round, attempt and deadline-restart budgets travel with it, so moving a
drive between clones grants no fresh passes. It keeps this clone's own quota
park, since the ledger carries no account to judge a wall by. A held item
whose outcome the size cut dropped is not seeded, and the round triages it
afresh. A ledger of another pull request is refused. A seed the state store
refuses keeps its exit ([`DRIVE_HELD_BY_OTHER_WORKTREE`](../../../protocol/drive-exits.md) when another working tree holds the PR). A
`ledgerVersion` or envelope version it does not read refuses with [`INDETERMINATE`](../../../protocol/drive-exits.md),
naming the version. `drive-state.ts`'s `reset` keeps the generation the state had reached, so the
next arm does not seed back what the reset forgot. A forge that cannot be read
at arm refuses the drive with [`INDETERMINATE`](../../../protocol/drive-exits.md): whether another clone drives the pull
request is unknown. A driver that does not continue its own clone's ledger (a
pull request with no ledger yet, another clone's stopped one, a takeover)
posts a claim, so two clones arming at once do not both drive. A claim whose
owner never wrote the ledger past its generation lapses after the lease
window, and a retry from the same clone drives by its own earlier claim.

The following properties of that state are load-bearing rather than incidental. Updates
take the store's per-PR lock, a row of the database (`$DRIVE_PR_LOCK_TIMEOUT`,
`$DRIVE_PR_LOCK_STALE_MIN`), because a managed parallel worktree setup runs many worktrees against one
clone and an unserialised read-modify-write silently drops one driver's parked
decision. And a stored state that exists but does not parse is **indeterminate**,
never a fresh drive: it is preserved as found and every command refuses, since
substituting empty state there discards the parked decisions and the round
budget the state exists to carry. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state reset <PR>` is the deliberate
way out.

A held item's per-key claim (below) has its own, separate staleness knob —
`$DRIVE_PR_CLAIM_STALE_MIN` (default 10 minutes, clamped to `[1, 1440]`) — not
the lock's. There is no renewal while a claim's owner is mid-dispatch: staleness
is judged purely from the time the claim was taken, so a genuinely slow
dispatch that outlives the window is indistinguishable from a crashed one and
can be reclaimed. That is deliberate, not an oversight — the owner is an agent
issuing discrete `drive-state.ts` invocations, not a resident process, so a
heartbeat would need a renewer that outlives a killed driver and would wedge
the crash recovery this primitive exists for. `answer-summary-finding.ts`'s
pre-dispatch reconciliation against the PR's real comments narrows — but does
not fully close — the residual risk of two drivers both posting for the same
key: it is a plain read-then-write, not an atomic check-and-post, so it only
catches a reclaim that lands after the _original_ dispatch's `POST` has already
returned. Two claimants whose `--check-addressed` reads both land before
either's `POST` is visible can still both post — the reconciliation shrinks that
window to "both POSTs in flight past the whole staleness window" rather than
eliminating it. See the reconciliation comment in `answer-summary-finding.ts`.

<a id="the-single-instance-locks-exit-11"></a>

### The single-instance locks

`drive.ts` holds **two** locks for the life of a drive, because a drive has two
shared resources and neither key covers the other:

| Lock     | Where                                                                                                      | Protects against                                                                                                                                                                                                                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| worktree | `pr-drive-worktree-<hash of `git rev-parse --show-toplevel`>`, a row of the drive database's `locks` table | two drivers in _one_ worktree — they edit, commit and push the same working tree, so they cross-ship each other's uncommitted edits whatever PR each targets. Keyed by the tree itself, never by `$DRIVE_PR_HANDOFF_DIR`: two drivers in one checkout setting that variable differently would compute different locks and both run |
| per-PR   | `pr-drive-<PR>`, a row of the same table                                                                   | two drivers in _different_ worktrees on one PR — separate working trees, but one head branch and one clone-wide state                                                                                                                                                                                                              |

They are taken in that order, always, so contending drivers cannot deadlock.
Either refusal reports [the lock or lease refusal](../../../protocol/drive-exits.md) and names which lock and which owner — plus, when
the holder's claim carries its diagnostics line (below), the PR that
owner is driving, its worktree, and its durable log — without touching state.

Staleness is keyed to the **owner's liveness**, not to an age window like the
state mutex's. A lock is one row: the holder's process identity
(`shared/liveness.ts`), a **token** minted for this acquisition, the owner's
operator diagnostics as one JSON object — PR, worktree, start time, log path
(`lib/claim.ts`); advisory by design, so liveness and recovery never read
them — and the heartbeat. Taking it is one statement that inserts the row,
or replaces the row a contender saw when that row's holder is gone, so of
two contenders that observed the same stale holder one replaces it and the
other finds a token it did not see and refuses. Every renewal and the
release address the row by its token, so an actor still acting on an
acquisition after it was replaced changes nothing, however long it was
suspended, and a release deletes the row and leaves nothing behind.

`drives.ts` is the standing form of the same answer: it lists every
drive lock of the clone with its owner and a verdict — live by exactly the
recovery rule (`lib/claim.ts`'s `claimLive`, over the holder's recorded
identity), stale or empty — and
`--stop <PR>` asks a live driver to stop its pass tree and release its locks
on the way out. It acts only on a process it can bind to the claim, using
`ps` on POSIX and a PowerShell process snapshot on Windows, and asks through
the drive mailbox: a `stop` addressed to the driver generation the claim
names, marked `now`. The driver reads its mailbox for such a stop every 250
milliseconds, on every platform, and runs its own cleanup; a process-table
failure refuses the stop. Recovery stays `acquire`'s alone. The driver's own narrative survives the arming session at
`<state dir>/drive-pr-<PR>.log`.

The stop publishes an acquisition-bound operator marker through the serialized
ledger writer and verifies it before signalling. `--reason "maintenance"` records
the reason. The marker holds dispatch even while the driver remains recorded
running, and a failed publication sends no signal. Stop-bearing ledgers use
version 2; ordinary ledgers remain version 1. Older readers refuse version 2. The
dispatcher leaves an operator stop alone. Accidental stops use the bounded
recovery described in [the drive README](../README.md#ci-hold).

The stop names the driver's generation, so a stop left for an older driver
cannot cancel its successor, which draws another. A claim written by a release
before driver generations names none: it is sent no stop, and is forced after
the grace. After a 30-second grace, the stop command forces captured
process identities to exit and verifies their disappearance; it leaves
abandoned locks for the next acquire to recover. Forced termination uses
individually verified identities rather than trusting a tree-kill command's
exit status. A process created outside the captured tree remains outside
this guarantee; containment of arbitrary escaped descendants is separate work.

After confirming helper, pass, and registered-runner cancellation, a driver
handling a cooperative stop appends an `ack` of that stop directive to the
outbox, naming its generation. It is appended before the locks are released;
a failure to append it retains the locks. When a temporary cancellation
marker made the operator's registry snapshot incomplete, only this matching
`ack` plus disappearance of its captured process identities can confirm the
stop. An `ack` of another operator's immediate stop of the same driver
generation counts the same; a missing `ack`, one of a pause or a boundary
stop, one naming another generation, or a pass's `received` record cannot
turn an unreadable or missing registry into proof of completion.

The outbox is append-only, so the `ack` stays as the record that the stop took
effect. The directive stays in the inbox too, addressed to a generation no
later driver has, and nothing acts on it.

A registered foreground supervisor keeps its terminal proof inside the
acquisition's process registry. Later launches may remove older command logs
and result directories without removing that proof. Confirmed completion stays
available until the registry is retired, including when an identity handoff
finishes late. An unverified or malformed terminal record retains uncertainty
and the known process identities.

A holder recorded on **another host or platform** is unanswerable here and counts as alive; the
cost is a refusal a human clears with `drives.ts` `--stop` on that host, against two live
drivers if it guessed the other way. One recorded on this host is judged by its
identity: a pid that is gone, a process that started under the pid after the
lock was taken, or a lock taken before the host last restarted, is dead.

A live pid is not on its own proof that the _driver_ lives: after a driver dies
the OS may hand its pid to any unrelated long-lived process, and `kill(pid, 0)`
then reports that stranger as alive forever (a lock that recorded no start
time cannot tell it apart). The owner therefore **refreshes** its lock's
heartbeat, addressed by its own token, on a timer of its own — a sixth of the staleness
window, capped at a minute — and a claim whose refresh is older than
`$DRIVE_PR_LOCK_HEARTBEAT_MIN` (default 6 hours, clamped to `[5, 10080]`
minutes) reads stale when its recorded process identity could not be verified.
When the recorded identity is confirmed alive (same boot and start time), a
recycled pid is ruled out and the lock stays live regardless of its heartbeat:
a driver keeping its locks while it retries recording an unwitnessed pass
cannot have them recovered beneath it even when its heartbeat writes fail. A
recorded start time that cannot be read again keeps the lock as well. The
timer, not the round boundary, is the mechanism: refreshing once per round
made a claim only as fresh as the round was short, and a round that runs an
agent pass, the full gate suite and a remote test box can outlast the window
on its own — at which point another start retires the locks of a driver that
is alive and working. A lease has to be renewed while the work happens.

If a lock is recovered anyway, the owner finds out on its next refresh — the
renewal finds no row carrying its token — and the drive **stops with [`SINGLE_INSTANCE_LOCK`](../../../protocol/drive-exits.md)** rather than continuing without the lock. It releases nothing a
successor can feel on the way out either, since release deletes only the row
carrying that token.

Stopping the _loop_ is not enough (measured): the loop
reads the takeover flag only at a round boundary, and a pass already running
does not pause at one. So the refresh that discovers the loss also **terminates
the running pass**, immediately — otherwise it goes on editing, committing and
pushing under a claim another driver now holds, and the two cross-ship exactly
the work the lock exists to separate. `SIGINT`/`SIGTERM` take the same route in
the other order: stop the pass, wait for it to be gone, and only then release
the locks. Releasing first was the same defect by a second path — a signal
delivered to the driver pid alone (a supervisor, `kill <pid>`) never reaches the
pass, so the locks came free while the agent kept writing the tree.

On Linux both stops also end what the pass started outside its process group
and tree: a helper in a session of its own whose parent has gone, as a
background service usually is, is found by the pass's token in its environment.
The locks go only once no such process is left. If the driver cannot tell,
because it may not read a process that began after the pass, it keeps the locks.
The pass is on record, so the next start looks again and goes on by itself once
that process has ended or can be ruled out. Two helpers stay unseen: one that
dropped the token, and on macOS every helper outside the process group.

On POSIX, both stops signal the pass's whole **process group**, which is why
the pass is spawned detached: signalling the pass alone leaves `guarded-push.ts` and the
`git push` under it running. The cost of detaching is that the pass no longer
receives the terminal's own Ctrl-C, or has a controlling terminal at all — the
handlers above are what replace the first, and the second is correct for a
driver whose premise is running unattended (an unanswerable credential prompt
is a hang no deadline here covers). If a pass somehow survives a group
`SIGKILL`, the locks are deliberately **not** released: a live pass under a
free lock is the concurrency being prevented, while a lock left behind costs a
refusal a human clears in one command.

`$DRIVE_PR_LOCK_HEARTBEAT_REFRESH_MS` overrides the derived refresh period
(floor 50ms). It exists so the renewal can be exercised at a scale a test will
wait for, and for an operator running a deliberately short window.

### Picking up a stopped drive

A drive that stopped holds no lock (except one whose pass could not be
witnessed gone, which exits with its locks held), so picking it up is a **re-arm** from its
durable state, admitted on mechanical states: after `QUOTA_PARKED` by a
pass that bills a different account from the one the park recorded (or after
the reset), and after `HITL_PARKED` once every parked item has an answer later
than its park, using its comment's last edit time when edited. A validated
explicit dispatch re-arm also accepts an already-resolved review thread
with no answer evidence to preserve. Each person's latest answer counts.
A disputed item stays parked. The
[structured answer rules](running.md#picking-up-a-stopped-drive) define when
choices and notes agree and when answers stay free. A park records when it
was made; an older park without that time is never read as answered.
A digest-bearing answer must also name the park's stored decision digest;
a stale answer keeps the item parked and prevents provisional work. If local
state and the readable ledger disagree about the framing, the re-arm waits
for publication to catch up. Parks and answers without a digest keep their
time-based binding.
A conflicting PR may be re-armed for
conflict repair while unanswered items stay parked; the `wide` autonomy
exception may also unpark `escalated` items nobody has answered. Any person's
answer, including a disputed answer, prevents a provisional decision.
A comment the drive itself writes (one
opening with an outcome token, or carrying a hidden marker other than an
answer's record) is never an answer.

Replacing a driver that still holds its locks is a **takeover**,
`drive.ts` with `--take-over`, decided before any lock is taken by the holder's
`drives.ts` `--doctor` row: admitted against a live holder whose verdict is
`WEDGED`, which it stops through `drives.ts` `--stop` (the identity check above,
bound by `--expect-started` to the acquisition that row named: a holder that
took the lock since is refused with `--stop`'s exit `3`, and left running),
and against a stale holder whose process is confirmed gone by its recorded
identity (`holderGone`: its pid answers no signal, or now belongs to a process
with another start time on POSIX, or another boot; Windows refuses a PID
that still answers when its identity cannot be verified; a stale lock whose
process still runs, with
an old heartbeat, is refused) and whose working tree holds no uncommitted
changes, unpushed commits or unconcluded git operation (inspected on this
machine; otherwise refused until they are pushed or discarded), or no longer
exists: its directory is gone. The working files cannot
be inspected, so the doctor reads that holder `DEAD`, as it does one with a
clean tree, and
the takeover is admitted as the plain arm's lock recovery is; an existing tree
that is unregistered or cannot be inspected stays `UNKNOWN` and is refused. Every other holder is
refused with [the lock or lease refusal](../../../protocol/drive-exits.md), naming the verdict. With an empty lock the drive
ledger decides: another clone's driver past the lease window, or whose run this host shows
ended, is taken over by a claim; this tree's own driver that the ledger still names `running` is
admitted as `DEAD` (it released its locks as it ended without writing its
stop, and what it left is this tree's, settled as any re-arm settles it);
this clone's driver in another tree is a usage refusal, naming that tree, whose
leftovers it holds; and a ledger that names no running driver is a usage refusal,
since there is nothing to take over. Once the takeover holds the locks it appends a
record to the drive state's `takeovers` (from which actor and hashed account,
to which, the verdict, the round, and `vanishedTree`, the tree that no longer
existed; the first pass's notice directs it to inspect branch refs and
[reflogs](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) in the clone's shared Git storage for recoverable commits before
redoing work, and the ledger leaves the path out), runs
`reconcile-replied-threads.ts` before
the first triage — the first gate's own sweep covers a failed run — and
carries the held batch over: a hold stamped with its pushed fix is left to the
round's ordinary resolve; a hold of the previous actor not stamped as pushed is
reopened into the state reconciliation gives a reply it finds — a thread
re-held `--unconfirmed` (round `-1`) on the same reply, which `claim-held`
refuses until a pass confirms the fix or supersedes the reply, a finding
released — and each reopen is read back from the held batch: the record's
`reopened` lists those that took and `reopenFailed` those that did not, and
the first pass is told both. The takeover
stops only a driver of this clone: across clones no process can be stopped
and no lock is shared, so the takeover goes through the ledger.

When no driver of this clone holds the drive, `--take-over` reads the ledger:
it is admitted (verdict `STALE`) only when the ledger names a running driver
in another clone whose heartbeat is older than the lease window its ledger
gives it (`lib/ledger-window.ts`: three beats where the ledger declares its
driver's beat, else the doctor's stall threshold, `stallThresholdMs`, the same
floor that keeps an honest long round from reading `WEDGED`), or (verdict
`DEAD`) when this host shows that driver's run ended; otherwise it refuses with
[the lock or lease refusal](../../../protocol/drive-exits.md), naming when a takeover becomes possible.
With no running driver elsewhere, a ledger naming this tree's own driver
running is a `DEAD` takeover, and this clone's driver in another tree, or no
running driver at all, is a usage refusal. Once it holds its locks the taker
re-reads the ledger (a heartbeat that moved since refuses with [`SESSION_LEASE_HELD`](../../../protocol/drive-exits.md)) and
posts an append-only claim, `<!-- drive-pr-takeover-claim -->` with its tree,
clone, the ledger generation it read and the time, and reads the claims
back through the shared forge-claims module (`shared/records/forge-claims.ts`),
again a few times while the listing does not show its own claim; a
read-back that fails, or that never lists the claim, refuses the takeover
with [`INDETERMINATE`](../../../protocol/drive-exits.md), since it cannot tell a won claim from a lost one. The forge
assigns increasing comment ids, so of the claims on one generation the
earliest wins; a later claimant reads the earlier one back and stands down
with [`TAKEN_OVER`](../../../protocol/drive-exits.md). The winner seeds, completes the takeover as above, and writes
the ledger at once. A driver's own position is its own claim's id, or, for
a driver continuing its own clone's ledger, the position that ledger
records; a claim in force from another clone past that recorded position
(posted while this clone was away) makes the continuation post a claim of
its own, arbitrated as above, rather than adopt the newer claim as its
position. At every beat and round boundary, and again before every pass it
spawns, review or repair, the driver reads the claims and reports [`TAKEN_OVER`](../../../protocol/drive-exits.md)
when a claim in force from another clone is newer than that position, or,
for a driver that took the drive by its own claim, when another clone's
earlier claim on the same generation shows up after a lagging read hid it.
A write from a pass of that driver (a park) is skipped for the same
reasons, and so is any write from a process whose driver no longer holds
the PR's lock, checked again on every rebuild of the write. A driver that
exits with its locks retained over anything but its pass leaves the
ledger naming it running, with the reason (`retained`) and no beat, so another
clone is admitted only once its heartbeat passes the long lease window. A driver that retains its locks after an
unanswered post-pass process scan or an unwitnessed `PASS_DEADLINE` records a stopped ledger with the read
failure. The original clone rechecks the retained pass before replacing its
locks. Other clones refuse the recorded stop. The arbitration holds only once
every driver of a PR runs a plugin version that reads the ledger: an older
driver writes no heartbeat and reads no claim.

<a id="the-session-lease-exit-11-from-drive-statets-the-round-gate-and-the-posting-scripts"></a>

### The session lease

The locks above are what makes the working tree a sound stand-in for a driver —
and they cover `drive.ts` only. An **interactive** pass (an agent walking
SKILL.md's steps by hand) takes no lock, so two agent sessions in _one_ tree
derive the same actor and the state model cannot separate them: `hold` upserts
by key, so the second session's hold silently replaces the first's; `stamp-held`
stamps "the holds this tree owns", which is now both; nothing in the claim path
can tell them apart. Measured: all seventeen threads
one session had just replied to carried **two** `**accepted**` replies, its own
and a concurrent session's minutes later — which corrupts the reviewer-scoring
sample the outcome vocabulary feeds, and is unrepairable once posted.

Every **state-mutating** `drive-state.ts` command except `clear-lease` therefore
takes a lease over _(this working tree, this PR)_ first, and reports [the lock or lease refusal](../../../protocol/drive-exits.md) when
another live session holds it, naming that session's pid and the liveness check
that settles it. Run the process-check command printed in the refusal. It is
chosen for the holder's platform and qualified for the recorded host when
remote: a pid has meaning only on its own host. Do not substitute a local
process probe for a remote holder's check.

The remote form uses the lease's **own recorded** `platform`, rather than the
reader's platform. When the writer recorded no platform, the refusal names
the pid and host and asks for that host's process check rather than guessing a
command. `pidCheckCommand` in `shared/drive/proc.ts`
owns all of that and `leaseLivenessHint` in `lib/state/lease.ts` owns the
wording, so the two refusal sites cannot drift. The readers take nothing: the
session being refused is the one that most needs to see the state and the lease
it lost.

**`drive-status.ts` raises the same [`SESSION_LEASE_HELD`](../../../protocol/drive-exits.md)**, with `state: "SESSION_LEASE_HELD"`
in its JSON report, and it is the one a second interactive session meets first:
the gate is SKILL.md § 1's opening command of every pass, and its round-counting
`bump-round` is a mutating call like any other. It propagates that exit and the
child's diagnostic verbatim rather than folding it into `INDETERMINATE` — a
refusal that reaches the caller as "the state could not be read" sends it
looking for an unwritable state store and withholds the pid, the liveness check
and `clear-lease` that are the refusal's entire value. That lease refusal is unique in the
script's contract, and it means what `drive-state.ts`'s means. The same call
propagates the cross-tree [`DRIVE_HELD_BY_OTHER_WORKTREE`](../../../protocol/drive-exits.md) the same way, as
`state: "DRIVE_HELD_BY_OTHER_WORKTREE"` — see § PR-wide admission below for why
the two are not one code.

**`reply-to-thread.ts` and `answer-summary-finding.ts` raise it too** —
the first through the spawned `assert-post-allowed.ts` (a cross-skill spawn, since the fence lives in
`drive-pr`), the second through `lib/state/lease.ts` directly (it lives in
this skill already). Everything above fences drive _state_. The irreversible act is the `POST`: a script
that met the lease only _afterwards_ — at the `hold` that records what it had
already put on the PR — would let a pass whose driver had died, its lease
already taken over by the replacement, land its `**accepted**` first. So the
fence is the last local act before each mutation, with the same exit and the
same diagnostic. It differs from the state-side fence in the
following ways:

- It compares **no admitted lease**, because those callers never claimed one.
  It asks only "is another live session driving this tree", matched on
  (pid, host) **and the session's acquisition token** (`sessionStarted`,
  from `$DRIVE_PR_SESSION_STARTED`). Both sides must agree about the token:
  a token-bearing caller matches only a lease carrying the _same_ token, and
  a token-less caller matches only a token-less lease. Pid and host alone are
  not ownership — a pid the OS recycled onto a dead driver would otherwise
  make an unrelated live session's lease read as this session's own, skipping
  the refusal it exists to produce. So a **same-pid lease can still be
  refused**, and that is the reason why.
- **Absence is not a refusal, but it has to be established.** No lease, or one
  whose owner is gone, posts — `resolve-review-comments` is usable standalone,
  and a pass holds no lease before its first mutating `drive-state.ts` call. A
  **tier-3** session (no identity at all) is _not_ exempt though, unlike for
  claiming: it provably holds no lease, so any live lease it finds is another
  session's. Anything the fence cannot _read_ refuses instead, with exit `1`:
  a database it cannot read, or one that is not the database the driver opened, a failed `git` probe in a
  tree that _is_ a repository, or a `drive-pr` installed with its fence script
  missing. Whether this is a repository at all is answered from the filesystem
  (`.git` up the tree, plus the `GIT_*` variables), never from git's exit
  status — `128` is its generic fatal and covers dubious ownership and
  corruption too, where a live lease may already exist. That filesystem probe
  distinguishes **confirmed absence** (`ENOENT`/`ENOTDIR`, which keeps walking
  up) from a filesystem that merely **declined to answer**, which refuses:
  `existsSync` reports `false` for both, so a `.git` that became a broken
  symlink or slipped under an unsearchable ancestor _after_ a lease was written
  would otherwise read as "no repository, therefore no lease" — the same
  fail-open as the exit-128 check, one step further in.
- A marker **deleted or renamed** after a lease was written is the case no
  probe can reach: that is a genuine `ENOENT`, identical to a tree that never
  held a repository. What answers it is memory rather than inspection, so
  `drive.ts` exports **`$DRIVE_PR_STATE_DIR`** to every pass it spawns; that
  override short-circuits the repository probe entirely, so a driven pass reads
  the real lease whatever became of its `.git`. A lease exists only because a
  drive wrote one, and a drive owns its passes, so that covers the path where
  an unread lease could actually double an outcome reply. The **residual** is
  an interactive session that claimed a lease and then lost its marker — it has
  no driver to inherit the directory from, and closing it needs durable state
  outside the repository, with a staleness story of its own.
- Its **residual is a real one**: GitHub has no conditional write for a
  comment, so the check and the `POST` are two moments and a lease revoked
  between them still lets that one comment through. Stated in
  `lib/state/lease.ts`'s header alongside the module's other residuals rather
  than papered over.

A session is a **pid**, resolved in this order — `$DRIVE_PR_SESSION` (which
`drive.ts` exports as its own pid, so a whole unattended drive, driver plus
every round's pass, is one session), then the harness's agent process
(`$CLAUDE_PID`), then no lease at all. The same pid carries the
**self-recognition rule** (stated in full next to SKILL.md's
refusal guidance): a live lock holder is this pass's own parent driver — never a
second driver, so proceed with the round — when its pid equals
`$DRIVE_PR_SESSION`, its host equals this one, **and**, whenever the _caller_'s
own environment carries `$DRIVE_PR_SESSION_STARTED`, its claim's acquisition
token equals it too — refusing outright over a claim with no diagnostics at
all, since our own real parent would always write them alongside a token it
exports . Only a caller with no
token of its own still falls back to pid+host, and even then only against an
equally diagnostics-free claim. All of it, not the pid alone: a pid the OS
recycled onto your parent would otherwise vouch for a dead driver's claim, and
that same-pid/different-token holder is a genuinely foreign lock that every
second-driver protection below still governs. `drives.ts` says so on every
surface a pass can read — the `self:` label
in the text listing, `"self": true` on the `--json` row, and a `--here` banner
that names the parent driver rather than warning about a rival — all from one
predicate, after a pass reading `--json` alone found no signal there and stood
down. Every
second-driver protection in this file applies to every holder that fails that
predicate — a different pid, a different host, or a mismatched token on a
matching pid. The last tier is deliberate: the
tempting fallback is the parent pid, and under an agent that spawns a fresh
shell per tool call every invocation would be its own "session", so two
concurrent calls from _one_ agent would refuse each other. A false refusal wedges
work that was never in conflict, and a refusal with no live holder to name
could not satisfy its own contract anyway.

Liveness is the same two-part test the locks use, for the same reason: a pid
that is gone is stale however young, and a pid that answers is honoured only
while the session keeps **renewing** — every mutating command is the renewal —
because the OS hands a dead process's number to a stranger and a stranger never
renews. `$DRIVE_PR_LEASE_STALE_MIN` (default 6 hours, clamped to `[1, 10080]`
minutes and then floored at 330s) is that window. Unlike the locks it is not
refreshed on a timer of its own: renewal here is driven by the work, and an
agent may think, run gates or wait on a remote test box for a long time between two
mutations.

That floor is not a taste call. A command is _admitted_ the moment `claimLease`
returns, and then waits on the state mutex — for up to `LOCK_ACQUIRE_MAX_SEC`
(300s). Its lease is at most 30s old at admission (the renewal cap), so a window
shorter than 330s could expire it _while its own command is still in flight_,
and a concurrent `reset` would then sweep it as abandoned. That is exactly the
lease `clearAllLeases` preserves on purpose, so losing it re-opens the
same-actor concurrency this whole mechanism closes. Flooring the window is
sufficient on its own: the quantity an admission token would have to fence
against is bounded, so it can simply be out-waited.

`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state clear-lease [PR]` is the way out for a human taking over from a
session they know is gone; it reports the record it dropped, so the evidence for
whether that was right survives the override. `lease [PR]` reads it without
changing anything, and `reset [PR]` sweeps the PR's leases from every tree — the
tree holding a wedged lease need not be the tree the human is standing in.

**It deletes nothing while any other tree's lease is still live: it refuses
outright, exit `9`, before touching shared state.** The all-or-nothing guarantee
is exact up to that point and no further — classification and lock acquisition
either complete for every lease or change nothing — but the _deletion_ phase can
still fail per-file (`force: true` only makes a missing target harmless, not
`EACCES`/`EPERM`/`EROFS`/`EIO`). When it does, `clearAllLeases` throws `PARTIAL sweep`
naming exactly which leases were removed and which remain, and that outcome is
reported as partial rather than as no-change. So the two non-zero results mean
different things and must not be conflated: a refusal or an acquisition failure
leaves the lease set untouched; a `PARTIAL sweep` has changed it and says so. Wedged
means the session behind a lease is gone or has stopped driving, exactly
`leaseAlive`'s test, so a live lease is never the thing anyone ran `reset` for.
Preserving that lease is necessary but is not sufficient, because the state
and the **claims** are shared by every tree driving the PR: a live session
mid-dispatch of a held finding has already created its claim and may not
have posted yet, and deleting it lets the resetting tree rebuild state, see the
finding as unaddressed, and post the same non-idempotent answer again. So the
classification happens before any deletion, and a mixed set — some stale leases
plus one live foreign one — deletes nothing at all rather than sweeping the
stale half behind a refusal that claims otherwise.

A live Ready-mark claim also refuses reset with exit `9`, regardless of the
session that owns it: the remote Ready transition may still be in flight or
its outcome unconfirmed. Confirm the owning mark-ready process has ended
and reconcile the remote outcome before releasing it with
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state release-ready-mark <PR>`, or wait for
`DRIVE_PR_CLAIM_STALE_MIN` after its last renewal. Reset removes a stale claim.

The caller's _own_ live session lease is preserved too but does not trigger the refusal:
it is taken by the resetting command itself, since `reset` is a leased mutation
like any other. Only another tree's is news, and only another tree's can be
mid-dispatch behind this one's back. A human overriding a genuinely live foreign
lease uses `clear-lease` from that tree — or `clear-lease --all` from anywhere,
when that tree is one they cannot stand in — then resets.

Deleting a live lease would also re-open that tree to a second session: a
command there can already be _admitted_, past `claimLease` and waiting on the
state mutex `reset` itself holds, and it takes no new lease when it wakes.

The lease above is keyed by tree **and PR**, so on its own it is narrower than
the worktree lock: two sessions in one tree driving _different_ PRs resolve two
different leases and neither refuses the other — the identical damage
measured within one tree, reached by a different route, and not
hypothetical: it is the exact failure the worktree lock itself was built to
close for `drive.ts` (two unattended drivers in one checkout cross-shipping
uncommitted edits across different PRs). The worktree lock does not cover this
case for an _interactive_ pass — it excludes at most one `drive.ts` process,
and an interactive pass takes no lock of any kind — so without the tree lease
below this gap would be open for exactly the sessions the per-PR lease exists to protect.

### The tree lease across PRs

A _second_ lease closes it, keyed by the working tree **alone** — every
state-mutating command claims both leases, identified or not, and refuses
with the identical [the lock or lease refusal](../../../protocol/drive-exits.md) on either one. It is not a lock (see "why a
lease rather than a lock" above — the same reasoning applies here unchanged:
no long-lived process exists behind a `drive-state.ts` invocation to hold one
for) and it is not
derived the way the PR-wide gate (§ PR-wide admission) is — it is a genuinely separate lease
(a row of the `tree_leases` table), because deriving tree-wide admission
from the _existing_ per-PR leases would still need one PR's own lease to exist
before it could say anything about a session driving a _different_ PR.

The no-session tier's own claim here (`claimSessionlessTreeLease`)
writes a `holder: 'worktree'` record — the _same_ presence-record pattern
the per-PR axis uses, extended to this lease. A tier that only _checked_ the
tree lease for a live foreign holder and never claimed one itself would always
get back a `null` `treeLease` — closing the cross-PR admission gap only for
identified sessions and leaving two sessionless resolvers on _different_ PRs
from the _same_ tree both admitted, free to cross-ship edits in the same
checkout. So every tier-3 admission claims a tree lease of its own, and `LeaseAdmission`'s
variants — `{ lease, treeLease }` both non-null, or both null — do not
distinguish identified from sessionless.

Ownership for an identified session's claim is (pid, host, `sessionStarted`)
exactly like the per-PR lease, so one session juggling several PRs from one
tree renews its _own_ tree lease on every one of them and never refuses itself.
Ownership for the no-session tier's claim cannot use that test — every
sessionless caller in one tree resolves the same actor and carries no pid to
tell two of them apart — so it turns on `pr` instead: a live record for the
_same_ pr this claim names is a renewal, a live record for _any other_ pr (or a
live _session_-held record, whichever pr it names) is foreign and refused. That
is the residual this leaves, stated rather than papered over: a
sessionless resolver that finishes with PR X and moves straight to PR Y, with
no intervening `clear-lease` and no full staleness window elapsed, is refused
— indistinguishable, on the evidence this runtime provides, from a second
sessionless resolver starting on PR Y while the first is still working PR X.
`clear-lease` already drops this record unconditionally regardless of which
pr it names (see below), so it is the documented way to move on immediately;
left alone, the record clears itself the same way every tier-3 record does.
Note which release does NOT apply to that case: `release-sessionless-lease.ts`
(§ A tier-3 record also clears on _completion_ below) drops the tree
record only while it still _names_ the pr being released — precisely so a tree
that has moved on to another PR is not stripped of live protection — so it is
no shortcut through this residual.
Two sessionless resolvers on the _same_ PR from _different_ trees are
unaffected either way — that axis is the per-PR presence lease's own, and stays exactly as it was.

That `pr`-based ownership test is not merely the no-session tier's own
concern: an _identified_ session's `claimTreeLease` and the irreversible-post
fence (`assertTreeMutationAllowed`) both read this _same_ file too. Deciding
ownership there with `isMine` — correct for the per-PR presence record it was
built for (already scoped to (tree, pr) by its own filename, so actor equality
is the only question left) — is silently wrong once this file can also hold a
`holder: 'worktree'` record, since `isMine`'s worktree branch answers actor
equality alone and never even looks at the caller's session: an identified
session claiming PR 888 would silently take over — no refusal, no takeover
diagnostic — a live sessionless resolver's claim on PR 999 in the same tree,
and the post fence would let a post through under the identical condition.
`treeIsMine` (lease.ts) is what both share instead: a `holder: 'worktree'`
record is "mine" only when its `pr` matches the caller's, the tree-wide
mirror of `claimSessionlessTreeLease`'s own reasoning; a `holder: 'session'`
record is unaffected, still exactly `isMine`. A matching pr is a deliberate,
intentional smooth handoff (the tree-wide mirror of the per-PR
ruling that an identified session may take over its own tree's presence
record freely), not a hole reopened.

One further residual, unaffected by any of this: `assertTreeLeaseUnchanged`'s fence compares `(pid, host, generation)`,
which is `(0, host, generation)` for every no-session claim — so it cannot
tell two _different_ sessionless admissions for the _same_ pr apart from one
another, only from a takeover (which always mints a fresh `generation`).
That is the sessionless tier's identity floor stated everywhere else in this
document, not a new gap.

A takeover — the previous holder confirmed dead or gone quiet past the
staleness window — additionally takes the state mutex of the PR _this claim
itself is for_, the identical "any write that mints a new generation takes
the state mutex" rule the per-PR lease already applies to itself: without it,
a takeover can land while an already-admitted command for that same PR is
still finishing inside its locked section, and the fence below would then
refuse that harmless, already-in-flight completion. That coordination is
scoped to the PR being claimed; a takeover for a _different_ PR than one an
in-flight command is finishing is not ordered against it, and the admission
fence (`assertTreeLeaseUnchanged`, run alongside `assertLeaseUnchanged`
inside every locked section, per the per-PR lease's own admission-fence pattern, and
shared by both ladder tiers) is what catches that narrower residual
instead.

`clear-lease [PR]` drops _both_ this tree's per-PR lease and its tree lease in
one call — a refusal whose documented remedy left the tree still locked would
not be a remedy at all.

### PR-wide admission across working trees

The `admit` command of `drive-state.ts` is a read-only preflight: success means this
working tree may act, and [`DRIVE_HELD_BY_OTHER_WORKTREE`](../../../protocol/drive-exits.md) means another tree is driving the PR. A
nonempty `$DRIVE_PR_SESSION` that is not a usable process id, or names a
process that is no longer running, exits `2` before admission. The caller
must treat that as an unconfirmed admission: `drive-status.ts` skips its
replied-thread reconciliation sweep rather than performing GitHub mutations
under an invalid session identity. This check takes no lease and changes no
state.

The lease above is scoped to _(working tree, PR)_, which left the cross-tree
case open: nothing stopped two linked worktrees enumerating the same
unresolved threads and each replying with its own outcome — the same doubled
outcome replies measured within one tree, and the same
unrepairability. So a claim also refuses, with **[`DRIVE_HELD_BY_OTHER_WORKTREE`](../../../protocol/drive-exits.md)**, while any _other_
tree holds a live lease on the PR.

It is **derived, not stored**: `leaseFilesFor` already enumerates every tree's
lease for a PR and `leaseAlive` already says which are still being driven, so
the gate is a rule read off files that exist rather than a second lease to
expire. That is what makes it self-clearing for free — a dead or idle worktree
stops being live by exactly the per-session test, so it can never wedge the PR
for the others, which a stored PR-wide lease would have had to re-solve.

The check runs **inside the state-mutex hold**, on every claim that could newly
grant this tree the PR: a creation, a takeover, or a renewal of a lease that has
gone quiet past half the staleness window. Renewals _inside_ that margin skip it
deliberately, and the skip is an argument rather than an optimisation — a
foreign tree may only be admitted after observing this lease as not alive, under
that same mutex, and a `lastSeen` hours from the boundary is unambiguous to that
read. It is also what keeps `claim-held`'s per-key fan-out off the state mutex.

It gates **mutations only**. Every read (`get`, `held`, `held-keys`,
`parked-keys`, `verified`, `rounds`, `lease`) is ungated from any tree, and the
gate is per-PR, so two worktrees driving two PRs are unaffected — the
linked-worktree topology the per-hold `actor` provenance serves is intact, and
that provenance stays load-bearing for a different question:
admission says who may drive _now_, provenance says whose push answers a promise
made earlier, which outlives the tree that made it.

`lease [PR] --all` is the read surface — every live lease on the PR with its
worktree path, its `holder`, its `pid` field (`0` for a `worktree` holder, which has no session to name) and a `self` flag, `[]` for none. It is the only
sound other-worktree check; a hold's durable `actor` is not, because a hold
deliberately outlives its driver so a successor can finish it, so a foreign
`actor` never proves anyone is still driving. `clear-lease [PR] --all` is the
takeover: it drops every tree's lease, live ones included, and is the only route
that reaches a tree the operator cannot stand in.

`reset` is gated too, and that is a decision rather than an inheritance — an
exemption would still take a lease on the way to being refused, and this
session's next command would fast-path off it without ever meeting the gate.
`reset`'s own exit `9` above stays reachable for a tree already admitted before
the foreign lease existed.

A tree in **another clone** has no lease here to read, so the same question
is put to the drive ledger instead: at arm, while the ledger names a running
driver in another clone, `drive.ts` refuses with [`DRIVE_HELD_BY_OTHER_WORKTREE`](../../../protocol/drive-exits.md), naming the age of
that driver's heartbeat and, once it is past the lease window, printing the
`--take-over` command; a driver this host shows gone counts as stopped (§ Picking up a stopped drive).

A runtime with **no session identity** is inside the gate rather than outside it. It claims a record whose `holder` is the _working tree_ rather than a
session — the cross-tree question needs a tree, not a pid, and `actor.ts` already
supplies one — so two such resolvers in two trees refuse each other, which
they could not if neither wrote anything for the other to read. It is scoped
to the tree, so it cannot refuse a sibling invocation of its own agent; and it
has no pid, so it clears by staleness alone, exactly as a lease held on another
host does. The one case that still claims nothing is a sessionless caller whose
tree _already_ holds a live session lease: the tree is represented already, and
overwriting that lease would be a takeover the caller cannot justify.

### A tier-3 record also clears on _completion_

If staleness were the only way one cleared, the asymmetry between the two
holders would be wider than the missing pid alone requires: an identified
session is released the instant its pid stops answering, however it ended, while
a sessionless resolver that finished its work _perfectly_ would leave a record
refusing every other working tree ([`DRIVE_HELD_BY_OTHER_WORKTREE`](../../../protocol/drive-exits.md)) for a whole staleness window. A pid is
missing evidence of _liveness_; it is not missing evidence of _completion_, and
something in the arrangement does hold that second fact.

`converge.ts` in `resolve-review-comments` is what holds it — the loop that
spawns each sessionless pass, and therefore the only process that knows when it
will spawn no further one (`drive-pr`'s own `drive.ts` never needs this: it
exports `$DRIVE_PR_SESSION`, so a drive it runs is ladder tier 1 and never
sessionless in the first place). At the terminal exits of that loop it spawns
`harness:skills/drive-pr/release-sessionless-lease.ts`, the same cross-skill shape, and for the
same reasons, as `assert-post-allowed.ts` — a spawn of this skill's own
executable rather than an import of `lib/state/lease.ts`, since
`resolve-review-comments` is usable standalone, in repositories that have no
`drive-pr` at all (`post-fence.md`).

Which exits, precisely, is a gate rather than a placement, and the distinction
is load-bearing: converge.ts releases only when that run _actually spawned a
pass_. **Reaching a terminal return is not evidence of having claimed
anything**, and neither is the pass's exit code. **Every one of converge.ts's
`finish` call sites is reachable with no pass having run** — all of them, which
is what makes a per-site rule the wrong shape, since there is no subset for it
to be right about. Worked routes, as examples of that universal rather than as
a list to keep complete:

- a `--dry-run` against an already-converged PR, which exits through the
  converged branch _above_ its own dry-run early return;
- a forwarded-flag typo that `await-round.ts` refuses with exit 2 on
  iteration 0;
- the ordinary already-converged run, converging at round 0;
- a pass command that fails to _spawn_ — `run()` never rejects, and reports 127,
  which a real child may also exit with. This one does not add a return site;
  it reaches an existing one with the flag in the wrong state, which is why the
  gate reads `proc.ts`'s `spawnFailed` rather than the code;
- `--max-rounds 0`, where the loop body never executes and control falls to the
  `finish(6)` at the bottom. Listed because it is the route an enumeration most
  easily misses — which is the argument for stating the
  universal above rather than trusting any list, this one included.

Gating on which `return` was reached would release on the dry-run,
forwarded-flag and already-converged routes; gating on `code !== 0` would
release on the failed-spawn route. A run that claimed nothing can only be holding a
_sibling_ resolver's record, so dropping it strips a live drive's protection and
admits another worktree: the hazard, reintroduced by a cleanup step.
That is emphatically not the "two sessionless resolvers in one tree" residual
at the end of this section — that one is about a resolver _finishing_; these
fired when the invocation had started nothing.

The flag's own honest bound, since it is a proxy: it proves a pass _ran_, not
that a claim was taken. A pass that died before its first mutating
`drive-state.ts` call took none, and nothing observable separates that from one
that took several — so the release errs toward firing there, inside the same
bound as the residual below.

What it removes is deliberately narrower than `clear-lease`'s human override,
and each narrowing closes a hazard rather than expressing caution:

- **Only a `holder: 'worktree'` record**, decided by the _record_'s own holder
  field and never by the releasing process's identity (a `converge.ts` running
  under Claude Code spawns passes that inherit `$CLAUDE_PID` and so hold tier-2
  _session_ leases; it then correctly releases nothing). A session lease already
  self-releases with its pid, so there is no asymmetry there to close, and
  dropping one would put an automated path inside the pid-recycling reasoning
  `isMine` carries.
- **The tree record only while its `pr` still equals the PR being released.**
  That file is one per working tree, naming whichever PR the tree drives now, so
  an unconditional drop at PR A's completion would strip a live sessionless
  drive of PR B — a new hazard, not a leftover one.

Everything else about it is best-effort by design, and the direction is what
makes that legitimate rather than a fail-open: the release authorises nothing,
so a `drive-pr` that is not installed beside the caller, a failed spawn, a
contended state mutex or an unreadable record all leave the record to expire by
staleness — exactly the behaviour that existed before this, and never a changed
exit code for `converge.ts`. (Contrast `assert-post-allowed.ts`, which guards an
irreversible `POST` and must therefore refuse on any unreadable answer.) It runs
under the PR's state mutex, like `clear-lease`, so a removal can only land
_between_ locked sections and never between an admitted command's fence and its
write.

What it does not cover, stated rather than implied. A bare interactive
pass run without the `converge.ts` wrapper has no defined "done" moment to hook,
so it still clears by staleness alone. And two sessionless resolvers in _one_ tree
on one PR remain indistinguishable — tier 3's identity floor everywhere else in
this document — so one finishing releases a record the other also relies on;
bounded, because that record never excluded a caller in its own tree, and the
sibling's next mutating command re-claims it.

### The held batch

The items replied to with a fix-dependent outcome — `accepted`, or a `moot`
whose premise is this round's unpushed fix — and deliberately not yet resolved,
because the change answering them is not on the PR. SKILL.md § 3 records each
one at reply time through the `hold` command of `drive-state.ts`, supplying its
key, kind and outcome; § 6 reads them back (`held`), resolves them after the push, and
releases each key immediately after its own resolve succeeds
(`release-held --key K --token T`, the token from `claim-held`) — a summary answer can release its hold as soon as the trusted marker is
confirmed. A retry reads back delivered markers before posting outstanding
answers. `release-held
--key` also refuses a key that isn't actually in the batch (a typo or an
already-released key) rather than succeeding as a silent no-op, since that
success would read as "released" while the real item stays held.

A `finding` hold additionally requires the reply reason on stdin — a thread's
reply is already posted to GitHub by hold time and survives independently, but
a finding's answer can't post until step 6, so the reasoning exists nowhere
else until then. `STATE_SCHEMA` validates every held entry's full shape (a
non-empty `key`, `kind` in `thread|finding`, a closed-vocabulary
`outcome` allowed for that kind, a numeric `round`, a non-empty `actor`), not just that `.held` is an array — a
well-formed array of ill-shaped entries would otherwise pass the check while
being unusable by `held-keys` or the release path.

Each entry also carries its own **push provenance**: `actor`, the
working tree that made the promise, and `verifiedSha`, the push that carries
its fix — written by `stamp-held` onto the calling tree's own holds only, and
absent until that push happens. `claim-held` compares `--pushed-sha` against
that per-item stamp rather than the PR-global `.verifiedSha`, which every
driver of the PR shares and which therefore vouched for holds whose fix a push
never contained. `restore-held` takes both back verbatim rather than
re-deriving either.

It is durable because otherwise that window lives only in the agent's
context, and losing it is silent in **both** directions: a thread replied `**accepted**` and
never resolved returns next round as an unfixed finding, or the agent re-replies
and puts two outcome tokens on one thread — corrupting the reviewer-scoring
sample the outcome vocabulary exists to feed.

Threads hold only the fix-dependent outcomes. A summary finding can hold
any outcome so the round can deliver all its summary answers together.
`accepted` and `moot` still require pushed-head evidence before posting.

### The parked entry shape check

The shape check reaches **inside** `parked`, not just to the container. Checking
only that it is an array stops one level short of the thing the array is for:
`{"parked":[{}]}` would pass, `parked-keys` would emit the literal `null` for
that entry, `drive-status.ts` would match it against no thread id and no
fingerprint, and the drive would re-arm work a human had parked — the mode-6
loop above, reached through the validator that exists to protect the parked
set. Every entry must carry a non-empty `key`, a `kind` of `thread` or `finding`, a non-empty
`reason` and a numeric `round`: deliberately the same predicate `park` enforces
at the write side, so the validator restates the writer's invariant rather than
inventing a second, weaker one to drift from.

### Accepted residuals in the state layer

These residuals are known and deliberately not closed. They are recorded here
so a later round re-derives the decision instead of the finding.

**Sessions sharing one agent process are one session to the lease.** An
in-process subagent inherits its parent's `$CLAUDE_PID` by construction, so the
lease does not separate a background subagent from the session that spawned it
— only two agent _processes_, which is the observed case.
Separating them needs an identity that outlives a subagent's individual tool
calls but expires when the subagent does; the per-subagent id the harness does
expose is not liveness-checkable, so a finished subagent's lease would block its
own parent for a whole staleness window. **Accepted**: refusing to guess in the
direction that wedges live work is the same trade `lib/state/actor.ts` records
for its own derivation.

**A state directory an earlier release wrote is imported once, not read
again.** The first open of the drive's database for a clone reads that
clone's directory in (`lib/state/import.ts`) and records the import; its
files stay where they are, and a drive still running the earlier release
keeps writing files the database no longer reads. **Accepted**: such a
drive's ledger on the pull request carries its progress, and a later drive
in this clone seeds from a ledger newer than the imported state. Layouts
older than the clone's directory (state inside `.git`) are not imported;
the ledger seeds a drive that starts there with no state.

### 9. Everything else that can read green when it is not

The `ci` verdict is not part of the convergence decision — an unrelated failing
suite is a normal mid-review state — but `announce-merge-ready.ts` trusts it,
and that announcement is the artefact a human acts on. Each of these produced a
false "green":

- **A superseded check-run.** One SHA carries several runs per name after a
  re-run or a cancelled attempt, and GitHub returns them **newest-first** — so
  the `last` that reads as "newest" in most jq idioms is the oldest. Reduced to
  the newest per `(app, name)`; grouping by name alone would let one app's newer
  success discard another app's failing verdict for a same-named check.
- **A pending legacy commit status.** `pending` is excluded from the failing set,
  so it has to be collected into the pending set explicitly or it lands in
  neither and the verdict reads green mid-flight.
- **An unreadable commit-status API.** A timeout or 403 must become
  `unknown: …`, never an empty (therefore clean) set.
- **A cancelled check.** A CI hold's held run may cancel itself so that a
  required check blocks the merge, beside the green the opening run left on the
  same head and under the same name, so a cancelled check is never read as
  passing. It reads `cancelled: …` (`lib/status/workflow-runs.ts`), below
  `failing:` and `pending:` and above `green`. With no active replacement
  after a 30-second grace period, the drive requests one re-run per head,
  recorded in SQLite before the request so re-arms share its budget. It
  polls during recovery, including before an initial review pass that would
  otherwise stop at `CI_HOLD_WAIT`. The claim records the runs it re-runs,
  with the attempt each had, and the recovery judges those runs rather than
  the cancelled set read again: a new attempt of one, or a run of its
  workflow started since the request, that is still going is waited for; one
  that ended with a result answers it, and every cancelled run of its
  workflow that existed at the request, so a label event's run that the
  concurrency group cancelled is not the re-run's failure. A run cancelled
  after the request, or of a workflow the request did not cover, is added to
  the claim and requested once, after the same grace. A
  refused or unconfirmed request, an unsafe held event, or a re-run run with
  no new attempt or result ten minutes after it was requested parks
  `cancelled-ci` and reports [`HITL_PARKED`](../../../protocol/drive-exits.md); its decision
  record and doctor recovery name the runs and what was seen of each. A person's "Re-run safely" answer
  (or approval) with no conditioning note, consumed by the re-arm, grants the
  head its park names one more re-run (`grants` in the same SQLite row, keyed
  to the answers so a later arm that reads them again grants nothing more;
  `grant_pending` while the claim is younger than a minute, until its re-run
  is judged without a replacement), which the drive requests after the same
  checks for the runs the last re-run left without a result; a park after it
  says the granted re-run was spent. A cancellation a label write caused (a first
  attempt created within 30 seconds after a label other than the CI hold's
  was added or removed, or a run of its workflow whose latest attempt was in
  flight when it arrived) is re-run outside that budget, once per run attempt
  (`cancelled_ci_label_rerun`), 31 seconds after the latest label write; an
  attempt still cancelled 60 seconds after its request, or one that may not
  be replayed, falls back to the head's budget
  (`lib/label-cancelled-runs.ts`). Observing recovery clears that operational park. A
  live CI hold is left for convergence to release.
  Cancellation stops counting only when a run of
  the same workflow on the head, started no earlier, has completed with a
  result: by start time, because a concurrency group can cancel the higher run
  id in favour of a lower one started in the same second; with a job that
  ran (for a re-run, in its latest attempt, or carried from an earlier one
  by a job that started no earlier than the cancelled run), because a run that skipped
  everything has looked at nothing. A cancelled job stays unknown when the
  replacing run reports its name as skipped without completing successfully,
  when a partial re-run leaves out any known leg, including legs that have the
  same name, or when it reports a plain name only under prefix-extending names
  and any of them has no result. A successful replacing run's skip of an ordinary cancelled job
  replaces it by exact name or by matching expanded legs of an unexpanded
  matrix template, since that run left the job out by design; a failed,
  cancelled or never-started replacing run does not, and timeout evidence and
  post-request cancellations are preserved before a skip can retire the check.
  A
  failed job in a cancelled run still counts as failing, regardless of when it
  started; when every failing check is such a job, with no failing commit
  status beside them, and at least one cancelled job still lacks a replacement,
  the drive takes the same once-per-head recovery before any retry or repair
  (`lib/driver/ci-recovery.ts`). A run being re-run owes its unsuccessful jobs' results until it
  completes; another run's success never discharges that obligation. With the
  workflow runs unreadable nothing is dropped: a cancelled check stays unknown
  and a failed one fails.
- **A job stopped at its time limit.** The runner stops a job past its
  `timeout-minutes` and the forge reports it `cancelled`; the annotation the
  runner leaves on its check run ("has exceeded the maximum execution time
  of 30 minutes", or "of 5m0s") is what tells it apart (`lib/job-timeout.ts`).
  The recovery reads annotations once per job and driver process for each
  unreplaced cancelled job with a positive or unknown annotation count.
  It waits when the workflow still has a run going on the head, including
  a queued re-run. It keeps a
  [timed-out job](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)'s
  workflow run out of the once-per-head recovery: not
  re-run, not counted, not parked `cancelled-ci`. Its answer names the job,
  its limit and its run time (completion less start). The final CI repairs
  it through the CI-repair path as a failing check, its run named in
  `DRIVE_PR_ROUND_FAILED_RUNS`; `recoverBeforePass` logs it and goes on
  (still polling while a re-run of another cancellation is going),
  and the CI hold's `ensure`, which waits only for required checks to
  complete, counts it completed, as any failure (it reads annotations and
  logs the job only on its cancelled-run recovery, which runs while required
  checks are still being observed); the converged
  watch parks `converged-ci` naming it. When other cancellations on the head
  take the recovery on the same poll, the answer carries their `wait` or
  `none` beside the timed-out jobs, and the final CI repairs without waiting
  for their re-run (`recoverBeforePass` does wait for it, then the round
  repairs); a timed-out check listed in `ci.advisory_checks` takes the
  advisory decision first; a park, an unknown head or a read that kept failing ends
  the drive first. The recovery runs over every workflow job, except in the
  CI hold's `ensure`, which asks only about required checks. Annotations that
  do not read or are not a list, or carry no such message, leave the job a
  cancelled check, and the drive's log says which.
- After a `CONVERGED` stop's `converged` label write, which starts the
  workflows that run on label events, the drive watches the verified head
  while it still holds its locks (`lib/driver/converged-ci.ts`): a
  cancellation goes to the recovery above; a failure in a first attempt a
  label write started has its failed jobs re-run once, claimed
  in `cancelled_ci_label_rerun`; a failure no label write started, a job
  the runner stopped at its time limit, a failing commit status, a second failure, a refused re-run, or CI not
  settled within `DRIVE_PR_CONVERGED_CI_MINUTES` (30) parks `converged-ci`,
  and the stop is written again as [`HITL_PARKED`](../../../protocol/drive-exits.md) and labelled
  `parked`; a park that cannot be recorded, or a watch that fails, writes it
  again as `INDETERMINATE` instead, for the next drive to judge the head. A
  moved head, a closed pull request, or a window in which the head's CI never
  read ends the watch with the label as it is. Until the watch ends, the
  drive's locks refuse a re-arm.

### 10. A finding marked answered by someone who cannot merge

PR comments are world-writable and fingerprints are visible in the sticky
comment, so without an author check any passer-by could post a
`drive-pr-addressed` marker and let the drive converge over live work. Markers
count only from authors GitHub's own `author_association` reports as `OWNER`,
`MEMBER`, or `COLLABORATOR` — computed server-side, so comment content cannot
spoof it.

Related orderings, all enforced rather than documented:

- An `accepted` or `moot` summary answer requires `--pushed-sha` equal to the
  PR's live head, so its marker cannot exist before the change that answers it
  is on the PR. This is the summary-finding equivalent of holding an accepted
  thread until after the push.
- That SHA is stamped into the marker, and the marker stops counting once the
  reviewer's own review moves past that head — or merely reaches it, for a
  finding the reviewer is not carrying forward in its backlog blob. The
  _fix-dependent_ outcomes expire
  this way — `accepted` claims "fixed as of this head" and `moot` claims "the
  code it describes is gone as of this head", and the reviewer re-emitting the
  finding falsifies either. `rejected` / `wont-fix` / `deferred` are claims
  about the finding's _merit_, which no commit changes, so they stay
  content-keyed. Without the split, an incomplete fix, a revert, or a later
  round reintroducing the code reproduces the finding verbatim, so its
  fingerprint is unchanged and the old answer retires the live occurrence
  permanently. Which outcomes are fix-dependent is decided once, at the point of
  answering, and read back off the marker's shape — the enumerator holds no
  second copy of the taxonomy. The ancestry question is deliberately "_where_ is
  the reviewer relative to this commit", not "has it been reviewed": a rebase or
  force-push leaves a reviewed head that does not descend from the marked commit
  at all, and asking it the other way round reads that as "not seen yet" and
  goes on suppressing a finding the reviewer is re-emitting on the rewritten
  branch. `collectAddressed` in `summary-findings.ts` says which positions
  honour a marker — strictly behind for any finding, the marked head itself only
  for one the reviewer is carrying forward in its own backlog blob — and every
  other position, including cannot-tell on a shallow clone, expires it rather
  than restoring the suppression.
- The sticky's backlog reports an entry as informational when it marks the
  entry `blocking: false` or `reason: "winddown-deferred"`, or explicitly
  declares the Beyond this PR backlog non-blocking and renders that entry with
  its full fingerprint (abbreviated or unmatched renderings stay blocking unless
  the entry carries an explicit non-blocking field). An explicit
  `blocking: true` takes precedence. Fresh body bullets remain subject to the
  usual thread-anchoring and answer rules, including when a backlog entry
  shares their fingerprint. The summary JSON exposes skipped entries in
  `ignoredBacklog`, and status exposes their fingerprints in
  `work.summaryIgnoredBacklogKeys`. They require no replies and do not block
  convergence. An answer already given to a non-blocking `winddown-deferred`
  entry stands on every later round, however many pass; the entry returns as
  work only when the reviewer emits it as blocking, as a body bullet or as a
  thread.
- A round groups its held summary answers in one comment, keeping each
  finding's outcome, reason and fingerprint marker. Delivery retries respect
  trusted markers already on the PR. Markers for fix-dependent outcomes
  include the pushed SHA and reviewer round when available.
- `unaccounted-…` slot keys are scoped to the reviewed **head**, not the sticky
  comment id. The sticky is upserted, so its id never changes; keying a slot on
  it means a later round's unidentifiable finding inherits an older answer.

### 11. Anchoring judged across the PR's whole history

A body finding is summary-only when its path received no inline comment. Testing
that against _every_ inline comment the PR ever received means one thread on
`a.ts` in round 1 hides every later summary-only finding on `a.ts`, forever.
Anchoring is scoped to the round the sticky describes, using the
`ai-review-round` marker the reviewer stamps into both.

### 12. The PR changes while the witnesses are being gathered

`api_head` is read at the top of `evaluate()`. The thread query, the summary
enumerator and the check-run reads all follow it, each with its own 120s
deadline, so a push by another actor anywhere in that window leaves every
witness describing a head the PR no longer has — and the terminal claim would
then name a SHA nobody reviewed. The same window reopens, later and wider, in
`announce-merge-ready.ts`, between its status call and its `POST`.

**Guard**: both re-read the head at the last possible moment. In
`drive-status.ts` that is one function (`still_on_head`) called before **every**
terminal return — `CONVERGED`, `HITL_PARKED`, `REVIEWER_FAILED`,
`REVIEW_SKIPPED` and `PR_CONFLICTING` alike — reporting [`HEAD_MOVED`](../../../protocol/drive-exits.md) if it changed
(and, per § 15, if the PR's **base** changed instead — the same window
reopens for a mergeability verdict that depends on both);
`announce-merge-ready.ts` re-reads immediately before posting and refuses.

One function rather than a check written out at each site, because the first
version guarded `CONVERGED` alone and review immediately found `HITL_PARKED`
with the same hole: also terminal, also stopping `drive.ts`, returning a few
lines earlier. A per-site check has to be remembered again at the next terminal
state anyone adds.

Non-terminal returns are deliberately unguarded — a stale `ROUND_READY` just
re-enumerates against the newer head next pass, which is what the loop does
anyway, whereas the terminal states are the ones that stop it.

**And the witness reads both halves, because a merge moves no ref.** Re-reading
`headRefOid` alone would leave the guard blind to the one transition it most
needs to see: a PR that merges mid-evaluation keeps the exact same head, so the
comparison passes and the drive is told `CONVERGED` / `HITL_PARKED` /
`REVIEWER_FAILED` about a pull request that is no longer open — where the
required answer is [`PR_NOT_OPEN`](../../../protocol/drive-exits.md), the state that stops the loop without a
push. That is the same class the single function closes, arriving through the
other half of the witness, so liveness and head are one API call and are
asserted together. `announce-merge-ready.ts` reads both
too, and reports [`PR_NOT_OPEN`](../../../protocol/drive-exits.md) rather than posting "safe to merge" about a decision that has
already been taken.

Deliberately left reading the head alone: `answer-summary-finding.ts` reads only the
head, to check `--pushed-sha` is the PR's tip. A merge does not falsify that
claim — the fix did land — so the marker it posts stays true; the cost is a
stray comment on a finished PR, not a wrong statement on a live one.

### 12b. The announcement is written before the world is re-checked

The pre-`POST` re-read narrows that window; it cannot close it. The `GET` and the
`POST` stay separate operations, so a push landing between them still publishes
"Safe to merge" for a head nobody reviewed, and the duplicate reconciliation
below does not help — it dedupes marker **ids**, and one announcement for an
unreviewed head is not a duplicate of anything.

**Guard**: after the `POST`, re-run the **same** `check_live_state` the pre-`POST`
gate uses — state, head **and mergeability** in one snapshot — and **withdraw
this process's own comment** unless it returns clean. Deleting by the id the
create returned means the withdrawal can never touch a comment written by anyone
else — the same property the duplicate-race reconciliation relies on.

Mergeability is in that set because the comment claims it, and state-plus-head
cannot witness it: a **base** branch advancing between the pre-`POST` check and
the `POST` flips this PR to `CONFLICTING` with the head sitting exactly where it
was, so a head-only confirmation passes and leaves "Safe to merge" standing on a
PR that no longer merges (measured). Asking
the identical question on both sides of the write is also what stops the two
predicates drifting apart.

Every non-zero return withdraws here, including the two the **pre-`POST`**
withdrawal guard deliberately refuses to act on — an unreadable read, and a
`mergeable` that is `UNKNOWN` or malformed. That is not a contradiction of §
12a's narrow rule but a different question: pre-`POST` the target is an _earlier
run's_ announcement, which may still be correct, so it demands positively
parsed `CONFLICTING`; here the target is this process's own comment from seconds
ago, and being wrong costs a re-run rather than a destroyed artefact.

"Unless confirmed", not "if changed": an **unreadable** post-write read also
withdraws, reporting [`INDETERMINATE`](../../../protocol/drive-exits.md) where a confirmed change reports [`NOT_SETTLED`](../../../protocol/drive-exits.md). Cannot-confirm and
confirmed-changed are the same absence of proof that the PR is still open on the
reviewed head; treating only the second as unsafe — logging "verify by eye"
and falling through to exit `0` with the announcement standing — would reopen
the gap this guard exists to close through the one read it could not make
succeed.

Residual, stated rather than papered over: a reader who saw the comment in the
seconds before the withdrawal has still seen it.

**And the withdrawal can itself be interrupted**, which the post-write re-read
alone does not cover: a process killed between the `POST` and that re-read — or
one whose `DELETE` failed — leaves an announcement standing for a head the PR has
since moved past. Scoped to the live head, the idempotence sweep could never see
it: it asks "have I announced _this_ head", and an announcement for an older one
carries a different marker, so every later invocation looked straight past it
forever.

**Guard**: the sweep matches **any** `drive-pr-merge-ready` head, and each run
retracts every announcement for a head the PR has **demonstrably moved past** —
a strict ancestor of the live one — before doing anything else, including on the
already-announced path, since a stale announcement is wrong regardless. That
cleanup is best-effort by design: a `DELETE` that fails is reported, never fatal,
because one un-deletable comment must not block every future announcement on the
PR. It is also skipped entirely under `--dry-run`, which promises no mutation.

Ancestry, **not** "a head I do not recognise". Nothing can read the head
atomically with the `DELETE`, so an unfamiliar head may be a _newer_ one another
driver validly announced, and deleting that destroys the correct artefact. A
descendant is never an ancestor, however the timing falls, so the destructive
direction is closed by the predicate rather than by narrowing a window.

**Accepted residual: a rebase or force-push strands its announcement.** If the
PR is force-pushed to a head that does not descend from the announced one, that
announcement is neither ancestor nor descendant, so this cleanup leaves it —
standing next to a later valid announcement, vouching for a commit the branch no
longer contains. Closing it would mean deleting on "unrelated", and _unrelated_
is exactly the shape a concurrent driver's newer announcement has: the two are
indistinguishable from ancestry alone, and no ordering of the reads separates
them. Between leaving a stale comment and deleting a correct one, this leaves
the stale comment. Retract it by hand after a force-push.

## When the reviewer will not answer, so `CONVERGED` is unreachable

`CONVERGED` is defined against the posting reviewer publishing a check-run and
an `ai-reviewed-sha` stamp for the **current** head (for a reviewer that
submits pull-request reviews, a completed check run on it). Measured conditions stop
that happening at all, and in each the driver reports `AWAITING_REVIEWER` (or
`STALE_REVIEW`) until `--timeout` — a wait state for something that is not
coming — except where the reviewer says so in a skip notice (§ The reviewer
skips a head). None of them depends on which files a PR touches: where they were
measured, PRs changing only agent-instruction files were reviewed normally, and
one was reviewed fourteen times.

### The reviewer skips a head

A reviewer can decline to review a push and leave its reviewed-SHA marker on
the head it last reviewed, while its check on that push still completes
green. A merge of the base branch into the pull request's branch does this to
a reviewer that skips a push with nothing to review in it: the pull request's
own diff is unchanged. Without more, the gate cannot tell that head from one
the reviewer has not reached yet, reports `STALE_REVIEW` (the
[not-settled exit](../../../protocol/drive-exits.md)) for as
long as the head stands, and a re-arm meets the same state on the same head.

The reviewer can say so in its sticky comment: a **skip notice**, a block
between `<!-- ai-review-skip-notice -->` and `<!-- /ai-review-skip-notice -->`
(the marker is `review.skip_notice_marker`) naming the skipped head, its
first commit id in backticks, else its first bare one. When that comment
carries a stamp for an earlier head, Jig compares the two diffs:

| The skip notice                                                                                  | The gate                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| names the PR head, and the pull request's diff there equals its diff at the reviewed head        | judges the PR head on the reviewed head's review: `reviewer.reviewedSha` stays the reviewed head, `reviewedShaSource` is `skip-notice`, and the drive can converge, the `reason` naming the skip |
| names the PR head, and the diff changed                                                          | [`REVIEW_SKIPPED`](../../../protocol/drive-exits.md), terminal, quoting the notice                                                                                                               |
| names the PR head, and a commit the comparison needs cannot be read here, even after fetching it | [`INDETERMINATE`](../../../protocol/drive-exits.md): re-run                                                                                                                                      |
| names another head, or is absent                                                                 | `STALE_REVIEW`, as before                                                                                                                                                                        |

When the selected comment carries no stamp and its skip notice names the current head,
Jig checks the changed paths against `review.skip_excluded_paths`. A separate
unstamped skip notice does not replace a selected review stamp: that case
uses the ordinary stamped-review decision (or awaits the reviewer for a skipped check). If an
explicit list covers every changed path, the head becomes
`reviewer.reviewedSha` with source `skip-notice`, and the drive may converge
when threads and summary findings are clear. A later auxiliary reply with
neither a stamp nor a notice leaves that evidence in place. If the list is
absent, the diff is unreadable or has multiple merge bases, or any path
remains, the drive stops with
`REVIEW_SKIPPED` and names the notice and head. A notice for an older head
supplies no evidence for the current head. A completed reviewer check can
still let the drive work live findings, but it awaits review when no workable
finding remains. Parked-only work stops at `HITL_PARKED`; a skipped check
without a current-head notice awaits review before either work-state outcome
applies.

The pull request's diff at a head is the diff from that head's merge base with
the base branch (`baseRefOid`) to the head, the change the forge shows, read
in the driven tree. The two diffs are compared with their context lines and
with every file as text, so a binary file and a file whose `.gitattributes`
diff setting hides its content are compared by content too; only the hunks'
line numbers and the blob ids are left out. A base that moved the change
further down a file therefore does not make an unchanged change look
different, while a merge whose resolution edited the change's lines, moved
them, or rewrote a binary file does, and so does a base edit within the
context lines around the change: any doubt leaves the head unreviewed. A
commit the comparison needs that is missing from the clone (the base can
move on after the reviewer ran) is fetched once from the drive's remote,
under the fetch deadline; still missing, the evaluation is `INDETERMINATE`
and runs again rather than converging on a comparison that was never made
or stopping on one that could not be made.

`REVIEW_SKIPPED` is a stop for a person, not a wait: the reviewer has said
it will not review the head, and nothing the drive's passes can push changes
that without a new commit. Under `jig dispatch` the stop is classified for a
person (`needs-person`), so the pull request is labelled parked once, with the
skip named in the dispatcher's line, rather than re-armed at the same head.

### A reviewer that submits pull-request reviews

Some reviewers write no summary comment and no reviewed-SHA stamp: they
submit the forge's own pull-request reviews, each recording the commit it was
submitted against (`commit_id`), and post nothing when a push gives them
nothing new to say. `review.reviewer_evidence: review_object` names such a
reviewer, and `review.reviewer_app: coderabbitai` implies it through
CodeRabbit's built-in profile (its check run named `CodeRabbit`, its reviews
from `coderabbitai[bot]`). The gate then reads two witnesses, the reviewer's
newest check run on the head and the newest review its bot account submitted,
and no sticky comment. A reply in a review thread is recorded as a review too
(`COMMENTED`, no body, naming the head at the time of the reply); the gate
passes it over, so it never counts as a review of that head:

| The check run on the head                                                                                        | The gate                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| absent, CodeRabbit's current issue comment from `coderabbitai[bot]` includes the `Draft PR not reviewed` heading | a draft skip: on a draft, converge on its own work, mark Ready and wait for the review; on a Ready PR, `AWAITING_REVIEWER`                                                      |
| absent with no recognized comment skip, or not completed                                                         | `AWAITING_REVIEWER`                                                                                                                                                             |
| completed, its title `Review paused…`                                                                            | [`REVIEW_SKIPPED`](../../../protocol/drive-exits.md), the reason naming the pause and quoting the title                                                                         |
| completed, its title `Review skipped: draft pull request`, on a draft                                            | no wait: the draft converges on its own threads, findings and CI (`reviewedShaSource: "draft-skip"`), and `drive.ts` marks it Ready, which summons the review, and waits for it |
| the same draft skip, on a pull request already Ready                                                             | `AWAITING_REVIEWER`: the skip predates the Ready mark                                                                                                                           |
| completed, any other title `Review skipped…`                                                                     | `REVIEW_SKIPPED`, the reason naming the skip and quoting the title                                                                                                              |
| completed `success` or `neutral`, the newest review naming the head                                              | reviewed (`reviewedShaSource: "review-object"`)                                                                                                                                 |
| completed `neutral`, titled `Review did not complete…` or saying it will not retry, no current-head review       | [`REVIEWER_FAILED`](../../../protocol/drive-exits.md), with the failed check named                                                                                              |
| completed `success` or `neutral`, no newer review naming another commit                                          | reviewed, with nothing new to say (`reviewedShaSource: "review-check-run"`)                                                                                                     |
| completed, but a review of another commit was submitted after the run completed                                  | `STALE_REVIEW`                                                                                                                                                                  |
| completed `skipped` with another title, or another conclusion                                                    | `AWAITING_REVIEWER`, or [`REVIEWER_FAILED`](../../../protocol/drive-exits.md) as for any reviewer                                                                               |

The completed run counts on its own because such a reviewer posts no review
of a head it found nothing new on: a run on the head with no review object is
the only trace that review leaves unless its title says it did not complete.
An unreadable review list is
`INDETERMINATE`. `arm-drive.ts` refuses a configuration whose reviewer
evidence the drive cannot read, rather than arm a drive that waits until
`--timeout`: `review_object` with no `review.reviewer_app`, where a reviewer is expected (the reviews are
read by its bot account), or `sticky` named for an app whose profile submits
reviews.

Such a reviewer also puts findings in the review's body that become no
thread: CodeRabbit's "Outside diff range comments", "Nitpick comments",
"Duplicate comments" and "Follow-up". `summary-findings.ts` reads them from
every review the reviewer submitted on the pull request, since a later review
does not repeat an earlier one's entries: one summary-only finding per entry,
keyed by a fingerprint of its path, lines and text, and dated against the
newest review that carries it. The gate counts them as it counts a sticky's
bullets: the drive does not converge until each is answered with
`answer-summary-finding.ts`, and an answer that names a fix holds until the
reviewer raises the finding again on or after that fix. A section whose
heading declares more entries than the parser reads, or an entry id the
body carries that no entry read took, is reported as an `unaccounted`
finding. A body is read only in a format the reviewer's built-in profile
names (CodeRabbit's); another review-object reviewer's body is not read.

### A draft PR is reviewed, and then marked Ready

Whether a draft is reviewed at all is a property of the reviewer's deployment.
In one measured deployment the posting reviewer reviewed drafts:

| PR  | Created   | Posting reviewer posted | Still a draft when it did |
| --- | --------- | ----------------------- | ------------------------- |
| A   | 14:45:02Z | 14:46:16Z               | yes — never marked Ready  |
| B   | 08:23:42Z | 08:24:49Z               | yes — never marked Ready  |

That is an **operator setting** of the reviewer service, not an invariant: the
same reviewer can be configured to skip drafts, and a CI-hosted reviewer job
commonly does. A repository declares which it has with `drive.reviews_drafts`
([README.md § Consumer configuration](../README.md#consumer-configuration)).

What does not vary is the other half. Many external review bots refuse a draft
outright (CodeRabbit posts "Review skipped / Draft detected", measured on the
same PRs), and a CI-hosted reviewer job typically carries
`!github.event.pull_request.draft`. So the reviewer populations disagree, and
that asymmetry is worth spending on purpose:

- the drive works the draft normally, clearing what the draft-reviewing
  reviewer found;
- **after the first completed round** (by default; `pull_requests.mark_ready`
  can name a later round, convergence, or never) it marks the PR Ready (`mark-ready.ts`),
  which fires `ready_for_review` and summons the reviewers that skip drafts;
- so the pass of each reviewer that skips drafts — one per push, often
  billed — lands on a head whose obvious
  findings are already gone, instead of on the branch's first draft.

Marking at the _start_ would spend that pass on the untouched branch; marking at
_convergence_ would give a head the drive had already settled another round of
findings. The end of round 1 is the default because it is neither. A PR that is
already `CONVERGED` at the very first gate has no round to end: there,
`drive.ts` marks it Ready and re-gates (SKILL.md § Terminal states), since those
reviewers would otherwise never see it.

Whenever the mark was made, the drive then waits for the reviewers
`review.draft_skipping_reviewers` names, works the findings they post like any
other round's, and reports convergence only after they have reported on the
head. The wait comes before the CI hold is released and before a red final CI
is repaired, so one repair answers the final reviewed head. It ends without
convergence in three ways: exit `4` with `READY_REVIEWERS_PENDING` when the
bound (`DRIVE_PR_READY_REVIEW_WAIT`) is spent; exit `4` with
`READY_REVIEWER_DECLINED`, at once, when a named reviewer answers the Ready PR
with a run titled `Review paused…` or `Review skipped…`; and exit `1`, a read
failure, when the bound is spent while the forge cannot be read.

`isDraft` is still read in the opening snapshot, still validated as a boolean,
and still `INDETERMINATE` when it is neither — it stopped being a gate and
stayed decision evidence, because `mark-ready.ts` reads it to decide whether
the transition is owed and `false` means "already Ready, nothing to do". A
partial response accepted there would silently skip the transition on the one
PR that needs it.

The transition is once per PR and durable, and the facts that make it so are
recorded separately because they are different claims about the world:

- `readyMarkedRound` in the drive state is written **only after `gh pr ready` is
  confirmed**, so a non-zero value means the event genuinely fired. That is the
  record `mark-ready.ts` reads first, before it looks at the PR at all, and it
  is what refuses to undo a human's later conversion back to draft.
- The in-flight claim is a **filesystem lease** (`drive-pr-<PR>.ready-claim`,
  the same primitive and staleness window as the held-batch claims), which is
  what stops drivers in different worktrees from both firing the event.

Collapsing the two into one field — set before the call, cleared by the failure
branch — would be permanent in the one case that runs no failure branch at all.
A driver killed between claiming and firing would leave the field non-zero
forever, every later invocation would answer `already-marked` without asking
GitHub, and the PR would stay a draft nothing would ever mark. A lease needs no rollback: it expires,
and the next round takes the transition over.

Consequences worth expecting rather than diagnosing. `claimed-by-other` is
**not** proof the transition completed — another driver holds the lease and may
still be in flight, or may die holding it; the drive reports it and relies on the
lease expiring rather than waiting on that driver. And a **non-zero
`gh pr ready`** is not proof the transition did not apply: a request that landed
and lost its response exits non-zero with the PR already Ready, so `mark-ready.ts`
re-reads before deciding, and records rather than retries when the PR is Ready.
Firing the event twice is what re-triggers the review (often a billed one)
this ordering exists to spend deliberately.

One wait a draft can enter that a Ready PR cannot: if the posting reviewer does
not review drafts, it will not publish and the drive polls `AWAITING_REVIEWER`
to `--timeout`. The gate cannot read the reviewer's own settings, so it
**explains the wait in the reason** rather than gating on it, using
`drive.reviews_drafts`: `false` says to mark the PR Ready, `true` says to check
that the reviewer's draft setting is still on, and unset says some reviewers
skip drafts. Refusing to drive drafts on the chance the reviewer skips them
would reinstate exactly the stall that driving drafts removed.

The per-PR reviewer ceiling below gets no such treatment: it lives in a
service the drive cannot read, and it has no setting to name.

### The reviewer stops after roughly thirteen or fourteen rounds

A reviewer service can cap how many rounds it reviews on one PR. In one
measured deployment, counting heads carrying the posting reviewer's check-run:

| PR  | Heads | Reviewed | Unreviewed | Sticky's last `ai-review-round` |
| --- | ----- | -------- | ---------- | ------------------------------- |
| A   | 19    | 14       | 5          | 14                              |
| B   | 23    | 13       | 10         | —                               |

The unreviewed heads are the **last** ones in both cases. The reviewer does
re-review pushed heads normally — other PRs, one of them six commits long,
carry a check-run on their final head — so this is a per-PR ceiling, not a poller that
never returns. The cap was not in the repository's own reviewer configuration;
it lived in the reviewer service, which the repository cannot read.

This is why **PR A never converged.** It ran seventeen rounds; the reviewer
stopped after fourteen, and the last three rounds' findings came from a second
review bot the driver deliberately
does not gate on. Every round past the ceiling is unconvergeable by
construction.

**`--max-rounds` does not bound this, and reading it as a safety margin is a
mistake.** The ceiling is cumulative over the PR's whole life; `--max-rounds`
(default 10) counts from the _driver's_ durable state, which starts at zero
whenever a drive starts. A PR that already absorbed reviewer rounds — from an
earlier drive, from `resolve-review-comments` passes, or from plain human
pushes — crosses the ceiling well before a tenth new round. The two counters
answer different questions and only coincide on a PR whose first push was also
its first drive.

So the check is not "how many rounds has this drive run" but "what round is the
reviewer on", which it stamps as `ai-review-round: N` into its own sticky. Read that marker
in the returned bodies:

```bash
bun "<skill-dir>/../../shared/command.ts" -- gh api --paginate "repos/{owner}/{repo}/issues/<PR>/comments?per_page=100" --jq '.[] | select(.user.login == "<reviewer-app>[bot]") | .body'
```

Past the ceiling the driver cannot distinguish "the reviewer has not got here
yet" from "the reviewer is finished with this PR forever", because both are the
absence of a check-run — the same shape as a `CONFLICTING` PR (§ 14). Naming
the ceiling as its own state is not built yet.

### A reply posted before the gate got stuck outlives the stuck gate

Step 1's gate (`drive-status.ts`) answers "is there _new_ reviewer work" — it has
nothing to say about a reply that was already posted and is only waiting on its
own resolve. Every path to that resolve — SKILL.md § 3's reconciliation for a
crash-recovered thread, § 6 for an ordinary held one — ran **inside a pass**,
and `drive.ts` never hands a round to a pass unless the gate itself returns
`ROUND_READY` first. So for as long as the gate was stuck on either mode above —
a `CONFLICTING` PR with zero `pull_request` CI, or a PR past the reviewer's
~13–14-round ceiling — an already-answered thread stayed unresolved on GitHub
for exactly that long, which can be indefinite: nothing about the stuck gate
is guaranteed to resolve itself.

Measured: three threads on one PR were replied to `**accepted**` within a
quarter of an hour. All three eventually resolved, but not on the same
timeline: two were reconciled within hours by a later round once the gate
cleared, while the third stayed open for a further stretch after the gate had
already cleared for it too (the reviewer had moved on by dozens of rounds) —
simply because no pass had re-enumerated it yet. The design
recovers every one of these eventually, on its own; the gap this closes is the
"eventually" for however long a PR's gate happens to stay stuck, which nothing
bounds.

**Guard**: `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr reconcile-replied-threads [PR...] [--all-open] [--dry-run]`
mirrors `triage-thread.ts`'s own inline reconciliation predicate (SKILL.md § 3) — a trusted
(a verified repository writer or the signed-in credential) author's last _qualifying_ comment on an
unresolved, non-truncated thread opening with a bold outcome token (not
necessarily the literal last comment — a later trusted comment that doesn't
open with the grammar doesn't supersede an earlier qualifying one) — but runs
it standing alone, against GitHub's live state, with no dependency on
`drive-status.ts`
returning anything at all. `rejected` / `wont-fix` / `deferred` are merit
claims and get resolved immediately (releasing any stale prior fix-dependent
hold for the same thread — a trusted author can supersede their own earlier
`accepted`/`moot` reply with a merit outcome, and a hold left standing after
that would have step 6 later try to resolve an already-resolved thread);
`accepted` / `moot` are fix-dependent and get re-held via `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state hold
--unconfirmed --comment-url <url>` (insert-if-absent by key, outcome, **and**
the qualifying comment's own permalink — required and recorded on the
ordinary, live-pass-confirmed `hold` path too, so a later comment that
supersedes the one a hold represents, confirmed or not, whether or not it
changes the outcome word, cannot inherit that hold's round; a fresh
unconfirmed entry replaces it at a sentinel round `claim-held` can never
match) rather than resolved, because this script
has no more ability than a fresh pass would to verify the promised fix
actually landed — that verification stays `resolve-held-thread.ts`'s job, for
whenever a real round next runs and its own step 3 confirms the fix and
re-holds it for real. A thread GitHub's code scanning account opened is
judged on its alert instead: a declined reply resolves only once the alert is
confirmed dismissed, a `moot` (never held there) only once it is fixed,
closed or dismissed, and either stays open while the alert is unconfirmed,
unreadable or unidentified, still releasing any hold the reply superseded.

Because it needs nothing from `drive-status.ts`, `drive-status.ts` runs it —
first, before it evaluates anything, on every _counting_ invocation, i.e. every
pass entry. The gate reaching one of its **stuck** verdicts
therefore means the sweep has run and _succeeded_ — not that it was skipped, and
not merely that it was tried — because those verdicts are withheld until it
does (the guard below). Its own failure is always reported.

That guarantee is scoped to the stuck verdicts and does not generalise to the
re-arming ones. `ROUND_READY` and `NOT_SETTLED` are returned over a sweep that
failed, and over one that never ran at all: the `--timeout` budget can be spent
before it starts, in which case it is skipped and deferred to the next pass
entry. Both re-arm, so the deferral is bounded by
the next invocation rather than by nothing — which is exactly why they are
excluded from the guard.

What sits ahead of the sweep can consume the budget that way. A
liveness read, because resolving threads on a PR that merged since the last
round is a mutation the round is not entitled to make; only `OPEN` sweeps, only
`CLOSED`/`MERGED` count as finished, and every other answer is unreadable. And
the loop-top budget check itself, which refuses to start any spawn once
`--timeout` is gone.

Neither that read failing nor the sweep itself failing can leave a stuck
verdict standing over an unreconciled PR, because the guard is on the verdict
rather than on either step: **every member of `UNRECONCILED_STOPPERS` is
withheld until a sweep has run and succeeded on this invocation**, degrading to
[`INDETERMINATE`](../../../protocol/drive-exits.md) instead. Named, not copied: `drive-status.ts` declares that
set once, and a prose copy of its membership goes stale the moment a code
joins or leaves it.
Nothing else licenses one, which is deliberate — a guard built as "successful
sweep, or any of these signals" has a hole per signal. [`PR_NOT_OPEN`](../../../protocol/drive-exits.md) has nothing to reconcile; [`NOT_SETTLED`](../../../protocol/drive-exits.md)
does not assert the drive is over, so every caller answers it by coming back
and that next invocation's pass entry sweeps. (In polling mode a failing sweep
is additionally re-attempted on every poll, so [`NOT_SETTLED`](../../../protocol/drive-exits.md) returned after the window
has been retried throughout — but that is a property of polling, not of the
exclusion: under `--once` there is a single iteration and no in-invocation
retry at all.) `--no-reconcile` and `--no-count` both suppress the sweep, so
neither certifies an `UNRECONCILED_STOPPERS` verdict.

[`CONVERGED`](../../../protocol/drive-exits.md) is the one state where "requires zero unresolved threads, so no
failed sweep can be hiding one behind it" is true of GitHub's own thread state
but not of this script's `held`-state bookkeeping, which a resolved-thread's
cleanup can leave stale (a superseding merit reply resolves the thread and
then fails to release a stale prior hold for it) — and because the resolved
thread has already left every future unresolved-thread listing, no later
sweep ever revisits that cleanup.
That gap is real, but folding [`CONVERGED`](../../../protocol/drive-exits.md) into `UNRECONCILED_STOPPERS` blanket — the
way [`HITL_PARKED`](../../../protocol/drive-exits.md) is in it — is NOT the fix: `--no-count`/`--no-reconcile` suppress the
sweep unconditionally, so blanket membership would make `CONVERGED` unreachable
through exactly the path built to reach it without a sweep — see the
`announce-merge-ready.ts` paragraph just below. Nor is "the sweep was not
suppressed" the fix on its own: the loop-top spent-budget skip and the
"liveness read just spent the budget" skip both leave neither flag set
either, so that reads as "ran and failed" on a sweep that never got a turn.
`drive-status.ts` instead gates `CONVERGED` with its own narrower condition,
checked separately from set membership: withheld only when the sweep
subprocess genuinely spawned this invocation and exited nonzero
(`sweepRanAndFailed`) — never on a suppressed invocation, never on a skipped
one either.

State precisely what that closes: for a single `--once` invocation it is the
whole fix. `drive.ts` never passes `--once` — it polls `drive-status.ts`
internally via `--timeout`/`--interval` — so on that path the withheld verdict
just re-arms the sweep for the next poll; by then the offending thread has
already left the unresolved listing, the retry sweep exits 0 with nothing left
to do, and `CONVERGED` is certified one interval later with the stale `held`
entry still unrevisited. The guard delays certification; it does not make the
cleanup durable across invocations; that is a separate, open gap.
`--no-count` re-reads (SKILL.md
§§ 3 and 6, `announce-merge-ready.ts`) do not re-sweep, and `--no-reconcile`
opts out. Run the script directly for what a gate on one PR cannot do: sweeping
a PR nobody is driving (`--all-open`, on a schedule or by hand), and previewing
one with `--dry-run`. A **scheduled** sweep carries `--bots-only` like the gate
does: the human-thread exception the flag protects is about running unattended, not
about which entry point ran, so a schedule gets the narrow scope and only a
human-attended one-shot gets the wide one.

### 13. Unbounded network calls

`--timeout` bounds the poll loop, never any one call. A stalled connection
therefore parks the driver past every advertised deadline.

**Every outbound `gh` call in this skill carries its own deadline** — the
status path (`drive-status.ts`, plus the helpers it invokes that reach the
network without going through it: `list-unresolved-threads.ts` and
`summary-findings.ts`'s own spawns) and the action scripts alike
(`announce-merge-ready.ts`'s comment reads, post and withdrawal;
`answer-summary-finding.ts`'s head read and post; `guarded-push.ts`'s liveness
and head reads; `drive.ts` and `drive-state.ts`'s PR resolution). The action
scripts matter as much as the status path a round's judgement depends on:
`announce-merge-ready.ts`'s last-moment read carries mergeability, a
load-bearing safety check that must not be an unbounded call.

That universal claim is **mechanized, not asserted** —
`drive-pr-proc.test.ts` sweeps every `harness:skills/drive-pr/**/*.ts` under
drive-pr and resolve-review-comments, and the shared modules those scripts
call (`shared/drive/` and `shared/review-threads/`), for a spawn of `gh`
outside the sanctioned chokepoints, and asserts that no shell script (`.sh`)
exists under either root. It is a test because, merely stated, a claim like this drifts:
one migration can leave a single read on raw `gh` while the documentation
still claims otherwise, and a raw call degrades to an unbounded one wherever
the platform has no `timeout` utility (stock macOS).

Three properties make it a guard rather than a gesture:

- **Only the chokepoints are exempt** — `shared/drive/proc.ts` for drive-pr, where
  `ghCall()` carries the deadline; `shared/review-threads/gh.ts` (the
  straight-line scripts' spawn-print-exit helper) and `shared/drive/proc.ts`
  (the polling scripts' deadline runner) for resolve-review-comments. Both
  helpers now live in shared code, one source packaged at build time into
  each installation. Nothing else, `summary-findings.ts` included: it
  goes through the chokepoint rather than a kill timer of its own over
  `Bun.spawn`, which would also make the documented `node` entry point
  unusable. A companion probe asserts the pattern matches each chokepoint's
  own spawn, so the sweep cannot go vacuously green.
- **Every spelling of the spawn is matched**, not just the one this repository
  happens to use. Enumerating API names leaks — an import alias
  (`import { spawn as launch }`) walks through it — so the matcher does not
  care what the callee is called: an argv array head, or _any_ identifier
  applied to `'gh'` in argv-head position. It scans whole constructs rather
  than single lines, because the formatter's own output for a long argv
  (`run([⏎ 'gh', …])`) spans several. Indirection through a variable is the
  one form a pattern on literals cannot follow, so it is closed at its source
  instead — binding the bare string `'gh'` to a name is itself a violation.
  Deliberate obfuscation (`String('gh')`, `'g' + 'h'`) is out of scope by
  design: this is a gate against accidental regression, not an adversary.
- **The enumeration is recursive and cross-checked** against an independent
  `find`, because a count alone cannot notice a lost nested file.

Each of those is pinned by its own mutation probe, so a typo in the pattern or
the walker cannot make the sweep vacuously green.

The deadline lives in **one** place, `shared/drive/proc.ts`: the timer runs in
the same process that spawned the child, so there is no external binary
(coreutils `timeout`) to depend on and no watchdog to outlive the script. A
shell background-and-`kill` watchdog would fire `kill` at a reused PID — it
has been measured terminating an unrelated later invocation — and a
same-process timer removes that class outright.

### 14. A merge conflict, reported as a slow reviewer

Measured: the base branch advanced mid-drive and
produced one conflict in a CI workflow file:

- The pull request read → `mergeable=CONFLICTING`, `mergeStateStatus=DIRTY`.
- **Zero** `pull_request`-triggered CI ran on the head. The only check-run on the
  commit was a dormant `github-actions / AI review` workflow, `completed/skipped`.
- So the posting reviewer never posted a check-run, and mode 4's guard — correctly —
  reported [`AWAITING_REVIEWER`](../../../protocol/drive-exits.md) and re-polled every 30s to `--timeout`.
- Work state was genuinely clean: 0 unresolved threads, 0 unaddressed summary
  findings. The drive had nothing to do and no way to finish.

[`NOT_SETTLED`](../../../protocol/drive-exits.md) means "not judgeable **yet** — becomes something else with time", which
is exactly what a conflict does not do. `drive.ts` propagated it verbatim, so the
operator was told a reviewer was slow about a PR that needed a `git merge`.

**Guard**: `drive-status.ts` reads `mergeable`, `mergeStateStatus`,
`baseRefName` and `baseRefOid` from the same pull-request snapshot (one REST
pull document, `readPrSnapshot`) as `state` and `headRefOid`. A conflict makes it **skip every reviewer gate** — each of
those returns `AWAITING_REVIEWER`, which is the wait being eliminated — but it
still enumerates the work, and reports [`PR_CONFLICTING`](../../../protocol/drive-exits.md) only when
that enumeration is empty. `drive.ts` stops on it with a message naming the fix
rather than flattening it into a generic failure.

**A conflict alone does not stop the loop.** Short-circuiting on the premise
that a conflicting head has no findings, "because GitHub runs no
`pull_request` CI on it", is wrong whenever the posting reviewer is not a
`pull_request` workflow. Such a reviewer can be a **poller**
whose eligibility predicate is _expected base branch, same-repository head,
head SHA not yet reviewed_ — plus drafts, which it reviews (§ A draft PR is
reviewed, and then marked Ready) — and mergeability appears nowhere in it. A
poller is not stopped by a conflict, so real findings can sit on a conflicting
head; short-circuiting would discard them unread. Live work therefore returns
`ROUND_READY`, with the conflict named in the `reason` so the pass knows CI
will not run on what it pushes and can merge the base as part of the round.

**Skipping the reviewer gates is not skipping the reviewer evidence.** Skipping
the reviewed-SHA marker read too would leave a conflicting `ROUND_READY` saying
nothing about whether its findings were current or left over from an earlier
review — a state contradicting its own documented meaning, and a pass launched
on possibly stale findings. The marker is therefore **read and reported** on
this path: published as
`reviewer.reviewedSha` and spelled out in the `reason` as one of _reviewed this
exact head_ / _last reviewed an earlier commit, so these findings predate it_ /
_never stamped this PR at all_.

It is **not** gated on. Gating reinstates precisely the stall this mode exists
to remove — the reviewer may never review a conflicting head, so waiting for a
current-head marker is the 30-minute `AWAITING_REVIEWER` poll under a different
name — and the premise behind gating does not hold anyway: an unresolved thread
is open work regardless of which head it was posted on, and a fix for a real
finding is still a fix. What staleness changes is what the pass should _expect_
after it pushes, which is a thing to be told, not blocked on. Report, do not
gate. For the same reason the check-run fallback (`reviewedShaSource:
check-run`, "queried by SHA so it always matches") is **never** applied here:
on a path where no reviewer gate ran it would assert a review this script has
no evidence of. An absent marker is reported absent.

When the enumeration _is_ empty, `PR_CONFLICTING` is checked **before**
`HITL_PARKED`: an operator handed both a merge and a question should be told the
mechanical one first, and the parked counts are named in the `reason` so the
precedence hides nothing.

The following properties of that guard are deliberate:

- **One snapshot, not one more call.** `mergeable` describes a _specific_ head,
  so reading it separately from `headRefOid` would let the two name different
  commits — and since the verdict is terminal, that window is a false-terminal
  window. The mergeability fields ride the same read as `state` and
  `headRefOid`.
- **After head sync, before the reviewer gates.** Before them because they are
  what a conflict starves; leaving them armed reproduces the 30-minute wait this
  exists to prevent. After head sync because judging mergeability against a head
  the local tree has not caught up to is mode 3 in different clothing: a driver
  that pushes the base merge and re-polls inside GitHub's ~40s replication window
  would read the _pre_-push `CONFLICTING` and report a terminal state for a
  conflict it had just fixed. Deferring costs at most one `HEAD_LAG` poll —
  a conflict does not resolve on its own — and removes that false terminal.
- **`UNKNOWN` is not treated as "not conflicting".** It is what GitHub publishes
  while it recomputes after a push to the PR or its base, and it settles to
  `MERGEABLE` or `CONFLICTING` within seconds. It is reported as
  [`MERGEABILITY_UNKNOWN`](../../../protocol/drive-exits.md) (in the the same "becomes something else with
  time" bucket as `HEAD_LAG`), never let fall through to the reviewer/work
  checks: nothing downstream is safe to judge against a mergeability verdict
  GitHub itself had not finished computing, and treating `UNKNOWN` as settled
  is `CONVERGED`'s exposure to exactly the false-terminal risk `PR_CONFLICTING`
  exists to close on the other side: letting `UNKNOWN` proceed unchecked can
  converge over a conflict GitHub had not finished detecting.

**The snapshot is one conditional REST read of the pull document, in one
dialect.** The pull document carries every field the snapshot needs (state,
draft, head and base commit and branch, `mergeable` and the merge state), and
`stillOnHead`'s recheck reads that same document, so no guard compares a REST
value with a GraphQL one. An unchanged pull request answers `304` and the kept
reading is reused; the `304` is GitHub's word, at that instant, that nothing in
it changed. A failed conditional read, or a kept reading that is not a whole
pull document, is followed by one full read (a rate limit, an auth failure or
a missing pull request is not: a second request cannot clear it, so it is
reported at once), both requests share the invocation's `--timeout` in a later evaluation (the first keeps each call's own deadline, and an exhausted budget sends nothing), and a read that still fails is
`INDETERMINATE` (a timeout, a 5xx or an auth blip clear, so the existing
`MAX_QUERY_ERRORS` retry handles them; a spent forge rate limit never reaches
that retry, because `stopOnForgeLimit` reports
[`FORGE_RATE_LIMITED`](../../../protocol/drive-exits.md) at once). It is never taken for an
unchanged pull request, so the evaluation that runs blind cannot be the one
reporting `CONVERGED`. The REST spelling is mapped to the values compared:
`mergeable` `true`, `false` and `null` read `MERGEABLE`, `CONFLICTING` and
`UNKNOWN` (`null` is GitHub still computing it), and the merge state is
upper-cased.

**A nominally successful read is validated, not trusted — over the fields a
state is decided from.** A partial or malformed response — `mergeable`
absent or not a mergeability; an empty `baseRefOid` —
would otherwise collapse to `""` and fall through as though the PR were
mergeable, or silently disarm the base-race guard. Both are `INDETERMINATE`.

`baseRefName` and `mergeStateStatus` are deliberately **not** in that set. They
are reported, never branched on: an absent one costs a branch name in the
`git merge` hint and a parenthetical in the `reason`, and both degrade to a
named "unavailable" at the point of use rather than blocking the report.
Hard-failing on them would stop `PR_CONFLICTING` from ever being emitted over
evidence that path never consumes — the same regression the check-runs read
would have.

**Not** auto-resolved. Merging the base is ordinary in-scope work for an agent a
human points at the PR, but `drive.ts` does not hand a `PR_CONFLICTING` result
to a pass — that state is emitted only when no workable findings remain, so
there is nothing for a triage pass to do with it. A conflict that still _has_
findings never reaches this state; it comes back as `ROUND_READY`, and merging
the base is part of that round.

### 15. Mergeability is a function of (head, base), not head alone

Rechecking only
`headRefOid` before every terminal return — the guard from § 12 — is not
enough, because GitHub's `mergeable` describes a _pair_: the
PR's head **and** the base branch's tip at the moment it was last computed. The
base can advance while the PR's own head stays put entirely, and nothing in the
head-only recheck would notice: an old `CONFLICTING` verdict (and the reviewer
witnesses gathered alongside it) could survive into a terminal `PR_CONFLICTING`
after the base had since resolved the conflict — or, the more dangerous
direction, an old `MERGEABLE` verdict could survive into `CONVERGED` after the
base had since gone `CONFLICTING`.

This is not a theoretical race. Measured:
`gh pr view` can report a live PR's `baseRefOid` as a SHA that
already **lags** the real branch tip (`git ls-remote` reading `origin`'s
`refs/heads/<base>` disagrees with it) — GitHub's mergeability computation is
keyed to a base snapshot it recomputes lazily, not to whatever the base
branch's HEAD is at query time. The base moving mid-evaluation is therefore the
_standing_ state, not an edge case, in exactly the sense mode 2's rate-limited
external reviewer is.

**What the guard proves is narrower than it first reads**, and deliberately so:
that the _(base, mergeability)_ pair stayed **internally consistent** across the
evaluation — not that the base branch's live tip is unchanged. The stronger form
(compare against `git ls-remote`, fail closed until verified) was measured and
rejected: on one PR, while healthy and `MERGEABLE`, `baseRefOid` lagged the
live base tip — and the base moved _again_
between two measurements minutes apart. Failing closed
on that difference would refuse to settle on essentially every evaluation
against an active base branch, so the drive would never converge at all. The lag
_is_ the normal state.

That trade is sound because the pair is what the verdict depends on: while
GitHub has not refreshed `baseRefOid`, it has not recomputed `mergeable` either,
so the two still agree with each other. The window this closes is the one where
it refreshes **between** the snapshot and the terminal return, leaving them
describing different bases.

**The residual is real and is stated here rather than papered over**: a live
base that has already advanced into a conflict, while both API reads still
return the old base SHA and `MERGEABLE`, produces a `CONVERGED` that no later
round re-evaluates. It is accepted at _this_ layer, because
`CONVERGED` is a claim about the **review** — the reviewer had nothing left to
say about this head, which stays true — and the only stronger test available is
the live-tip comparison ruled out above: it would fire on essentially every
evaluation, so the loop would never converge at all.

It is closed at the layer where it can actually mislead. `CONVERGED` stops a
drive; **`announce-merge-ready.ts` tells a human "safe to merge"**, and that
claim does depend on mergeability. So that script re-reads `mergeable` on the
same last-moment call it already makes for the head, and refuses to post
anything other than `MERGEABLE` — the narrowest the window gets, at the one
place a stale verdict reaches a person. GitHub itself blocks the merge behind
that, so the failure mode is a re-run, not a bad merge.

**Guard**: `still_on_head` re-reads `headRefOid` **and** `baseRefOid`
together and reports [`HEAD_MOVED`](../../../protocol/drive-exits.md) if _either_ changed since the
opening snapshot — one function, called before every terminal return
(`CONVERGED`, `HITL_PARKED`, `REVIEWER_FAILED`, `REVIEW_SKIPPED`,
`PR_CONFLICTING` alike), per §
12's reasoning for why this lives in one place rather than at each call site.

The guard is **unconditional**: `baseRefOid` is a required field (mode 14), so
there is no "base tracking is off" mode to reason about, and head and base are
re-read in one call for the same reason the opening snapshot reads them together
— two calls are two instants, and the pair is what the verdict depends on.

An **empty** `baseRefOid` in the recheck is `INDETERMINATE`, not "unchanged" —
the same treatment the head half next to it gets. Skipping the comparison and
returning success would let a terminal claim stand on a base half that was
never re-verified. An unreadable recheck is evidence of nothing.

### 16. Draftness can flip while the witnesses are being gathered

A PR's state can change between the opening snapshot and the moment a verdict
is returned. Draftness is deliberately **not** rechecked: a draft recheck would
rest on "no reviewer looks at a draft", which is false (§ A draft PR is
reviewed, and then marked Ready). `still_on_head` does not read `isDraft`, and
the standalone recheck is `closedSinceOpen`, which does not depend on that
premise.

**A `ROUND_READY` must not be dispatched onto a PR that closed during
enumeration.** `still_on_head` runs only before a **terminal** return, and
`ROUND_READY` is not one — § 12 documents that as deliberate, since a stale
`ROUND_READY` ordinarily just re-enumerates against the newer head on the next
pass, which the loop does anyway. A closed PR breaks that trade: a
`ROUND_READY` does not merely get re-read, it **dispatches an entire
triage-fix-push round** to a pass, all of it spent on a PR nothing will merge.

**Guard**: a standalone `closedSinceOpen` check — a bare `state` read,
deliberately **not** the full `still_on_head` — runs immediately before
`ROUND_READY` is set, reporting `PR_NOT_OPEN` if the PR is no longer `OPEN`.
Deliberately not the full guard: folding this into `still_on_head` would also
gate `ROUND_READY` on head/base movement, silently reversing § 12's design for
every ordinary staleness case rather than closing only the closed-PR hole. An
unreadable recheck is `INDETERMINATE`, the same fail-closed rule the rest of
this section follows.

**`PR_NOT_OPEN` wins.** GitHub keeps `isDraft` `true` on a closed draft, so a
recheck that read draftness could not tell "became a draft" from "was a draft
and then got closed". With nothing on that path reading draftness, the
precedence holds by construction.

The _opening_ snapshot needs no recheck of its own: `state` and `isDraft` there
are both read from the _same_ snapshot, in one network call, checked with no
`await` between them, so there is no elapsed time between "the snapshot
arrived" and the synchronous return for anything to change in. This is the
same class of proposal § 15 rejects for mergeability — closing a window that
does not exist there costs a second read racing the same server-side commit,
not a real guard, and generalizing it would mean re-verifying every
synchronous branch derived from one read, which is exactly the "refuses to
ever settle" trade § 15 measured and declined.

## The context-economy dial (`--handoff-at`)

`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive --handoff-at <pct|never>` sets when the driving session should hand off
rather than degrade, and exports it to the pass as `$DRIVE_PR_HANDOFF_AT`.
`50` is the default; `75` and `never` trade late-session quality for fewer
session boundaries. `careful` / `eager` / `continuous` are aliases for `50` /
`75` / `never`, resolved to the canonical two shapes before export, so the pass
reads a number or the literal `never` and never a vocabulary.

**It is the one setting in this skill that is not enforced, and that is stated
rather than glossed.** Nothing here can observe a session's context usage, so the
dial is an agent-side instruction in the same shape as `$DRIVE_PR_REFLECT_DUE` —
`drive.ts` exports it, SKILL.md makes acting on it part of the round, and a shell
script cannot check that it happened. It belongs in the same register as
[§ Session-budget honesty](session.md#session-budget-honesty)'s refusal to pace against the unobservable
5-hour usage window. A programmatic context measure in the harness is the upgrade
path; this becomes a real guard when one exists, and not before.

Under `drive.ts` each round is a fresh agent process, so context resets per round
by construction. The dial therefore bites only where that is not true: one round
large enough to strain a single context, the interactive `/loop /jig:drive-pr --interactive` path
where one session spans rounds, and `never`, whose point is surviving compaction
_within_ a round.

`never` is **gated** on the held batch above: `drive.ts` probes `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state
held-keys` and refuses (exit `2`) if it is unavailable — an older or vendored
`drive-state.ts`, or state this driver cannot read. Running continuously is
precisely the case where a mid-round compaction is expected, so the setting whose
whole premise is surviving one must not start without the state that makes it
survivable.

## The turn budget (`Reached maximum number of turns`), which _is_ measured

A different quantity from the dial above, and do not conflate them: the harness
caps **agentic turns — API round-trips — per user message**, and when a session
reaches that cap it dies immediately with `Claude Code error: Reached maximum
number of turns (1000)`. It is not a degradation the way a full context is; it
is an abort, mid-action, with no handoff written and no summary produced, so
a long interactive round that reaches it leaves its successor nothing.

Unlike context usage, this one is observable: the session transcript records
every round-trip, and distinct `requestId`s since the last real user message
count them. The plugin ships the counter as an agent-runtime hook,
`<plugin-dir>/hooks/turn-budget-guard.ts`. Under Claude Code
`hooks/hooks.json` registers it, started by `runtime/drive-pass-start.ts`;
under Codex an entry the harness's `jig install` writes into the Codex home
starts it through a copy of `hooks/codex-shim.ts`. It is made to run
before every tool call: it counts those ids off the transcript since its
last call and injects a wrap-up instruction once the count is within a margin
of the cap, 50 turns under a cap of 1000, with one later reminder when half
the margin remains. `JIG_TURN_BUDGET`, `JIG_TURN_BUDGET_MARGIN` and
`JIG_TURN_BUDGET_REFIRE` change those, and a budget of `0` turns the guard
off; its tests are in `hooks/__tests__/`. Under Codex, the guard counts
distinct response ids from token usage records since the task-start event
and reports the count for information
([plugin README § Codex notes](../../../README.md#codex-notes)). The hook
leaves Codex running. Keep the pass deadline enabled for a Codex pass.

**When Claude Code receives a wrap-up warning mid-drive, the round is over.** Finish only the
step in flight — a push already underway, a reply already promised — then
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state handoff [PR]`, report, and end the turn. Starting another
triage-fix-validate cycle inside the margin buys one more finding and risks
losing the handoff for the whole round.

The count is an approximation, and a counter should be biased early:
compaction and session resume replay earlier messages into the same
transcript, which deduplicating by `requestId` absorbs, but a resume that also
resets the harness's own counter is not observable from the transcript, so
the guard can run ahead of the real number when counting succeeds. That is not
a guarantee against ever running behind — a counter that cannot check (an
unreadable transcript, state it cannot write, a transcript in a format it does
not read) does not count for that call; the guard then lets the tool call
through and reports a hook error, so a session it is not guarding says so
rather than staying silent. Treat the margin as the signal, not the number.

`drive.ts`'s per-round `claude -p` processes each start a fresh session, so the
budget resets per round there and the guard bites hardest exactly where
`--handoff-at` does: one very large round, and the interactive `/loop /jig:drive-pr --interactive`
path.
