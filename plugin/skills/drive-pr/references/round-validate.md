# drive-pr: round steps 5 to 8 in full

## Contents

- [5. Sync the base, then validate the cumulative tree — every round](#5-sync-the-base-then-validate-the-cumulative-tree--every-round)
  - [Verification fit — audit the plan you just obeyed](#verification-fit--audit-the-plan-you-just-obeyed)
- [6. Commit, then finish the round with *one* command](#6-commit-then-finish-the-round-with-one-command)
- [7. Mark the PR Ready for review](#7-mark-the-pr-ready-for-review)
- [8. Report and hand off](#8-report-and-hand-off)

The full text of syncing the base and validating, verification fit, committing and finishing the round, marking Ready, and the round report and handoff. [`SKILL.md`](../SKILL.md) § One round keeps each step's command and decisions. Commands write this skill's directory, the one holding `SKILL.md`, as `<skill-dir>`: replace it with that absolute path before running one.

### 5. Sync the base, then validate the cumulative tree — every round

**exact** — Sync, resolve, and run the emitted cumulative plan in that order. Any escalation above the minimum needs stated evidence.

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr base-sync [PR] --json
```

**Before the plan is resolved, not after** — the plan describes a tree, and a
tree that gains the base branch after the plan was resolved is not the tree
that was planned for.

**A tree the round inherits is finished first.** When the tree already holds
work no earlier pass shipped (uncommitted edits, a merge left open, local
commits), finish that work before this command, in this order:

1. A merge left open (`MERGE_HEAD`) with every conflict resolved: use
   [`/jig:resolve-conflicts`](../../resolve-conflicts/SKILL.md) Steps 5 to 7
   where the repository uses it. Otherwise run the dependency install check
   below without `--before`, run `round-plan.ts` and its checks, and commit.
   The plan compares the open merge against the base its commit will have.
   With a conflict still unresolved, resolve it by that skill from Step 2,
   or abort the merge and start from Step 1.
2. A clean base merge already at HEAD with no successful install outcome
   in this worktree, including a merge inherited from the driver's CI
   infrastructure recovery: run the dependency install check below with
   `--before "HEAD^1"` before validation.
3. Uncommitted edits with no merge open: run the plan over the dirty tree,
   and commit what is sound; discard what is not on purpose.
4. Then run this command, which now meets a clean tree, and the rest of the
   round. `finish-round.ts` pushes the inherited commits with the round's own.

Each of `base-sync.ts`, the plan and `finish-round.ts` refuses the partial
state on its own, by design: the order above is what gets a round past all
three. If the base merge cannot be finished this round, still push the
round's validated commits, so the work is on the pull request, and say why the
merge stopped.

This is a **piggyback, not a cadence**, and the distinction is the whole
design. Pulling the base in "occasionally to stay fresh" is not cheap: each
base merge pushes a new head, which burns a review round against the reviewer's
own wind-down ceiling, and it re-arms the expensive tier — test-box decay is
computed by `git diff` from `<verifiedSha>` against the worktree, so a base
merge drops every file the base touched into that delta. So the script merges
only when every one of these hold, and otherwise exits `0` having changed
nothing, naming which one was missing:

1. the base has advanced;
2. it advanced over a file **this PR also touches** — overlap, never
   commits-behind, because overlap tracks a textual conflict and the
   semantic-breakage class far more often than a raw commit count does. It is
   a *trigger* for the merge attempt, not a proof of safety: a directory/file
   collision or a cross-file semantic conflict can exist with zero measured
   overlap, so skipping the merge on `no-overlap` is a cost-based decision,
   not a guarantee that nothing would have conflicted;
3. this round is **already going to push** — uncommitted work in the tree, or a
   local commit the head branch does not have. A merge riding a round that was
   pushing anyway costs no extra round and no extra reviewer cycle.

CI repair and conflict resolution require only condition 1 and a successful fetch.
`--check` reports without merging. `--force` drops 2 and 3 — for the case the
loop cannot see, such as converging and wanting the local gates and the
`refs/pull/N/merge` CI checkout to agree first. Say why when you use it.

| Exit | Means | What to do |
|---|---|---|
| `0` | No merge, or merged cleanly — as Step 1 makes it, its pre-merge changelog conversion committed first where the repository opted in | Read `--json`'s `action`. On `merged`, run the dependency install step below before validation. On `none` in a conflict round, stop and report the unresolved repair and its reason (§ 0) |
| `9` | The base **conflicts** with this branch. The worktree was *restored* — nothing is half-merged | Resolve it deliberately with [`/jig:resolve-conflicts`](../../resolve-conflicts/SKILL.md), from its Step 1 so its pre-merge changelog conversion runs first and its `start-merge.ts` merges against the right merge base (a base the pull request was stacked on that has since been squash-merged included), then map, resolve (intent-traced; derived files regenerated, never hand-merged), record, check, validate with this section's plan and conclude the merge; then push |
| `3` | Refused before touching anything: an unconcluded git operation was already open, local changes stood in the merge's way, or an abort could not be verified. Also covers a merge git resolved cleanly (no file left unmerged) but never committed — a `pre-merge-commit` hook rejecting it, most plausibly — which `MERGE_HEAD`'s mere presence cannot distinguish from `9`'s real conflict on its own | The message names which. For an open merge the round inherited, finish it as **A tree the round inherits** above says; in a `conflict-resolve` round, § 0 says what to do. For the middle one: this is not the ordering rule above contradicting itself — it is a distinct, preliminary validation of the round's *own* diff, separate from (and earlier than) the plan that rule gates on `base-sync.ts` succeeding. Run `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr round-plan` and run what it prints against the current (dirty) tree — it already covers the uncommitted diff, so there is nothing to skip — commit, then re-run `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr base-sync`. Once that succeeds, the section's normal order resumes: resolve the plan again below, now against the tree the merge just changed. Never commit merely to unblock the merge without having validated first. For the hook case: the worktree was restored; fix or bypass the hook and re-run |
| `5` | The PR is not `OPEN` | Stop — the same liveness posture `finish-round.ts` takes before its push |
| `11` | Another live session holds this working tree's tree lease (never under `--check`) | Stop, as for `finish-round.ts`'s `11` below |
| `2` / `1` | Usage error, including a worktree that drives a branch other than the PR's head branch (a detached tree drives the branch its attach recorded) / a step failed | Fix the invocation, or read the step's diagnostic. For the branch mismatch in a driver pass (`$DRIVE_PR_TARGET` set), attach the PR (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr attach-pr <PR>`): run by this pass, under the environment its driver handed it, the attach takes its driver's locks as its own and repairs the tree as the driver's attach does; if it refuses, stop the round and report it. With no live driver, attach the PR (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr attach-pr <PR>`), which checks out its head branch or, when another tree holds it, its head commit detached; if the attach refuses, stop and report it for a human. Never rename the workspace's branch, create a branch with another name, or move another worktree to make the check pass |

You do not have to remember to ask: § 1's gate already measured the drift and
printed it (`base.drift` in its JSON, a `BASE:` line on stderr) whenever there
is something to say, so a round that needs this arrives knowing. Silence on
stderr is not one state, though: a genuinely in-sync base — `base.drift` holds
a real measurement, `behind: 0` — prints nothing on purpose, since a line
every round for the state that needs no action is how a warning stops being
read, but a drift measurement that could not be taken at all — the remote not
resolving to this PR's own repository, an unresolvable merge-base, or an
unreadable checkout — is *also* silent there, distinguishable only by
`base.drift: null` in the JSON. (An unreachable remote alone is NOT this case:
`shared/drive/base-drift.ts`'s `probeBaseDrift` treats fetch failure as a soft degrade,
not a probe failure, so it still reports — annotated as unfetched — off
whatever `<remote>/<base>` was last fetched to.) Read the JSON, not the
narration's silence, when you need to tell "confirmed in sync" apart from
"unknown."

Why this exists at all, when required CI already checks out `refs/pull/N/merge`
and therefore already tests this branch against the base's current tip: a
**`CONFLICTING`** PR gets zero `pull_request` CI, because GitHub cannot compute
that merge ref. Drift left alone until it becomes a conflict is a required-check
blackout that widens for as long as the drive runs, and the round's own local
gates were meanwhile validating a tree CI never sees. Full argument, and what
was measured: `shared/drive/base-drift.ts`.

**Refresh dependencies after a base merge.** When `base-sync.ts` reports
`action: "merged"`, run this before resolving or running the validation plan:

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr dependency-install --before "HEAD^1"
```

For an open merge with every conflict staged, use the same command without
`--before`, as [resolve-conflicts Step 6](../../resolve-conflicts/SKILL.md#step-6-validate)
does. The command compares the merged tree with the branch tip before the
merge and runs the frozen install in each affected directory with a
recognized lockfile. For a JavaScript package declared as a workspace member,
use the enclosing workspace's install even if the package has its own
lockfile. Keep the command's JSON outcome for the round report.

If the install fails, stop before validation or push. Name the directory,
command and diagnostic in the round report. Report a detection or
configuration error as such if an install never started. Retry a clean
merge's install against the same first parent before validating or pushing
that merge in a later round.

Then resolve the plan over the tree you just settled:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr round-plan [PR]
```

In a driver pass the script reads the repository's local validation settings
from [the base branch's configuration](../../../CONFIGURATION.md#configuration-a-drive-reads-from-the-base-branch).

It resolves the validation plan for the PR's **whole** diff against the PR's
own base (`<remote>/<base>`: for a stacked layer, the layer below; [README.md §
Consumer configuration](../README.md#consumer-configuration) says when it uses
the integration branch instead, and when it refuses) and prints exactly what to run.
An open merge whose conflicts are all resolved is planned against the merge
base its commit will have; any other unconcluded operation is refused. The plan is the repository's: when it sets
`drive.validation_plan_command`, `round-plan.ts` runs that command with the
changed files on stdin and prints the plan it returns — local checks,
verification checks, an optional remote test box, and review skills to run;
when it does not, the plan is the single local check `gates.command`. Re-resolve
the complete change and run its plan **after each review fix** — the round
cadence this skill follows; the repository's own instructions may state its
change-proportional validation rule too, and where they do, read it there
rather than from a paraphrase here. When the repository sets
`drive.load_guard_command`, `round-plan.ts` runs it before printing the plan,
and it waits until the machine's load allows the heavy checks. If one of the
plan's own local checks later refuses because the machine is loaded, run that
same guard command again to wait — never a hand-rolled polling loop or a force
override.

Run each emitted check as its own top-level command and read its exit status
before starting the next. Never paste a plan line that joins checks with `&&`
into a script that relies on automatic shell error exits: that mode exempts every command in a
chain joined with `&&` except the last (bash and zsh alike), so a failure in
the middle of the chain skips the checks after it, and the script can exit
`0` if a later command succeeds.

Its `Mandatory review skills:` line (the plan's `reviewSkills`) is part of the
plan, not a footnote: before running the local checks and committing, invoke
each skill it names against the round's diff. Unless the repository enforces
one with a hook, nothing but you runs it.

`--delta` scopes the plan to what changed since the last **green-verified** SHA
and is genuinely cheaper: a Markdown-only round, for example, can resolve to
a formatter and an index check with no test box, where the cumulative plan
is the full gates **plus** a test box.
It is not the default and is not a substitute. A round-N fix can interact with
a file round 1 changed, and no plan derived from round N's own diff contains
the check that catches it; the tree being pushed is the cumulative one. Use
`--delta` to see what a round touched, or on a risk you have reasoned about and
stated.

**Warm a remote test box only when the emitted plan demands one, or you are
explicitly escalating** — reproducing a CI-only failure that doesn't reproduce
locally, or validating unusually risky content the plan's per-area minimum
doesn't cover (the plan is a minimum, not a ceiling). A plan that reports
`required: false` on every round is not a rule never to warm a box in a drive;
reading it that way would silently drop the escalation path. Either way, warm
it as a **single-use** box (the plan's `testbox.warmupCommand`, then its
`command`) immediately after the last local build task. A box reused across
rounds — or warmed before the latest local build — can sync stale or partial
state.

"When the emitted plan demands one" is the line printed under `Testbox:`, which
is **not** always the cumulative plan's raw `testbox.required`. The checks
stay cumulative; the box does not. A box re-runs the heavy test and build
checks, and those already passed on the last green-verified SHA — so it is
warranted by what changed *since* that SHA. A pre-push hook that gates a heavy
phase on an incremental question asks a different one (its base is the push
range), so do not read the two as equivalent and do not "align" them.
When a cumulative requirement is held up entirely by box-requiring files
unchanged since then, `round-plan.ts` decays it and prints both answers with
the files that held it (`testboxDecision` in `--json`). Every ambiguous case —
no verified SHA, an unresolvable one, a failed delta resolution — fails closed
to the cumulative answer. Rationale and the measurement that forced it: the
header of `harness:skills/drive-pr/round-plan.ts`.
Do not downgrade the printed line with your *actions* — a required result is
not yours to skip on your own judgement. Escalating above it (the carve-out
above) is not second-guessing; it is the sanctioned exception, and it must be
stated in the round's notes, not silent. What you *think* of the plan is a
separate, wanted output; the next heading is where it goes.

Each held item's pushed SHA is stamped in step 6, **after** the commit exists.
The PR-global verified SHA is recorded only after convergence and the final
unlabel-triggered full-CI run.

#### Verification fit — audit the plan you just obeyed

**judgment** — Judge the plan against the defects it could catch and record evidence; your verdict does not alter the required checks.

[Verification fit](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is your recorded judgement of whether the round's
required validation was worth its cost. The plan decides what you **run**; it does not decide what you think of it. A
plan built from a change-area catalog (a map from path patterns to the checks
a change there needs; Jig's
[M3 — Change-area catalog](https://github.com/jig-harness/jig/blob/main/modules/M3-change-area-catalog/README.md)) fails toward strictness in every uncertain case by
construction — an unmatched file selects the `full` profile, a mixed diff takes
the strictest requirement, and areas tend to accumulate on `profile: full`
while a `scoped` middle tier goes almost unused — and strictness is not free: a
remote test-box run is expensive, slow, and sometimes hangs, while required
GitHub-side CI still stands behind every merge as a second net. Whether a
demanded box actually *bought* anything this round is exactly the calibration
evidence the catalog cannot generate about itself. You are the instrument that
can.

So after the round's validation concludes, form a verdict — and put it on the
record whenever the plan demanded the heavy tier (the full test suite and
build, or a box), and whenever you disagree with the plan in either
direction:

- `over-strict` — what the plan demanded could not plausibly have caught a
  defect this PR's changes could introduce that the cheaper tier plus required
  GitHub-side CI would both miss. The `requiredBy` line names the area and
  files that forced it; quote them.
- `proportionate` — the demand was warranted; say what it covered. The best
  evidence is a demand that *fired*: a box or heavy check that failed on
  something the cheap tier missed.
- `under-strict` — the plan demanded too little: a reviewer, later CI, or the
  box itself caught something the emitted plan's cheaper scope would have
  skipped. This direction matters as much as the other — the catalog must not
  learn only to relax.

Record it with the plan that provoked it piped in as provenance, and name the
**catalog area** the verdict is about:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun "<skill-dir>/../../shared/command.ts" --stdout-file .context/scratch/round-plan.json -- bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr round-plan [PR] --json
bun "<skill-dir>/../../shared/command.ts" --stdin-file .context/scratch/round-plan.json -- bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr verification-fit [PR] --verdict over-strict --area docs --evidence "box re-ran the whole suite for a 3-line docs edit; requiredBy is package.json, untouched since round 1" --suggest "split docs/**/*.md out of the full-profile area" --testbox-outcome pass --testbox-minutes 18
```

`--area` is **required**. When the repository configures its change-area
catalog (`drive.change_areas_catalog`, a YAML file whose `areas:` map is keyed
by area), the value is validated against those keys; without one it is
recorded unchecked, and the script says so. The catalog is read first, and
every area's fields the plugin reads (`paths`, `generated[].source`,
`labels`, `tracker.labels`, `tracker.flags`) are checked: a catalog that
cannot be read, or has one of those fields of the wrong shape or a glob that
cannot compile, stops the script with exit `2`, naming the field at fault,
and nothing is recorded. The rest of the catalog's schema (non-empty `paths`,
the `agent` values) is not checked here; keeping it valid is the repository's
own job. Name the area the plan's
`requiredBy` (or, for an `over-strict`/`proportionate` verdict with no box
involved, `seedAreas`) points at. This is not derivable from the plan alone: an `under-strict`
verdict fires precisely because the plan demanded too little, so nothing
forced a box and `requiredBy` is empty by construction on exactly the verdict
that must not go unattributed — you are the one place that knows which area's
scope was too thin.

`--suggest` stays free-form prose for the catalog edit itself — demote an area
to `profile: scoped`, split a sub-path into its own narrower area, narrow an
over-matching glob, add the missing rationale to `notes:` — because a
calibration pass over the log (the repository's own, human-reviewed) turns
*clusters* of verdicts (grouped by `--area`) into catalog PRs. One verdict is a
judgment call and is recorded as one; the cluster is the signal. Records
append as JSON lines to `$JIG_VERIFICATION_FIT_LOG`, by default
`~/.local/state/jig/verification-fit.jsonl`, outside the worktree so
the evidence accumulates across PRs.

Two hard edges keep this an instrument rather than a licence to under-validate:

- **A verdict never changes what this round runs.** A demanded box you judge
  over-strict still runs. Relief arrives as a reviewed catalog edit, never as
  per-round discretion — the same one-way discipline as the decay above.
- **A box that hung, failed to sync the tree, or exited 0 having run nothing is not
  `over-strict` evidence.** That is operational evidence about the box, not
  about the requirement — record it in `--testbox-outcome`
  (`hung` / `infra-error`) and judge the requirement on its merits.

### 6. Commit, then finish the round with *one* command

**exact** — Commit the validated tree and use the single scripted finish; retain the prescribed ordering and recovery guards.

Commit the validated tree. If the held batch (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state held [PR]`)
carries an item this pass did not hold — a thread's posted reply or a
finding's stored reason — re-read it against its own finding first, as
"Re-running after an interruption" below describes: the finish drains every
hold and posts each finding's stored reason as it stands. Then:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr finish-round [PR]
```

Either command can outlive the Bash tool's ceiling: a commit can trip a
pre-commit hook that runs a long suite, and the push runs the pre-push hook.

**In a driver pass, never background either one.** A pass that hands
`finish-round.ts` to `run_in_background` and ends its turn exits with the
commit unpushed — the round's replies promise a fix GitHub never received,
and `drive.ts` spends the next round's pass on pushing it. Run both in the
foreground; where one can exceed the ceiling, use the **foreground wait** in
§ Entry mode → Driver pass, which blocks inside the turn until the command's
exit status lands. A cut-off **wait** is resumed by calling `wait` again — the
command is still running, so never relaunch it. Re-running `finish-round.ts`
is the designed recovery only once the original invocation has demonstrably
ended (`wait` exit `21`, or an interrupted pass): it is idempotent, so that
is never a reason to stop.

Only an `--interactive` session, whose process outlives the command, may
background either one through the harness. Write any message text to a file:
use Git's `-F` option for a commit message, or the shared command helper's
`--stdin-file` option for a command that reads stdin.

Pass `--bots-only` when this round itself is being driven `--bots-only` — it
forwards to the untriaged-thread refusal's own `list-unresolved-threads.ts` call, scoping it
to bot-started threads exactly like every other bots-only-aware command in
this skill. Without it, an untouched *human* thread on a file the round's
bot-only fix touches refuses the push even though bots-only mode is
explicitly scoped to never act on human threads.

That is the whole of step 6. It performs, in this exact order:

1. **refuses** on a dirty worktree or an unconcluded git operation — before
   the one irreversible act, not after it; then, where the repository sets
   `pull_requests.commit_prefix`, runs `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr commit-prefix` on the pull
   request's head branch, which rewords each unpushed commit lacking the
   prefix (the base-sync merge and a conflict merge included) and moves
   HEAD, so every later step holds, pushes, stamps and syncs the reworded
   head; a commit already pushed without the prefix is reported on stderr
   and the push goes ahead, and a check that cannot run refuses (`9`); then **refuses** again when at
   least one unresolved review thread anchors a file this round's own
   *non-merge* commits touch (a base-sync merge's own imported files do not
   count) with *incomplete or stale* triage state — not just "no qualifying
   reply and no hold at all", but also a current accepted/fix-dependent-moot
   reply with no hold recorded (a crash before the hold), an unmarked merit
   (rejected/wont-fix/deferred) reply on a thread that was never actually
   resolved (the identical crash, on the resolve side instead of the hold
   side), or an existing hold whose url or outcome has gone stale — *and* the
   thread is not *parked* — the mechanized catch for "fixed every finding in
   code, never called `triage-thread.ts`, went straight to step 6".
   A thread a trusted
   author replied to but deliberately left open (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr triage-thread
   --leave-open`) is NOT untriaged — it has a qualifying reply, so this
   refusal does not fire for it — and neither is a thread a human already
   *parked* (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state park`), including one `triage-thread.ts` itself
   refused to reply to (e.g. `commentsTruncated` — [§ 4](round-triage.md#4-park-what-needs-a-human));
2. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr ci-hold ensure` — in a repository with a hold label, after observing
   all required PR-open checks, adds or confirms this drive's durable
   ownership of the label, adopting a live label it holds no record of
   (`adopted`), which a failed push does not roll back (without one, prints `disabled`; with the label
   absent, those checks incomplete and the PR reading `CONFLICTING`, where
   they cannot run, prints `conflicting` and holds nothing; with a required
   check that never ran on the head, parks `missing-required-run`, or prints
   `workflow-change` and holds nothing when this push changes the workflows;
   with one whose runs there that count are all skips, parks
   `skipped-required-run`, or prints `workflow-change` the same way).
   A required check that already failed on the head permits an unheld repair
   push (`required-check-failed`), with or without an earlier release and
   whether or not the other required checks have finished: its newest run
   that is not a skip concluded `failure`, `timed_out`, `action_required` or
   `startup_failure`, or its commit status reads `failure` or `error`. The
   cancelled-run recovery and the missing-run park still come first. A newer
   queued or running run of the failed check still waits. Final CI and
   verification still require success;
3. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr guarded-push` — the push, with the PR's liveness re-checked at the
   instant of the push and an explicit refspec at its own head branch;
4. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state stamp-held` — stamps the pushed SHA onto the holds *this*
   working tree owns, as their push provenance, without advancing
   the PR-global green-verification pointer;
5. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-status --json --no-count` — waits for the reported PR head to
   equal local HEAD **without counting a round** (that flag is
   load-bearing, and omitting it stales every hold before the drain reads it
   back). The head is still counted exactly once — by § 1's gate at the top of
   the next round;
6. drains a fresh held batch. It resolves threads through
   `resolve-held-thread.ts` and claims summary findings for a single comment
   through `answer-summary-finding.ts`. After delivery it releases each
   completed finding's claim and gives back claims on failed dispatches.
   A retry reads existing trusted markers and posts only outstanding answers.

Each of those orderings is one an agent gets wrong by hand, which is why
they are a script and not a checklist.

**One push per round — `finish-round.ts` is the round's last push, not its
first.** The script answers every fix-dependent finding at the head it just
pushed, which is the settle-at-final-head ordering; a second push afterwards
moves the reviewed SHA off every marker it posted, and the expiry rule above
then re-asks findings that were correctly answered minutes earlier. The markers
do not fail loudly — they go inert, the next gate's queue refills with items
you already settled, and the round reads as non-convergence. So finish the fixing *before* step 6, and carry anything
discovered afterwards into the next round rather than pushing it onto this one.
`answer-summary-finding.ts` refuses a `--pushed-sha` that is not both the PR
head and this tree's clean HEAD, so it catches the ordering inverted *within*
step 6 — it cannot catch a second push that comes after step 6 has already
returned, which is the case this rule covers.

| Exit | Means | What to do |
|---|---|---|
| `0` | Pushed, stamped, head-synced, batch drained | Continue to step 7 |
| `3` | Refused *before* pushing: dirty tree, unconcluded git operation, unreadable tree | Commit or discard the leftovers, resolve or abort the reported Git operation, then re-run |
| `4` | Refused *before* pushing, in a repository with a CI hold (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr ci-hold ensure`): the required checks the hold waits for have not completed on a PR not read as conflicting with its base (an unreadable mergeability included), the head moved, an interrupted hold release is still waiting for its full CI, the timeline does not yet show a label change, or a read of the cancelled-run recovery kept failing | Read the `ci-hold:` or `cancelled CI recovery:` line, wait for what it names, then re-run |
| `8` | Refused *before* pushing (`HITL_PARKED`): a decision is parked for a person, `missing-required-run` (a required check has no run on the head past the grace; the reason names it and its workflow), `skipped-required-run` (a required check's runs on the head that count are all skips; the park names it, its skipped run and the event) or `cancelled-ci` (the cancelled-run recovery) | Stop: the drive stops parked, and the park's decision says what the person decides |
| `5` | The PR is no longer open | Two cases, both terminal: `guarded-push.ts` itself refused because the PR was already closed/merged (nothing was pushed), or the push succeeded and the PR closed/merged during the head-sync wait that follows it (`report.pushed` is `true`). Either way, stop — do not resolve anything against it. See [terminal-states.md](terminal-states.md) |
| `2` | Usage error: an unknown flag, an extra argument, or no PR could be resolved | Fix the invocation and re-run; nothing ran |
| `6` | Pushed and stamped, but at least one held item was **refused** | Each refusal is named with the refusing script's own exit code and diagnostic. Reconcile it via § 3 — re-hold if the reply still stands, resolve under whatever outcome actually applies if it does not — then re-run |
| `11` | Another live **session in your tree** holds the drive lease | Almost always stop. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state clear-lease [PR]` only if you know that session is gone |
| `13` | Another live **working tree** is driving this PR | Stop. It names the tree, and its session pid when it has one |
| `7` | Refused *before* pushing: an unresolved, unparked thread anchors a file this round's own non-merge commits touch, and its triage state isn't complete and current — never triaged at all, a current accepted/fix-dependent-moot reply with no hold recorded (a crash between `reply-to-thread.ts` and the hold), an unmarked merit reply on a thread that was never actually resolved (the identical crash, on the resolve side), or an existing hold that's gone stale (a newer comment superseded it, or the *same* comment was edited in place to a different outcome) | Each offending thread is named (id, path, url) in the reason **with its own remedy** — the cases above are not interchangeable, and the command names which one applies to each thread rather than leaving that for you to work out. Follow the printed remedy (re-run `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr triage-thread` with no new post for a stale/crash-recovered hold or resolve, post a fresh reply first for a genuinely superseded one), or park it (§ 4) if `triage-thread.ts` itself refuses, then re-run |
| `9` | Refused *before* pushing (`REFUSED_COMMIT_PREFIX`): `pull_requests.commit_prefix` is set and the commit-prefix check could not put it on the unpushed commits: the head branch carries no key, a git operation is open, or the configuration, the repository or the pull request could not be read. Nothing was pushed, but a reword may already have landed locally when the refusal came from the check after the rewrite, so read `git log` before relying on unchanged history | Fix what the reason names (conclude or abort the git operation, correct the configuration), then re-run. A head branch that carries no key needs a person: the prefix cannot be rendered for it |
| `25` | Refused *before* pushing (`CHECK_RUNS_UNREADABLE`): the head's check-runs listing, read for the CI hold, ran into a deadline or its page bound, so nothing was judged and nothing was pushed. The report's `listingPagesRead` is the number of pages read before it stopped (`null` when none was reported) | Re-run once. A second such stop on the same head is a systematic read failure: stop and report it for a person |
| `1` | A step failed: the push, the stamp, the head-sync wait, an unreadable batch, or the untriaged-thread check's own infra reads (`TRIAGE_CHECK_FAILED` — an unusable round base, an unreadable `held` batch, an unreadable `parked-keys` set, or a failed `list-unresolved-threads.ts` call) | If the failure is the push, the stamp, or the head-sync wait, nothing downstream ran. An unreadable batch can instead be a **re-read** after a stale item mid-drain — in that case earlier items in the same drain may already be dispatched; the report's `items` list is the record of what actually happened, not the summary line. A `TRIAGE_CHECK_FAILED` means nothing was pushed either — the check fails closed rather than guessing at whether a thread is triaged. Read the step's own diagnostic and re-run once it is addressed |

If you are refused by `11` or `13`, the right response is almost never to clear
the lease — it is to stop. A live second driver on one PR doubles every outcome
reply it reaches, and that damage is already unrepairable by the time you see
it. The one "second driver" that never is: a holder whose pid matches
`$DRIVE_PR_SESSION` is your own parent, and standing down against it is the
whole unattended drive silently doing nothing (`drives.ts` answers this on
every surface a pass can read).

A refusal naming a **tree-held** record (a sessionless resolver, ladder tier 3 —
no pid to check) has one more thing worth knowing before you wait it out or
override it. Such a record has no pid to liveness-test, so it clears by
staleness — and also on completion: `/jig:resolve-review-comments`'s
`converge.ts` releases this tree's tier-3 records when a run of its loop that
actually worked a round reaches a terminal exit, by spawning
`harness:skills/drive-pr/release-sessionless-lease.ts`. So a record you
meet is from a resolver that is still working, one that died mid-drive, one
that ran outside `converge.ts`, or one whose release was attempted and failed —
the release is best-effort and swallows its own failures, so "a record is here"
never means "a resolver is here". Scope,
and what it deliberately never touches, is in
[round-finish.md](round-finish.md) § Concurrency: who may drive, and
who may finish a hold.

**Re-running after an interruption is the designed recovery.** Every step is
either idempotent or already guarded: the push is a no-op once the head is
there, the stamp deliberately does not advance a claimed finding, the head-sync
wait counts nothing, a dispatched thread is already gone from `held`, and a
finding claimed-but-not-released refuses at `claim-held` — which is precisely
what stops a second, non-idempotent answer comment. If the state lists a key
you do not recognise, it is yours: you replied to it in an earlier, interrupted
pass. Do not re-reply — reconcile and re-run. For a `thread` hold,
reconciliation trusts whichever qualifying reply is already posted and never
checks that it answers its own thread, so before treating an inherited held
reply as settled, re-read the thread's finding against the reply body. On a mismatch, take § 3's
deliberate-supersession path rather than draining the hold: post a fresh
reply with `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill resolve-review-comments reply-to-thread`, then invoke `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr triage-thread` on the thread,
which finds that reply as the qualifying one, dispatches its outcome and
replaces the stale hold; confirm a reconciled `accepted`/`moot` hold as § 3
describes. `--cleanup-only` is only for a human thread deliberately left open.
A `finding` hold has no reply on GitHub yet: its reason lives only in the
state (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state held`), and `finish-round.ts` posts it through the
claim → `answer-summary-finding.ts` → release path (§ Guardrails). Re-read
that reason against the finding before re-running. On a mismatch, drop the
stale hold with `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state release-held [PR] --key K --if-present` — a
park alone leaves it in `held`, and the drain posts it anyway — then re-hold
the finding with the correct reason (§ 3), or park it (§ 4) when the right
answer needs a human. The same holds for code: a
resumed pass rechecks `bun "<skill-dir>/../../shared/command.ts" -- git log` and `bun "<skill-dir>/../../shared/command.ts" -- git status` against its last-known HEAD
before it starts fresh edits, not only before committing, since the
interrupted pass (or a human) may already have committed the same fix.

The individual scripts stay individually invocable, and are what you reach for
when a refusal needs settling by hand. What each check proves, the per-hold
provenance model, the lease ladder,
the per-kind claim protocol and the failures behind them are in
[round-finish.md](round-finish.md) — read it when a refusal names
something you must act on, not to run a clean round.

### 7. Mark the PR Ready for review

**exact** — Use the once-only scripted transition, subject to the repair-round and keep-draft exceptions above.

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mark-ready [PR] --round N --reason "round N completed"
```

`--round N` applies `pull_requests.mark_ready`: before the configured round,
or when the repository marks Ready only at convergence or never, it prints
`not-due` and does nothing.

Before the transition and when confirming a prior Ready record, the script
reads GitHub's closing references (`closingIssuesReferences`). It compares them
with the issues named by the branch, top-level closing lines and work-batch
inventory rows. A bare issue reference in the description belongs to the pull
request's repository. If the merge would close any extra issues, the script
names them and refuses. Remove the unintended closing references on GitHub
before retrying.

A standalone successful transition gives back the session leases it acquired, so
a drive can start immediately in that tree. A call inside a running drive keeps
its driver's leases; a claim held by another caller and an unconfirmed remote
transition retain their existing protection.

When it prints `marked`, move the Orca workspace card to the review stage with
the pull request linked, as `drive.ts` does itself; outside Orca it does
nothing, and an Orca failure only warns (exit `0`):

```bash
bun "<skill-dir>/../../shared/orca-board.ts" in-review --pr <PR>
```

**At convergence, in an interactive round.** When § 1's gate answers
[`CONVERGED`](../../../protocol/drive-exits.md) on a PR that is still a draft, there is no round to work,
but the transition may still be owed: under `pull_requests.mark_ready:
converged`, or a round number the drive converged before reaching. Unless the
repository marks Ready `never` or the round runs with `--keep-draft`, run
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr mark-ready [PR] --reason "converged"` without `--round`, which is the
transition `drive.ts` makes at convergence, then stop. The reviewers it
summons are the next gate's to wait for.

The round is done: findings triaged, replies posted, fixes pushed, threads
resolved. That is the moment the reviewers that skip drafts are worth summoning —
see [§ Drafts are driven](states.md#drafts-are-driven-and-marked-ready-at-the-declared-round) for why this is here and not at the start.

Run it every round. It is durably once-only, so every call after the first
reads the local `ready-marked` record and, finding it non-zero, makes one
bounded `gh pr view` liveness check before reporting `already-marked` rather
than dispatching anything; the reason it is a script and not "the driver
remembers" is that `gh pr ready` is an outward-facing event, and the
guards against firing it twice, against firing it on a closed PR, and against
undoing a human's later conversion back to draft all have to hold for an
interactive round too. `drive.ts` calls it at exactly this point; a round run
by hand has to. It prints one machine-readable outcome word on stdout —
`marked`, `already-ready`, `already-marked`, `claimed-by-other`, `not-open`,
or (with `--round`) `not-due`.

### 8. Report and hand off

**judgment** — Write a concise outcome report grounded in this round, then refresh machine state with the exact command below.

Summarise by outcome in the same words the replies use. Open with the
autonomy level the round decided under and where it came from, as
`bun "<skill-dir>/../../shared/autonomy.ts"` prints it (the driver
prints the same line at the start of every round). Include any
verification-fit verdict this round recorded, verbatim — the human reading the
report is the calibration signal's first consumer, and a verdict that only
lives in the log is a verdict nobody weighs.

**Every decision you took without a person is recorded** where a person can
find and reverse it, in the same step that took it: a thread reply with the
outcome token and its rationale, a `decide` ruling as its decision-record
comment, an issue filed with the filed-by line its body carries
([`file-issue`](../../file-issue/SKILL.md)), a deferral as its entry in the pull
request's `## Deferred` section. A thread's outcome reply is its whole
record. Add each of the others to the drive's
`## Decisions taken unattended` when you take the decision, not when you
report, one JSON object on stdin with its class
(`file-issue`, `defer-without-tracker`, `decide-reversible`,
`decide-underdetermined`, or at `wide` `decide-provisional` with the `key`
a person answers it on), what was decided, the record's url and how to
reverse it, in one line each. A provisional reply is recorded by
`provisional-reply.ts` itself, as `provisional-reply`:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun "<skill-dir>/../../shared/command.ts" --stdin-file .context/scratch/decision.json -- bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state record-decision [PR]
```

For a new decision, an unreadable base policy makes `record-decision` return
exit 3 with `POLICY_UNREADABLE`. Park that decision under `human-decision`. Recovery
(`recovered: true`) is supported only for `provisional-reply`, to finish
recording an existing trusted provisional reply already posted on a thread of
this pull request in this repository (`decide-provisional` must be recorded
under the policy in force). Pass the thread's `key` and the reply's `record`
URL; any `outcome` supplied must match the posted reply, whose verified
outcome is recorded idempotently (reconciling any mismatched stored outcome
while preserving reversal state). When `provisional-reply.ts` records or
reconciles an existing trusted provisional reply, it passes `recovered: true`
even if the reply no longer stands. It skips resolving the thread in that
case, and the boundary sweep can record a person's later comment as a
reversal.

The level is recorded with it: the level in force when the command runs, or
the one the object's optional `level` names. Capture the effective level at
the decision point and pass that value, so a configuration change between the
action and the command cannot rewrite what authorized it; the round's opening
line may differ from it and cannot establish it. A decision with no record is a defect: count
it in this report, as the handoff does. Then refresh the handoff:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state handoff [PR]
```

**A round that ends without pushing names what stopped it.** When a step
refuses and the round cannot get past it, end the handoff narrative with one
paragraph: the step that refused (its script, its exit code and the state it
named, such as `finish-round.ts` exit `3`, `REFUSED_UNCLEAN`), what the tree
holds, and what would unblock it. Write it in this round, even when an
earlier pass wrote one: a stall stop prints what the last round recorded, so
the paragraph a person reads is the refusal that stands now.

**Under a driver, end the round with its round report.** When
`$DRIVE_PR_ROUND` is set, the last act of every driver pass, a repair
round's (§ 0) included, is its round report: what this round concluded, in
the fields of a closing report (`closing-report/v1`, the record
`main`'s release `jig dispatch report` takes). `concluded` (at most 600
characters) says what the round did or why it stopped; `suggested_next` has
the `step` you suggest (at most 300 characters) and its `owner`: `line`, or
`person` with an `act` (`Merge`, `Decide`, `Authorize`, `Reply`, `Do`,
`Investigate`), or `none`; add a `cause` from its closed list when the round
fell short (`needs-person`, `refused`, `tool-failed`, `environment`,
`scope`, `deadline`, `unknown`), and up to 10 `evidence` references
(`pr:#12`, `commit:<sha>`, `path:<path>`). It names no secret and no
person's data, and it never goes into the handoff narrative, whose last
lines the drive ledger posts on the pull request. Write it to
`.context/scratch/round-report.json`, then:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr round-report .context/scratch/round-report.json
```

It checks the report as `main`'s release `jig dispatch report` does and keeps it in the
drive's state directory, stamped with this pass's launch and round; a
refusal (exit `2`) names every problem: fix them and run it again. Each
pass's report replaces the one before it. No pass knows it is the last, so
every pass writes one: when `drive.ts` stops, it opens its own closing
report with the stop and follows it with the `concluded` of the last round
report of its launch. A question for a person and its framed decision reach
that report only from a park (§ 4), never from a round report.

Your per-round report is qualitative. The quantitative half — what the loop has
cost so far — is [§ What the loop cost](loop-cost.md#what-the-loop-cost), and `drive.ts` prints it for you
when the drive stops. A separate, high-signal severity-format warning also
prints immediately after a round becomes ready and before its pass starts, so a
reviewer whose every inline bot finding is unreadable is visible while its
findings can still be triaged.
