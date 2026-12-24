# do-item: pre-PR review, push, PR opening, arming, and post-merge

## Contents

- [Change note](#change-note)
- [Repair origin](#repair-origin)
- [Pre-PR code review gate](#pre-pr-code-review-gate)
- [Pre-push hook failure protocol](#pre-push-hook-failure-protocol)
- [Out-of-tree follow-ups and epic carve-outs](#out-of-tree-follow-ups-and-epic-carve-outs)
- [Orca board, pr_open transition, and delegate worktree release](#orca-board-pr_open-transition-and-delegate-worktree-release)
- [Arm the drive](#arm-the-drive)
- [Post-merge status rule](#post-merge-status-rule)
- [manual-ops checklist and ops_pending](#manual-ops-checklist-and-ops_pending)

The full post-implementation sequence for [`SKILL.md`](../SKILL.md) § Step 4a.
Run every command from the root of the repository the issue belongs to.
`<skill-dir>` stands for the directory holding `do-item`'s `SKILL.md`
(`${CLAUDE_SKILL_DIR}` in `SKILL.md`); a reference page is never substituted,
so replace it with that absolute path yourself.

## Change note

Only where the repository has opted in. Run
`bun "<skill-dir>/../../runtime/standalone-harness.ts" -- skill changelog check --base <remote>/<base>`
from the repository root, `<base>` being the branch the pull request merges
into and `<remote>` the repository's git remote (`repository.remote`, else
`origin`). It reads the configuration the base holds, not the branch's own, so
a branch that predates the adoption or drops `changelog.file` is still asked.
When it prints `not configured`, the repository keeps no changelog from change
notes: write no note, run nothing else of the `changelog` skill, and do not
mention a changelog in the pull request. Otherwise follow
[`/jig:changelog`](../../changelog/SKILL.md) § Writing a note before the pull
request opens: add the branch's note when the change is one the changelog's
readers would notice or a configured path requires one, never edit the
changelog or a version file, and run the same check with the other gates, so
that a finding is fixed before the push. A branch that already edited the
changelog or the version is converted first
(`bun "<skill-dir>/../../runtime/standalone-harness.ts" -- skill changelog convert --base <remote>/<base>`,
the same base as the check, so a stacked branch moves only its own edits), and
the result reviewed.

## Repair origin

When the issue's work type is `bug`, a repair change states which change
introduced the defect it repairs. The statement is one `Repair-Origin`
commit trailer, read from history alone without a call to the forge:

- `Repair-Origin: #123 (bisect)` or `Repair-Origin: <40-hex-commit> (blamed lines)` — a change: the pull request or commit that introduced the defect, and how it was established (a bisect, a base probe, the blamed lines);
- `Repair-Origin: none` — the defect is not a regression (present since the code was first written, or caused outside the repository);
- `Repair-Origin: unknown` — the origin was looked for and not established.

One change carries exactly one statement. `unknown` is always acceptable,
so the statement costs nothing to satisfy honestly; never guess an origin.
The pull request opening plan reports a bug-type pull request whose commits
carry no statement, names the three values, and refuses nothing. Add the
trailer to the repair's commit message before the push, and repeat the
warning in the status message when the plan reports it.

## Pre-PR code review gate

Mandatory unless the diff is tiny. Run it after the implementing agent
finishes and the validation plan passes, **before** the push that opens the
pull request and `gh pr create` (a [dispatched pass](dispatched-passes.md)
pushes its committed work earlier as well). The validation plan is the one the
change-area catalog emits for the complete workspace change when
`drive.change_areas_catalog` is declared, and the repository's gate command
otherwise; do not substitute a fixed command list. `<base>` below is the
branch the PR will target, as `<remote>/<base>`: the integration branch, the
release line a base rule names, or the predecessor's branch for a stacked PR
(the `base` that `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item pr-plan open` prints), and `<remote>` the git remote it
prints (`remote:`: `repository.remote`, else `origin`).

**Skip condition — fewer than 20 non-test lines changed (Tiers 1–3 only):**

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item changed-lines <base>
```

Pass additional excluded git pathspecs after the base to replace the default
TypeScript test patterns for the repository's languages. If the count is under
20 (or zero), skip Tiers 1–3, the lens step with them, and log
`"Pre-PR review skipped: N non-test lines changed (threshold: 20)."` The skip
does **not** extend to the catalog's `reviewSkills` or the runbook pass below:
a one-line change can still touch an area with a mandatory specialist review.
Run the review tiers when the count is unavailable, including for binary changes.

**Runbook pass — unconditional when operator documentation changes.** If the
diff adds or changes any prescribed executable command in operator
documentation (runbooks) — in a fenced block or inline, with any binary — run
a dedicated reviewer pass over that runbook and treat its `CRITICAL` findings
as PR blockers in the **Fix loop** below. Point the reviewer at the runbook
explicitly: a whole-diff prompt spends its attention on code and skims prose.
It is mandatory because nothing else reads it — no linter, type check or test
runs a command written in a Markdown file — and the 20-line skip does not
apply, since a five-line edit to a production step is exactly the change that
most needs a reader. Run `shellcheck` over the extracted shell blocks and fix
what it reports; install it first when it is unavailable. Check:

- **Network calls (`curl`, `wget`, …)**: are the scheme and host checked
  against an allowlist tied to the intended target? A size- and time-bounded
  request can still reach a cloud metadata address or another internal host;
  limits are an additional requirement, never a substitute for the host check.
- **Credentialed commands (`gh`, cloud CLIs)**: does the step rely on ambient
  credentials without stating which identity and scope, and could a wrong
  identity silently succeed against the wrong target?
- **Destructive commands (`rm`, deletes, anything without undo)**: is the
  target validated (no glob that could match wider than intended), and is
  there a confirmation or dry-run step before the irreversible one?
- **Any prescribed command**: does variable input reach a shell unquoted,
  including a one-liner assembled from an earlier step's output?

Apply any infrastructure-specific runbook checklist the repository defines in
addition, wherever its own trigger matches.

Regardless of whether Tiers 1–3 were skipped, invoke every skill in the
catalog's deduplicated `reviewSkills` for the touched areas once, and treat a
blocking result (`CRITICAL` or `REJECT`) as a PR blocker in the **Fix loop**.
Reuse an earlier review-gate approval for the same skill only while its
reviewed files are unchanged; rerun it after any fix touches them — a stale
approval does not cover the code the PR now ships.

**Tier 1 — Pattern checks:** use `review_standard`, or a fast, inexpensive
model when that role is unset. Give the reviewer the output of
`bun "<skill-dir>/../../shared/command.ts" -- git diff "<base>...HEAD"`
(non-test files) and the repository's documented coding rules from the trusted
base snapshot, never the checkout being reviewed (its agent instructions and
any machine-readable rules file). `CRITICAL` violations
**block**: fix before proceeding.

**Tier 2 — Contract validation (parallel):** run the repository's own contract
and drift checks for the artifact types present — for example database schema
drift, generated API specification freshness, hand-written type mirrors of a
schema, and authorization or data-isolation filters on queries. Tier 2
findings are **warnings** (non-blocking; include them verbatim in the PR
description under `## Review Notes`).

**Tier 3 — Semantic review:** use `review_high_risk` for changes that trigger
a mandatory specialist review or affect security, isolation, breaking
interfaces, migrations or state transitions. Use `review_standard` for routine
changes. Use the strongest available reviewer when the selected role is unset.
Give the reviewer the full diff, the issue description and acceptance
criteria, and the relevant framework context. It covers correctness and edge
cases, security (authorization, data isolation, injection), compliance with
the repository's architecture decisions and forbidden patterns, the domain
vocabulary the repository defines, boundary validation, and performance red
flags. If a review gate already ran on this change, the Tier 3 reviewer
references its result but does not re-run it. Tier 3 `REJECT` findings
**block** the PR.

**Lens step — part of Tier 3:** run the
[review lenses](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) the
diff triggers, as [`/jig:review`](../../review/SKILL.md) does, from a base
snapshot of its own. Create it, with the effective file list and diff, against
the pull request's base:

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill review review setup --remote "<remote>" --base "<base branch>"
```

`<base branch>` is `<base>` without its `<remote>/` prefix. Then follow
[review's lens step](../../review/references/lenses.md) with the printed
`session`: select the lenses (`lenses`), write each selected lens's brief
(`brief`, with Tier 1's and Tier 2's findings), run each with fresh context
(one subagent per lens; otherwise the harness's agent command through `agent`,
inside the snapshot with its enumerated environment; otherwise this session,
saying so), and summarize with `summarize-lenses.ts`, which prints Tier 3's
state and the `Lenses:` line for the summary below. Run `cleanup` on the
session when the gate ends, blocked or not. A configuration error in the
lenses blocks like a `CRITICAL` finding, with the error as the helper names it.
Lens findings are at most warnings: no lens is promoted to blocking, and one
whose evidence field is empty is `INFO`.

**Verdict summary format** (**exact** — keep the structure; fill the values
from this run):

```
PRE-PR REVIEW SUMMARY
──────────────────────────────────────────────
Files Reviewed:  <N>
Non-test lines:  <N>

Tier 1 (Patterns):  ✅ PASSED | ❌ BLOCKED   (rules checked: N, violations: N)
Tier 2 (Contracts): ✅ PASSED | ⚠️ WARNINGS  (per-check status)
Tier 3 (Semantic):  ✅ APPROVED | ⚠️ WARNINGS | ⏭️ N/A | ❌ REJECTED
Lenses:             N run, N skipped  (per-lens findings, or why skipped)
reviewSkills:       ✅ APPROVED | ❌ BLOCKED  (per-skill status; N/A if empty)
Runbook pass:       ✅ APPROVED | ❌ BLOCKED  (shellcheck: N findings; N/A if no runbook command changed)

VERDICT: APPROVED | APPROVED WITH WARNINGS | BLOCKED
Action:  <next step if not APPROVED>
```

**Fix loop — if `BLOCKED` or `REJECTED`:** collect every `CRITICAL` and
`REJECTED` finding, including blocking `reviewSkills` and runbook results.
Spawn the same implementing agent type with every finding and the instruction:
*"Fix all `CRITICAL` and `REJECTED` findings. Warnings do not require fixes —
they will be noted in the PR body."* When it returns, re-run the complete
validation plan, then the whole gate again, including every `reviewSkills`
entry under the reuse rule above. Loop until the verdict is `APPROVED` or
`APPROVED WITH WARNINGS`.

- **`APPROVED WITH WARNINGS`**: put the Tier 2 warnings and the lens warnings
  (Tier 3 `⚠️ WARNINGS`) verbatim under `## Review Notes` in the PR body, then
  push.
- **`APPROVED`**:
  `bun "<skill-dir>/../../shared/command.ts" --timeout-seconds 3600 -- git push -u <remote> "<branch>"`.

Whichever verdict pushes, a session whose prompt states a deadline runs it
with the seconds left before that deadline (at most 3600, keeping time to
record the result) in place of `3600`, so the push and its pre-push hook end
before the deadline; once two thirds of the deadline have passed, it starts
no push whose pre-push hook may run the full gates unless it can finish
before the deadline.

Before that push, when `pull_requests.commit_prefix` is set, run
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr commit-prefix`: it rewords every
unpushed commit whose message lacks the prefix (exit `0`); exit `3` means the
branch name carries no key, so the prefix cannot be rendered: stop and report
it.

Then run
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item pr-plan open --issue-json issue.json` and open
the PR exactly as it plans ([pr-policy.md](pr-policy.md)). An exit `3` is a
policy refusal: follow its remedy before opening anything.

## Pre-push hook failure protocol

When the repository's pre-push hook refuses the push, first tell a **lock-wait
timeout** from a hook that ran and failed. A hook that runs its checks under
the host's machine-wide test lock waits for that lock first; when the wait
runs out, the lock's own refusal is in the hook's output,
`ERROR: could not acquire lock '<name>' within <N>s (held by …)`, and no check
ran; where the hook's output shows the lock command's exit,
`with-resource-lock` exits `3` for it. Nothing failed and no check ran, so it
is not a full gate run and nothing is related or unrelated to fix: push again
after a bounded backoff (a few minutes, longer each time, a few tries at most)
while the session has time left, the hook running every time. When the retries
do not get through and the session cannot wait longer, stop and report the
lock and its holder; a dispatched pass records the test-lock wait instead
([dispatched-passes.md](dispatched-passes.md)). Never get past the lock by
bypassing the hook: no `--no-verify`, no `RESOURCE_LOCK_BYPASS`, no `CI=1`.

When the hook ran and failed (type check, lint, tests), classify before
acting:

1. **exact** — Run the failing command locally and capture the full error
   list.
2. **judgment** — Classify each error:
   - **Related**: a file, symbol or test this branch touches
     (`bun "<skill-dir>/../../shared/command.ts" -- git diff --name-only "<base>...HEAD"`),
     or a consumer of a changed export. Fix it.
   - **Unrelated**: a failure already on `<base>`, a flaky test, an
     environment problem (network, missing secret, service not running, port
     in use), or an error in a file this branch did not touch.
3. **judgment** — If only unrelated errors remain: do not bypass the hook.
   Rebase onto a green `<base>`, repair the shared failure when it is safely
   in scope, or report the blocker; the retry rule below decides whether to
   push again. If the failure looks systemic
   (flaky across branches, configuration drift, a missing CI step), file a bug
   with `issue_tracker.file_command`, and, when reflection is on, record it
   with [`/jig:reflect`](../../reflect/SKILL.md) so the class of failure gets
   a systematic fix.
4. **judgment** — If any error is related, fix it. When delegating a
   mechanical repair, use the `ci_repair` role. A repair that changes
   committed content runs the complete validation plan and every applicable
   `do_item.gates` approval on the repair before its commit, as the skill's
   commit step requires, then repeats the pre-PR review (a new validation
   with its own two runs) before another push; the retry rule below decides
   whether to push again.
5. **judgment** — If you cannot tell, assume related and investigate.

**Retry rule** for related and unrelated errors alike.

- After an early hook refusal on a dispatched pass, continue with
  validation, fix what it finds, and push after it within the pass's validation
  bound ([dispatched-passes.md](dispatched-passes.md#dispatched-passes)).
- When the final push's hook fails on a dispatched pass, a repair that
  changes no committed content, an unrelated failure, or a second final-hook
  failure stops the pass without pushing again and records `failed`.
- An interactive session with no dispatch deadline reports the blocker. It
  may push again when the user asks or the failure clears, after any repair
  that changes committed content returns through the validation plan and
  pre-PR review in step 4.

Repository hooks are mandatory: a failing hook means the branch is not ready
to push. Never bypass one.

## Out-of-tree follow-ups and epic carve-outs

**Out-of-tree follow-ups — MANDATORY in the status message:**

When the PR opens, the status message to the user and the tracker comment
**must** include an `## Out-of-tree follow-ups` section listing every action
that must happen outside this PR for the change to fully land, for example:

- secrets or configuration to provision in an environment before merge;
- a manual deployment sync, refresh or rollout after merge;
- repository settings: a secret, a branch-protection rule, a required check;
- tracker labels, workflows or projects to create;
- domain-name, content-delivery or edge configuration to apply;
- cloud resources: database flags, access bindings, keys, buckets;
- a database migration to run by hand in an environment that does not apply it
  automatically;
- communications: an announcement, a customer email, a status-page update;
- a follow-up issue to file for a deliberate scope cut.

**Never put a closing keyword before another issue's reference in prose.** GitHub
closes every issue named after a closing keyword (`close`/`closes`/`closed`,
`fix`/`fixes`/`fixed`, `resolve`/`resolves`/`resolved`) anywhere in a pull
request's description when it merges — including a step in `## Out-of-tree
follow-ups`. Only an issue the pull request delivers (or a member of its work
batch) may follow one. To mention another issue, write plain wording that puts
the reference before the verb — `#123 can then be closed`, not `close #123
afterwards`, which still matches GitHub's closing keyword — or use `Refs #123`.
`mark-ready.ts` checks the forge's own closing references before marking Ready
and refuses, naming each extra issue, until the closing reference is removed.

**Scope carve-out from a planned GitHub epic (exact):** Do this before the
pull-request opening step, so the PR opens with the placement in its body; for
a carve-out found after the PR is open, file it the same way and edit the
body. Before filing work cut from a GitHub epic child's scope, read the epic's
current description. The epic is planned when the description has an
`## Execution Plan` section or the Step 4b selector reports `present: true`.
Use the usual planless filing when the description has no such section and the
selector reports `present: false`. A missing, duplicate or malformed plan
block is a planned epic here: it stops delegating further children (Step 4a),
not the filing of a carve-out this session already cut. If the epic cannot be
read or plan status cannot be determined, report the failure and leave
placement pending.

For a planned epic, file a standalone follow-up through
`issue_tracker.file_command` where the repository sets one; where it sets
none, ask the user to file it, handing over the placement and links below.
Before the pull request exists, [file-issue](../../file-issue/SKILL.md)
confirms with the person at every autonomy level (its step 9 has no `skip`
without a pull request); that is expected, not a stall. Give it the placement
(no parent) and native `related` links to the originating child and the epic.
Use this placement for every carve-out, including work the epic needs to
finish. A person can add that issue to the plan and attach it to the epic.

Record each carve-out in the body's `## Out-of-tree follow-ups` section. Name
each carve-out's issue and placement. For an issue filed as related, name both
links and, if the epic needs the work to finish, say that adding the issue to
the plan and attaching it are owed. Report any missing link or pending filing
in the same section.

If there are none, write
`## Out-of-tree follow-ups\n\n_None — merging this PR completes the issue._`
Explicit "none" is required; silence is not. The user should never have to ask
what else is needed for this to land. If the repository's instructions define
a machine-readable follow-ups block in the PR body (for example one its CI
parses into an operations ledger), include it as well: mandatory for
`manual-ops` issues, with an explicit empty block and a stated reason when the
label turns out over-applied (then remove the label with a comment explaining
why).

## Orca board, pr_open transition, and delegate worktree release

**Show the pull request on Orca's board (exact):** in an Orca worktree
`bun "<skill-dir>/../../shared/orca-board.ts" in-review --pr <PR>` moves the card to In review and links the
pull request; elsewhere nothing happens. Orca also ships its own Linear skill
(`orca-linear`) whose completion flow attaches the pull request, posts one
comment and moves the ticket. This skill already owns the ticket's transitions
and comments, so do not run that flow as well: it would post a second comment
and move the ticket twice.

**Move the item to `pr_open` (exact; Step 4a and 4b), before arming the
drive.** Read `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker states`. When it maps
`pr_open` to `null`, skip this block: the tracker comment is posted once,
after the arm check, as below. Otherwise:

1. Post the tracker comment that links the pull request now, through the
   tracker's comment operation: first add `<!-- do-item-pr: <PR URL> -->` on a
   line of its own, then the pull request's link, how it covers the item's
   acceptance criteria, and the `## Out-of-tree follow-ups` section. The
   marker is the durable association when `pull_requests.issue_link` is
   `none`; a URL or an item-key mention in another comment is not enough.
2. Then move the item:
   `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker transition "<KEY>" pr_open`
   (Linear native: `mcp__linear__save_issue` with the mapped name). A failed
   move is reported, and does not stop the arm.
3. After the arm check, post the arm outcome and the observability handles as
   a second comment, instead of the prepared one below.

The item stays in `pr_open` while the drive runs, through a pull request
returned to draft or a drive that reopens work. A claim refuses an item in
`pr_open`, and the dispatcher's stall and double-claim watch counts it as
claimed.

**Release the implementer's isolated worktree:** After the branch is pushed
and the PR is open, stop the delegate. When it used a separate worktree, run
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item release-implementer-worktree --tree "<delegate path>" --branch "<PR head branch>" --remote "<remote>"`
from this session's tree. Pass only the path returned by that delegate. The
script verifies a linked tree of this clone, the expected branch, clean
status, no hidden index flags or git operation, and HEAD ancestry on the live
remote branch, then detaches it. This session's tree stays attached. Include a
`held` report's path, reason and command argument arrays in the final report;
settle the blocker and rerun the safety check before using the detach command.
Skip when no isolated delegate tree was created.

## Arm the drive

First capture the `pickupId` retained from Step 3.5 with
`capture-intent-chain.ts`, and report any refusal. The driver keeps that pin
on re-arm; it never discovers a new source from mutable item files.

The review loop does not start itself. An unarmed PR waits on human memory,
and most of the loop's calendar time is lost in exactly that seam. Arming is
part of opening the PR.

If the issue carries an uncleared `hitl` checkpoint, use the print-only
path in step 1 and stop after printing.

With clearance or without a checkpoint, a level-1 pickup (a person runs `do-item` on work no dispatcher or hub
manages) hands its PR to drive-pr's local loop instead of the steps below:
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-local <PR>`, started the way
step 2's `spawn` starts a command, its exit and log reported as step 3
reports the driver's. The loop runs the same round tasks a dispatcher would
and keeps the same mailbox, ledger and lease
([drive-pr's SKILL.md § The level-1 loop](../../drive-pr/SKILL.md#the-level-1-loop)).
Otherwise:

1. **exact** — **Decide how the drive starts** with drive-pr's arm script, run
   in this tree, on **one line** with the real PR number substituted (a `\`
   continuation is POSIX-shell only and breaks on PowerShell and `cmd.exe`).
   Add `--mode print` when an uncleared `hitl` checkpoint remains: the issue
   carries `hitl` **and** this run did not receive explicit clearance.

   ```bash
   bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr arm-drive <PR>
   ```

   It reads `do_item.arm_drive` (default `auto`: a terminal tab of this
   workspace where the session can open one, in Orca on a macOS or Linux host;
   the session's background execution elsewhere, Windows hosts included),
   `drive.pass_model` (default `sonnet`) and, from the host's user file or
   environment, `drive.pass_args` (default none), and prints one JSON object:
   `command`, the drive's start command on one line
   (`bun --cwd <tree> <drive.ts> <PR> --bots-only -- claude --model <model> -p "/jig:drive-pr --bots-only <PR> <pass role>"`,
   the `drive.pass_args` words before `-p` when it is set, the role telling
   the pass it is one round of the running drive); `status`, what to do next
   (step 2); `way`, `reason` and `fallback`, why; `model`; `tab`, `tail` and
   `drive` for a tab; and `handles`. A tab is a fresh login shell of the
   user's: `bun`, the agent's command (`claude` or `codex`) and the account or
   profile the drive uses come from that shell, not from this session. Every
   failure prints the same JSON with `status: failed` and `reason`, with
   `command` built where the tree is known (on the default model when the
   configured one cannot be read). Exit `1`: the setting cannot be honoured
   here (`tab` outside Orca, on a Windows host, or a tab Orca refused) or a
   setting, the model or the working tree cannot be read; exit `2`: a
   malformed command line. Report `reason` with `command`, and spawn nothing.
   The pass command is the documented one of the agent tool this session runs
   in: Claude Code's (`claude --model <model> -p "..."`) or Codex's
   (`codex exec … "Use the jig:drive-pr skill: …"`, on the standard tier of
   `routing.models.codex`, overridden by `--pass-model`, with its bypass only
   on a host that set `drive.codex_bypass` and the host's
   `drive.codex_pass_args` before its prompt), or OpenCode's
   (`opencode run … --format json … "Use the drive-pr skill: …"`, with the
   model selected by drive-pr and `--auto` only on a host that set
   `drive.codex_bypass`). A Codex session that cannot open a tab gets `spawn`;
   an OpenCode session never gets a tab, since its fresh shell would drop the
   provider account's pin, and gets `spawn`. In any other agent tool the
   script answers `print`. Do not guess one for another agent tool.

   **Always emit `command`**, the exact unattended drive command, in the
   end-of-run status message **and** in the tracker comment that links the PR,
   with the pass model (`model`) and the permission mode (`permissionMode`).
   Prepare the comment now; post it after step 3's arm check so it can report
   the observed outcome.

   Include the drive's **observability handles** in the same comment. Take the
   candidate log path from `drive.log` when the script found the drive listed
   (`armed`, `already-live`); otherwise from `drive.ts: driver log → ...` in
   the arm output, the spawned task's or the tab's `tail` (a
   `drive.ts: driver log unavailable: <reason>` line instead means this driver
   keeps none: say so and include the reason), or, when the arm was refused,
   from the refusing driver's diagnostics or its row in
   `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --json`. A per-PR lock
   refusal always names this PR's own driver; a worktree lock refusal can name
   a different PR, so first confirm the diagnostics' `pr` field (or the row's
   `pr`) equals the PR being armed. A log for a different PR is not this PR's
   handle; do not post it as one. Once confirmed, verify the path is a regular
   file that can be opened for append, and include it; otherwise say the
   driver log is unavailable or unverified and include the arm diagnostic.
   `drive.ts` prints its log path before acquiring either lock and writes the
   log best effort, so neither the arm outcome nor the printed path proves the
   log exists. Never post a template such as `<state dir>` as a path. Include
   the fleet commands too: `handles.list` lists live drives, and
   `handles.stop` stops this one (the process probe uses `ps` on POSIX and
   PowerShell on Windows). These are what a human reaches for when the drive
   runs where they have no window into it.

2. **exact** — **Act on the script's `status`:**
   - `armed` → the drive runs in a terminal tab of its own (`tab.title`) in
     the PR's workspace, and `drives.ts` lists it (`drive`). Report the tab,
     the pass model and the handles. Spawn nothing: the session ends without a
     background drive task, and step 3 has nothing to check.
   - `already-live` → a drive already holds the PR (`drive`, with its `doctor`
     verdict) and no tab was opened: report it as step 3 reports a per-PR lock
     refusal.
   - `unconfirmed` (only under `arm_drive: tab`) → the tab opened, but
     `drives.ts` did not list the drive in time; `tail` is what the tab
     printed. Read it once as step 3 reads a spawned task's output, and report
     what it shows; do not open another tab or spawn the command as well.
   - `spawn` → **spawn `command` in the background** (the harness's background
     execution; Claude Code uses Bash `run_in_background`, Codex uses
     `exec_command` with a short `yield_time_ms` and retains `session_id` for
     `write_stdin`). If neither tool is exposed, treat this as `print` and
     name the limitation. A [dispatched pass](dispatched-passes.md) runs with
     background tasks off, so it cannot spawn: it first reads `drives.ts` for
     a drive on this pull request (a fallback after a tab whose drive was not
     listed in time may have one that started since), and when none holds it,
     treats `spawn` as `print` and follows
     [dispatched-passes.md](dispatched-passes.md) for the result. Otherwise
     spawning is mandatory: an emitted but unspawned command reintroduces the
     human-memory delay this step removes, and a `hitl` issue cleared this run
     is no reason to withhold it. In Claude Code, pass the Bash call's
     `timeout` of `28800000` (8 hours) with `run_in_background`: in an
     unattended session Claude Code stops a background command after 30
     minutes without it (10 in a `claude -p` run whose prompt is passed as
     text), and after 2 hours unless `BASH_MAX_TIMEOUT_MS` is raised (see
     [drive-pr's README](../../drive-pr/README.md#the-background-time-limit)).
     Report the task handle. In Codex, poll it for the arm check; if the host
     kills children when the session ends, keep the session alive until the
     drive ends or use an external terminal. When `fallback` is set, `auto`
     meant a tab and the drive goes to the background instead: say why (Orca
     refused the tab, a Windows host, or a tab whose drive `drives.ts` did not
     list in time, whose `tail` to report too; a drive that tab did start
     holds the PR's lock, so this spawn then meets step 3's exit `11`).
   - `print` → emit the command only, with `reason`: for an uncleared `hitl`
     checkpoint, starting review rounds would pre-empt the human judgment; for
     an agent tool with no documented pass command, a guessed command is worse
     than one left for a human to run.

   The drive works the draft immediately (some review bots review drafts,
   others skip them) and marks the PR Ready at the point
   `pull_requests.mark_ready` declares (after the first completed round by
   default), so one human decision is left: the merge.

3. **exact** — **Never start a second driver; the refusal is mechanical.**
   `drive.ts` holds two single-instance locks for the life of a drive — a
   worktree lock, acquired first, and a per-PR lock, acquired second — and
   either can produce the exit-`11` refusal. The message names which lock, its
   owner, and the diagnostics the claim carries: the PR that owner is driving,
   its worktree and its log. Only a claim written by an older driver is
   pid/hostname-only (see
   `<skill-dir>/../drive-pr/references/terminal-states.md` § The
   single-instance locks). Check the spawned task's output (or an
   `unconfirmed` tab's `tail`) **once**, a few seconds after issuing it — not
   immediately, and not in a poll loop, except to keep a Codex session alive
   when its host kills children on session exit:
   - Exit `11` on the **per-PR** lock → this PR is already being driven:
     report "a drive is already live on #<PR>" with the holder's details and
     the doctor verdict the refusal names; do not retry. Do not stop a driver
     that is making progress; when the refusal says it is `WEDGED` and prints
     the `--take-over` command, run that command instead
     (`<skill-dir>/../drive-pr/references/running.md` § Picking up a stopped
     drive).
   - Exit `11` on the **worktree** lock → read the diagnostics. The same PR
     means already armed (report as above); a different PR means this worktree
     is busy with other work (report the conflict; do not retry or stop it).
     Only when the claim predates diagnostics is the case **ambiguous**:
     because the worktree lock comes first, a re-invocation for this same PR
     from the same worktree also fails here. Report the ambiguity itself, with
     the holder's pid and hostname (`drives.ts` lists what that owner's other
     lock says), and let a human resolve it. The step-1 command, posted right
     after this step, is the durable handle for whoever does.
   - Any other **non-zero** exit → a failed arm, not a running one: report it
     with the exit code and captured output.
   - Exit `0` → the drive already reached a terminal state within the window:
     report its outcome rather than assuming it is running.
   - Still running → armed; move on to the tracker comment below. Only when
     the Codex host requires this session to stay alive do you then keep
     polling the same task until the drive ends, after that comment, so the
     outcome and handles are published first; never launch it again, and
     report the drive's terminal outcome afterward.

   Post the prepared tracker comment with the arm outcome and the
   observability handles. Report the log path's verified, unavailable or
   unverified status independently of the arm outcome.

## Post-merge status rule

Applies to Step 4a and 4b. When the PR merges to the integration branch,
transition the issue to `done` — unless the issue itself holds a manual,
operational or legal step that remains (its operator checklist, a drill, a
verification, a sign-off: the `manual-ops` case below), in which case
transition it to `ops_pending`. Each step a person owes is tracked in exactly
one open item: a step filed as an item of its own (an out-of-tree follow-up
the post-merge follow-up files) does not keep this issue open, and the issue
is never reopened after its merge closed it only to park it beside that item
([`/jig:followup`](../../followup/SKILL.md) plans which). Nothing else moves
statuses; deployment state comes from git, not from the tracker. For an issue
that is itself an epic (`isEpic`), apply the epic closure rule in Step 5a,
including when it was worked whole without sub-issues. Report the pending
scope and authorization checks.

The repository's `do_item.post_merge_state` caps this rule:
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker post-merge` prints
`{ state, closer, closing }`. With `state` other than `done`, move the issue
to that state instead of `done` and no further (a manual step still parks it
at `ops_pending`), and put `closing`, the sentence on who closes it, in the
closing comment. Every post-merge move passes `--post-merge`
(`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker transition "<KEY>" <state> --post-merge`),
so the script refuses a move to `done` the setting forbids (exit 3, nothing
written): report the refusal and leave the issue where it is. It refuses the
same way while an open issue owes an operator step: it carries `manual-ops`,
its `Operator Checklist` or `Manual Steps` section has an unticked box, or
its labels or description could not be read — unless
`plan_epic.ops_check_command`, where set, answers complete with evidence for
it. An issue that owes no such step closes without asking the check. That
output has `moveTo: "ops_pending"`: move the issue there with
`--post-merge` and comment its `refused` reason and `steps`. On the Linear
tracker, use the same guarded script to complete the transition. A successful
`done` transition returns exit 0 with `state: done` and a concrete `name`.
Stop on a refusal or a skipped move. Exit 3 can echo `state: done` when the
guard refuses it. A person's own `transition` without the flag still
works. This applies to each sub-issue, to the follow-up after the merge, and
to `/jig:work-batch after-merge`; Step 5a applies it to the epic.

## manual-ops checklist and ops_pending

Applies to Step 4a and 4b. When the issue carries `manual-ops`, the
orchestrator must:

1. **exact** — Extract the operator checklist from the issue body: a section
   titled "Operator Checklist" or "Manual Steps", or any explicitly enumerated
   out-of-band step.
2. **exact** — Include every item verbatim, as unchecked Markdown checkboxes,
   in the PR's `## Out-of-tree follow-ups` section and the closing tracker
   comment.
3. **exact** — On merge, transition the issue to `ops_pending` (not `done`,
   and not left in `in_review`: the code is merged, so what remains is
   human-owed work) and comment "PR merged → Ops Pending — awaiting manual
   ops: [list the steps]." Do not advance to `done` until every step is
   recorded as complete. If the tracker has no `ops_pending` state, hold in
   `in_review` instead. The one exception is the guarded post-merge move
   above: where `plan_epic.ops_check_command` is set and answers complete
   with evidence, that answer records every step as complete, and the move
   to `done` succeeds; this step and the next do not apply then.
4. If the body has no checklist, comment: "This issue carries `manual-ops` but
   has no operator checklist. Please add the steps to the issue body before
   this can close." Never silently advance to `done`.

`manual-ops` exists because CI and deployment automation do **not** perform
these steps. A merge that silently advances to `done` leaves production
half-wired; parking makes the board honest about what remains.
