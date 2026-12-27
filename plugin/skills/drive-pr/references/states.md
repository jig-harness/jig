# drive-pr: runtime, drafts, end states and CI between rounds

## Contents

- [Runtime: the scripts are TypeScript, and agent- and OS-portable](#runtime-the-scripts-are-typescript-and-agent--and-os-portable)
- [Drafts are driven, and marked Ready at the declared round](#drafts-are-driven-and-marked-ready-at-the-declared-round)
- [Terminal states](#terminal-states)
  - [CI between review rounds](#ci-between-review-rounds)

How the drive's scripts run, how a draft is driven and marked Ready, what each end state means in full, and how the drive treats CI between review rounds. [`SKILL.md`](../SKILL.md) keeps the operational table of end states and links here for the rest. Commands write this skill's directory, the one holding `SKILL.md`, as `<skill-dir>`: replace it with that absolute path before running one.

## Runtime: the scripts are TypeScript, and agent- and OS-portable

**exact** — Use the documented runtime forms; the invocation syntax and script contracts are fixed.

The scripts are TypeScript in the source of the standalone harness
(`harness:skills/drive-pr/`), which holds them compiled with the Bun runtime
they run on. Start each one through the plugin's launcher,
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr <script>`,
including in nested commands; `--cwd <directory>` before `drive-pr` runs it
in another tree. Lead every command with `bun`. Forge and repository operations
use `gh` and `git`; process snapshots use the runtime's platform helpers.

On Windows, install Git for Windows; these commands run in native PowerShell
as well as POSIX shells. Replace skill-path placeholders with absolute paths
before invoking them; do not use shell expansion for paths in another harness. The authenticated Windows end-to-end smoke
(pick an item, open a draft PR, arm a drive, complete a round, and stop it)
is pending.

Windows `.cmd` and `.bat` pass launchers refuse arguments containing carriage
returns, newlines or null bytes. Keep a multiline pass
prompt in a file or supply it through standard input using the agent CLI's
supported input options; do not embed it in a batch-launcher argument. A batch
wrapper that forwards all arguments is supported only in npm's generated
`_prog` form, with or without the interpreter arguments npm copies from the
entry point's first line. Those arguments must be plain words: one containing
a quote or a cmd character (`%`, `^`, `&`, `|`, `<`, `>`, `(`, `)`, `!`), such
as `--title="x"`, is refused. A wrapper that also sets environment variables,
or any other forwarding wrapper, is refused too. In each case, launch the
underlying executable and its JavaScript entry point directly. A launch whose
command line would exceed cmd.exe's 8,191-character limit, either as escaped
or once the npm wrapper expands its own variables, is refused as well; pass
long input through a file or standard input.

For timing diagnostics through [trace spans](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), set `JIG_TRACE=1` before arming the drive, or set
`JIG_TRACE_FILE` to a specific JSON lines file. Child processes inherit the
trace context. Records contain command names, exit codes and timeouts, never
arguments, standard input or command output. See the human page's
[timing traces](../README.md#timing-traces) for retention and record fields.

## Drafts are driven, and marked Ready at the declared round

**exact** — Follow the scripted Ready transition and its guards; do not infer a transition from review counts.

The loop assumes every PR is opened as a draft, and reviewers treat drafts
differently — which is the whole reason this skill does something about it
rather than waiting:

- **The AI reviewer whose check run decides convergence may review drafts.**
  Whether it does is a property of that reviewer's deployment, not something
  the loop can read; a repository declares it with `drive.reviews_drafts`
  ([README.md § Consumer configuration](../README.md#consumer-configuration)), and
  the gate uses the declaration only to explain a draft that has no reviewer
  check run yet.
- **Many external review bots refuse a draft** (CodeRabbit, for one, posts
  "Review skipped / Draft detected"), and a CI-hosted reviewer job commonly
  skips drafts too (`!…pull_request.draft`). Where such a bot is the
  reviewer that decides convergence (`review.reviewer_evidence:
  review_object`, CodeRabbit's profile), its draft skip is no wait: a skip
  check run, or CodeRabbit's current skip comment when no check run exists,
  lets the draft converge on its own work, and the drive marks it Ready and waits for that
  review.

So a draft is driven exactly like a Ready PR, and **after the first completed
round the drive marks it Ready itself** (`mark-ready.ts`, called by `drive.ts`;
step 7 below for an interactive round). That ordering is the point: a
reviewer that skips drafts (often billed per review) gets one pass per push,
and it is spent on a head whose
obvious findings from the draft-reviewing reviewer are already cleaned up
rather than on the branch's first draft. When it marks Ready is the
repository's `pull_requests.mark_ready`: after round N (default `1`),
`converged` (only once the draft-reviewing reviewer has nothing left), or
`never`. A draft that converges before its round N is marked at convergence,
since the reviewers that skip drafts would otherwise never see it.
`--keep-draft` is `never` for one run.

The transition is **once per PR and durable** (`readyMarkedRound` in the drive
state, written only once `gh pr ready` is confirmed; the in-flight claim is a
separate filesystem lease that expires if its driver dies). `gh pr ready` fires
`ready_for_review`, which is what summons those reviewers, so firing it twice
re-triggers a review (often a billed one) of a head that already had one — and a human who
converts the PR *back* to draft has made a decision the drive does not undo on
the next round. Why the record and the claim are kept apart, and what
`claimed-by-other` does and does not prove:
[terminal-states.md](terminal-states.md).

Exit `10` is reserved and never returned.

The structural stopper that remains is a ceiling: a reviewer can stop
publishing after a fixed number of rounds on one PR, and past that point
`CONVERGED` is unreachable. Details:
[terminal-states.md § When the reviewer will not answer](terminal-states.md).

## Terminal states

**exact** — Interpret exits against the producing script and its authoritative state report.

The [drive end states and exit codes](../../../protocol/drive-exits.md)
chapter defines the complete contract. The operational table below is a
held restatement: the chapter's gate checks its pairings against the code
because the step uses them to decide how to continue.
`PASS_DEADLINE`, `QUOTA_PARKED`, `MAILBOX_STOPPED`, `MAILBOX_PAUSE_TIMEOUT`,
`PUSH_HOLD_TIMEOUT`, `TAKEN_OVER`, `CI_REPAIR_SPENT` and `CI_INFRA_PERSISTED`
are the exception: named exits `drive.ts` returns directly, never through this report — a
consumer polling `--json` for one of these states will never see it there.

| State | Exit | Meaning |
|---|---|---|
| `CONVERGED` | 3 (`drive.ts`: 0) | Where the repository names an AI reviewer (`review.reviewer_app` or `review.reviewer_check_pattern`): the posting reviewer completed on **this exact head** and its recorded reviewed-SHA equals that head; for a reviewer that submits pull-request reviews (`review.reviewer_evidence: review_object`, CodeRabbit's profile), its newest review names the head or its check run completed on the head after its newest review. On a draft that reviewer skips, the draft converges on its own work and `drive.ts` marks it Ready and waits for that review (exit `4` when the drive keeps it a draft). Where it names none, no reviewer evidence is required. Either way: zero unresolved threads, zero unaddressed summary-only findings. Where `review.draft_skipping_reviewers` names reviewers, `drive.ts` also waits for each to report on a Ready head before exiting 0 (exit `4` when the bounded wait is spent, `READY_REVIEWERS_PENDING`, or when one answers that it will not review the head, `READY_REVIEWER_DECLINED`). `drive.ts` additionally removes only the CI-hold transition it owns (when the repository has a hold label), waits for exact-head full CI, records the global verified SHA, and exits 0 only over a **clean worktree**; uncommitted leftovers exit 12 instead. |
| `PR_NOT_OPEN` | 5 | Merged or closed — detected **before** any push, so nothing lands on an orphaned branch |
| `HITL_PARKED` | 8 | Everything still open awaits a human decision, or the drive parked itself on structural churn (§ 3, The structural-churn park), which holds even live work; the driver hands back with the decisions framed. A re-arm unparks items once **every** parked item has an answer from the signed-in user or a verified repository writer, later than the park (§ Picking up a stopped drive). A conflicting PR reports `PR_CONFLICTING` before the park, allowing conflict repair while the questions remain parked; `jig dispatch` re-drives it once per head, a base that moves being no new change, and not at all while `round-ceiling` or `divergence-stop` waits, since each asks a person whether to drive on at all |
| `PR_CONFLICTING` | 9 | The PR conflicts with its base **and** has nothing left to work, **and** the conflict-repair budget is spent. A conflict with live findings is still a workable `ROUND_READY` — merge the base in as part of that round — except while the drive's own structural-churn park holds those findings: the gate then reports exit 9 at once, the findings stay held and the driver may still spend conflict-repair budget on the merge |
| `REVIEW_SKIPPED` | 22 | The reviewer's skip notice names this head and Jig cannot verify that an earlier review covers it or that nothing remained for review. A review-object reviewer can also stop here if its check run on the head reads `Review paused…` or `Review skipped…` (a draft skip is not one: on a draft it converges provisionally, on a Ready PR it waits for the review), the reason naming which and quoting the title. No review of this head will come; a person reviews the change and has the reviewer review the head (or resume its reviews), or pushes a commit it reviews, then re-arms. A skipped head whose diff is unchanged can converge on the earlier review. For a current-head notice without a stamp, convergence requires an explicit `review.skip_excluded_paths` list that covers the entire diff ([terminal-states.md § The reviewer skips a head](terminal-states.md)) |
| `CHECK_RUNS_UNREADABLE` | 25 | The head's check-runs listing ran into a deadline or its page bound: each page may take `GH_CALL_TIMEOUT`, the whole listing four times that, and a read at most 100 pages (with `JIG_FORGE_BUDGET=off`, `gh` pages a fresh listing itself under the whole-read bound, with no page bound). Nothing was judged, and the reason names the pages read. `drive-status.ts` retries it as it retries `INDETERMINATE`, except at the page bound; `drive.ts` also ends with it when the cancelled-run recovery, the CI hold's release or the final CI proof cannot read the listing, and when a review pass's `finish-round.ts` reports it in the finish record bound to that pass's launch and round, whatever the pass process exited (except a pass the driver's own timeout ended, whose earlier record never masks the cancellation). Under `jig dispatch` the dispatcher re-drives it once per head commit, and a second such stop on that head goes to a person as a systematic read failure |
| `PASS_DEADLINE` | 15 | The pass hit `$DRIVE_PR_PASS_TIMEOUT` (default 90m) and was sent a kill signal — witnessed-terminated before the locks release where the POSIX group-based witness *can* see the survivor, held instead in that case; a descendant that escaped the process group is an unhandled false-witness gap, not a covered case (see [terminal-states.md](terminal-states.md)). `drive.ts` only — the one stop here that can fire while a round is still *in flight*, which is where the hangs are. The driver **restarts** from a witnessed kill, leaving what the pass left in the tree for the next pass, up to `drive.pass_deadline_retries` (default 2) per drive (§ Running it); this exit is the deadline recurring past that budget, and says so, or a kill that could not be witnessed, which exits here at once with the locks held and spends no budget. Under `jig dispatch` the dispatcher re-drives this stop once per head commit, in the tree it stopped in when it left work there, and a drive re-armed in that tree inherits those edits as its own to finish. |
| `PASS_PERMISSION_REQUIRED` | 26 | A headless pass stopped on a tool request for input. The stop names the account and tool and lists the edits and commits the pass left. The drive inherits those edits when restarted in the same worktree. Under `jig dispatch` the dispatcher re-drives the stop once per head commit |
| `QUOTA_PARKED` | 16 | The pass hit a subscription usage wall beyond the sleep bound or a provider account refusal. The dispatcher holds a spent-credit account and can re-arm on another eligible account. `drive.ts` only, and **not a failure of the drive loop** — but the pass may have modified or committed locally before hitting the wall, so read what the stop lists the pass left (the uncommitted paths and the unpushed commits, or that there are none) before re-arming. A *short* window never reaches this state — the drive sleeps through that one and resumes. The exit names the account the wall belongs to and prints the re-arm command: a pass that bills **another** account may pick the drive up now, the same account only after the reset ([§ Picking up a stopped drive](running.md#picking-up-a-stopped-drive)) |
| `MAILBOX_STOPPED` | 18 | A mailbox `stop` for this driver (one naming its generation, or one naming none) ended `drive.ts` at a round boundary, after any running pass completed; the outbox carries its `ack`. A stop naming no generation stops every later driver too: resume it before re-arming |
| `MAILBOX_PAUSE_TIMEOUT` | 19 | A mailbox `pause` remained active past `$DRIVE_PR_PAUSE_MAX_SEC` (default 30m). Resume the pause directive and re-arm |
| `PUSH_HOLD_TIMEOUT` | 27 | A mailbox `hold-push` remained active past the wait the driver gives it after a pass's push was refused (`$DRIVE_PR_PAUSE_MAX_SEC`, default 30m). Resume the hold-push directive and re-arm |
| `CI_REPAIR_SPENT` | 21 | The diagnosing CI-repair session could not complete the repair on the failing head. Once the CI-repair passes per head and failing check (`drive.ci_repair_rounds`; `DRIVE_PR_CI_REPAIR_ROUNDS` for one run) are spent, the drive starts one `ci-diagnose` session on that head; this is the stop when that session pushes no repair. The handoff carries its diagnosis and the tracker issue it names, when it recorded them. A re-arm on the same head stops here again at once, unless an answer has removed the park its diagnosis named; a new head starts with a fresh budget. Under `jig dispatch` a stop with a diagnosis on the current head is a person's, and one without is re-driven once per head commit. With repair disabled (`0`), or a verdict that names no failing check, the stop stays `1` |
| `CI_INFRA_PERSISTED` | 23 | The review converged, and every failing check on the head failed on the infrastructure (a lost runner, or a setup step's network failure, with no code diagnostic) through the drive's re-runs and head moves (`DRIVE_PR_CI_INFRA_RERUNS` per head and `DRIVE_PR_CI_INFRA_HEAD_MOVES` per drive, default 2 each). No CI-repair pass was spent and nothing in the code needs repair. Under `jig dispatch` the dispatcher re-drives it after a backoff that doubles with each consecutive such stop, and tells a person once the stops outlast its re-drives |
| `FORGE_RATE_LIMITED` | 24 | A read of the drive met the forge's spent rate limit for its credential: the report names the reset (`rateLimit.until`), and nothing more is sent before it. Never `INDETERMINATE`. `drive.ts` waits for a reset within `DRIVE_PR_RATE_LIMIT_WAIT` seconds (default 30 minutes) and goes on, during attach, between rounds and during the converged CI watch; past that it stops with this exit, the reset recorded on its stop, and under `jig dispatch` the dispatcher re-drives it after the reset, on any account, without a person |
| `TAKEN_OVER` | 20 | Another clone took the drive over: a takeover claim in force, newer than this driver's own, was on the PR at a [ledger beat](https://github.com/jig-harness/jig/blob/hub-1.0/GLOSSARY.md#ledger-beat) or a round boundary, and the driver ended its running pass and started no other; or this driver's own `--take-over` claim lost to a rival's earlier claim on the same ledger generation. `drive.ts` only. That clone drives now; do not re-arm beside it ([§ Picking up a stopped drive](running.md#picking-up-a-stopped-drive)) |

When the driver passes through the status probe's exit, its log, handoff and
ledger record the probe's state and reason. A pull-request read skipped
because the poll budget expired reports `POLL_BUDGET_SPENT` (exit
`4`), as does an iteration the probe could not start. A request that was
sent and failed keeps its diagnostic, including the failure class or
HTTP status. When the probe stops with exit `1` marked as a read failure,
the dispatcher re-drives it once per pull-request head and hands a second
such stop on that head to a person.

In an [Orca](https://www.onorca.dev) worktree, `drive.ts` shows a stop a
person must settle on the workspace card: a park, a usage-limit stop and
every failure stop (an operational failure, a usage error, the round budget
spent, a failed reviewer check, a head the reviewer skipped, an unworkable
conflict, an unclean converged
worktree, a stall, a recurring pass deadline, CI still red with its repair
passes spent) mark the card unread with the
stop's one-line reason as its comment, the park's question first among them;
on a card still unread, the reason is appended to the comment a person has
not read yet. A converged drive, a closed pull request, a stop a person asked
for and a drive another driver holds move nothing
(`harness:skills/drive-pr/lib/driver/orca-card.ts`). Outside Orca nothing is called, and an
Orca failure only warns; the exit is the stop's own either way.

`CONVERGED` on a PR that is **still an unmarked draft** is not returned as-is:
`drive.ts` marks it Ready first and re-gates once (§ Drafts are driven). Its
witnesses are all sound on a draft — the reviewer that produced them reads
drafts — but reporting "the review loop is done" about a PR that the reviewers
which skip drafts have never seen, and never would while it stays a draft, is a
false terminal reached from the one direction the round loop has no hook in: a
drive that converges on its first gate never runs a pass. When that transition
happens, the drive keeps going until the reviewers `review.draft_skipping_reviewers`
names have reported on the head (or its bounded wait, `DRIVE_PR_READY_REVIEW_WAIT`,
expires and the drive exits `4`), works what they post like any other round's
findings, and only then reports convergence. The same wait applies to a re-armed
drive on a Ready PR whose named reviewers have not run since the last Ready mark.

If the Ready-mark lease is held by another driver at that moment, `drive.ts`
does **not** report [`CONVERGED`](../../../protocol/drive-exits.md) either: `claimed-by-other` is not proof
the transition completed, and if that other driver dies holding it the PR stays
draft forever with nothing left to retry it — exactly the false terminal this
whole mechanism exists to eliminate. It reports [`NOT_SETTLED`](../../../protocol/drive-exits.md) instead, so an unattended
wrapper re-runs the drive rather than treating a still-unmarked draft that the
draft-skipping reviewers have never seen as "safe to merge". The lease is a lease: it expires on its own, and a later run
either takes the transition over or finds the other driver already finished it.

It sits **behind** the clean-worktree gate, so a drive that stops with [`WORKTREE_UNCLEAN`](../../../protocol/drive-exits.md) while the PR is still owed the transition leaves it a draft. It never
*reverts* a Ready PR: `mark-ready.ts` runs at the end of every completed round
from the round `pull_requests.mark_ready` declares (default `1`) and is durably
once-only, so a drive that has completed that round has already marked the PR,
and [`WORKTREE_UNCLEAN`](../../../protocol/drive-exits.md) on a later round leaves it Ready with an unclean worktree behind
it. So the PR is still a draft when no completed round has reached the
declared one (convergence before it, including at the very first gate), when
the repository marks Ready only at convergence (`converged`), or when it never
does (`never`, or a drive started with `--keep-draft`, which skips
`mark-ready.ts` however many rounds run). In the first two the transition is
still owed; in the last the draft is the requested outcome.
`gh pr ready` spends the one pass per push of the reviewers that skip drafts
on whatever head is current at that instant, and over a
dirty worktree that is precisely the head about to change once the leftovers are
committed — so the drive earns the right to summon anyone only once it can
certify there is nothing left on the floor. Clean up, re-run, and the retry
marks it.

The [drive exits chapter](../../../protocol/drive-exits.md) gives the
non-terminal and error states as well as the terminal states above. Its
session-lease and other-worktree refusals have different remedies; the
[concurrency procedure](round-finish.md#concurrency-who-may-drive-and-who-may-finish-a-hold) explains
how to distinguish their holders. The [terminal-state reference](terminal-states.md)
gives the evidence behind each verdict.

### CI between review rounds

**exact** — Keep the hold ownership, exact-head witnesses, and repair routing prescribed here.

The required checks are the repository's `ci.required_checks`, by default the
checks its base branch's protection requires (`shared/drive/ci-policy.ts`).
Without a hold label (`ci.hold_label` unset) every push runs full CI: the
hold steps below print `disabled` and do nothing, and at convergence `drive.ts`
waits for every required check to complete on the exact head, then requires
the overall non-reviewer CI verdict to be green before it writes the
PR-global `verifiedSha` or certifies convergence.

With a hold label, the PR-open head runs full CI. Before the first
intermediate fix push, `finish-round.ts` waits until every required check has
completed, adds the label, and records the resulting GitHub timeline-event id.
Until the label is first added, a required check whose newest run is a
completed skip (a label event's run on a pipeline that skips the required job,
a nonconforming shape [M13](https://github.com/jig-harness/jig/blob/main/modules/M13-pipeline-economy/README.md#7-hold)
forbids: a conforming mirror runs the required check and repeats the newest real result) is judged by its newest run that is not a skip: a queued or
running run is still waited for, a cancelled one is left to the cancelled-run
recovery, and a check with only skipped runs keeps the wait. After a release,
completed skips are looked past only to a successful run that started after
the release and above the check-run watermark (each label change adds a newer
skip on a repository whose CI mirrors results on label events); otherwise the
newest run is judged, a held run never witnesses, and a skip is never
complete. The final-CI proof, the verified-state check and the precondition
for re-adding the hold read the same rule.
When no hold label is live or owned and the checks the hold waits for have
not completed, `ensure` reads the PR's mergeability. GitHub runs no
`pull_request` CI on a PR that conflicts with its base, so on a `CONFLICTING`
answer `ensure` prints `conflicting` and the push goes ahead without the
label; the push that clears the conflict runs full CI. An `UNKNOWN` or
unreadable answer keeps the wait (exit `4`), and a label that is live or mid-recovery
is handled before that read.
A required check with no run on the head at all (no check run, no commit
status, and no workflow run on the head still to finish) 15 minutes after
the head's push (its earliest run) and 5 minutes after its last workflow run
finished never completes: `ensure`
parks `missing-required-run` for a person, naming each such check and the
workflow whose job reports it, or `unknown` when the head's workflow files
name none or several, prints `missing-required-run` and exits `8`, which
`finish-round.ts` reports as `HITL_PARKED`. When the commits about to be
pushed change `.github/workflows/`, it prints `workflow-change` instead and
the push goes ahead unheld, so the change can start the check. A head
nothing has run on yet keeps the wait.
A required check whose runs on the head that count (every run before the
hold is first added, the runs after the release before it is re-added) are
all completed skips, with nothing newer queued or running, never completes
either: no event starts a real run there. `ensure` then reads the head's
commit statuses, its workflow runs and its check runs again. It keeps the wait
(exit `4`) while a workflow run on the head is still to finish, when one of
those reads fails, or when they newly show a failed required check, whose
repair the next `ensure` lets through unheld. Otherwise, when the commits
about to be pushed change `.github/workflows/`, it prints `workflow-change`
and the push goes ahead unheld; else it parks `skipped-required-run`, naming
each such check, its newest skipped run and the event behind it, and giving
M13's mirror run and the command that fetches and runs the
workflow-convention lint, prints `skipped-required-run` and exits `8`.
The hold label is a CI cost setting, not a signal to the drive. A live label
this drive holds no record of (one an earlier run lost track of, a drive that
died left, or anyone else added) is adopted: `ensure` records its newest
`labeled` event as the drive's own and prints `adopted` on retries too.
Adoption needs no check runs; release captures its own watermark. The push goes
ahead under it. A person stops a running drive with
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --stop <PR>`.
The dispatcher's `jig:hold` label prevents new launches and re-arms;
the CI hold label only saves CI.
The repository's synchronize workflows are expected to honour the label: they
skip their expensive jobs while a required check fails or is cancelled, so the
held head is visibly non-green rather than falsely mergeable; the posting
reviewer continues independently.

At reviewer convergence, `drive.ts` removes the label only when that same
labelled event is still the newest transition of the label; a label someone
re-added since is adopted the same way first, then removed. Removing the owned label fires every workflow's `unlabeled`
trigger. The drive waits for successful exact-head required checks whose
starts are no earlier than that server-side unlabeled-event timestamp and whose
run ids exceed the pre-unlabel watermark. It then requires the overall
non-reviewer CI verdict to be green before it writes the PR-global
`verifiedSha` or certifies convergence.

**When a drive stops or parks before convergence**, one rule governs every
active hold while the driver still owns the pull request:

- **Released on stop** through `ci-hold.ts`'s guarded `release` against the live
  pull request head and its recorded transition (when the label is already
  absent, an ordinary `held` record invokes nothing and an interrupted
  `releasing` record is reconciled without removing a replacement label):
  parks ([`HITL_PARKED`](../../../protocol/drive-exits.md),
  [`QUOTA_PARKED`](../../../protocol/drive-exits.md)), error stops
  ([`INDETERMINATE`](../../../protocol/drive-exits.md),
  [`UNSUPPORTED_CLI`](../../../protocol/drive-exits.md), uncaught driver errors
  and thrown refusals), and person-facing stops
  ([`MAX_ROUNDS`](../../../protocol/drive-exits.md),
  [`REVIEWER_FAILED`](../../../protocol/drive-exits.md),
  [`STALLED`](../../../protocol/drive-exits.md),
  [`PASS_DEADLINE`](../../../protocol/drive-exits.md) when locks are not
  retained, [`MAILBOX_STOPPED`](../../../protocol/drive-exits.md),
  [`MAILBOX_PAUSE_TIMEOUT`](../../../protocol/drive-exits.md),
  [`PUSH_HOLD_TIMEOUT`](../../../protocol/drive-exits.md),
  [`REVIEW_SKIPPED`](../../../protocol/drive-exits.md),
  [`CI_REPAIR_SPENT`](../../../protocol/drive-exits.md), and
  [`CI_INFRA_PERSISTED`](../../../protocol/drive-exits.md)). If the live head
  cannot be read or the guarded release is not confirmed, the stop falls back
  to the kept-hold record below without changing the drive's exit code.
- **Kept with a reason** in the drive's stop record, beside the head and label
  transition its release must name. The handoff file and `drive-status.ts`
  (`ciHoldKept` in `--json`, and standard error in plain mode) show the reason
  and the guarded release command built from that record; so does the drive
  ledger, unless the command holds text a comment would alter or redact, when
  it points to those two instead. `drives --doctor` shows the reason but never
  takes its recovery command from the record: it recommends a release only
  when its own evidence establishes one. A hold is kept when locks are retained
  over an unwitnessed pass (the stop record is then written although the ledger
  stays running), on signal shutdown, on a person's `--stop` (which records it
  as it publishes the stop), when settling the hold fails unexpectedly, when
  the forge rate limit is spent
  ([`FORGE_RATE_LIMITED`](../../../protocol/drive-exits.md) or a fenced forge
  limit), when the check-runs listing could not be read whole
  ([`CHECK_RUNS_UNREADABLE`](../../../protocol/drive-exits.md)), when the pull
  request conflicts with its base
  ([`PR_CONFLICTING`](../../../protocol/drive-exits.md)), on short-horizon
  automatic re-arm stops ([`NOT_SETTLED`](../../../protocol/drive-exits.md),
  [`WORKTREE_UNCLEAN`](../../../protocol/drive-exits.md),
  [`PASS_PERMISSION_REQUIRED`](../../../protocol/drive-exits.md)), when the
  hold is an interrupted acquisition (`acquiring`) or an adopted hold
  (`adopted: true`), or when the stop already failed a CI-hold release.
- **Left untouched** (no label mutation and no kept-hold record): dry runs,
  closed or merged pull requests
  ([`PR_NOT_OPEN`](../../../protocol/drive-exits.md)), convergence
  ([`CONVERGED`](../../../protocol/drive-exits.md)), and ownership-loss or
  lock-refusal stops ([`TAKEN_OVER`](../../../protocol/drive-exits.md),
  [`SINGLE_INSTANCE_LOCK`](../../../protocol/drive-exits.md),
  [`DRIVE_HELD_BY_OTHER_WORKTREE`](../../../protocol/drive-exits.md), or a
  compromised or displaced driver).

**A red verdict there is a repair round, not a stop**. Up to
`drive.ci_repair_rounds` times per head and failing check (default 2;
`DRIVE_PR_CI_REPAIR_ROUNDS` sets it for one run and wins), the driver dispatches a
`ci-repair` pass (§ 0) and re-gates from the top afterwards, because a repair
that pushed moved the head and staled every piece of evidence gathered under
the old one — the reviewer's stamp included. Only a verdict naming failing
checks positively (`failing: …`) spends budget: `cancelled:`, `unknown:` and an
unreadable report are absences of evidence, not evidence of failure, and a
CI-repair pass handed neither a run nor a check name has nothing to work from.
Before charging a repair, the driver retries each failed workflow's failed
jobs once per head and check (`ci.rerun_failed_once`, default `true`). A
shared workflow cannot repeat a check already retried on that head. The
forge confirms the run completed on the unchanged head and that the pull
request remains open without the CI hold. A held event, unreadable workflow
provenance or a commit status gets no automatic retry. Infrastructure
failures keep their separate recovery path below. The driver log and ledger
record the workflow retry or the charged repair with its head and check names.
After an accepted retry, the driver waits for a newer completed run attempt,
then gathers CI evidence again. An unchanged or unreadable attempt cannot
spend a repair or certify convergence. The wait uses
`DRIVE_PR_FINAL_CI_WITNESS_POLLS` (180 polls when that setting is `0`) and
stops with [`INDETERMINATE`](../../../protocol/drive-exits.md) if no completed replacement appears.
A `ci-repair` pass that stood down because review work appeared (§ 0) is
not charged when the driver's own read of the unchanged head finds that work
too (`ROUND_READY`): the next round is the review round.
A `ci-repair` pass that ends with a non-zero exit, a deadline kill included,
is charged, and the driver then reads the pull request. When it is no longer
open, the drive stops with [`PR_NOT_OPEN`](../../../protocol/drive-exits.md).
When the pass moved its head, the driver gates the new head as after an exit
`0`. When the head did not move, or cannot be read, the drive stops with
[`INDETERMINATE`](../../../protocol/drive-exits.md) for `/jig:fix-ci` by hand;
once the budget is spent on that head, the diagnosing session below runs
instead. A pass whose termination or cleanup could not be confirmed always stops
the drive with `INDETERMINATE`, without that read.
Once each failing check's repair budget is spent, the drive starts one
`ci-diagnose` session on that head (§ 0); it stops with
[`CI_REPAIR_SPENT`](../../../protocol/drive-exits.md) when that session could not complete the repair; the handoff
carries the diagnosis and the tracker issue or park its receipt names, and
neither when the receipt was missing or invalid or the session stood down. With repairs disabled (`0`), it stops with [`INDETERMINATE`](../../../protocol/drive-exits.md)
after any enabled retry. A different check or head has a fresh repair budget.

**Held and advisory failures spend no automatic repair pass.** While the live
CI hold label is present, a held-head check in M13's shape, or named in
`ci.hold_sentinels`, reads as `held: …`, never green. Releasing the label
restores ordinary failure handling. The lists come from the base branch;
a stacked base cannot add names outside the integration branch's policy.
When the converged head's only failing checks are in `ci.advisory_checks`,
the driver parks once per head and check set under `reviewer-posture`
([`HITL_PARKED`](../../../protocol/drive-exits.md)), with **Fix the finding**, **Waive it**, and **Leave it to me**.
A person's structured fix answer authorizes one repair attempt, retained
across re-arms. Authorization is consumed before dispatch; a stop in that
window can leave it spent without a pass, and requires a person to recover
rather than an automatic retry that could duplicate work. A waiver records their judgment on the pull request; required
checks and certification still apply. Mixed failures target repair at the
non-advisory checks. When `autonomy.park_classes` omits `reviewer-posture`,
`ci.advisory_checks` has no effect and the configuration check warns.

**A failure of the infrastructure is re-run, not repaired.** Before it spends a
repair pass, the driver reads each failed run's failed-step log against the
rule `fix-ci` shares
(`shared/ci-infra.ts`): a job failed on the infrastructure when its runner was
lost, or every failed step is a setup step (the job's set-up, a checkout, a
tool download or install, a cache restore, a tool's initialisation) that failed
on the network (an HTTP 5xx, a timeout, a reset or refused connection), and its
log prints no code diagnostic. Anything ambiguous is the code's. When every
failing check reads that way, the driver re-runs the run's failed jobs, at most `DRIVE_PR_CI_INFRA_RERUNS` (default 2) times per head
and never a run created under the CI hold's label; when the forge refuses the
re-run (it does for a default-setup code scan) or the re-runs are spent, it
moves the head: it merges the base when the branch is behind it, and otherwise
pushes an empty commit, `ci: re-run checks after an infrastructure failure`, at
most `DRIVE_PR_CI_INFRA_HEAD_MOVES` (default 2) times per drive. It re-gates;
a local base merge goes through a validated review round before its push,
then the driver waits for checks as usual. The CI-repair budget does not move. Past both bounds it stops with [`CI_INFRA_PERSISTED`](../../../protocol/drive-exits.md). A commit status, a
check no failed-run log names, or a log that cannot be read is left to the
repair path.

Infrastructure retry budgets accept integers from 0 through 100; invalid or
excessive values use the default. A base-sync refusal or unreadable report
stops recovery without an empty commit. A successful local base merge is
handed to the next review round, which runs the configured validation plan
before pushing it through `finish-round.ts`. Log classification keeps each
failed job tied to its workflow run and rejects unplaced negative evidence.
An empty recovery commit must retain the reviewed parent and tree; a changed
head or tree stops its direct push and needs a validated review round.

**A cancelled check is waited for, never repaired and never passed.** It says
nothing about the code, so the verdict reads `cancelled: …`. That covers only a
check concluded `cancelled`; another failed job in the same cancelled run
still counts as failing. Once a run of the same workflow on this head, started no
earlier, has completed with a result (for a re-run, from its latest attempt, or
carried from an earlier attempt by a job that started no earlier than the
cancelled run), the cancelled run's checks no longer count, under whatever name
they carry, except that a failed check stays when the replacing runs report its
name only as skipped, and a cancelled job stays when the replacing runs report
its name only as skipped without any of them completing successfully, or report
a plain name only under prefix-extending names (`tests (1/2)` for `tests`) and
any of them has no result. A successful replacing run's skip of an ordinary
cancelled job replaces it by exact name or by matching expanded legs of an
unexpanded matrix template, because that run left the job out by design; a
replacing run that failed, was cancelled or never started does not, nor does a
retained skip from an earlier attempt of a partial re-run. Every known matrix
leg needs a report, including legs that share a name in the cancelled run. A
skip leaves a timed-out job or a cancellation that occurred after a standing
recovery request in the verdict. Recovery waits to check timeout annotations
while the workflow is running. If the annotations listing is incomplete or the
recovery record is unreadable, the skip leaves the cancellation in the verdict.
The event that started either run does not matter. A failure beside a cancelled
check is still a failure, and reads `failing: …`.
When every failing check is a job of a run that concluded
`cancelled` (an always-run aggregator fails when a job it needs was cancelled),
no commit status fails beside them and a cancelled job in them is unreplaced,
the drive recovers that run as it
recovers a cancelled check, below, before any retry or CI-repair pass; a real
failure comes back from the re-run in a run that is not cancelled, and is
repaired then. With no active run of the same workflow on this head,
the drive observes a 30-second grace period, then requests one re-run per
head. Its SQLite claim survives re-arms and is recorded before the request.
The drive keeps polling during the grace period and re-run; unrelated pending
workflows do not hide a cancellation. It never replays an event created under
the CI hold. A refused or unconfirmed request parks `cancelled-ci`. A read
of the recovery (the head's check runs, its workflow runs, the pull request
and its hold) that fails in a way waiting can clear is sent once more, except
under a rate limit; still failing, the drive stops with `NOT_SETTLED` (exit
`4`), naming the read and its failure class, for the line to re-arm, and a
claim whose re-run was not requested is given back. The watch after a
converged stop keeps polling instead. After
a request the drive judges the runs it re-ran, not the cancelled runs it finds
again: it waits while a new attempt of one, or a run of its workflow, is
going, and parks when one of them has no new attempt or result ten minutes
after the request, naming those runs and what it saw of each. A cancelled
run of the same workflow that existed when the re-run was requested, as a
label event's run its concurrency group cancelled, is answered by the
re-run's result; a run cancelled after the request, or of a workflow the
request did not cover, is requested once on its own. The park
carries a framed decision and stops with [`HITL_PARKED`](../../../protocol/drive-exits.md). The doctor names the run and recovery.
A person's answer choosing "Re-run safely" (or approving it), with no note
conditioning it, grants the head its park names one more re-run when the
re-arm consumes it: the drive repeats the same checks, requests the re-run
and waits for its replacement, and a later park says the granted re-run was
spent. A grant re-runs only what the last re-run left without a result. An
answer arriving while a claim younger than a minute may still be in flight
stays pending, and pays for the next request once that re-run is judged
without a replacement.
A cancellation a label write caused is re-run outside that budget: a first
attempt the forge created within 30 seconds after a label other than the CI
hold's was added or removed on the pull request, or a run of the same workflow
whose latest attempt was still in flight when such a run arrived, which the
workflow's concurrency group then cancelled. The drive's own state labels start these
runs whenever it is armed or re-armed, and a person's re-run of a parked run
is often their casualty. The drive waits 31 seconds after the latest label
write, claims each attempt's one re-run in SQLite, requests it after the same
head and CI-hold checks and waits for its replacement; an attempt still
cancelled 60 seconds after its request, or one that may not be replayed, falls
back to the head's budget. A run's next attempt is never label-started, so one
label write never answers for a run twice.
A successful replacement clears that operational park. Intentional held-run
cancellations are left for the hold release at convergence. An older
passing run never answers a cancelled check, which is what keeps a held run
that cancels itself blocking the merge.

**A job stopped at its time limit is a failure, not a cancellation.** The
runner stops a job that runs past its `timeout-minutes` and the forge
reports it `cancelled`, with an annotation on its check run saying it
"exceeded the maximum execution time". Before recovering a cancelled job
whose check run has a positive or unknown annotation count, the drive reads
its annotations (one request per page, once per driver process) and classes
a job with that annotation as a
[timed-out job](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md): its run is never re-run, counted
against the head's re-run or parked `cancelled-ci`, since a re-run stops at
the same limit, and the other cancelled jobs of that run (a matrix's
siblings) go with it. On the final CI the drive starts a CI-repair pass for
it as for a failing check, from the same budget and, once that is spent, with the
same diagnosing session before any `CI_REPAIR_SPENT` stop, and names the job, its limit and its
run time in its log and in the pass's detail: "job `test` ran 30m 4s and
stopped at its 30-minute limit (timeout-minutes)". Other cancellations on
the head still take the recovery above on the same poll; once the drive is
at the final CI, a re-run they request does not hold up the repair, and a
park or stop they end in ends the drive first. Before a round's pass the
drive logs a timed-out job and goes on, but still waits for a re-run of
another cancellation that is going, and repairs afterwards. A timed-out
check the repository lists in `ci.advisory_checks` takes the advisory
decision first, as any failing check does. A timed-out job beside a failure
in a run that was not cancelled is named to the repair too. A run of the
timed-out job's workflow still going on the head (a queued re-run of it) is
waited for, as any replacement is.
A cancellation the annotations do not attribute to a time limit (none
carries that message, or they could not be read) is a cancelled check.

**The "still waiting for a witness" poll is bounded**, at
`DRIVE_PR_FINAL_CI_WITNESS_POLLS` × 10s — 30 minutes by default, `0` to wait
forever. This is elapsed time on one head, independent of poll count; a new
head or a fresh required-check witness starts a new wait. Unchanged final-CI
signal probes back off from ten seconds through twenty and forty to sixty
seconds between observation starts. Activity or an unreadable signal clears
the wait cache and restores responsive probing. The mailbox runs first and keeps
its ten-second idle cadence, as does the provisional-decision sweep. A
complete round-boundary takeover read defers the next to the first checkpoint
at least sixty seconds later. An unread listing is retried at the next
checkpoint, and the driver log names why it was rejected once per run of
rejections for the same reason. The pre-pass and ledger-write claim checks are not paced: each reads the listing again, revalidated page by page.
These are scheduling bounds: an
in-flight helper adds its configured deadline and a GitHub rate-limit hold
remains authoritative. Age and witness expiry force fresh evidence before
any terminal verdict; no cached wait authorizes success, a push or a launch.
When the exact head has zero workflow runs and a required check is still
missing a grace after this drive began waiting on it, whatever the aggregate
verdict reads, the drive parks `missing-required-run` with a fresh-push
recovery command. It stops with [`HITL_PARKED`](../../../protocol/drive-exits.md).
After the hold's release, a required check whose runs since the release are
all completed skips parks `skipped-required-run` the same way, once every
workflow run on the head finished. A failed post-release required check run
or a failed required commit status keeps the existing repair path. The
existing witness deadline still bounds the wait while a workflow runs or a
read fails.
A required check whose fresh run completed `skipped` is *passing* to the
aggregate verdict and *no witness at all* to the exact-head check, and nothing
later turns a skipped run into a successful one. The drive reports [`NOT_SETTLED`](../../../protocol/drive-exits.md) there
(retry-safe, not terminal) naming the rerun as the fix, rather than sleeping
until a human notices. The red half of that same shape — a
`detect-changes` failure cascading its dependents into `skipped` — is decided
by the fresh verdict above, which is read *before* the freshness exit code
rather than behind it.

**The final status re-read sees what the gate saw, and its re-gates are
bounded.** After the fresh CI evidence, `drive.ts` reads the status once more
with the drive's own `--bots-only`, `--no-head-sync` and inherited head. A
re-read on the reviewed head that is not `CONVERGED` re-gates at most
`DRIVE_PR_FINAL_REGATE_LIMIT` times in a row (default 3), then stops with exit
`1` naming what the re-read saw ([terminal-states.md](terminal-states.md)
§ The final status re-read). A moved head re-gates uncounted.

**An unproven CI-hold removal is bounded too.** When GitHub accepted the
removal but a proof or recovery read remains unreadable while its `releasing`
record remains, the driver retries at most `DRIVE_PR_RELEASE_PROOF_ATTEMPTS`
times in a row (default 3; `0` stops on the first). It then stops with exit
`1`, retaining the record so a later drive can reconcile the removal without
assuming it happened.

If another actor removes the hold, the drive preserves the strongest
check-run watermark it can prove and treats the removal as external. GitHub
timeline timestamps have one-second precision, so those external releases
require check starts strictly after the removal timestamp; a legitimate
same-second run must be rerun rather than accepted ambiguously.

Ownership is limited by GitHub's audit identity: timeline events expose the
login, not the client or session that made a label mutation. A human using the
same GitHub login as the driver during the narrow mutation window is therefore
indistinguishable from the driver. Use a dedicated automation identity when
that concurrency must be ruled out; all transitions by another login, and
observable remove/re-add sequences by any login, remain protected.

The [drive exits chapter](../../../protocol/drive-exits.md) gives the distinct
exit meanings of `drive-status.ts` and `drive.ts`. Read a code against the
script that produced it, or read `state` from the `--json` report, which
is unambiguous either way.
