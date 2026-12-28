# drive-pr: round steps 0 to 2 in full

## Contents

- [0. Check the dispatched task](#0-check-the-dispatched-task)
- [1. Gate](#1-gate)
- [2. Enumerate — threads **and** summary-only findings](#2-enumerate--threads-and-summary-only-findings)

The full text of a round's first steps: checking the dispatched task, the gate, and enumerating threads and summary-only findings. [`SKILL.md`](../SKILL.md) § One round keeps each step's command and decisions. Commands write this skill's directory, the one holding `SKILL.md`, as `<skill-dir>`: replace it with that absolute path before running one.

### 0. Check the dispatched task

**exact** — Match the dispatched task to the fresh gate result before acting on it.

**Before the gate.** Read `$DRIVE_PR_ROUND_TASK`. Unset — the overwhelmingly
common case, and the only one an interactive invocation ever sees — means an
ordinary review round: ignore this section entirely and start at § 1.

When set, the variable names the work the driver dispatched. Its companion
`$DRIVE_PR_ROUND_TASK_DETAIL` carries the specifics. Documented headless
passes for these tasks are routed directly to compact task prompts (or to
`/jig:fix-ci` / `/jig:resolve-conflicts` plus a pass footer) rather than
loading `drive-pr/SKILL.md` up front, and consult this section only for edge
cases or the `ci-diagnose` receipt contract.

| `$DRIVE_PR_ROUND_TASK` | `…_DETAIL` | What this round is |
|---|---|---|
| `ci-repair` | the failing check names, as CI reported them, then `; timed out: ` and each job the runner stopped at its time limit, with its limit and run time; `$DRIVE_PR_ROUND_FAILED_RUNS` holds the ids of the workflow runs behind them, separated by spaces; `$DRIVE_PR_ROUND_FAILED_STATUSES` the failing commit statuses, a JSON list of `{context, target_url}`; `$DRIVE_PR_ROUND_REPAIR_SKILL` the repository's CI-repair skill (`ci.repair_skill`) | The reviewer has converged and the exact-head full-CI verdict is red. Repair CI. |
| `ci-diagnose` | the failing check names, as `ci-repair` gives them; `$DRIVE_PR_ROUND_FAILED_RUNS`, `$DRIVE_PR_ROUND_FAILED_STATUSES` and `$DRIVE_PR_ROUND_REPAIR_SKILL` as there; `$DRIVE_PR_CI_DIAGNOSIS_HEAD` the failing head this session is bound to; `$DRIVE_PR_CI_DIAGNOSIS_REPORT` the path of the receipt it writes | The repair budget for this head and these checks is spent and CI is still red. Find why the earlier repairs failed, track the cause, and repair once more. |
| `conflict-resolve` | the PR's base ref name | The PR conflicts with its base and has **no** workable finding. Merge the base in and resolve. |
| `backlog-verify` | the exact PR head commit | Verify [carried-forward](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#re-detection) summary findings from the [sticky backlog](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#sticky-backlog) before the driver spends a review round. |

For `backlog-verify`, run § 1's gate once with `--no-count --backlog-verify`
in place of `--bump-attempt`. Proceed only on `ROUND_READY` when
`work.backlogVerification.head` equals the dispatched head. Use § 2's
verification procedure for the fingerprints in
`$DRIVE_PR_BACKLOG_VERIFY_KEYS` (separated by spaces), the set the driver
dispatched; `answer-summary-finding.ts` refuses any other. A head gets one such
pass in a clone, across re-arms. A provider wall leaves the pass available on
re-arm. A pass that reaches its deadline stops the drive with
[`PASS_DEADLINE`](../../../protocol/drive-exits.md).
Limit the pass to reading committed content and posting supported answers.
End the pass after verification. The driver reads status again to decide
whether there is work left.

**Expect § 1's gate to answer [`CONVERGED`](../../../protocol/drive-exits.md) on a `ci-repair` round, and
[`PR_CONFLICTING`](../../../protocol/drive-exits.md) on a `conflict-resolve` one.** That is not a reason
to stop — on a repair round it is the expected reading, because it is exactly
what the driver saw before dispatching you. Run the gate anyway (it reconciles
replied threads and refuses on a merged PR, both of which still matter), then
proceed to the repair **only when the gate's answer matches the dispatched
task** — a `ci-repair` or `ci-diagnose` round proceeds on `CONVERGED`, a `conflict-resolve`
round proceeds on `PR_CONFLICTING`, and the two are not interchangeable. The
state can genuinely have moved between dispatch and this fresh read — the
base merged out from under a conflict, or a competing push turned a converged
PR conflicting — and running the dispatched repair against a mismatched
state redoes stale work: merging a base that is no longer in conflict, or
repairing CI on a PR this fresh gate now reports as
`PR_CONFLICTING`, where CI cannot be meaningfully assessed at all. A
mismatch is not a special case: it stops the round exactly like any *other*
exit does, so the driver's own next gate read decides what to dispatch next.
A `ci-repair` pass that stands down this way pushes nothing; the driver reads
the head itself, and when that read finds the review work too it charges no
CI repair and dispatches the review round.

Then:

- **`ci-repair`** — repair CI on this PR. Read `$DRIVE_PR_ROUND_REPAIR_SKILL`
  when set, or [`/jig:fix-ci`](../../fix-ci/SKILL.md) otherwise. Apply its repair
  steps after the log triage and base sync below. The driver resolves the
  `ci_repair` role for the repair pass and keeps the ordinary pass model
  when the role is unset, the driver was given `--pass-model`, or the pass
  command already names a model on a provider account whose harness cannot
  name a model on that provider (Claude Code, Codex). When
  delegating a mechanical CI fix within a pass, resolve the same role
  using the shared helper:

  ```bash
  bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../shared/pickup/resolve-role.ts" ci_repair "<runtime>" <stage>
  ```

  Substitute `<stage>` only when the trusted pass context supplies one;
  otherwise omit that final argument.

  The helper resolves the `ci_repair` role from the same trusted base
  snapshot and host-layer policy as the driver's own CI-repair reads
  (`$DRIVE_PR_POLICY_BASE`, or the integration branch's
  `$DRIVE_PR_POLICY_BOUND` for a stacked pull request), never the pull
  request's checkout, and a snapshot it cannot read fails the resolution —
  so the branch being repaired never routes its own repair delegate.

  Use the returned `model` if the delegated harness accepts it and the
  effective agent definition leaves it open. A null result or pinned
  definition keeps the existing model. When the harness cannot accept a
  configured model in an open field, stop the delegation and report the
  unsupported model. A failed resolution also stops the delegation.

  Read the logs of the runs
  `$DRIVE_PR_ROUND_FAILED_RUNS` names and of the statuses
  `$DRIVE_PR_ROUND_FAILED_STATUSES` names:
  `bun "<skill-dir>/../../runtime/standalone-harness.ts" -- skill fix-ci parse-ci-log --pr <PR>`
  reads both, a status's log through the repository's `ci.log_command`
  (run in a copy of the default branch's files, never this pull request's
  checkout). A
  status it reports as `unread` (no command) or `gone` has no log to read:
  open its `target_url` only when it is an `https` link on the CI service's
  own host (never a loopback, internal-network or metadata address, or a
  host the repository does not use for CI), and when that gives none either,
  end the round without a commit and say the log is missing: a fix without it is a guess.

  When the log shows the failure is not in the code (a lost runner, a network
  error), re-run the failed workflow runs instead of committing (a commit
  status's build is re-run only as the repository's CI-repair skill says):
  `bun "<skill-dir>/../../shared/command.ts" -- gh run rerun <id> --failed`,
  for the ids that variable names and no other run on the head. A run with only
  cancelled checks has no failure to repair; re-running it leaves a sibling
  failed run on the head's check list. A cancelled run containing failed jobs
  can be named in the variable and re-run. **Never re-run a run the variable
  leaves out.** A re-run
  replays the run's event, so one created while the CI hold's label was on meets
  the hold again; the variable omits those, and is empty or unset when no run
  could be named safely. Then re-run nothing, and read the failing checks' runs
  from `bun "<skill-dir>/../../shared/command.ts" -- gh run list --commit <head>`.
  End the round after an infrastructure rerun.

  For a code repair, run **§ 5**'s base sync and dependency check before
  reproducing the failure, editing, or validating. CI repair syncs any
  advanced base so local validation includes the gates and configuration
  that CI sees. On `fetch-failed`, stop the round. On exit `9`, follow § 5's
  conflict handoff. Reproduce locally where possible and fix every failing
  check using the chosen repair skill. Use **§ 5** for cumulative validation
  and **§ 6** for committing and pushing this round. §§ 2–4 have nothing to
  enumerate because the review already converged.

  When the detail names a timed-out job, find why it ran past its limit (a
  hang, a step that waits on something that never comes, work that grew
  slower) and fix that; raise its `timeout-minutes` only when the work
  legitimately needs longer. Re-running it stops at the same limit.

- **`ci-diagnose`** — a `ci-repair` whose earlier passes on this head did not
  fix CI. Work in this order:
  1. Compare the earlier attempts with the failure: read the driver log and the
     commits the previous repair passes pushed or left (`git log`,
     `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state get`), then the logs of the
     runs and statuses the variables name, as `ci-repair` reads them. Say what
     each attempt assumed and why the failure survived it.
  2. Track the recurring cause as one tracker issue through
     [`/jig:file-issue`](../../file-issue/SKILL.md) (search for an existing one
     first); its key goes in the receipt. Read the autonomy level first
     (§ Autonomy). At `unattended` or `wide`, nobody is there to answer
     file-issue's questions, so answer them yourself: the priority is 2 (a
     recurring CI failure blocks the merge), and a matching open issue is
     updated with a comment on the new evidence rather than filed again, as
     the issue-filing row allows. At `attended`, or when the base branch's
     policy cannot be read, file nothing. Use an open park that explains
     what blocks the repair, or park the filing decision under
     `human-decision` (§ 4). Carry on with any repair the park allows.
  3. Repair the cause as `ci-repair` does, base sync first: when
     `$DRIVE_PR_ROUND_REPAIR_SKILL` is set load it, else follow
     [`/jig:fix-ci`](../../fix-ci/SKILL.md); then § 5 and § 6, pushing through
     `finish-round.ts`.
  4. Write the receipt to the path in `$DRIVE_PR_CI_DIAGNOSIS_REPORT`, at most
     4096 bytes of JSON, with the file editor:
     `{"diagnosis": "<why the earlier attempts failed and what this one changes>", "issue": "<tracker key>", "pushedHead": "<sha of the head you pushed>"}`.
     When you parked the filing, or an existing park explains why CI repair
     still needs a person's decision, give `"parked": "<the open park's key>"`
     in place of `issue`. The driver verifies that the key is still parked and
     records the diagnosis. A verified push of a replacement head returns to
     the gate on that head. With no replacement head reported, the driver
     hands the open decision back as `HITL_PARKED`. A receipt must name
     exactly one key.
     `diagnosis` is prose (400 characters are kept, secrets and addresses
     redacted); `issue`, when present, is a tracker key of at most 80 characters;
     `parked`, when present, at most 200 characters on one line;
     `pushedHead` is the full commit id, omitted when nothing was pushed. When
     the pull request's head is no longer `$DRIVE_PR_CI_DIAGNOSIS_HEAD` when
     you start, write only `{"staleHead": true}` and stop without a push. When
     the fresh gate no longer reads `CONVERGED` (a new finding made the head
     `ROUND_READY`), write only `{"standDown": true, "threads": [...]}`, the
     ids in the gate's `work.unresolvedThreadKeys` (at most 20; leave
     `threads` out when it names none), and stop without a push. The driver
     releases the reservation, keeps the head's diagnosis unspent and reads
     the head itself with the same view. When its read finds the review work
     too, the stand-down is not counted against the head and the next round
     is the review round. When it does not, the two reads disagree: the
     stand-down counts, and the second one on the head stops the drive with
     [`CI_REPAIR_SPENT`](../../../protocol/drive-exits.md), its reason naming
     the threads the receipt listed.

  A pass that ends without a valid receipt stops the drive with the diagnosis
  missing, so write it even when the repair needs a person: say so in
  `diagnosis` and push nothing.

- **`conflict-resolve`** — run § 5's `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr base-sync --json`.
  It merges an advanced base after a successful fetch, even on a clean tree, as
  [`/jig:resolve-conflicts`](../../resolve-conflicts/SKILL.md) Step 1 makes that
  merge: the branch's own changelog edits are converted and committed where the
  repository opted in, and the merge compares from where this branch left an
  earlier base the pull request was stacked on once that base has landed. On exit
  `0` with `action: merged`, the merge is already committed. Refresh dependencies
  as needed, validate (§ 5) and push (§ 6). With `action: none`, stop and
  report the reason and the unresolved repair. Never merge on `fetch-failed`.
  For errors other than exit `9` or an inherited merge (below), follow § 5's
  exit table before proceeding.

  On exit `9`, the script has restored the tree. Merge the base and resolve with
  [`/jig:resolve-conflicts`](../../resolve-conflicts/SKILL.md), starting
  the merge from its Step 1 rather than with a bare `git merge`: where the
  repository opted in to the changelog skill, its pre-merge step first moves
  the branch's own changelog edits into a change note. It maps
  both sides and why each changed, regenerates derived files rather than
  hand-merging them, checks that no change was silently dropped, records
  every decision in the merge commit message, refreshes dependencies when the
  resolved merge changes their inputs, validates with this round's plan (§ 5)
  before concluding the merge, and records the conflicts it
  resolved in the clone's live record, marked as this drive's
  (`$DRIVE_PR_ROUND_TASK` and `$DRIVE_PR_TARGET` are how it knows). Then the
  rest of § 5 and § 6 as normal. A conflict it records as `escalate` is the human hand-off below: it
  aborts the merge, verifies the tree is clean, and exits non-zero.

  `base-sync.ts` exiting `3` on `MERGE_HEAD` means the tree held that merge
  before this pass started. Run that skill's Step 2 and Step 5 over it: where
  its check passes and `MERGE_HEAD` is still the base's tip, the merge is
  resolved, so go on from its Step 6 (`round-plan.ts` plans an open merge
  whose conflicts are resolved). Otherwise abort it as its Step 8 does,
  verify the tree is clean, and start from its Step 1. A merge this round
  started and does not conclude is aborted when the pass ends, while the
  driver still holds its locks and the tree's fence. The driver removes new
  untracked files from the unfinished attempt and checks the worktree with
  untracked files included. The stop reports any merge it could not abort
  or worktree it could not verify clean.

Either way **push, or the round achieved nothing the driver can observe** —
the driver re-gates from the top afterwards and reads the remote head, not
your worktree. A re-run of the named runs is the one other thing it observes,
through their checks. Do not mark the PR Ready from a repair round (§ 7 is a
completed-review-round duty), and do not resolve threads you did not answer.

If the repair turns out to need a human — a conflict whose correct resolution
is a product decision, a CI failure that is a genuine design disagreement —
say so on stderr and exit non-zero. The driver falls back to the stop it would
have taken anyway, which is the honest outcome, and burns no further budget.

The budgets are `drive.ci_repair_rounds` (default 2; `DRIVE_PR_CI_REPAIR_ROUNDS` for one run) and
`DRIVE_PR_CONFLICT_REPAIR_ROUNDS` (default 1), both in-memory per driver
process and both disabled by `0`, which stops without a repair pass.
CI repair counts belong to each head and failing check, and conflict repair
counts belong to the driver. `ci.rerun_failed_once: false` independently
disables the failed-check retry. A spent CI-repair budget starts the diagnosing session, and stops with
[`CI_REPAIR_SPENT`](../../../protocol/drive-exits.md) only when that session could not complete the repair. A failure of the infrastructure spends neither: it is
re-run, and stops with [`CI_INFRA_PERSISTED`](../../../protocol/drive-exits.md) past its own bounds. See
§ Terminal states.

The waiting status probe and the driver's optional final-CI and takeover
polls share the GitHub quota policy in
[configuration](../../../CONFIGURATION.md#drive). The tighter of REST core and
GraphQL sets the delay within the waiting reader's deadline. The limiting
window appears in the outbound ledger. Local controls and the fresh reads
required for a verdict or pass continue on their existing schedule.

### 1. Gate

**exact** — Run the gate first and obey its result; the script owns liveness and convergence.

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-status [PR] --json --once --bump-attempt
```

Proceed only on exit `0`. Anything else is the answer for *this* gate's own
question ("is there new reviewer work") — report it and stop *this round*.

The gate's thread scope is the drive's, without a flag here: a drive run
with `--bots-only` exports `$DRIVE_PR_BOTS_ONLY=1` to every pass, and
`drive-status.ts` then counts only bot-started threads, as the driver's own
reads do. The two reads therefore count the same open threads, and a thread
the driver leaves out of its count is left out of the pass's too. The
merge-ready announcement's own read (§ 7) still counts every open thread.
A `CONVERGED` draft in an interactive round may still owe the Ready
transition first: § 7 says when.

For a driver pass carrying a `WORKTREE_UNCLEAN` notice, exit `3`
(`CONVERGED`) still leaves the requested settlement to do. Inspect and
settle the inherited edits as that notice directs, validate, and use
`finish-round.ts` to push the result. Do not invent reviewer findings or
declare the tree clean on the gate's evidence. Every other nonzero exit
still stops the pass, including a closed pull request or an unreadable gate.

`--bump-attempt` is the single pass-start entry point: on exit `0`
it records this pass on this head — the durable counter § 3's `reflectDue`
depends on — *before* the report is built, so the `reflectDue` field you read
below is already correct for the pass you are about to run. Nothing further to
bump or recheck; see § 3.

The gate also files **this round's finding anchors** into the same durable
state on exit `0`, with whether any live finding is `high` or `blocker` and
each anchored file's blob at the head, and derives `structuralEscalationDue`
from them. The same evidence feeds the structural-churn brake, which can
turn the exit into `8` (§ 3, The structural-churn park).
It arms when a finding lands on the same *file* in two **consecutive** rounds,
and it is deliberately sharper than `reflectDue`'s round-depth trigger: it
fires while there is one narrow fix to reconsider rather than three.
`work.unresolvedThreadPaths` in the same report is this round's
own *input* to that check — the live, non-parked finding paths just filed
(threads *and* summary-only findings both, despite the field's name) — not
the recurrence result itself: with more than one file open it does not say
which one is the file that recurred, only what this round contributed. When
armed, `structuralEscalationInvariant` carries the *last* acknowledgment's
PR-global claim about what it closed, verbatim, if one was recorded
 — `null` otherwise, including while the signal is unarmed. What an
armed signal obliges, and what to do with its echoed claim, is in § 3; all
three fields are advisory and none changes an exit code.

The same report always carries `growth`, `growthEscalationDue`, and
`sizeBudget`, each explicitly `null` when not measured (a `--no-count`
re-read without a configured size budget, a non-`ROUND_READY` exit, a head
that is not a local commit, an unreadable or uncorroborated timeline, a
failed diff, or an exhausted gate deadline). On a counting `ROUND_READY`
report, `growth` measures the change's authored changed lines and files at
this round's head against the head at which the pull request became ready
for review, by the size budget's own counting rule, with `other` and `test`
lines reported apart. `growthEscalationDue` raises when grown non-test lines
cross the configured ratio and floor after the configured number of rounds;
like `structuralEscalationDue` it is advisory and changes no state and no
exit code. `sizeBudget` carries the each-round recheck of
`pull_requests.size_budget` (`budget`, `changedLines`, `openingLines`,
`over`, `crossedSinceOpen`, `action`: `"none"` | `"return-under-or-park"` |
`"unresolved"`, `authorized`), measured independently of the Ready baseline,
or `null` when no budget is set or it is not measured. When
`pull_requests.size_budget` is configured, `drive-status` also checks
`sizeBudget` at the `CONVERGED` boundary (including `--no-count` re-reads
such as Step 2 and merge-readiness checks): an unapproved crossing, an
unfulfilled `narrow` directive, or a free-form `other` answer routes to
`ROUND_READY` instead of converging; an over-budget head with missing
opening evidence and no active human authorization (recoverable by reducing
under the budget or parking with `drive-state park-budget`) or a readable
policy with an invalid `pull_requests.size_budget` withholds convergence as
`INDETERMINATE`; an unreadable base-branch policy leaves `sizeBudget`
unmeasured without withholding convergence.
What each obliges is in § 3.

`work.summaryHeldUndispatchedKeys` lists unaddressed summary findings whose
holds carry no `verifiedSha` push stamp (`null` when not measured or unreadable).
The reason names these as "held but not dispatched: re-hold to dispatch".
Verify the promised fix before re-holding, then push and finish the round so
the answer is posted. The diagnostic does not certify that the code is fixed.

`staleHolds` lists every thread hold whose recorded `round` is not the current
round — an earlier round's hold, or an unconfirmed hold still at `-1` — as
`{ key, kind: "thread", round, currentRound }`, or `null` when held state
was not measured. The report uses the stored round after any counting by
this gate. Finding holds are not listed here:
`claim-held --kind finding` checks `verifiedSha` rather than `round`,
`hold --kind finding` forbids `--unconfirmed`, and undispatched finding holds
are reported in `work.summaryHeldUndispatchedKeys` above.
`finish-round.ts`'s `claim-held --kind thread` refuses a stale thread hold
("was held in round N, but the current round is M") only after the round's push
has landed. Before triaging (§ 3), re-confirm each one: `drive-state.ts`'s
`held` verb returns the stored hold record (including `outcome` and
`commentUrl`), while the reply body itself lives on GitHub (read it from the
thread's comments in § 2 or at `commentUrl`) and check it against the thread
and current tree. When it still stands, record a fresh accepting decline-ladder
verdict for this round if the outcome is `accepted` (`triage-ladder --pr <PR>
--key <threadId>`, which `hold` requires via `assertLadderAccepted`), then
re-run `drive-state.ts`'s `hold` verb with `--key <threadId> --kind thread
--outcome <accepted|moot> --comment-url <commentUrl>` so it records the current
round; re-holding builds a fresh record without `verifiedSha`, so the round's
push (`finish-round.ts`) must stamp it before `claim-held` accepts it. When it
no longer stands, reconcile the thread per § 3 (supersede the reply on GitHub
and run `triage-thread`). For a thread already resolved on GitHub, follow
§ 3's stale-hold cleanup, which requires a confirmed superseding verdict.
A thread hold that goes stale after this gate is still refused by
`finish-round.ts` as before.

Run this command as shown even inside a pass `drive.ts` spawned — always pass
`--bump-attempt`, never conditionally. `drive.ts` already recorded this exact
pass's attempt itself, before spawning you, and the script detects that case
(`$DRIVE_PR_TARGET`, which only a drive.ts-spawned pass has set) and skips its
own bump rather than double-counting it. The guard lives in the script, not in
this instruction, precisely so nothing here depends on you noticing which mode
you're in.

Do not enumerate threads first: a merged PR must stop the loop before the round
spends anything, and a stale head must not be judged at all. Stopping the round
does not stop the reconciliation a few paragraphs below ("A reply already posted
is not 'new reviewer work'…") — that answers a different question, and this
command ordinarily attempts it before printing any verdict about an open PR.
**Ordinarily, not always, and never "completed"** — those weakenings are
separate, and each matters on its own. A sweep that runs can *fail*; and a sweep can be
skipped without running at all, when the `--timeout` budget is spent before it
starts (the liveness read ahead of it is an outbound call, so it can consume
the remainder itself). [`ROUND_READY`](../../../protocol/drive-exits.md) and [`NOT_SETTLED`](../../../protocol/drive-exits.md) are returned
over both cases, because both re-arm — the next pass entry sweeps again. So
neither is evidence that anything was reconciled, nor even that reconciliation
was attempted. What carries
a *completed* sweep is `UNRECONCILED_STOPPERS` — the **retryable** drive-ending
verdicts, the ones the guard below withholds until a sweep succeeds. Not "every
verdict that does not re-arm", which is wider:
`PR_NOT_OPEN` ends without re-arming too, and it is not guarded — for the
reason the next paragraph gives. `UNSUPPORTED_CLI`
is not in it: it is `drive.ts`'s refusal to start, never a verdict of the
status evaluation, and `drive-status.ts`'s own argument errors exit before any
sweep runs.
`CONVERGED` also ends without re-arming
and is not in this set, but for a narrower reason than "excluded" — see the
dedicated paragraph below. What `PR_NOT_OPEN`'s exclusion says about
sweeping is self-evident from the verdict itself: a finished PR has nothing to
reconcile, and the round must not mutate it anyway.

**This is the first command of the round — do not hand-resolve the branch or
the PR number ahead of it.** With `[PR]` omitted the script resolves the current
branch's PR itself (`resolvePr()`, and the same read in `drive-status.ts`), and
it then cross-checks the answer against `$DRIVE_PR_TARGET`, refusing to run when
the pass resolved a different PR than the driver is watching. A number read by
hand into session context gets none of that, and `state` / `isDraft` — the other
fields such a check would print — are already the gate's own first two
decisions.

This gate also **measures base drift** and says so — `base.drift` in the JSON,
a `BASE:` line on stderr — once per counting invocation, before the round
spends anything on a tree whose base has moved under it. It is
best-effort by construction: it never reaches `state`, never changes an exit
code, and degrades to `null` on any failure, because a convergence verdict must
not hinge on whether a `git fetch` succeeded. Silence means either in sync or
an unavailable measurement — inspect `base.drift` in the JSON to tell them
apart; what to do about a measured drift is § 5's `base-sync.ts`.

[`PR_CONFLICTING`](../../../protocol/drive-exits.md) is the one stop-state whose fix is a command rather
than a decision: merge the base branch in, resolve (the how is in § 0's
`conflict-resolve` bullet), run the round's own validation plan (§ 5), push.

Because it is a command, `drive.ts` runs it rather than printing it: this state
dispatches a `conflict-resolve` pass (§ 0) up to
`DRIVE_PR_CONFLICT_REPAIR_ROUNDS` times (default 1) before it becomes
terminal. The gate's answer is the same either way — `drive-status.ts`
returns `9`, meaning "conflicting with nothing to work"; the driver decides
only whether that answer goes to a human or to a pass.

It fires only when the conflict leaves **nothing to work**. A conflicting PR
that still has findings comes back as `ROUND_READY`, with the conflict named in
the `reason` — an AI reviewer that polls for PRs rather than running as a
`pull_request` workflow reviews conflicting heads, and its findings are real.
Work them as usual, and merge the base in as part of that round, since no
`pull_request` CI will run on what you push until you do — which is § 5's
first command, and on an already-conflicting PR it may refuse with exit `9`
and hand you straight to conflict resolution rather than pretending the merge
is routine.

That `ROUND_READY` is the one where the reviewer gates did **not** run, so its
`reason` states how current the findings are — the reviewer reviewed this exact
head, or last reviewed an earlier commit and these predate it, or never stamped
this PR at all. It is evidence, not a gate: work the findings either way, and
read it as what to expect after the push rather than as permission to start.

**Reviewer waits back off on the same head.** Start at `--interval` and
double the spacing up to `review.reviewer_poll_max_seconds` (default 300
seconds). A completed neutral check titled `Review did not complete…`, or
one that says the reviewer will not retry (in its title, or in its summary
under a [failure title](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#failure-title)),
with no review of the current head ends the wait with `REVIEWER_FAILED`;
when the check says it will not retry, the stop records the
[reviewer-gave-up mark](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#reviewer-gave-up-mark).

**Unchanged waiting polls use conditional REST detectors.**
`evaluate()` reuses only an `AWAITING_REVIEWER` observation with a reviewer
that has not completed. The final-CI loop skips its full status and `ci-hold`
reads only after a live evaluation says to keep waiting. Both expire reuse at
`AWAIT_ROUND_CHECKS_MAX_AGE` (seconds, default 300; 0 disables reuse), refresh
on changed or unreadable signals, and make every terminal decision live.
The evaluation's own reads of the pull request (the opening snapshot and
`stillOnHead`) are conditional REST reads as well. `--once` always evaluates
afresh; `JIG_GH_CACHE=off` disables
both waiting gates. Detectors watch bounded first pages, so the age limit also
bounds changes beyond those pages. Skipped final-CI ticks still count toward
the witness-wait budget; the last poll at that bound gathers live evidence.

**A reply already posted is not "new reviewer work", and this gate answers only
the latter — so the gate reconciles it for you, before it evaluates anything.**
The command above runs `reconcile-replied-threads.ts` on this PR first;
there is nothing extra to remember here, and nothing to run. That
placement is the point: if the gate keeps returning non-zero for reasons that
have nothing to do with the reviewer ever finishing — a `CONFLICTING` PR that gets
zero `pull_request` CI, or a PR past the reviewer's own round ceiling (§ "When
the reviewer will not answer" in
[terminal-states.md](terminal-states.md)) — no pass ever runs, and a
thread replied to in an earlier, interrupted pass ([§ 3](round-triage.md#3-triage-and-act)) would otherwise
stay unresolved on GitHub for as long as the gate stays stuck, which nothing
bounds. Because the sweep happens ahead of the
verdict, a stuck gate reconciles on every pass instead.

Ahead of *the sweep* the gate reads liveness, since resolving threads on a PR
that merged since the last round is a mutation the round is not entitled to
make. Only `OPEN` sweeps and only `CLOSED`/`MERGED` count as positively
finished; any other answer, including an unreadable one, is treated as
unreadable rather than as permission to skip.

Neither an unreadable read nor a failed sweep is a silent skip, and for
`UNRECONCILED_STOPPERS` the rule covering both is the same one: **a verdict in
that set is withheld until a sweep has actually run and succeeded on this
invocation.** Nothing else licenses one — not a flag, not a liveness read, not
"the pass entry probably did it". `UNRECONCILED_STOPPERS` is enumerated once
in `drive-status.ts` and deliberately not copied here: a copy in a document
goes stale the next time a code joins or leaves the set.
`CONVERGED` is withheld on a narrower condition and is NOT a member of that
set — see the dedicated paragraph below, where a suppressing flag *does* license
it without any sweep ever running this invocation. Each `UNRECONCILED_STOPPERS`
degrade lands on [`INDETERMINATE`](../../../protocol/drive-exits.md), which retries the sweep and, on
exhaustion, hands back a stop-and-look rather than a false terminal.

[`PR_NOT_OPEN`](../../../protocol/drive-exits.md) has nothing to reconcile, and
the [not-settled states](../../../protocol/drive-exits.md) do not assert the drive
is over — every caller answers it by coming back, and that invocation's pass
entry sweeps.
`--no-reconcile` and `--no-count` both suppress the sweep, so neither can
certify an `UNRECONCILED_STOPPERS` verdict.

[`CONVERGED`](../../../protocol/drive-exits.md) stays outside that set, because `announce-merge-ready.ts`'s
`--no-count` re-read (§§ 3 and 6) exists to check `CONVERGED` without a sweep. It is
withheld on a narrower fact instead — `sweepRanAndFailed` in `drive-status.ts`: the
sweep subprocess actually spawned this invocation and exited nonzero (never true on
a suppressed or skipped sweep). On this command's `--once` invocation that yields
`INDETERMINATE`, naming the stale key on stderr. `drive.ts` polls without `--once`,
so its retry sweep succeeds one interval later and `CONVERGED` is certified with the
stale `held` entry still unrevisited: the guard delays certification, it does not
make the `held` cleanup durable.

The one skip that is not a *failure* — the PR reading positively finished — is
**retracted** if the evaluation then disagrees, since a closed PR can be
reopened between the two reads. So a reopened PR does not get handed a round
that never swept, and the "before it prints any verdict" claim above holds
unconditionally rather than only for the stopping codes.

The sweep never resolves a fix-dependent (`accepted`/`moot`) reply itself — only
`resolve-held-thread.ts` may do that, with the push verification § 6 requires —
so running it here weakens nothing this gate protects. Its failure is always
reported on stderr.

The script is still called directly for the jobs a gate on one PR cannot do:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr reconcile-replied-threads [PR] [--dry-run]
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr reconcile-replied-threads --all-open --bots-only
```

`--all-open` sweeps every open PR in one call, which is the answer to a PR
nobody is currently driving; the single-PR form is for manual recovery and for
previewing with `--dry-run`. A `--no-count` gate invocation ([§ 3](round-triage.md#3-triage-and-act) and [§ 6](round-validate.md#6-commit-then-finish-the-round-with-one-command))
deliberately does **not** sweep — those are re-reads inside a round the entry
already swept — and `--no-reconcile` opts out explicitly.

The gate forwards its own `--bots-only` to the sweep, and an **unattended**
drive sweeps bot threads whether or not it was asked to count only those — so
the sweep is never wider than the count, and inside a driver it may be
narrower. That is the social boundary
[resolve-review-comments § Human threads](../../resolve-review-comments/SKILL.md#human-threads)
draws around resolving a thread you did not open — read it there (and in the
repository's own instructions, where it may be restated) rather than from a
paraphrase here; the short of it is that a replied-but-still-open **human**
thread is a deliberate state, not a leak, and closing one unattended is the
act the rule reserves.

**That boundary is a property of the run, not of the entry point, so
`--bots-only` belongs on every unattended invocation — a scheduled `--all-open`
sweep above included, which is why it is written that way.** The flag is what
makes the wider scope a human's choice: the unscoped form is for a one-shot a
human is watching and can undo, and nothing about "sweeps every open PR" makes
it exempt.

### 2. Enumerate — threads **and** summary-only findings

Before reading code for a fix, classify each finding and run step 3's decline
ladder with `--pr <PR> --key <threadId|fingerprint>`. An accepted hold requires
that key's accepting verdict in the current review round.

**exact** — Run both enumerations and preserve enumeration failures and measurement semantics.

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr portable enumerate-threads [PR] [--bots-only]
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr portable enumerate-summary [PR]
```

Ensure Bun is on `PATH` before invoking the commands. Each operation runs its
producer and the measurement filter directly, with bounded subprocesses and
without a shell pipeline. A failed producer or filter returns its failure and
publishes no findings, including any partial output.

Both enumerations report open work. An entry is informational when the sticky marks it
`blocking: false` or `reason: "winddown-deferred"`, or explicitly marks its
Beyond this PR backlog section non-blocking **and the rendered bullet identifies
that exact backlog fingerprint**. An explicit `blocking: true` or a fresh body
bullet with the same fingerprint takes precedence. Abbreviated or ambiguous
renderings remain blocking. The report lists skipped entries under `ignoredBacklog`
and status JSON lists their fingerprints under `work.summaryIgnoredBacklogKeys`.
These entries need no answer. Body bullets, unaccounted slots and backlog
entries without an explicit non-blocking disposition still count as work.
The divergence stop alone also leaves out an unaddressed backlog entry the
non-blocking section renders by its path, line and recorded comment, an
abbreviated one included: the report lists it under `notBlockingBacklog` and
status JSON under `work.summaryNotBlockingKeys`. It still needs its answer for
convergence.

For blocking backlog entries, status JSON under `work` reports
`summaryRedetectedKeys`, `summaryCarriedForwardUnverifiedKeys`,
`summaryCarriedForwardVerifiedFixedKeys`, and `summaryDeferredKeys`.
The [reviewer contract](../../../EXTENDING.md#sticky-backlog-re-detection)
defines the per-entry evidence of confirmation at the current PR head.
A linked deferral stays answered when the reviewer emits the finding again.

Before holding or editing for a carried-forward, unverified backlog finding,
verify its claim against the clean worktree at the current PR head. Inspect
the cited code and related call sites. A moved line is insufficient evidence.
When the cited code is gone, answer `moot` and name what removed it. When a
fix already landed, answer `accepted` and name the fixing commit and the
evidence that it addresses the claim. Post through `answer-summary-finding.ts`
with that head as `--pushed-sha`. These answers require no commit or push.
Use § 3's held-finding protocol for an entry that already has a hold.
Leave the finding open if verification is inconclusive or shows the issue persists.
For a re-emitted finding that already carries verified answers at two distinct
heads — or a body-sourced finding whose verified answer cannot count at its
reviewed head — follow § 3's verify-then-park rule (no third identical answer):
verify against the current tree and park with that history if the fix holds, or
keep it actionable if verification fails.
In an ordinary round, after posting, re-read § 1's gate with `--no-count` in
place of `--bump-attempt`. On `CONVERGED`, go to § 7. On `ROUND_READY`,
continue with the remaining work. Follow § 1 for any other verdict.

A finding the reviewer could not anchor to a diff line
creates **no thread** — thread count reads zero while it sits live, so a
thread count alone reports such a PR converged. It also has no `threadId`, so
`reply-to-thread.ts` cannot answer it. For a review-object reviewer
(`review.reviewer_evidence: review_object`) these are the entries in its
reviews' bodies (`source: "review-body"`; CodeRabbit's outside-diff,
nitpick, duplicate and follow-up comments), read from every review it
submitted on the pull request. Only a reviewer whose built-in profile names a
body format is read (today CodeRabbit); another review-object reviewer's
bodies are not.

`--configured-reviewer-only` keeps this enumeration in step with § 1's gate,
which passes the same flag: where the repository names no AI reviewer, neither
reads a reviewer sticky, so a round never works summary findings the gate did
not count. `/jig:resolve-review-comments`'s `await-round.ts` calls it without
the flag.

An empty finding set is trustworthy only when enumeration succeeded.
`portable.ts` checks the producer's exit before dispatching the filter, whose
empty-input success alone would otherwise hide an unreadable enumeration.

`self-inflicted.ts` is a **filter**, not a second enumerator: it
passes every record through unchanged and adds `selfInflicted` — `true` when
the anchor line's last-touching commit is one of **this PR's own**, with the
commit id in `selfInflictedCommit` — and, unconditionally on every record, the
thread's own `severity` (`severityOf` against its first comment, with the
[severity formats](../../../EXTENDING.md#severity-formats) of that comment's
author; `unknown` if none of them read one) and `category`
(`categoryOf` against the same comment; `unknown` when the reviewer emitted no
`🏷️ category:` tag). By round 3, self-inflicted is the single most likely
case, and it is what § 3's "check the fix's own blast radius" turns on — a question
that, left to session memory, goes unasked.

`--summary-report` is the same filter over the *other* enumeration:
it reads `summary-findings.ts`'s report on stdin and writes it back with
`selfInflicted` on every finding, plus `selfInflictedGranularity: 'file'`.
Summary findings are labelled at *file* granularity, never line — their
`path:line` is prose the reviewer wrote, not a GitHub anchor, so it carries
none of the `isOutdated`/`diffSide` signal a blame needs to know it is still
addressing HEAD. `false` ("this PR never touched that file") is therefore a
stronger claim than the line-level one and `true` a weaker one; the weakness
is safe because `self_inflicted: true` is only ever an `accept_if` clause, so
over-claiming it can only admit. See the script's own header for the full
contract. **Do not drop this half of the pipe**: without it every summary-only
finding reaches the ladder as `--self-inflicted unknown`, which
`fail_open.inert_when_unknown` turns into a fully inert ladder for that entire
class of finding, in every round.

The base comes from the PR itself (`baseRefName`), never a hardcoded branch
name — the rule `base-sync.ts` states for the same question, and the reason to pass
the PR number here. Precedence: `--base`, then `$DRIVE_PR_BASE_REF`, then the
PR's own base; with none of the three resolvable it labels everything `null`
rather than guessing, because a wrong base counts that whole branch's history
as this PR's own work.

Read `false` and `null` as the different answers they are. `false` is a
measurement: the line predates this PR. **`null` is NOT measured** — no path,
no line, an outdated anchor (its line number addresses a diff that is no longer
the head's), a file absent from the tree, or a git call that failed. It never
licenses skipping the blast-radius re-read; only `false` does. The script says
so on stderr when it could not resolve the PR's commits at all, in which case
*every* record is `null`.

A `false` is only as good as the anchor it blamed, though. A later commit in
this same PR can shift the flagged statement off the thread's line while GitHub
still reports `isOutdated: false`, so the blame lands on an unrelated older
line. When the comment's text does not match what is at or near its anchor
line, treat `false` as suspect and cross-check with `bun "<skill-dir>/../../shared/command.ts" -- git blame -L "<line>,<line>" -- "<path>"` on the line the
comment is actually about before trusting it.

**Scanner annotations are open work too.** A static-analysis app that
decorates the pull request with check-run annotations instead of threads
(SonarQube Cloud) creates neither a thread nor a summary finding. List them
every round with
`bun "<skill-dir>/../../runtime/standalone-harness.ts" -- skill resolve-review-comments list-scanner-annotations <PR>` and work each
as `/jig:resolve-review-comments` § 3 "Scanner annotations" says: fix the ones
accepted in the same commit as the round's other fixes, and report the rest in
§ 8. Only exit `0` reads the scanner's findings as complete: report the
scanner clean once a listing exits `0` and every finding it printed is fixed
or named with its outcome in a round report. The listing runs only in a round
the gate (§ 1) lets start: the gate does not count annotations, so a drive
whose only open findings are annotations converges without one
([#1316](https://github.com/jig-harness/jig/issues/1316)).
