---
name: drive-pr
description: "Arm unattended PR review loop."
allowed-tools: Read Edit Write Grep Glob Agent Bash(gh *) Bash(git *) Bash(bun *) Bash(linear *) Bash(test *)
---

# Drive a PR to a verified terminal state

`/jig:resolve-review-comments` works **one round**. This drives the
**whole PR** (pull request): rounds until exactly one terminal state, each
reported explicitly and machine-readably, and none of them decided by an agent
remembering to double-check.

Triage semantics are **not** redefined here: outcomes, the rubric, the
arbiter and the deferral protocol are canonical in sibling references — open
only the document and section a finding needs, never all three up front:
[`resolve-review-comments`](../resolve-review-comments/SKILL.md) for
single-round reply mechanics, its
[triage rubric](../resolve-review-comments/references/triage-rubric.md) when
evaluating or contesting a finding, and its
[deferral protocol](../resolve-review-comments/references/deferral-protocol.md)
only when deferring a finding. This skill adds the *loop*. It
implements [M7 — PR lifecycle & review](https://github.com/jig-harness/jig/blob/main/modules/M7-pr-lifecycle-review/README.md).

This file is the operative loop. Each step's full text, its rationale and
its recovery detail are one hop away under `references/`, linked from the
step. Upstream, [`/jig:do-item`](../do-item/SKILL.md) opens the PR and arms
this drive; a person, or the dispatcher under a
[delegated merge policy](../../CONFIGURATION.md#delegated-merge), merges.
A branch that conflicts with its base goes to
[`/jig:resolve-conflicts`](../resolve-conflicts/SKILL.md) (§ 5).
The human page is [README.md](README.md). Before changing this skill, read
[references/consistency.md](references/consistency.md).

### Read first: a pass of a running drive

**exact** — Settle your role here, before anything else in this file.

When `$DRIVE_PR_TARGET` is set, you are a **pass**: one round of the drive
already running on that pull request, started by its driver, whose process
id `$DRIVE_PR_SESSION` holds. The driver's prompt says so after the skill's
invocation. The invocation's words are the ones an arm uses too, but you are
not arming, watching or handing off a drive:

- A drive, lock or lease you find on this pull request that
  `drives.ts` (or a lock refusal) classifies `self` is your own driver,
  not a competing drive. That classification is authoritative: it checks the
  host, the process namespace and the driver's start time as well as the pid,
  so never judge by a matching pid alone. Never stand
  down for it, arm another or stop it. Any other live drive on this pull
  request is a competitor: stop, as § 6's exits `11` and `13` say.
- Finish the round yourself, in this turn: work the findings (§ One round),
  commit, merge the base when § 5 says so, push through `finish-round.ts`
  (§ 6), reply to or park each finding, and end with the round report
  (§ 8). Unpushed commits in this tree are yours to push now, not a later
  pass's.
- A round with work to do that ends without a commit, a push, a reply or a
  park says which of these it could not do and why: the step, its exit
  code and the state it printed, in its round report and in the end of the
  handoff narrative (§ 8). The driver's stall stop prints the narrative's
  end; the round report reaches the closing report only.

Then read § Driver pass before § 0. Without `$DRIVE_PR_TARGET`, § Entry mode
decides what this invocation is.

### Paths and working directory

`${CLAUDE_SKILL_DIR}` in the commands below stands for the absolute path of the
directory containing this `SKILL.md`. Claude Code fills it in. In any other
harness, replace it with that path yourself before running a command: a shell
would expand the unset variable to an empty string. The reference files under
`references/` write the same directory as `<skill-dir>`.

This skill's scripts run in Jig's
[standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
a program installed apart from this plugin. `runtime/standalone-harness.ts`
in the commands below starts it, with the script's name after `skill drive-pr`;
`drive.ts` in this text is the script `drive`, and a path starting with
`harness:` is in the harness's source. Exit `4` from that command before the
script starts means the harness is missing or cannot be trusted: its message
says how to install it, and nothing here runs without it.

Run every command from the root of the repository whose pull request you are
driving. Never `cd` into the skill directory: the scripts find the repository
and its configuration from the working directory.

The repository's values (reviewer, base branch, validation plan, change-area
catalog, draft handling) are optional fields in `.config/jig.yaml`, each with
a default: [README.md § Consumer configuration](README.md#consumer-configuration).
In a driver pass, use the [base branch configuration](../../CONFIGURATION.md#configuration-a-drive-reads-from-the-base-branch)
for reviewer evidence, required checks and local validation.
The scripts' runtime, timing traces and how a draft is driven and marked Ready are in
[references/states.md](references/states.md).

## Terminal states

**exact** — Interpret exits against the producing script and its authoritative state report.

The [drive end states and exit codes](../../protocol/drive-exits.md) chapter
is the contract; this table is its held operational restatement, and
[references/states.md § Terminal states](references/states.md#terminal-states)
gives each state in full, with CI between rounds;
[references/terminal-states.md](references/terminal-states.md) gives the evidence
behind each verdict. `PASS_DEADLINE`,
`QUOTA_PARKED`, `MAILBOX_STOPPED`, `MAILBOX_PAUSE_TIMEOUT`,
`PUSH_HOLD_TIMEOUT`, `TAKEN_OVER`, `CI_REPAIR_SPENT` and `CI_INFRA_PERSISTED`
are `drive.ts`'s own exits, never in the status report.

| State | Exit | Meaning |
|---|---|---|
| `CONVERGED` | 3 (`drive.ts`: 0) | Reviewer evidence on this exact head (where one is configured), zero unresolved threads and summary-only findings; `drive.ts` also needs green exact-head CI and a clean worktree (else exit 12) |
| `PR_NOT_OPEN` | 5 | Merged or closed, detected before any push |
| `HITL_PARKED` | 8 | Everything open awaits a person, or the structural-churn park holds (§ 3) |
| `PR_CONFLICTING` | 9 | Conflicts with its base, nothing left to work, conflict-repair budget spent |
| `REVIEW_SKIPPED` | 22 | The reviewer skipped this head and no earlier review is shown to cover it |
| `CHECK_RUNS_UNREADABLE` | 25 | The head's check-runs listing hit its deadline or page bound |
| `PASS_DEADLINE` | 15 | The pass deadline recurred past its restart budget, or a kill could not be witnessed |
| `PASS_PERMISSION_REQUIRED` | 26 | A headless pass stopped on a tool request for input |
| `QUOTA_PARKED` | 16 | A usage wall beyond the sleep bound, or an account refusal; not a loop failure |
| `MAILBOX_STOPPED` | 18 | A mailbox `stop` ended the drive at a round boundary |
| `MAILBOX_PAUSE_TIMEOUT` | 19 | A mailbox `pause` outlived `$DRIVE_PR_PAUSE_MAX_SEC` |
| `PUSH_HOLD_TIMEOUT` | 27 | A mailbox `hold-push` outlived the same wait after a pass's push was refused |
| `CI_REPAIR_SPENT` | 21 | CI repair and the diagnosing session pushed no repair on the failing head |
| `CI_INFRA_PERSISTED` | 23 | Every failing check failed on the infrastructure through the re-runs |
| `FORGE_RATE_LIMITED` | 24 | The forge's rate limit outlasted `DRIVE_PR_RATE_LIMIT_WAIT` |
| `TAKEN_OVER` | 20 | Another clone took the drive over; do not re-arm beside it |

## Running it

`drive.ts` runs the loop: one headless pass per round, the gate between
rounds, its locks and leases, budgets and restarts. Its options, limits and
how to pick up a stopped drive (re-arm, take over, answers to parks) are in
[references/running.md](references/running.md), § Picking up a stopped drive
among them. Arm it as § Arm says; never start a second driver.

## Entry mode: arm the driver, or work one round (decide first)

**exact** — Route by the documented environment/flag table before running a round.

An explicit request to release a stranded CI hold is recovery, not an arm:
follow [README.md § Recovering a stranded CI hold](README.md#recovering-a-stranded-ci-hold)
and [references/entry.md](references/entry.md#entry-mode-arm-the-driver-or-work-one-round-decide-first),
and arm nothing. Decide before anything else runs, before § 0 and the gate,
whose `--bump-attempt` takes the session lease (§ 1):

| Signal | Mode | What you do |
|---|---|---|
| `$DRIVE_PR_TARGET` set | **Driver pass** | You are one round of a running drive. Read § Driver pass below first — it carries the never-background prohibition — then work one round, § 0 onward. Nothing else in this section applies. |
| `$DRIVE_PR_TARGET` unset, no `--interactive` | **Arm** (the default) | Start the unattended driver (in a terminal tab of its own or in the background, as `do_item.arm_drive` says), report, and stop. Do **not** work a round yourself. |
| `$DRIVE_PR_TARGET` unset, `--interactive` | **One in-session round** | Work exactly one round, § 0 onward, then stop — for a human who wants to steer each round. |

Only `drive.ts` sets `$DRIVE_PR_TARGET`, so no argument can forge or forget it.

### Arm

**exact** — Follow the admission, spawn, observation, and stop sequence; human clearance remains required where specified.

The full procedure, with every exit, is in
[references/entry.md § Arm](references/entry.md#arm).

1. **Resolve the PR** from the argument (number, `owner/name#N` or URL), else
   the current branch's; refuse rather than guess.
2. **Place the drive**: `bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr attach-pr <PR> --place`.
   Exit `0` prints the `tree` to arm in; any other exit is reported and stops
   the arm (`4`: you are a pass, go to § Driver pass).
3. **Refuse an uncleared human checkpoint**: for every issue the PR closes or
   its branch names, apply `/jig:do-item`'s HITL gate; an unreadable one
   fails closed. With a checkpoint and no clearance, add `--mode print` below
   and stop after printing.
4. **Arm the driver**:

   ```bash
   bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill --cwd "<tree>" drive-pr arm-drive <PR>
   ```

   It prints `command`, the driver's one-line start command,
   `bun --cwd <tree> <drive.ts> <PR> --bots-only -- claude --model <model> -p "/jig:drive-pr --bots-only <PR> <pass role>"`,
   and a `status`: `armed`, `already-live`, `unconfirmed`, `spawn`
   (start `command` in the background; in Claude Code with a `timeout` of
   `28800000`), `print` or `failed`. Forward the invocation's drive flags
   (`--keep-draft`, `--max-rounds N`, `--handoff-at …`, `--pass-model M`,
   `--pass-args "W"`, `--targeted-checks`,
   `--no-targeted-checks`) to it.
5. **Check the spawn once, a few seconds later.** On
   exit `11` (single-instance lock), a drive is already live: report the
   holder and do not retry; a `WEDGED` holder or your own session's lease
   has its recovery in [§ Arm in full](references/entry.md#arm). An exit `0` inside the window → the drive already reached a terminal state:
   report it. Otherwise report the drive and its handles, and stop.

### Driver pass: you are headless and one-shot

**exact** — Complete the foreground sequence in this turn; the waiting and recovery protocol is fixed.

A `claude -p` pass has no next turn: a background command's notification is
lost when it exits, and `drive.ts` reads exit `0` as a finished round with the
commit unpushed. Run every step the round depends on to completion within the
turn, and do not stop until `finish-round.ts` returns.

Never use the Bash tool's `run_in_background` in a driver pass — not for the
commit, not for `finish-round.ts`, not for validation. For a step that can
outlive the per-call ceiling, use the **foreground wait**: launch once, then
wait as often as the ceiling requires, inside this turn. Forward the round's
own flags (`--bots-only` when the round is driven `--bots-only`):

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr foreground-wait launch -- bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr finish-round --bots-only
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr foreground-wait wait
```

`wait` exits `0` (done), `30` (failed; `command-exit: N` keeps its status),
`20` (still running: call `wait` again) or `21` (runner lost). Never call `launch` to resume a wait. Only on exit `21`, after checking whether
the step already took effect, may it be relaunched. Under Codex, `launch`
refuses: use Codex's own `exec_command` session.

When `$DRIVE_PR_PASS_NOTICE` is set, read it before § 0: it names what the
pass inherits (a restart, unpushed commits, a takeover, human answers) and
what this round does about it, as the table in
[references/entry.md § Driver pass](references/entry.md#driver-pass-you-are-headless-and-one-shot)
says. Every driver pass ends with its round report (§ 8).

### Autonomy: what the pass decides without a person

**exact** — Read the level at each decision point; act on the column it names.

Read the level afresh before each decision, never once per round, with
`bun "${CLAUDE_SKILL_DIR}/../../shared/autonomy.ts"`, and act on the column it
names in [references/entry.md § Autonomy](references/entry.md#autonomy-what-the-pass-decides-without-a-person).

## One round

Each step names its command and the decisions only an agent makes; the step's
full text is linked. Steps 0 to 2:
[references/round-gate.md](references/round-gate.md); 3 and 4:
[references/round-triage.md](references/round-triage.md); 5 to 8:
[references/round-validate.md](references/round-validate.md), with the
finish's ordering in [references/round-finish.md](references/round-finish.md).

### 0. Check the dispatched task

**exact** — Match the dispatched task to the fresh gate result before acting on it.

Unset `$DRIVE_PR_ROUND_TASK` means an ordinary review round: start at § 1.
Set, it names a repair round (`ci-repair`, `ci-diagnose`,
`conflict-resolve`, `backlog-verify`) whose detail is in
`$DRIVE_PR_ROUND_TASK_DETAIL`; follow
[§ 0 in full](references/round-gate.md#0-check-the-dispatched-task) for it.

### 1. Gate

**exact** — Run the gate first and obey its result; the script owns liveness and convergence.

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr drive-status [PR] --json --once --bump-attempt
```

Proceed only on exit `0`. Anything else is the answer for *this* gate's own
question ("is there new reviewer work") — report it and stop *this round*.
For a driver pass carrying a `WORKTREE_UNCLEAN` notice, exit `3`
(`CONVERGED`) still leaves the requested settlement to do, and in an
interactive round a `CONVERGED` draft may still owe § 7's Ready transition. Read the report's
advisory fields (`reflectDue`, `structuralEscalationDue`, `growthEscalationDue`, `sizeBudget`) for § 3
([§ 1 in full](references/round-gate.md#1-gate)).
Read `staleHolds` too: each thread hold whose recorded round is not the current
one — an unconfirmed hold's `-1` included — re-confirm against its reply on
GitHub and re-record it with `drive-state.ts`'s `hold` verb (after a fresh
ladder verdict for `accepted`) or reconcile it per § 3 before triaging, since
`finish-round.ts`'s `claim-held --kind thread` refuses a stale thread hold only
after the push has landed ([§ 1 in full](references/round-gate.md#1-gate)).

### 2. Enumerate — threads **and** summary-only findings

**exact** — Run both enumerations and preserve enumeration failures and measurement semantics.

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr portable enumerate-threads [PR] [--bots-only]
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr portable enumerate-summary [PR]
```

A failed enumeration stops the round. Never act on a human thread in a
`--bots-only` drive ([§ 2 in full](references/round-gate.md#2-enumerate--threads-and-summary-only-findings)).

### 3. Triage and act

**judgment** — Evaluate each finding against the rubric, scope, and code evidence. The script calls and disposition protocol marked exact below remain binding.

Decide each finding's outcome by the triage rubric, through the decline
ladder (`bun "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill resolve-review-comments triage-ladder`,
its flags in § 3 in full);
the agent's decisions are the outcome, the fix and the reason. Fix what is
accepted, then reply and record in one call:

```bash
bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" --stdin-file .context/scratch/thread-reply.md -- bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr triage-thread <threadId> [PR]
```

A summary-only finding is held through `drive-state.ts`'s `hold` verb as a finding.
**Repeated summary-only findings: no third identical answer; verify, then park.**
Drive state records each fix-dependent summary answer's head and whether its fix
verified against the tree. On a retry at the same head, the trusted comment's
explicit verification marker restores a missing history entry. A re-emitted
finding with verified answers at two distinct heads, or a body-sourced finding
whose verified answer cannot count at its reviewed head, needs another check on
the current tree. If the fix still verifies, park the finding with that history
(`answer-summary-finding.ts` routes verified repeats to
`drive-state.ts`'s `park-verified-finding` verb); if verification fails, it stays
actionable. When
`structuralEscalationDue` is set, step back as
[The structural-churn park](references/round-triage.md#the-structural-churn-park)
says. The intent-chain scope question, holds, moot replies and
crash recovery: [§ 3 in full](references/round-triage.md#3-triage-and-act);
the lease fence on outcome replies:
[references/post-fence.md](references/post-fence.md).

**The change note — only where the repository has opted in.** When
`bun "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill changelog check --base <remote>/<base>`
(the pull request's base, through the drive's git remote: `repository.remote`, else `origin`; it reads the configuration the base holds, not the
branch's own) prints anything
but `not configured` and the pull request carries a change note, an accepted
fix that changes what the pull request does for someone using the released
artifact also updates the note in the same round: its entries, and its
`release:` if the fix moves the bump
([`/jig:changelog`](../changelog/SKILL.md) § Writing a note). A fix that
changes nothing the note says leaves it alone. Where the check prints
`not configured`, the round never mentions a note.

### 4. Park what needs a human

**judgment** — Decide which unresolved question is a person's under the registry's classes and frame that decision; record it with the exact command below.

Park only under the registry's classes
(`bun "${CLAUDE_SKILL_DIR}/../../shared/autonomy.ts" classes`), framing the
decision as a record:

```bash
bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" --stdin-file .context/scratch/park-decision.json -- bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state park [PR] --key <key> --kind <thread|finding> --class <class>
```

Answer forms, unparking and rulings: [§ 4 in full](references/round-triage.md#4-park-what-needs-a-human).

### 5. Sync the base, then validate the cumulative tree — every round

**exact** — Sync, resolve, and run the emitted cumulative plan in that order. Any escalation above the minimum needs stated evidence.

Finish a tree the round inherits first. Sync before resolving the plan, then
run every check it emits. Conflict repair merges the base even on a clean
tree if the fetch succeeds and the base has advanced, as `resolve-conflicts`
Step 1 makes that merge: its pre-merge changelog conversion first where the
repository opted in, then its merge base. In a guarded pass, base sync checks
the forge again before merging, after any changelog conversion.

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr base-sync [PR] --json
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr round-plan [PR]
```

The agent's decision is the verification fit: judge the plan against the
defects it could catch and record the verdict. Exits, conflicts and
installs: [§ 5 in full](references/round-validate.md#5-sync-the-base-then-validate-the-cumulative-tree--every-round).

### 6. Commit, then finish the round with *one* command

**exact** — Commit the validated tree and use the single scripted finish; retain the prescribed ordering and recovery guards.

Commit the validated tree, the message read from a file. Re-read any held
item this pass did not hold against its own finding first. Then:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr finish-round [PR]
```

**In a driver pass, never background either one.** Run the commit and the
finish in the foreground, through the foreground wait (§ Driver pass) where
one can exceed the ceiling. Pass `--bots-only` when the round is driven
`--bots-only`.

That is the whole of step 6. Its exits (`11` and `13` mean another live drive
holds the tree or the PR: stop), its ordering and re-running it after an
interruption are in
[§ 6 in full](references/round-validate.md#6-commit-then-finish-the-round-with-one-command)
and [references/round-finish.md](references/round-finish.md).

### 7. Mark the PR Ready for review

**exact** — Use the once-only scripted transition, subject to the repair-round and keep-draft exceptions above.

From the round `pull_requests.mark_ready` declares, except in a repair round
or under `--keep-draft`:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr mark-ready [PR] --round N --reason "round N completed"
```

Before marking a PR Ready or confirming a prior Ready record, `mark-ready.ts` reads GitHub's closing references and compares them with the issues the pull request delivers. If the merge would close an unrelated issue, the script names it and refuses. Remove the unintended closing references before retrying.

Merge-readiness and Orca's board: [§ 7 in full](references/round-validate.md#7-mark-the-pr-ready-for-review).

### 8. Report and hand off

**judgment** — Write a concise outcome report grounded in this round, then refresh machine state with the exact command below.

Summarise by outcome in the replies' words, opening with the autonomy level.
Record each decision taken without a person (`drive-state.ts`'s
`record-decision` verb), then refresh the handoff; a round that did not push ends
its narrative with the step that refused, its exit and what would unblock it:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state handoff [PR]
```

Under a driver, the last act is the round report, a `closing-report/v1`
record written to `.context/scratch/round-report.json`:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr round-report .context/scratch/round-report.json
```

Fields and limits: [§ 8 in full](references/round-validate.md#8-report-and-hand-off).

## Beyond one round

- [What the loop cost](references/loop-cost.md): the loop-cost reports.
- [Handing off before you degrade](references/session.md#handing-off-before-you-degrade),
  [session-budget honesty](references/session.md#session-budget-honesty),
  [announcing merge-readiness](references/session.md#announcing-merge-readiness)
  and [deadlines](references/session.md#deadlines).

### The level-1 loop

**exact** — With no dispatcher and no hub, a person drives an unmanaged pull
request with the local loop instead of the driver:
`bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill drive-pr drive-local <PR> [--max-rounds N] [--model M] [--pass-args "W"] [--dry-run]`.
Use `--detach` for a local loop that runs in its own session; it reports
whether the loop was admitted.
Each round it reads the pull request and runs one
[round task](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#round-task),
in this order: conflict repair, CI repair, review comments. It publishes the
proposal with the person's own credentials, takes the session lease through
the driver's admission, and checks forge ledger ownership before running a
round task and before each push, reply and thread resolution. An unreadable
ledger or a refused ledger write stops the loop. It honours the mailbox's
`hold-push` before each push and its `pause` and `stop` at each round
boundary, and parks when a review round leaves threads to a person. The
agent uses the current harness unless `--harness` overrides it. Claude Code
reads `drive.pass_args` (or `--pass-args`). Codex uses the host's
`drive.codex_pass_args`. Its exits are the driver's (`0` converged, `5` not open, `6` round
budget spent, `8` parked, `11` or `13` held by another session or tree, `18`
stopped; the script's header lists them all). Its exit `0` means no conflict,
no failed or pending check and no unresolved thread on the head it last
read, not the driver's certified convergence. `harness:skills/drive-pr/round-task.ts` runs one round task from a work-order frame
on stdin, the entry point a dispatcher calls.

### The drive mailbox

**judgment** — Choose the authorized note/directive for the situation; directive enforcement and the exact CLI forms are fixed.

The one way to steer or stop a running headless drive is its mailbox
(`harness:skills/drive-pr/mailbox.ts`): notes and directives (`pause`, `hold-push`, `stop`,
`resume`). Its forms and what the drive does with each are in
[references/session.md § The drive mailbox](references/session.md#the-drive-mailbox).

## Guardrails

Each in full, with its reason: [references/guardrails.md](references/guardrails.md).

- Never declare convergence from a thread count: `drive-status.ts` owns it.
- Never push with a bare `git push`, and never hand-assemble the round
  finish: `finish-round.ts` is step 6.
- Never edit an installed dependency.
- Never unpark unanswered items outside the `wide` exception, and never park
  outside the registry's classes.
- Never resolve an `accepted` thread before its push lands; never answer or
  assert a transparent comment.
- Never keep the held batch in context alone, and never dispatch a held
  finding's external mutation without a live claim.
- Never skip or scale down a demanded verification step on your own.
- Never `APPROVE` or `REQUEST_CHANGES`, and never mark a PR Ready except
  through `mark-ready.ts`.
