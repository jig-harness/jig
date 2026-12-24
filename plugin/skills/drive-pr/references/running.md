# drive-pr: running the drive

## Contents

- [Running it](#running-it)
  - [Picking up a stopped drive](#picking-up-a-stopped-drive)

How `drive.ts` runs the loop, its options and limits, and how a stopped drive is picked up again. [`SKILL.md`](../SKILL.md) § Running it links here. Commands write this skill's directory, the one holding `SKILL.md`, as `<skill-dir>`: replace it with that absolute path before running one.

## Running it

`drive.ts` takes `--escalate-conflicts` only from the dispatcher, for a drive
on an account that escalates repairs while an account that does not could take
the pull request's conflict re-drive, and that re-drive is still allowed: the
conflict phase then starts no `conflict-resolve` pass and no merge, leaves the
tree untouched and stops
[`PR_CONFLICTING`](../../../protocol/drive-exits.md) (`9`), whatever
`DRIVE_PR_CONFLICT_REPAIR_ROUNDS` says; `--dry-run` previews the same skip.
Never pass it by hand.

A [`WORKTREE_UNCLEAN`](../../../protocol/drive-exits.md) recovery may pass `--settle-worktree` to `drive.ts`, in the
existing tree that holds the leftovers. It requests one review pass even
when the review is already converged. The pass notice tells it to inspect
the uncommitted work, validate and commit what belongs to the change,
discard only work established as unrelated, and use the guarded push.
Mailbox, ownership and round-budget checks still apply. After a successful
pass the normal convergence checks run again; leftover state still produces that stop.

**exact** — Use these entry points. Substitute the actual PR for example PR numbers or `[PR]`/`<PR>`; retain the flags and ordering unless an option below explicitly changes them.

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive 123 --bots-only -- claude -p "/jig:drive-pr --bots-only 123"
```

That is Claude Code's pass command. Codex's is the other documented one: it
names the skill in its prompt, since Codex runs a skill the prompt names:

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive 123 --bots-only -- codex exec "Use the jig:drive-pr skill: /jig:drive-pr --bots-only 123"
```

An arm writes each prompt with the pass role after the invocation
(`passRole` in `harness:skills/drive-pr/lib/pass-command.ts`): one round of the drive
running on this pull request, under the driver whose id `$DRIVE_PR_SESSION`
holds, and what finishing the round takes (§ Read first). The invocation
alone is also an arm's, and an agent that settles its role from its first
words would act as one. A command typed by hand without the role still
drives, since `$DRIVE_PR_TARGET` decides the mode.

A pass pushes, calls the forge and has nobody to ask, so on a host that set
`drive.codex_bypass: true` in its user file an arm writes
`--dangerously-bypass-approvals-and-sandbox` after `exec`, and that pass runs
without a sandbox or approvals. Without it Codex's own configuration decides.
`drive.ts` adds no bypass to a Codex pass command, so the command above
carries none: `arm-drive.ts` is the entry point that reads the setting, and a
command typed by hand names `--dangerously-bypass-approvals-and-sandbox`
after `exec` itself. The host's `drive.codex_pass_args` (§ The pass
arguments) goes after the bypass, before the prompt.

Each round is a **fresh agent process**, so a long converge never depends on one
session's context surviving. That is the preferred unattended mode. A Codex
pass has no turn cap of its own ([§ Handing off before you degrade](session.md#handing-off-before-you-degrade)): the pass
deadline (`DRIVE_PR_PASS_TIMEOUT`, `--pass-timeout`, 90 minutes by default)
is what ends one that runs on, so do not switch the deadline off (`0`) for a
Codex drive.

**The pass model.** For Claude Code, `--pass-model <model>` overrides the
choice for one drive. Otherwise the pass command's own `--model` wins
and keeps its spelling. If the command leaves the choice open, the driver
adds `drive.pass_model`, the rearm stage's standard cell where configured,
or the `sonnet` alias, in that order. A tier (`simple`, `standard`,
`complex`, with `execution` and `strategic` read as `standard` and
`complex`) resolves through `routing.models.claude-code`. A compatible subscription Claude Code client receives the catalog model
ID for Jig's own defaults, while an alias-only launcher keeps the alias.
A model ID pinned in the command passes as written, and a provider
account's pin or custom endpoint keeps its spelling. The driver log's `pass model:` line names the
argument and its source. If the command spells the model the same way as
the configuration, the log credits that setting. The `drives.ts` row names
the argument. A re-arm or takeover command the driver prints for its own
pass carries the model the drive was given (the pass command's own,
`--pass-model`, or both) and none the driver added. It carries
`--routing-stage` so the drive uses the same routing row even in a shell with
another stage set. A Codex pass (`codex …`) runs on its own `-m`, else the
standard tier of `routing.models.codex` (by default `terra`), added after
`exec` as the model the family names (`gpt-6.1-terra`); `drive.pass_model`
is Claude Code's and is not read for it. An OpenCode pass uses its own
`-m` or `--model`, which a dispatched drive sets from its account default
when one is configured. Otherwise the drive uses the first OpenCode
standard-tier routing cell that matches the account's pinned provider,
checking the stage before the all-stages table. `--pass-model` overrides a
registered harness's model. A Codex tier or family alias resolves through
`routing.models.codex` to its model. A drive the dispatcher starts runs as
the `rearm` stage (`DRIVE_PR_ROUTING_STAGE`): each of those tiers resolves
through the `rearm` row of `routing.stages` first, and with no
`drive.pass_model` a Claude Code pass runs on that row's
`claude-code.standard` model where it names one. Any other pass command
chooses its own model and refuses `--pass-model` (exit `2`).

**The pass arguments.** A Claude Code pass command can carry extra words
before `-p`, such as `--permission-mode bypassPermissions`, without which a
pass in a prompting mode is denied every write under a protected path such
as `.claude/skills/**` (`--permission-mode auto` lets a classifier approve
some). A Codex pass command can carry extra words before its prompt, such as
`--dangerously-bypass-hook-trust`, without which it runs only the hooks its
Codex home trusts. Claude Code's words come from `--pass-args "<words>"` for this run
(one value, split on spaces; empty for none), else `drive.pass_args`, which
`drive.ts` adds only to a pass command with no arguments of its own; a
command that carries its own, as an arm command or a printed re-arm or
takeover command does, runs as written. `drive.pass_args` is the host's: only
its user file or one run's environment sets it. A repository's file that sets
it, an empty list included, stops the drive with a failure naming the field, since
a drive reads that file from the pull request's own checkout. The driver log's `pass args:` and
`permission mode:` lines and the `drives.ts` row name them (`inherited` when
the command sets no mode: Claude Code's own settings then decide). A Codex
pass takes `drive.codex_pass_args` instead, by the same rules: the host's
only, added after the bypass and before the prompt only to a command with no
arguments of its own (`codex exec`, its `-m`, the bypass and the prompt), and
named on the log's `pass args:` line. It has no flag for one run:
`--pass-args`'s words are refused for a Codex pass (exit `2`), and its empty
value means none. Another agent tool's pass command ignores both settings,
and the log says so; `--pass-args`'s words are refused for it too (exit `2`).
A Codex pass's `permission mode:` is read from its own words:
`no sandbox, no approvals` with the bypass, its selected sandbox mode when it
sets one, and `inherited` when it sets neither. A
`drive.pass_args` or `drive.codex_pass_args` that is not a list of words stops
the drive with a failure naming the field. A list that ends in an option left
without its value, such as `--permission-mode` or Codex's `--sandbox`, stops
the drive naming its field; `--pass-args` instead reports a usage error. `drive.codex_pass_args` also refuses the words Codex would read
as the model (`-m`, `--model`, `-c model=…`), the prompt or a subcommand (a
word that is neither an option nor an option's value, `-`, `--`,
`-i`/`--image`), `--yolo`, and `--dangerously-bypass-approvals-and-sandbox`, which are
`drive.codex_bypass`'s.

**Its own files stay out of the clean-tree checks.** The drive keeps its
handoff, mailbox, foreground-wait records and scratch in `.context/`, and
every check of a clean tree counts untracked files. So the attach, run
alone or by `drive.ts`, checks that `.context/` is ignored in its tree
before it checks the tree is clean, and `drive.ts` checks again after the
attach, or in its place when the attach is off; where the repository's ignore rules do not
cover it, it adds the line `.context/` to the clone's local exclude file
(`info/exclude` in the clone's git directory, never committed), keeping the
lines already there, and says so in its log. It adds nothing when the
repository already ignores `.context/` or the line is there, never changes
the repository's `.gitignore`, and judges every file outside `.context/` as
before. A write it cannot make is reported and the drive goes on.
`--dry-run` skips it.

**The attach.** Once it holds the tree's driver lock and the PR's,
`drive.ts` attaches the PR to the tree it runs in
(`harness:skills/drive-pr/attach-pr.ts`, which you can also run alone:
`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr attach-pr <PR>`). It checks that
the drive's remote (`repository.remote`, else `origin`) is the repository
the PR was read from, fetches the PR's head
branch from it and checks the branch out when no working tree of the clone
holds it; when another tree holds it, it checks out the PR's head commit
**detached**. Never create a branch with another name for a PR's head: the
PR's head branch is the only branch a drive pushes to, and `guarded-push.ts`
names it by explicit refspec, so a detached tree pushes exactly as a named
one does, and a round's commit lands on whatever the attach left. A detached
tree keeps a record of its PR, head branch and attached commit in its own git
directory; that record is what every script that reads the branch name or
resolves the PR from the current branch reads, and only while the tree's
head still descends from that commit and the branch is still on the remote.
An attach by name removes it. (The drive state's `drivenBranch` mirrors it
for the handoff file.) It refuses (exit `2`, naming the state) a tree it
would move that has uncommitted changes or an unfinished git operation (a
tree at or past the head is not moved when it is on the head branch, or
detached under this PR's record with the branch held elsewhere or commits of
its own), a tree holding the branch
that is dirty or has commits the PR's head lacks, a detached head with
commits no branch or remote holds, a local branch of that name ahead of the
head that this tree would switch to (a tree already on the branch keeps its
commits ahead of the head, and the drive pushes them), the clone's primary
checkout on another branch, a remote that is another
repository, and a PR from a fork; a PR that is not open is exit `5`. Under
`drive.ts`, a live driver already holding the PR makes the PR's lock refuse
(exit `11`) before the attach runs, so the tree is untouched; run alone, the
attach leaves a tree that a live driver of the PR or another driver of the
tree holds untouched and exits `11`, and an interactive session's lease on
the tree refuses it. `drive.ts` refuses a PR number written with leading
zeros (exit `2`), since GitHub reads it as the number without them and the
locks would not. `--dry-run` and `DRIVE_PR_ATTACH=off` skip the attach;
with `off`, `--place` still chooses the tree and attaches nothing.

**A stopped drive restarts itself** from the stops that need no decision. A
pass killed at its deadline is witnessed gone; the driver then runs the two
checks that stop used to leave to a person (uncommitted edits, and the
commits the head branch's remote ref lacks), prints both, leaves both in the
tree and starts the next round, whose pass is told what it inherits
(`$DRIVE_PR_PASS_NOTICE`, § Driver pass). Committed but unpushed work leaves
local HEAD ahead of the PR head; the driver records that HEAD after the kill,
and its gates accept exactly it (the gate's `--inherited-head` flag, which
also requires the PR head to be its ancestor) for as long as the tree,
measured afresh before every gate, still holds that work; a measurement that
finds none left drops it, whether or not a pass has completed. Any
other mismatch is still `HEAD_LAG`; with no live work left, a `CONVERGED` or
`HITL_PARKED` over those commits is reported as `ROUND_READY`, so a pass
pushes them. Uncommitted edits alone leave HEAD on the PR head; the driver
records it all the same, and the gate hands out the round that settles them
in place of `CONVERGED` or `HITL_PARKED`. The driver restarts up to
`drive.pass_deadline_retries` (default 2) times per drive — counted in the
drive state (`deadlineRetries`), so a re-arm or a takeover does not reset it,
and cleared when the drive converges or the PR closes (a clear that fails
ends the drive with [`INDETERMINATE`](../../../protocol/drive-exits.md), printing the command that clears the count);
past that budget
it stops with [`PASS_DEADLINE`](../../../protocol/drive-exits.md) and says the budget is spent. A review pass or
CI-repair pass that fails solely on a confirmed transient provider transport
reset — a harness `Transport: ECONNRESET` event or the forwarder's
`502 jig_upstream_error` response carrying `transport: ECONNRESET`, with no
account refusal — restarts the same way
within `drive.pass_transport_retries` (default 2) per drive, counted in the
drive state (`transportRetries`) across re-arms and takeovers and cleared
when the drive converges or the PR closes. Under a drive ledger the count is
published before the replacement pass starts, and a failed publish stops the
drive. It leaves the pass's work in the
tree and tells the next pass what it inherits, and does not charge
`drive.ci_repair_rounds` or park the account; past that budget it stops
with a diagnostic naming the budget and what the pass left. A [`STALLED`](../../../protocol/drive-exits.md) drive gets one more
round with the stand-down diagnostics in the pass's notice before it stops,
and the stop prints what the passes recorded deciding at the end of the
handoff narrative. A short usage wall is slept through as before.

**Unpushed work never becomes a `HEAD_LAG` wait or a dirty convergence.** A
pass can exit `0` without committing or pushing, and a drive can be armed
over local commits nobody pushed. So before every gate
the driver measures the tree afresh: the commits local HEAD has on top of
the head branch's remote ref, and the uncommitted edits whose content differs
from what the tree held before the last completed pass ran (at arm, until one
completes); a probe that cannot answer keeps the earlier answer. When there
are some, it hands that HEAD to the gate as an
inherited head, as after a deadline, and the round's pass is told to push
them (`UNPUSHED COMMITS`, or `UNCOMMITTED EDITS` for edits alone, § Driver
pass); when a later measurement finds neither, the gate is no longer handed
it. Edits that were already there, at arm or handed to a pass that left them
as they were, still stop a converged drive with [`WORKTREE_UNCLEAN`](../../../protocol/drive-exits.md). When local HEAD
has commits of its own and does not contain that ref, no round can push it
as a fast-forward: the drive stops at once with [`INDETERMINATE`](../../../protocol/drive-exits.md), naming the
commits, and you reconcile the tree with the PR head before re-arming. A
drive armed over such a tree meets the attach first, which refuses with
exit `2` and names the same commits; with the attach skipped
(`DRIVE_PR_ATTACH=off`, `--dry-run`) the first gate's measurement stops it
with [`INDETERMINATE`](../../../protocol/drive-exits.md) instead. A head that was pushed and that the API
has not caught up with is still polled as `HEAD_LAG`: the gate refuses an
inherited head the head branch's ref on the drive's remote
(`repository.remote`, else `origin`) already contains, or whose pushed state
it cannot read. A pass that
fails (any exit but `0` and `5` that is neither a deadline, a usage wall, nor
an eligible transient provider transport reset)
stops the drive instead of handing its work to a round (re-arm to hand it
on), and the stop lists the paths it left uncommitted and the
commits it left unpushed.

Normally you do not run this by hand: a `/jig:do-item` run **arms the
drive itself** the moment the draft PR opens (its § Arm the drive step).
Manual invocation — `/jig:drive-pr [PR]`, which arms this same command
(§ Entry mode) — is for PRs created outside that flow or re-arming after a
terminal state; `/jig:drive-pr --interactive [PR]` works one round
in-session instead. Either way a second invocation against
an already-driven PR refuses on the single-instance lock ([`SINGLE_INSTANCE_LOCK`](../../../protocol/drive-exits.md)) — arming
is idempotent in the only way that matters.

**Where a running drive is visible.** A drive armed in a terminal tab
shows its passes there while it runs. The tab closes once the drive ends
with nothing for a person (the successful or retryable stops in the
[drive exits chapter](../../../protocol/drive-exits.md)), and arming the pull request again
closes an earlier tab that is idle. A pickup's detached drive outlives the
pickup session and writes its console output to `drive-arm-<PR>.out` in the
clone's state directory. The running drive cuts that file in place past 10
megabytes, keeping its start and its latest 4 megabytes. These handles work
for either launch:

- **Driver log** — every line the driver prints is also appended to
  `<state dir>/drive-pr-<PR>.log`, in the clone's directory, each line
  starting with its time in UTC (`2026-01-02T03:04:05.006Z`) and a level
  (`INFO` for standard output, `WARN` for standard error). Before it grows
  past 10 megabytes (10,485,760 bytes) the file moves to
  `drive-pr-<PR>.log.1`, replacing the previous one; only the driver
  holding the drive's locks moves it, and a single write larger than the
  bound keeps only its last 10 megabytes. The driver's
  narrative only: round decisions, refusals, mark-Ready outcomes, the terminal
  state. Pass output streams to the tab or the launch output file where
  either exists. Routing pass output through a pipe would change
  `run()`'s close semantics if a descendant held the pipe open.
- **Fleet listing** — `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives` lists
  every drive lock in this clone's state universe with repository, owner, liveness (by
  exactly the rule recovery uses — `lib/claim.ts`), worktree, start time,
  log path, pass model, permission mode and billing account (the billing identity the pass is
  billing against, a subscription account or an API/Console key, resolved at
  arm time from the environment `drive.ts`
  itself held then, and re-resolved on the heartbeat timer whenever no pass
  is actively running — so a file-backed login swap between passes updates
  the listing, while an already-spawned pass's own identity holds steady
  until it exits, never overwritten mid-pass with the account the *next* pass
  would use; see `lib/identity.ts` for the resolution order:
  `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` (fingerprinted, never the
  key itself) / `$CLAUDE_CONFIG_DIR/.claude.json` (or `~/.claude.json` when
  unset) `oauthAccount` for a Claude pass,
  `OPENAI_API_KEY` (same fingerprint treatment) / `$CODEX_HOME/auth.json` for
  a Codex one, `null` with a stated reason when neither resolves); `--json`
  for machines. Each row's `repository` names the owner/repository of the drive's remote,
  falling back to the clone's Git common directory when that remote is unavailable
  or yields no plain owner/repository pair; the remote's URL is never printed.
  `--stop <PR>` asks a live driver to stop its pass
  tree and then release its locks, by a mailbox `stop` addressed to the
  driver generation its claim names (§ The drive mailbox). Process identity is
  verified through the platform process table (`ps` on POSIX, PowerShell on
  Windows), and the driver polls its mailbox for the stop, so a Windows
  driver runs its own cleanup. Confirmed cleanup appends an `ack` of the stop
  to the outbox before releasing claims. That `ack` and disappearance of
  captured identities can confirm shutdown after a temporary cancellation
  marker made the registry uncertain; registry disappearance alone cannot.
  `--expect-started <ISO>` stops only the claim acquired at that time and
  exits `3` for any other holder.
  A stale lock stays the next acquire's to recover.

  The stop publishes and verifies an acquisition-bound operator record on the
  pull request before signalling; `--reason "maintenance"` records the reason. The
  dispatcher leaves this stop alone. With ledger mirroring enabled, unpublished
  or unreadable ownership, an older writer or a failed marker publication
  refuses the stop without a signal; hold dispatch and retry with a current writer. For accidental stops and their bounded
  recovery, see [the drive README](../README.md#ci-hold).

- **Progress liveness / `--doctor`** — a claim heartbeat proves the
  driver *process* is alive, never that the drive is making *progress*: a driver
  that hit a quota wall, exhausted its pass's context, or wedged on a
  head-sync wait heartbeats identically to a healthy one. `DriveState`
  carries `lastProgressAt` (stamped only by genuine progress events — a round
  advancing, a push landing, a held batch draining, a pass being spawned, or
  a global CI verification landing (`set-verified`'s own `'ci-verified'`
  stamp) — never by the heartbeat timer; see `withProgress` in
  `lib/state/schema.ts`) and `quotaPark` (recorded by `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state
  quota-park`, cleared by the next progress event). `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --doctor` sweeps every drive in
  the clone — every *lock* `drives.ts` already enumerates, plus every
  lock-less PR state that is either *unreadable* or *actionable* (a recorded
  `quotaPark`, or a non-empty `parked` list) — never every state there is: a
  readable, inert one (no park, nothing parked) has no verdict this sweep can
  reach other than `UNKNOWN`, and including it would bury the actionable rows
  under hundreds of `UNKNOWN` ones (`drive.ts` releases its locks on every
  normal exit, including both quota-park exits and the HITL-park exit, so a
  parked drive that exited cleanly leaves no lock behind — see
  `listStateOnlyRows` in `drives.ts`) — and
  classifies each one — `HEALTHY`, `WEDGED`, `DEAD`, `DEAD_WITH_LEFTOVERS`,
  `QUOTA_PARKED`, `NEEDS_HUMAN` or `UNKNOWN` (never a false `HEALTHY` — see
  `lib/doctor.ts`'s own precedence-order header) — with a recovery command
  where one exists; combines with `--json` (a genuinely different payload
  from plain `--json`, precisely because of the extra rows). Plain
  `drives.ts`/`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --json` (no `--doctor` needed) stay *lock-rows-only*,
  unchanged in kind, but already annotate a stalled *live* row and carry the
  verdict per PR row respectively. The stall threshold defaults to 240
  minutes (`STALL_THRESHOLD_MIN_DEFAULT`, derived from `passTimeoutSeconds()`'s
  own 90-minute pass deadline plus the 30-minute default of the *gate poll*
  `drive.ts` itself runs before spawning each round's pass — its own
  `--timeout` flag, forwarded straight to `drive-status.ts` — doubled rather
  than set at the sum, so the threshold flags a genuine wedge rather than the
  first round merely a little slower than the measured worst case) and is
  overridable via `DRIVE_PR_STALL_MIN` (floored at the default, ceilinged at
  one week, same clamping shape as `heartbeatStaleMs()`). `--doctor` is
  runnable ad hoc from an interactive session (the same way an operator runs
  the plain listing or `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --here`), or on a periodic cadence from the
  machine's own scheduler (cron, launchd, a scheduled task) — a per-machine
  install the skill does not ship.

  **A state missing these fields is refused, not migrated** — `DriveState`
  has no optional-and-defaulted tier (see that interface's own header), so an
  older one stops at its next state read with the ordinary "not usable drive
  state" refusal, naming the PR. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state reset <PR>` is the recovery;
  re-arming afterwards restarts the round budget. Defaulting the silence would
  make "never progressed" indistinguishable from "predates the field" — the
  false reading `--doctor` exists to prevent.
- **State reaping** — `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr reap-state`
  (dry-run by default, `--delete` to act) removes files from the clone's
  directory beside the database: a PR's logs, kept answers, notices and arm
  output only when the PR is merged (or gone from GitHub — a genuinely
  nonexistent PR number, never a repository/auth/transport error), no lease
  is live on it, and nothing in the family was touched for `--min-age-days`
  (default 7); and the files an earlier release kept there, once the
  database's import of them is 30 days old. Displaced file-lock quarantine
  entries form a separate family, reported with count and bytes and retired
  by `--delete` once no `.lock` or `.lock.recovering` of the earlier layout is
  present, none of its state, lease, driver or claim files was written in the
  last 24 hours, and no entry was written to in that time.
  This applies whether or not the clone was imported.
  A closed-but-unmerged PR is
  deliberately kept — GitHub permits reopening it with no time limit. A name
  it does not recognise is never removed, and every gate fails closed. It
  also expires trace days older than 14 days. The database's rows are not
  its business: a lock's release deletes its row. Run it with `--delete` on a
  schedule (weekly is enough) from the machine's own scheduler; that
  schedule is what deletes. Resource collection's `tool-state` kind reports
  the same families with receipts across configured clones once a
  repository lists it in `gc.kinds` and runs the standalone harness's `jig gc install --repo <repository>`,
  which previews, then the same command with `--yes` to confirm. It never
  passes `--delete`, so keep the reaper's own schedule beside it.
  The collection reference describes its confirmed
  bounds.
- **The drive's database** — `lib/state/db.ts`: one SQLite file per
  machine, `~/.local/state/jig/drive-pr/state.sqlite`, every row keyed by
  the clone (`<clone-key>`, a SHA-256 hash of a persisted per-clone
  identifier in `--git-common-dir`, so two worktrees of one clone share it
  and two separate clones never collide). It holds the drive state, the
  locks, the leases, the claims, the review round record and the driver record;
  the clone's directory beside it (`resolveStateDir()`, `lib/state/store.ts`)
  keeps the driver log and the files handed to a pass. A database a newer
  plugin needs a newer reader for stops a command with exit 2, naming both
  versions. A clone's directory an earlier release filled with state files
  is read in once at the first open and left in place
  ([README.md § Upgrading from a release that kept files](../README.md#upgrading-from-a-release-that-kept-files)).
  Worktree keys resolve the filesystem's canonical path before hashing,
  including Windows path aliases.
- **The drive ledger** — the state's resumable subset, mirrored into one
  hidden-marker comment on the PR ([ledger marker](../../../protocol/comment-markers.md),
  `lib/state/ledger.ts`): the record envelope (kind `drive-ledger`, its
  version `v`, the PR as its key, the writer with its host and boot as
  digests, the time), `ledgerVersion` and a monotonic `generation`, the
  round, phase, last counted and verified heads, the Ready mark, every parked
  item with its decision, every held item by key, outcome and pushed commit,
  the quota park (without its account), the takeover records (without
  theirs) and the claims in force, the decisions taken unattended (§ 8),
  the driver's tree, clone and heartbeat, and the handoff narrative's
  last twenty lines. No account hash is posted, and email-shaped text and
  account identifiers (`acct-…`, `token:…`, `api-key:…`) in the narrative,
  the parked reasons and the held answers are replaced with `<redacted>`; seeding
  keeps this clone's own quota park, so a re-arm from another clone simply
  meets the wall again if it is still there. A driver writes
  it on the path that regenerates the handoff file — `drive-state.ts`'s `handoff`
  at every round boundary, after a takeover and as it stops (naming its exit),
  and its `park` at every park — by read-modify-write against the
  comment's `updated_at`; a session that is not a drive's child never writes
  it. The body is cut to the forge's limit by dropping held items' outcomes
  first and the narrative second, never a parked decision. Two creations that
  race leave two comments: the lower id is canonical, and each writer deletes
  its own copy on its next write. It is trusted only from the drive's own
  login or an author with verified repository write access; any other comment carrying the
  marker is ignored and reported. A drive that starts with no state for the
  PR, or with state older than the ledger's generation, seeds its state from
  the ledger (`drive-state.ts`'s `seed-ledger`); a `ledgerVersion` or envelope
  version it does not read refuses the drive, naming the version, and a
  ledger written before the envelope still reads. The locks stay per clone:
  the ledger seeds and arbitrates (§ Picking up a stopped drive), it does not
  lock. `DRIVE_PR_LEDGER=off` and `--dry-run` drive without it. A driver
  a signal ends writes its own stop, within 10 seconds, once its pass tree is
  witnessed gone. `drives.ts` `--stop` publishes a person's stop itself, after
  the driver and its pass tree are witnessed gone. `--stop` or `--doctor`
  against the driver record the driver marked released with its locks
  publishes a stop whose own write did not land. Each writes only while the
  ledger still names that driver. A driver that keeps its locks says so in
  its ledger, which stays `running`; a write of that answer that does not
  land keeps the retained decision on the host, and the next `--stop` or
  `--doctor` publishes it. Under the dispatcher, the driver
  records Claude Code session ids at spawn and Codex session ids when they
  appear in startup output, for review and repair passes. These passes persist
  acquisition-bound process observations before spawning. After an abrupt
  local stop, dispatch or doctor can reconcile the ledger when those
  observations prove the driver and its observed and registered work gone.
  Sampling retires only confirmed-dead identities and empty process groups;
  timezone-shifted or unreadable creation times retain their evidence.
  Recovery reserves the PR slot and leaves its temporary session leases free.
  Missing, foreign, surviving or uncertain evidence leaves the ledger running;
  dispatch notifies once and includes it in the waiting list. See
  [terminal states](terminal-states.md) for the recovery guards.
- **The pull request's state label** — where `dispatch.labels.enabled` is
  on on the default branch (`shared/pr-labels/default-branch.ts`, as the
  dispatcher reads it), `drive.ts` labels the pull request through the
  shared projection (`shared/pr-labels/`, `lib/driver/state-labels.ts`)
  after each ledger write of its own that lands (`handoff` tells a write
  its guards refused apart, and none is labelled): `driving` once the arm
  publishes the running ledger, before round one, removing the `drive`
  command in the same write; at the stop, the class the exit table gives
  (`lib/status/exit-classes.ts`, which the dispatcher's classifier reads
  too): `converged` on `CONVERGED` only while the head is the verified
  head, `parked` for a park, a person's stop, a stop only a person settles
  and a stop the dispatcher re-drives or re-arms (where it would read
  `stale`), `driving` only for a running drive or a second driver refused,
  nothing for `PR_NOT_OPEN` or `TAKEN_OVER` (the full list:
  [terminal states](terminal-states.md#exit-codes)). A
  `converged` write can start CI on the verified head where workflows run
  on label events, so the drive, still holding the pull request, then
  watches that head (`lib/driver/converged-ci.ts`): 31 seconds after the
  write it reads the head's CI again; a cancellation goes to the
  [cancelled-run recovery](states.md#ci-between-review-rounds), a failure in a first attempt a label write
  started (created within 30 seconds after one) is re-run once, claimed in
  the same SQLite table as a label-caused cancellation, and green lets the
  label stand. A failure no label write started, a job the runner stopped
  at its time limit, a commit status failing, a re-run that fails again or is not accepted, or CI not settled within
  `DRIVE_PR_CONVERGED_CI_MINUTES` (30 by default, `0` writes the label and
  watches nothing) parks `converged-ci` with a framed decision naming the
  runs, and the stop is settled again as [`HITL_PARKED`](../../../protocol/drive-exits.md),
  labelled `parked` (as `INDETERMINATE` when the park cannot be recorded or
  the watch fails for another reason). A spent forge rate limit pauses the
  watch until a reset within the configured bound or settles the stop as
  `FORGE_RATE_LIMITED` with the reset time. A head that moved, a pull request no longer open, or a
  window in which the head's CI never read ends the watch with the label as
  written; until it ends, the drive's locks refuse a re-arm. A person's
  stop through `drives.ts` names no exit and is labelled `parked` once it
  marks the ledger stopped. Never `stale`
  or `held`, nothing on a pull request carrying `hold` or `held`, and never
  a new label. Best effort: `gh` calls under `ghCall`'s deadline, the edit
  only when the labels disagree; a refusal is one `labels:` line on stderr
  and never changes the exit. A pass never writes a state label. Where
  `issue_tracker.states.blocked` is set, the same write moves each item the
  pull request links (`Closes`/`Refs <KEY>`) to `blocked` when the canonical
  ledger class projects to `parked` (not for the `stale` or `re-armable`
  label override), with each park's class and reason, and back to the state
  it left on `driving`, `converged` or `stale` (`shared/pickup/blocked-move.ts`), under the same
  rules; a pass never moves one.
- **Relocating the state dir** — `$DRIVE_PR_STATE_DIR` relocates the state
  root: the database and one `<clone-key>/` directory per clone (the hash of
  its persisted [universally unique identifier](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (UUID); linked worktrees share it). The driver exports its resolved
  clone directory and its database's identity; a pass must not change
  either, and the fence refuses a post when the database is not the one the
  driver opened. A root holding a drive's files directly causes a refusal:
  those files have no repository binding, so never adopt or relocate them
  by guessing. Stop all participants and have a human establish ownership
  first. A workspace manager that launches sessions must forward the setting
  too. **Every participant in one clone must resolve the same root**: two
  drivers that disagree open two databases, and each silently restarts the
  drive at round 0. So if you find it set and did not set it yourself, leave
  it alone — never unset or override it for one session, worktree or
  command. Relocating it is a human, machine-wide procedure (quiesce every
  driver and any scheduled reaper, move the root whole, then export
  everywhere at once): [README.md § Relocating the state
  dir](../README.md#relocating-the-state-dir).
- **Session banner** — `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --here` reports whether a live driver is
  working the worktree it runs in. Its silence means "checked, and clear"; a
  read failure prints a warning rather than nothing. A repository can run it
  from its agent tool's session-start hook so that a session opening in a
  driven worktree is warned.
- **Timers and plugin versions** — where timers keep the plugin current, a
  drive's rounds may span plugin versions: the driver keeps the copy it
  started with, and each pass runs the copy installed when it starts.

A [lock refusal](../../../protocol/drive-exits.md) names the holder's pid/host and, when its claim carries
the diagnostics line, the PR it is driving, its worktree, its log, its
billing account and its `drives.ts` `--doctor` verdict, with the `--take-over`
command when that verdict admits a takeover — so "another driver already
holds the lock" is an answerable message rather than a mystery. Claims from the oldest claim format
carry no diagnostics line at all and degrade entirely to pid/host. A claim
from the next format (diagnostics present, no `account` key) degrades only
the account field, to a named "predates account stamping" placeholder — PR/worktree/
log/started still display, because an in-flight, already-running driver
whose claim genuinely lacks the key must stay `--stop`-able and must still
recognise its own pass as `self:` (`ownParentDriver` in `drives.ts` needs a
non-null diag) — a merely-malformed `account` sub-object is a different case
and still degrades the whole diagnostics line, same as any other corrupt
field (`lib/claim.ts`).

The pass command is argv after `--`, executed directly — never through `sh -c`.
`/jig:drive-pr [PR]` from a session arms this driver for you ([`SKILL.md` § Entry mode](../SKILL.md#entry-mode-arm-the-driver-or-work-one-round-decide-first));
a single in-session round is `/jig:drive-pr --interactive [PR]`, and
`/loop /jig:drive-pr --interactive <PR>` also works and is safe because every guard
below lives in the scripts, not the session.

How long one session is allowed to run before handing off is set per drive with
`--handoff-at` — see [§ Handing off before you degrade](session.md#handing-off-before-you-degrade).

When a final CI step exits indeterminate, the drive log and stop record
name the step and its error. An unanswered pass process scan or takeover
doctor read also records which read failed. Dispatch reports those read
failures as **read failed**, tool errors as **tool failed**, and failed gates
or CI checks as **gates failed**.

**[Targeted local checks](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#targeted-local-checks).** `--targeted-checks` (on `arm-drive.ts` or
`drive.ts`) opts the drive in to a repository's targeted form of its local
checks. The driver records the choice with the drive (`targetedChecks` in the
drive state and, like `roundsGranted`, in the ledger), so a re-arm, a restart
and a takeover from this or another clone keep it, and hands every pass
`JIG_TARGETED_CHECKS=1`; a drive that did not opt in has the variable removed
from every pass, whatever its parent held. Cross-clone persistence needs a
current writer: an installed copy that predates the field rewrites the ledger
without `targetedChecks`, and a later clone reads that absence as off, so a
takeover keeps the choice only while every driver that publishes a new ledger
generation knows the field. The driver confirms the initial ledger publication
of a changed choice when mirroring is on and refuses to drive if it did not
land. `--no-targeted-checks` withdraws a
recorded opt-in; without either flag the drive keeps what it recorded, else
off, and both together are a usage error. It never sets or reuses
`JIG_LAUNCH` or `JIG_DISPATCHED_FROM`. The driver log names the choice and
where it came from on one line, `drives.ts` lists it, and a `--dry-run`
records nothing. A gate command honours it under the repository's own setting
(Jig's `gates.dispatch_fast`) and never in CI. It adds to a dispatcher's
launch and takes nothing from it: a dispatched drive's passes run the targeted
form with or without the opt-in. Arming a pull request a live drive already
holds changes nothing: in a tab, the arm's report names the live drive's own
choice; a background start is refused on the live drive's lock.

### Picking up a stopped drive

**exact** — Re-arm or take over only on the states below; the scripts admit or refuse, never your judgement.

A drive that stopped holds no lock, except one that stopped with [`PASS_DEADLINE`](../../../protocol/drive-exits.md) on
a kill it could not witness, which keeps its locks. Picking a stopped drive up
is a **re-arm**: the arm command again, from any session of the clone. These
stops admit it on a mechanical state:

- **[`QUOTA_PARKED`](../../../protocol/drive-exits.md).** The park records the account the wall
  belongs to, hashed (`accountHash`, `harness:skills/drive-pr/lib/identity.ts`); the exit
  names it and prints the command. While the wall is in effect (its reset
  unknown or still ahead), `drive.ts` resolves the account its own pass will
  bill from the pass command and refuses with [`QUOTA_PARKED`](../../../protocol/drive-exits.md) when either account
  is unknown (a token or API-key fingerprint is unknown: it names a
  credential, not an account) or both are the same: a successor on the same subscription is
  behind the same wall. A pass that bills **another** account is admitted.
  A same-account re-arm is admitted once the recorded reset has passed, or
  with `--window-reopened` only if you know the window has reopened: a person
  passes it, never an agent, as with `clear-lease`. A park on a refused
  sign-in or a provider's refused credential (its window `unauthorized`)
  has no reset and admits any account: a pass still refused parks again
  before it does any work.
- **[`MAX_ROUNDS`](../../../protocol/drive-exits.md).** A re-arm with `--rearm-budget` (`arm-drive.ts`
  forwards it; the dispatcher passes it only on a re-arm a person asked for,
  never on the steward's or the tick's) grants one more round budget when
  the durable counters spent it: the drive state records the heads spent as
  `roundsGranted`, so `--max-rounds` more distinct heads are allowed, counting
  the head the drive resumes on, and the passes counted on that head restart
  at zero, still bounded by `--max-rounds`. The grant survives a restart and
  a takeover (it is published to the ledger) and is never renewed without the flag, so the drive stops on
  [`MAX_ROUNDS`](../../../protocol/drive-exits.md) again once it spends it. Without the flag the re-arm stops
  at once on the spent budget. Pass the flag only on a person's re-arm,
  after the handoff file was read. The budget a drive enforces never
  reaches past the pull request's round ceiling (`drive.max_total_rounds`,
  default 8, counted across every launch, re-arm and takeover): a re-arm
  that finds the ceiling spent parks `round-ceiling` at once, and so does
  the round check that counts a head past it, or past the optional
  wall-clock cap (`drive.max_wall_clock_hours`, from the first launch).
  Only a person's override raises the ceiling by one `--max-rounds` block,
  recorded as `ceilingRaised` and published to the ledger: an answer to the
  park choosing **Allow one more budget**, read by the next re-arm, or
  `--past-ceiling` on `drive.ts` or `arm-drive.ts`, which implies
  `--rearm-budget`. A choice to drive on takes effect with or without a note.
  The next pass receives the note as guidance. Any other answer to `round-ceiling`, and any answer to
  `divergence-stop` but **Continue driving**, keeps the drive stopped: the
  re-arm records it as `circuitStop` and stops with `INDETERMINATE`, asking
  nothing again, until a person's `--past-ceiling`; its closing report names
  the park and the answer with cause `needs-person`, not a tool failure. The dispatcher reads the
  same answer and launches no re-arm for it: of the answered parks, only an
  ordinary one, **Continue driving** and **Allow one more budget** re-arm,
  and a stop-keeping circuit answer beside any other answers keeps the
  drive stopped-by-person. While either park waits unanswered, the
  dispatcher launches nothing for the drive, even when its pull request
  conflicts with its base: each park asks whether to drive on at all, and
  at the ceiling a re-arm parks again before any pass, conflict repair
  included, so the conflict waits for the answer. An agent
  never passes `--past-ceiling`, and never answers these parks for a person.
- **[`HITL_PARKED`](../../../protocol/drive-exits.md).** Once **every** parked item has an answer — a
  comment by the signed-in user or an author with verified repository write access, last edited (or posted) later than the park, on the item's
  thread or in a
  pull-request comment with a line `answer <key>: …` — the re-arm keeps the
  answers in the drive's state directory, unparks every item at once (or none),
  leaving in the drive ledger a resolution receipt for each (the answers it
  consumed and when), and hands the answers to every pass as human verdicts
  (`$DRIVE_PR_PASS_NOTICE`) until one exits `0`, across later re-arms too.
  A comment the drive itself writes (one opening
  with an outcome token, or carrying a hidden marker other than an answer's
  record) is never an answer.
  Read [structured answers](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  under the rules below. Each person's latest answer
  replaces their earlier one. Different choices, different notes, or a
  structured answer beside another person's free answer leave the item
  disputed and parked. The dispatcher notifies the disputing answers.
  An explicit re-arm can also clear a park whose review thread GitHub
  reports as resolved. Dispatch enables this for a validated request
  and reports what it still waits on when a pending re-arm cannot proceed.
  With any item still waiting nothing is unparked. If the PR conflicts with
  its base, the first gate reports `PR_CONFLICTING` before the park: the
  re-arm attempts conflict repair within its budget. Successful repair lets
  the next gate park on unanswered questions; a remaining conflict stops
  [`PR_CONFLICTING`](../../../protocol/drive-exits.md), including when repair fails, is disabled or has
  spent its budget, or the base cannot be read. Otherwise the drive stops with [`HITL_PARKED`](../../../protocol/drive-exits.md) at its first gate
  again, naming what it still waits on; at the `wide`
  autonomy level, except where every unanswered item has no person's answer
  and the class
  `escalated`: the re-arm then unparks them with the answered ones and
  hands them to the first round to decide provisionally (§ Autonomy). One
  unanswered item of any other class stays parked, at every level.

**Structured answers.** In a pull-request comment, write
`answer <key>: approve` for the recommended option, or
`answer <key>: choose <option>` for another option, `<option>` being its
name. A thread reply may contain just `approve` or `choose <option>`. A line
`note <key>: <text>` may add a condition of at most 500 characters.
The whole comment must contain only answers and their notes, apart from
blank lines, an answer's record and identifiable notification quotes.
Other prose, code, HTML, duplicate lines or unmatched quotes make the
answer free. An unknown option or an approval without a recommendation is
also free. A note alone answers nothing.

**Bind the answer to its framing.** Copy the notification's line including
its [decision digest](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
for example `answer <key>: approve [3fa9c2d1e0b4]`. A newly framed park stores
the first 12 hexadecimal characters of its canonical decision's SHA-256
hash; the ledger publishes that stored digest unchanged. A different digest
makes an answer stale, including an unknown option or a comment with extra
prose: the item stays parked and the next notification explains why. A
disagreement between local and published framing leaves the item parked
until the ledger catches up. Answers without a digest and legacy parks
without one retain their time-based binding.

Matching normalizes Unicode, case, phone quotes and dashes, the emphasis
mark `*` (read as `_`), bold marks, backticks and whitespace, and drops one
final full stop or exclamation mark.
Every person's latest structured answer must choose the same option with
the same note. If all latest answers are free, the pass receives them all
to interpret. The
forms, the normalization and the limits are listed in the Protocol's
[needs and structured answers](../../../protocol/needs-and-answers.md) chapter.

**Apply a structured verdict.** The pass notice and kept answers include
the chosen option, its framed decision and any note. Apply that option as
the decision states it. A note may narrow the option or add a condition;
it cannot widen permission. If the note conflicts with the option or asks
for more, park the item again and quote the note. Name the chosen option
and its author in the outcome reply. Never decide provisionally over any
item with a person's answer, including a disputed item.

Replacing a driver that still holds its locks is a **takeover**:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive <PR> --take-over --bots-only -- claude -p "/jig:drive-pr --bots-only <PR>"
```

It reads the `drives.ts` doctor verdict for this pull request and limits
ledger recovery to the same pull request. A failed read refuses the takeover
and reports the helper's exit code, whether its deadline fired and the first
lines of standard error when present. A takeover is admitted only against a holder that is `WEDGED`, or whose process is confirmed gone by its
recorded identity (its pid answers no signal, or now belongs to a process
with another start time on POSIX, or another boot; Windows refuses a PID
that still answers when its identity cannot be verified) with nothing left
in its tree: no
uncommitted changes, unpushed commits or unconcluded git operation (on this
machine the takeover refuses, naming them, until they are pushed or
discarded), or no tree at all. A tree that no longer exists (its directory
is gone) has no working files to inspect, so the doctor reads its holder
`DEAD` and the
takeover is admitted with no person needed, as the plain arm recovers that
holder's lock. Unpushed commits may remain in the clone's shared Git storage;
the takeover records the tree (`vanishedTree`) and the first pass's `TAKEN OVER`
notice directs it to inspect branch refs and [reflogs](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) before redoing work.
An existing tree that is unregistered or cannot be
inspected stays `UNKNOWN` and is refused. Against any other holder it reports a [lock refusal](../../../protocol/drive-exits.md), naming the verdict. A wedged holder is stopped through `drives.ts` `--stop`, with
the identity check that command performs, bound by `--expect-started` to the
acquisition its doctor row named. Once it holds the locks, the
takeover records itself in the drive state (`takeovers`: from which tree and
account to which, the verdict, the round, the vanished tree), runs
`reconcile-replied-threads.ts` before the first triage, and resumes at the
drive's durable round. Held items carry over by their state: a hold whose
fix was pushed is resolved by the round as usual; a hold whose promised fix
is not verified as pushed is reopened: a thread is re-held unconfirmed on its
reply, as reconciliation holds a reply it finds (see **Confirming a reconciled
hold**), and a finding is released to be triaged afresh. The record lists
what was reopened and, apart, what could not be; the first pass is told
both.

When no driver of this clone holds the lock, the drive ledger decides. A
ledger that still names this tree's own driver `running` means that driver
ended without writing its stop, releasing its locks as it went: the takeover
is admitted as `DEAD`, stops nothing, and settles what the driver left in
this tree as any re-arm does. One that names this clone's driver in another
working tree is refused with exit `2`, naming that tree, since what it left
is that tree's: re-arm from there. One that names no running driver is
refused with exit `2` too: re-arm without `--take-over`.

**Across clones** no process can be stopped and no lock is shared, so the
takeover goes through the drive ledger (§ Running it, *The drive ledger*).
When no driver of this clone holds the drive and the ledger names a running
driver in another clone, `--take-over` is admitted when that ledger's
heartbeat (the time of its last write or beat) is older than its [lease window](https://github.com/jig-harness/jig/blob/hub-1.0/GLOSSARY.md#lease-window),
or at once when this host shows that driver's run ended; otherwise it gets a
[lock refusal](../../../protocol/drive-exits.md) that says when a takeover
becomes possible. A driver beats every 3 minutes from a timer of its own,
through every pass, gate and CI poll, quota sleep and mailbox pause, and its
ledger declares that beat (`beatSeconds`): its window is three beats, 9
minutes. A ledger that declares none (a release that renews its heartbeat only
between waits, or a driver that ended and kept its locks) keeps the long
window, the doctor's stall threshold (`DRIVE_PR_STALL_MIN`, floor 240
minutes), and so does a driver this host shows still running: its beats are
not landing, and it is not dead. The doctor's `WEDGED` reading is always the
long threshold. Once it holds its locks the taker posts an
append-only claim on the PR (`<!-- drive-pr-takeover-claim -->`: its tree,
clone, the ledger generation it read, the time), a claim of the shared
forge-claims module, and reads the claims back, again a few times while the
listing does not show its own; a read-back that fails, or never lists the
claim, refuses the takeover with [`INDETERMINATE`](../../../protocol/drive-exits.md). Of the claims on one
generation the earliest comment id wins, and a later claimant stands down
with [`TAKEN_OVER`](../../../protocol/drive-exits.md): at once when it sees the earlier claim, and at
its next beat or round boundary when a lagging read hid it. The winner seeds this clone's
state from the ledger, completes the takeover as above, and writes the
ledger. Every driver reads the claims at each beat and round boundary, and
stops with [`TAKEN_OVER`](../../../protocol/drive-exits.md), ending the pass it runs, when a claim in force
from another clone is newer than its own. A plain arm while the ledger names
another clone's running driver is refused with [`DRIVE_HELD_BY_OTHER_WORKTREE`](../../../protocol/drive-exits.md), and
the refusal prints the `--take-over` command once that driver's heartbeat is
past the window; a driver this host shows gone counts as stopped, so the arm
claims the drive and goes on. This arbitration holds only
once every driver of a PR runs a plugin version that reads the ledger: an
older driver writes no heartbeat and reads no claim.

Do not stop a driver that is making progress; take over one that is `WEDGED`
or dead, or another clone's whose ledger heartbeat is past the lease window or whose
run this host shows ended, with `--take-over`. Where the dispatcher's `rearm` stage runs, it launches
that takeover itself for a drive whose ledger heartbeat is past the lease
window and whose holder this clone's doctor reads `WEDGED` or `DEAD`,
whoever armed it. Never drive beside a driver whose claim is newer than
yours.
