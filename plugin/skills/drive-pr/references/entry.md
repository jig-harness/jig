# drive-pr: entry mode, arm, driver pass and autonomy in full

## Contents

- [Entry mode: arm the driver, or work one round (decide first)](#entry-mode-arm-the-driver-or-work-one-round-decide-first)
  - [Arm](#arm)
  - [Driver pass: you are headless and one-shot](#driver-pass-you-are-headless-and-one-shot)
  - [Autonomy: what the pass decides without a person](#autonomy-what-the-pass-decides-without-a-person)

The full text of the entry decision, the arm procedure, the driver pass's rules and what a pass decides without a person. [`SKILL.md`](../SKILL.md) keeps the decision table and the operative rules of each, and links here for the detail. Commands write this skill's directory, the one holding `SKILL.md`, as `<skill-dir>`: replace it with that absolute path before running one.

## Entry mode: arm the driver, or work one round (decide first)

**exact** — Route by the documented environment/flag table before running a round.

An explicit request to release a stranded CI hold is recovery, not an arm
request. Before the mode table below, read the README section
[Recovering a stranded CI hold](../README.md#recovering-a-stranded-ci-hold).
Re-read the drive doctor and establish stopped local
ownership, review convergence on the current head, no human decisions and a
clean matching worktree. Run the printed CI-hold release command only
for that explicit request, from that worktree with its expected head and
diagnosed label transition (`--expect-transition`);
relay any refusal without bypassing it. Observe label removal and fresh CI
on that head, report those separately from CI success, and stop without
arming a driver. A status question does not authorize recovery.

`/jig:drive-pr` is invoked two ways, and they must not behave alike: a **human or
agent session** asks for the PR to be driven, while a **pass `drive.ts`
spawned** is one round of a drive already running. Treating the first like the
second leaves a session working a single round and stopping — the ask was
"drive this PR", and one round is not that. Treating the second like the first
would have every pass arm another driver. Decide before anything else in this
skill runs — before § 0 and before the gate, because the gate's
`--bump-attempt` takes the session lease (§ 1):

| Signal | Mode | What you do |
|---|---|---|
| `$DRIVE_PR_TARGET` set | **Driver pass** | You are one round of a running drive. Read § Driver pass below first — it carries the never-background prohibition — then work one round, § 0 onward. Nothing else in this section applies. |
| `$DRIVE_PR_TARGET` unset, no `--interactive` | **Arm** (the default) | Start the unattended driver (in a terminal tab of its own or in the background, as `do_item.arm_drive` says), report, and stop. Do **not** work a round yourself. |
| `$DRIVE_PR_TARGET` unset, `--interactive` | **One in-session round** | Work exactly one round, § 0 onward, then stop — for a human who wants to steer each round. |

`$DRIVE_PR_TARGET` is the discriminator because only `drive.ts` sets it (see
the note beside § 1's gate command); it is deliberately not a flag an argument
could forge or forget.

### Arm

**exact** — Follow the admission, spawn, observation, and stop sequence; human clearance remains required where specified.

1. **Resolve the PR.** The argument — a number, `owner/name#N`, or a pull
   request URL, which may name another repository — else
   `bun "<skill-dir>/../../shared/command.ts" -- gh pr view --json number --jq .number` for the current branch. On a
   detached head `gh` names none; the PR the tree was attached to is the `pr`
   that `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state get` prints. Refuse
   with the error if none yields one; do not guess.
2. **Place the drive.** Run
   `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr attach-pr <PR> --place` with the PR
   as step 1 resolved it. It chooses the working tree that drives the PR and
   attaches the PR there: this session's own tree; from the clone's primary
   checkout, the tree that already holds the PR, else a new one it creates
   with git's `worktree add --detach` under the first root `gc.worktree_roots`
   names. A new checkout must be outside the directories in
   `gc.inactive_worktree_roots`. For a PR in another repository, apply the
   same rules in the clone the user file's `clones` map names for it.
   - exit `0` → it prints `{"pr", "repo", "tree", "created", "otherClone",
     "env"}`: arm in `tree`, with the number `pr`. `env.unset` names the
     variables the attach ran without, usually none. When it names any,
     remove each of them from the environment of the processes that run the
     checkpoint lookup below and the driver, so they read the repository,
     configuration, tree and drive state the attach read rather than this
     session's.
   - exit `3` → the PR is in another repository and no clone of it is mapped.
     Print its output, which names the command to run in a checkout of that
     repository, and stop.
   - exit `2` → the attach refused and names what is in the way (uncommitted
     changes, an unfinished operation, unpushed commits in the tree holding
     the branch, a fork, a missing or inactive worktree destination). Report
     it and stop: never create a branch for the PR, move another tree, or
     discard changes to get past it.
   - exit `11` → a live driver already holds that tree or the PR: report it
     with its details, as step 5 does for a refused spawn, and stop.
   - exit `4` → `$DRIVE_PR_TARGET` names this PR: you are a pass of its
     running drive, not an arm. Go to § Driver pass and work the round; never
     stand down for that driver, which is your own.
   - exit `5` → the PR is not open; exit `1` → a read failed. Report either.

   Placing comes before the checkpoint below because the checkpoint is read in
   the placed tree: for a PR in another repository, that is the clone whose
   tracker configuration names its issues.
3. **Refuse to arm an uncleared human checkpoint.** The PR serves **every**
   issue key its head branch's name carries (its `headRefName`, which a
   detached tree does not have checked out) and every one a closing keyword names in
   its body (`Closes`/`Fixes`/`Resolves <KEY>`) — check each one, never a
   chosen first. A key is `ENG-123` on Linear and Jira and `#123` on GitHub Issues; a
   branch carries it as `pull_requests.branch_name` renders it (`eng-123-…`
   for `ENG-123`, `123-…` for `#123`). An issue the body merely cites
   (`References:`, `Related:`, a prose mention) is context the PR does not claim to deliver, so its gate is not
   this PR's to honour and its lookup failing is not a reason to refuse. For
   each, read its labels through `/jig:do-item`'s tracker scripts, run in the
   tree step 2 placed the drive in
   (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill --cwd "<tree>" do-item get_issue "<KEY>"`) and, when
   it has a parent, the parent's description too, applying `/jig:do-item`'s
   human-in-the-loop (HITL) gate check
   ([`do-item/SKILL.md`](../../do-item/SKILL.md) Step 4a: the repository's `hitl`
   label, `issue_tracker.labels.hitl`, plus a parent `## Execution Plan` gate
   naming the issue) rather than a copy of it here. A PR that references no issue has no
   checkpoint to honour; a referenced issue whose labels — or whose parent —
   cannot be read (lookup failure, auth, CLI error) has an **unknown**
   checkpoint — fail closed: do not arm, report the read failure (the same
   stance `/jig:do-item` takes on an unreadable gate). If any of them carries an
   uncleared checkpoint and this run has no human clearance to proceed
   end-to-end, run step 4's command with `--mode print` added
   (`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill --cwd "<tree>" drive-pr arm-drive <PR> --mode print`),
   print its `command` and stop — review rounds pre-empt a judgment the
   issue exists to collect (the same rule `/jig:do-item`'s § Arm the drive
   applies). Without `--mode print` the script would arm the drive.
4. **Arm the driver** with the arm script, run in `<tree>` with `<PR>` as
   step 2 printed and without the variables its `env.unset` names:

   **exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

   ```bash
   bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill --cwd "<tree>" drive-pr arm-drive <PR>
   ```

   It reads `do_item.arm_drive` (default `auto`: a terminal tab of the
   PR's workspace where this session can open one, in Orca on a macOS or
   Linux host; the session's background execution elsewhere, Windows hosts
   included), `drive.pass_model` (default `sonnet`) and, from the host's
   user file or environment, `drive.pass_args` (default none) in that tree, and
   prints one JSON object: `command`, the driver's start command in the
   portable one-line form,
   `bun --cwd <tree> <drive.ts> <PR> --bots-only -- claude --model <model> -p "/jig:drive-pr --bots-only <PR> <pass role>"`,
   with the `drive.pass_args` words before `-p` when it is set (a Codex
   session's command carries `drive.codex_pass_args` before its prompt);
   `model`; `permissionMode`; `handles`; and `status`, which says what to do. A tab is a
   fresh login shell of the user's: `bun`, `claude` and the Claude account
   or profile the driver uses come from that shell, not from this session.
   - `armed` → the driver runs in a terminal tab of its own (`tab.title`)
     in the PR's workspace, and `drives.ts` lists it (`drive`): go to step
     6. Nothing runs in this session's background, and step 5 has nothing
     to check.
   - `already-live` → a drive already holds the PR (`drive`, with its
     `doctor` verdict) and no tab was opened: report it as step 5 reports a
     per-PR lock refusal, and stop.
   - `unconfirmed` (only under `arm_drive: tab`) → the tab opened, but
     `drives.ts` did not list the drive in time: read `tail`, what the tab
     printed, once, as step 5 reads a spawned driver's output. Open no
     second tab and spawn nothing.
   - `spawn` → spawn `command` with the harness's background execution
     (Claude Code: Bash `run_in_background`; Codex: `exec_command` with a
     short `yield_time_ms`, keeping the returned `session_id` for
     `write_stdin`). If the host exposes neither managed background tool,
     print the command with that limitation and stop. Never claim it was started
     without a handle or a completed command result. When
     `fallback` is set, `auto` meant a tab and the driver goes to the
     background instead: say why (Orca refused the tab, a Windows host, or
     a tab whose drive `drives.ts` did not list in time, whose `tail` to
     report too; a driver that tab did start holds the PR's lock, so this
     spawn then meets step 5's exit `11`).
   - `print` → print `command` with `reason`, and stop.
   - `failed` → report `reason` with `command` (built where the tree is
     known, on the default model when the configured one cannot be read),
     and stop. Exit `1`: the setting cannot be honoured here (`tab` outside
     Orca, on a Windows host, or a tab Orca refused) or a setting, the model
     or the working tree cannot be read; exit `2`: a malformed command line.

   **exact** — For `spawn` in Claude Code, pass the Bash call's `timeout` of `28800000` (8 hours) with
   `run_in_background`; a drive runs up to `--max-rounds` rounds of up to 90
   minutes each, so it outlives the harness's default. Eight hours does not
   cover every drive: a quota sleep (up to `DRIVE_PR_QUOTA_MAX_SLEEP_SEC`,
   default 6 hours) or a long `--max-rounds` can take it past that, and it is
   then stopped like any other limit stops it. Claude Code, in a
   session that runs unattended (`claude -p`, the Agent SDK, a cloud or
   scheduled session), stops a background command after 30 minutes (10 in a
   `claude -p` run whose prompt is passed as text) unless `timeout` says
   otherwise, and holds `timeout` to 2 hours unless the environment variable
   `BASH_MAX_TIMEOUT_MS` is raised (to `28800000`). The limit exists from
   Claude Code 2.1.285: from 2.1.288 a local terminal session has no such
   limit, and from 2.1.285 to 2.1.287 every session does. When the limit fires it stops the driver mid-round. The pass's agent
   context is lost, but its edits and unpushed commits stay in the worktree:
   check `bun "<skill-dir>/../../shared/command.ts" -- git status --short` and `bun "<skill-dir>/../../shared/command.ts" -- git rev-list --count 'refs/remotes/<remote>/<head-branch>..HEAD'` before
   re-arming, in the tree the drive ran in (`<head-branch>` is the PR's head
   branch: a detached tree has no `@{u}` to count against). The next drive recovers the stale locks and resumes from the
   saved state.
   Do not raise `BASH_DEFAULT_TIMEOUT_MS` instead: it also becomes every
   foreground command's default.

   A drive likely to run past the ceiling (8 hours here, or 2 hours on a
   machine without `BASH_MAX_TIMEOUT_MS`) must start outside the harness
   instead: a terminal tab is outside it, so in Orca `auto` already does
   this; elsewhere, a terminal or terminal-multiplexer pane of its own. Run
   `command` there (`--mode print` prints it) and redirect output to a file
   if needed. Stop it with
   `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives --stop <PR>`, which verifies the
   driver's identity and cancels its pass before releasing locks.

   `--bots-only` is always on: an unattended sweep never acts on human threads
   (§ 2). Forward the invocation's own drive flags — `--keep-draft`,
   `--max-rounds N`, `--handoff-at …`, `--pass-model M`, `--pass-args "W"`,
   `--targeted-checks`, `--no-targeted-checks` — to `arm-drive.ts`,
   which puts them in `command` before `drive.ts`'s `--`, never in the pass
   prompt; for `--pass-model` it also writes the model the value resolves
   to into the pass command's `--model`, for `--pass-args` the words before
   `-p`, and the driver log names the flag as the source. Without `--max-rounds` the budget is the
   repository's `drive.max_rounds` (default 10); pass the flag only to override
   it. `--max-rounds` counts from the durable state, so
   re-arming a PR that has already run rounds resumes it ("at round 4 of 10")
   rather than restarting the budget; only `--rearm-budget` extends a spent
   one, within the round ceiling ([§ Picking up a stopped drive](running.md#picking-up-a-stopped-drive)). `--pass-model` names the model each
   pass runs on for this drive (a model id, a Claude Code alias or a routing
   tier) over `drive.pass_model`; the driver log and `drives.ts` name it.
5. **Check the spawn once, a few seconds later** — not immediately and not in a
   poll loop, so lock acquisition has time to resolve (for an `unconfirmed`
   tab, read its `tail` the same way; the script already waited):
   - exit `11` (single-instance lock), or a `SESSION_LEASE_HELD` diagnostic on
     the driver's output, naming a **per-PR** or **worktree**
     lock → a drive is already live: report it with the holder's details and
     the verdict the refusal names, and do not retry. Do not stop a driver
     that is making progress; when the refusal says the holder is `WEDGED`
     and prints the `--take-over` command, run that command instead
     ([§ Picking up a stopped drive](running.md#picking-up-a-stopped-drive)). Read the diagnostics' `pr` field first —
     a worktree-lock refusal can name a different PR entirely.
   - a `SESSION_LEASE_HELD` diagnostic naming a **session lease held by your
     own session** (an earlier `--interactive` round or a hand-run
     `finish-round.ts` left it behind) → the one lease refusal that is safe to
     clear. Key on the diagnostic, not the exit code: the driver meets this
     lease in its own round-counting `bump-attempt` call and flattens any
     failure there other than a PR-wide hold (`13`) to driver exit `1`. Clear
     only after these positive checks:
     `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state lease <PR>` names a pid,
     the process-check command printed in the refusal (from `pidCheckCommand`
     in `shared/drive/proc.ts`) confirms *your* session on the recorded host,
     and `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drives` lists no live drive on
     this PR. Use the printed command rather than choosing a host's process
     probe yourself. If the check cannot be completed, report the holder and
     stop. Otherwise run
     `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state clear-lease <PR>` and
     re-arm once. Any other holder: stop (§ 6's exit table).
   - any other non-zero exit → a failed arm; report the exit code and the
     captured output.
   - exit `0` inside the window → the drive already reached a terminal state;
     report its own reason.
   - still running → armed. Go on to step 6 and report; poll only after
     that report, and only if keeping a Codex host session alive is
     required for the command to continue (below).
6. **Report and stop.** When step 4 found the drive `armed`, or step 5
   found it still running (not refused, failed or already finished), report.
   State: armed, the
   PR, the tree it drives from, where it runs (the tab's title, or the
   background task's handle), the pass model (`model`), the permission mode (`permissionMode`), the verified
   driver-log path (`drive.log` when the script found the drive listed, else
   `drive.ts: driver log → …` in its output, or `drive.ts: driver log
   unavailable: <reason>` when it keeps none; confirm it is a regular file
   and can be opened for append with `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr portable check-log <path>` before
   quoting it — `drive.ts` prints the path before taking its locks and its log
   writes are best effort — never a `<state dir>` template), and the handles
   `handles.list` (list) and `handles.stop` (stop). End the turn only when doing
   so preserves the driver (see the Codex session lifetime below). After handing over, do
   not touch the drive's state, threads, or worktree: the driver owns them.

The documented pass commands are Claude Code's `claude -p` and Codex's
`codex exec` (§ Running it), and `arm-drive.ts` builds the one of the agent
tool this session runs in. A Codex session opens a terminal tab where
Orca can and otherwise receives `spawn`. Poll its command handle once for
the arm check. If the host ends child processes with the session, keep the
session alive and poll until the drive ends, or use an external terminal;
a command handle alone does not prove the drive survives session exit.
`--pass-model` supports either vendor; `--pass-args`'s words remain Claude
Code's and are refused for Codex (exit `2`). A Codex pass carries the bypass
only on a host that set `drive.codex_bypass`, and the host's
`drive.codex_pass_args` before its prompt; `permissionMode` says the selected
sandbox mode when present, or `inherited` only when neither it nor the bypass
is present. An OpenCode session arms OpenCode's pass command, in the
background and never in a tab (whose fresh shell would drop its provider
account's pin). It uses the pass model precedence above, with `--auto` only on a host that set `drive.codex_bypass`, and with
no extra words (`--pass-args`'s words are refused). In any other agent
tool, do not arm:
`arm-drive.ts` answers `print` with Claude Code's command, so print it, say
why, and do not substitute a guessed pass command. A person can put their
own tool's command after the `--` and run it.

### Driver pass: you are headless and one-shot

**exact** — Complete the foreground sequence in this turn; the waiting and recovery protocol is fixed.

A `claude -p` pass has no next turn. When it stops producing output the process
exits and any background-task notification is lost — `drive.ts` then reads exit
`0` as a finished round with the commit unpushed: the replies that promised it
are not true on the PR, CI stays on the old head, and the next round spends a
pass on pushing it. So in a driver pass: never end your turn waiting for a
background command, a remote test box above all; run every step the round
depends on to completion **within the turn**, and do not stop until
`finish-round.ts` returns.

The driver sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` for spawned passes,
and `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` unless the environment already chooses a
prompt-cache lifetime or names another endpoint with `ANTHROPIC_BASE_URL`.
Claude Code removes background tool parameters and auto-backgrounding under
this setting; other runtimes follow the foreground rule below. A process a
pass leaves running when it exits (a shell `&`, a background terminal) is
found by the `$JIG_DRIVE_PASS_TOKEN` it inherits and stopped, and the pass is
restarted, with or without work in the tree, with a notice that starts
`RESTARTED AFTER A PASS LEFT A BACKGROUND TASK`, within
`drive.pass_deadline_retries`. Only Linux's `/proc` shows the token: on
another POSIX host nothing shows that a process still in the pass's process
group is the pass's, so the driver ends none there and keeps the locks until
the group is empty. On Linux that group counts as the pass's only while its
own leader, or a member with the token, is in it: a stranger that got the
pass's number is never signalled, and one that cannot be told apart keeps the
locks. On Windows the driver follows the process
tree while the pass runs, and ends nothing it finds there: it names the
processes, stays alive and keeps the locks until they are gone, so end them
yourself. If that driver is ended first, its locks stay until the host has
restarted or the pass's time limit plus ten minutes have elapsed: no later driver can tell whose those processes are. A process that may be the pass's, because its creator came and went
between two readings or its creation date cannot be read, counts as one. A
failed review pass and every repair pass, held push or not, get the same scan
before any post-pass mailbox checkpoint; their tasks are
stopped before any pause wait, retry or lock release, and a task that cannot
be witnessed gone keeps the locks rather than letting a re-run or a timeout
release them beside it. On Linux, the driver retries unreadable environments
only for possible pass descendants. A live, older ancestor outside the driver's pre-pass parent
chain can rule out a candidate, and so can a younger ancestor reached
before any of the driver's ancestors whose readable, well-formed
environment lacks the pass token and which is outside the pass's process group and cgroup, both known, or an older shared different-user daemon in the driver's parent chain whose child with that same user id shares that daemon's cgroup outside the pass's cgroup and `user@<uid>.service`. When a Linux drive starts outside `user@<uid>.service` (read from `/proc/self/cgroup`), it runs each pass in a group of its own (systemd scope via `systemd-run --user --scope --collect`) after an asynchronous bounded user-bus check before the final pre-spawn checkpoint; once pre-exec entry is witnessed, unreadable processes outside both the pass scope and `user@<uid>.service` are cleared, while unmarked processes inside the scope stay `unknown` (locks held, never killed via the scope; stopping still uses the existing process-group and per-task signal path after rechecking each proven task's identity) so long-lived daemons started by a pass that lived on before are not killed. Before any pass spawns, the driver durably records its token, monotonic boot-uptime start, pass time limit, and expected scope path (marked not entered yet) against both locks; a missing or replaced lock row is treated as a lost lock (notes takeover, writes no fallback, refuses with `exit 11`), while a true database write error falls back to the token-bound fallback file (refusing `exit 1` with locks released if neither can be written), and readers honor a newer fallback over an older row (checking both when incomparable) while keeping the fallback until committed. If scope entry fails before the agent starts, the record stays pending rather than saving a permanent fault, clearing once no token, group member, scope process, or unreadable doubt remains. A foreign host's lock is never taken over by itself; on the same host, the `limit + 10m` automatic expiry applies to uninspectable pass records whose driver is not seen alive in this PID namespace (including another Linux PID namespace on the same boot, counting from monotonic boot uptime, or from `renewed_at` / `acquired_at` on older records without `uptimeSec`; disabled when `DRIVE_PR_PASS_TIMEOUT=0`). Refusals for foreign locks, disabled deadlines, and unreadable records name holder, host, start time, and `drives.ts` (same directory) with `--clear-lock <PR>` (atomic token-checked deletion that still inspects readable records beside an unreadable file or row and refuses live local drivers, fresh foreign or other-namespace heartbeats, visible running passes or scopes, and unreadable scopes on this boot or unreadable `/proc` / `ps`, sparing other pull requests' locks including unreadable worktree rows of another holder; if cleared against a merely sleeping driver, that woken driver does not recheck its driver lock rows before starting a pass or pushing). A drive already running inside `user@<uid>.service` takes no scope and uses the process scan as before plus the shared different-user daemon rule (see the host and state tables in `README.md`). The original
clone repeats the same check when re-arming a retained pass. If the scan still cannot answer, the driver
retains both locks, records the program names and read errors in its stop,
and reports `LIVENESS_READ_FAILED`. Re-arm from the original clone once its
scan shows no remaining pass processes. Another clone cannot clear that
stop from the ledger alone. If a pass
exits `0` with uncommitted edits and this tree's unverified holds from the
current round, the driver stops as [`WORKTREE_UNCLEAN`](../../../protocol/drive-exits.md), naming the
unfinished held fixes. This stop does not claim convergence.

Never use the Bash tool's `run_in_background` in a driver pass — not for the
commit, not for `finish-round.ts` (the one step that pushes), not for
validation. Run each step in the foreground. The Bash tool's per-call ceiling
is the real constraint: for a step that can outlive it (a commit whose
pre-commit hook runs a long suite, a push that runs the pre-push suite), use the
**foreground wait**. It is two calls, launched once and waited on as often as
the ceiling requires, all inside this turn.

**Under Codex, use Codex's own command session instead.** Codex's default Linux
sandbox ends the processes a tool call started when that call returns, and a
runner's survival there cannot be verified, so as a conservative policy
`launch` refuses at once under Codex (exit `4`) and starts nothing. Run the step's command itself through `exec_command` with a
`yield_time_ms` below the call ceiling, and while it is still running poll
the same session with `write_stdin` and empty input until it exits; that
session belongs to Codex and outlives each call. Where neither tool is
exposed, run the command in one foreground call and, if it cannot finish
within the ceiling, stop and say so. The forwarding rule below,
the round's own flags in the command, holds the same way.

Launch — one call, returns as soon as the command has started. On POSIX, `foreground-wait.ts` keeps the
command in the pass's own process group, so the pass's deadline and stop
signals reach it. On Windows, the runner starts independently so it survives
the launcher, and its recorded creation identity joins the pass's cancellation
registry. The helper records its output, result and pids in one generation
directory per launch under the ignored
`.context/foreground-wait/` (the directory is the atomic launch claim). Forward the round's own
flags in the command (`--bots-only` when the round is driven `--bots-only`,
per § 6), or a human thread on a touched file refuses the push:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr foreground-wait launch -- bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr finish-round --bots-only
```

Wait — its own call, repeated until it prints a final status. It blocks up to
540 s by default (`--max-sec N` to shorten), so set the Bash tool's `timeout`
above that and below its 600000 ms max. Supply a positive integer for `N`.
An invalid or missing value after `--max-sec` exits `2`. A Claude Code
subagent passes `--max-sec 240`: its prompt cache lasts five minutes by
default, where the pass's own lasts an hour, and a longer wait has it write its
context again.

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr foreground-wait wait
```

`wait` never returns the command's own exit status as its own — that would
collide with its control codes. `0` means the command finished and exited `0`
with its process tree confirmed stopped; `30` means the command failed or
its process tree could not be confirmed stopped (the `command-exit: N` line
preserves the command's status); `20` means still running — call `wait` again; `21` means the runner
was lost: no process recorded for the launch is alive and no result was
published. Its report shows at least the command's last 4 KiB of output,
repeating what an earlier `wait` already showed, or says that no log was
written, so the runner may have been lost before it started the command.
Otherwise each `wait`
relays only output not yet shown (a bounded tail if a great deal arrived).

The supervisor establishes its own process identity before executing the
command. If ownership cannot be established, the command does not execute and
the wait reports failure. A short successful command can therefore finish
before the next process snapshot without losing its ownership anchor.
If the supervisor cannot publish a startup record, the launch fails. When
the command has started, the supervisor cancels it and checks that its
process tree stopped before reporting the outcome.

Never call `launch` to resume a wait: a second copy of the command (a second
push, or a commit racing the first's `index.lock`) would start beside the
first. `launch` refuses (exit `3`) while any earlier generation is still alive
or has an unverified process tree, and retains that generation's evidence.
That refusal is a backstop, not the procedure. Only on exit `21` — no recorded runner, command or descendant is alive — is a
relaunch allowed, and then only after the step's own check: `bun "<skill-dir>/../../shared/command.ts" -- git log` for a commit that may already
have landed, and for `finish-round.ts` its idempotence. `21` does not see a
descendant that outlived both the runner and the command (re-parented to init),
so that check is the authority, not the exit code. When a command has
outrun its own documented budget, treat it as hung and report it rather than
waiting indefinitely.

Backgrounding is for an `--interactive` session only, whose process survives to
receive the notification.

**Every driver pass ends with its round report** (§ 8), a repair round's
too: the driver reads the last one into the closing report it writes at its
stop.

**A notice from the driver.** When `$DRIVE_PR_PASS_NOTICE` is set, read it
before § 0: the driver recovered from a stop without a person and tells this
pass what it inherits. Its first line names the case, and a notice can carry
two (a takeover and the answers a re-arm read). A notice too long for one
environment variable is cut, and its last line names the file in the drive's
state directory holding all of it: read that file before acting.

| Opens with | What happened | What this round does |
|---|---|---|
| `WORKTREE_UNCLEAN` | The drive stopped with [`WORKTREE_UNCLEAN`](../../../protocol/drive-exits.md) and requested settlement in the original tree | Inspect the uncommitted work. On § 1's `CONVERGED` result, continue settlement: validate and commit work belonging to the change, discard only work established as unrelated, and push through `finish-round.ts`. Stop nonzero if ownership is unclear; leave the clean-tree certification to the driver |
| `RESTARTED AFTER A PASS DEADLINE` | The previous pass was killed at its deadline; its uncommitted edits and unpushed commits are listed and are still in the tree | Start from that state: finish, validate and push what is sound, discard what is not on purpose, then triage as usual. When it names an inherited head, add `--inherited-head <sha>` to § 1's gate (without it the gate reads unpushed commits as `HEAD_LAG`, and a tree with only uncommitted edits as converged) and push them through `finish-round.ts` with the round's own fixes |
| `UNPUSHED COMMITS` | Local HEAD carries commits the PR's head lacks: a pass ended without pushing them, or the drive was armed over them. They are listed, with the uncommitted edits, and are still in the tree | Validate what is sound and push it through `finish-round.ts` with the round's own fixes; discard what is not on purpose. Add the `--inherited-head <sha>` it names to § 1's gate: without it the gate reads the unpushed commits as `HEAD_LAG` |
| `UNCOMMITTED EDITS` | The tree holds edits no commit carries: a pass ended without committing them. They are listed and are still in the tree | Validate what is sound and push it through `finish-round.ts` with the round's own fixes; discard what is not on purpose. Add the `--inherited-head <sha>` it names to § 1's gate: without it the gate can read the PR as converged over the edits |
| `STALLED` | The last passes changed nothing the driver can observe; this is the one extra round before the drive stops with [`STALLED`](../../../protocol/drive-exits.md). It lists what the tree holds now | Finish what the tree holds first (§ 5, **A tree the round inherits**), then act on the open work. If a step refuses and you stop, or you decide not to act, end the handoff narrative with one paragraph naming the step that refused (its script, exit code and state) and what would unblock it, or what you decided and why — the stop prints what this round recorded |
| `RE-ARMED AFTER A STALL` | The drive before this one stopped with [`STALLED`](../../../protocol/drive-exits.md); the notice carries what its passes recorded last, and says when it left work in this tree, which this drive then takes as its own to finish | Finish what the tree holds first (§ 5, **A tree the round inherits**), find why those passes did not act and act on it; if a step refuses and you stop, record it (§ 8) |
| `RE-ARMED AFTER A PASS DEADLINE` | The drive before this one stopped with [`PASS_DEADLINE`](../../../protocol/drive-exits.md): its passes reached their deadline and the driver did not restart them again; the notice says when they left work in this tree, which this drive then takes as its own to finish | Finish what the tree holds first (§ 5, **A tree the round inherits**), in steps small enough to end inside the deadline |
| `RE-ARMED AFTER THE CI-REPAIR BUDGET WAS SPENT` | The drive before this one stopped with [`CI_REPAIR_SPENT`](../../../protocol/drive-exits.md): CI still failed on its converged head after its repair passes and the diagnosing session that followed them | Work the round as usual. On a new head this drive has its own CI-repair passes, which the driver dispatches once the review converges again; on the same head it stops again with the recorded diagnosis, unless an answer has removed the park that diagnosis named |
| `RE-ARMED AFTER AN INFRASTRUCTURE FAILURE PERSISTED` | The drive before this one stopped with [`CI_INFRA_PERSISTED`](../../../protocol/drive-exits.md): every failing check had failed on the infrastructure through its re-runs and head moves | Work the round as usual; nothing in the code needs repair for it, and the driver re-runs the checks once the review converges again |
| `TAKEN OVER` | This drive replaced a wedged or dead driver; holds whose promised fix is not verified as pushed are listed: each thread re-held unconfirmed on its reply, each finding released, and apart those that could not be reopened; a failed reconciliation is said here | For a re-held thread, read the anchored code, make the promised fix if it is missing, then confirm it with the hold command shown; or supersede the reply with a fresh outcome. Triage a released finding afresh. Check each item that could not be reopened against the held batch first |
| `RE-ARMED WITH HUMAN ANSWERS` | Every parked item was answered by the signed-in user or a verified repository writer and is unparked; every item has a `[kind] key — url` entry, answer bodies may be cut, and the file named on its third line holds every answer in full | Treat each answer as a person's verdict on its item: act on it, reply with the outcome it leads to, and resolve or hold as usual |
| `RE-ARMED TO DECIDE PROVISIONALLY` | At the `wide` level, parked items of the class `escalated` that nobody answered are unparked, one `[kind] key` line each | Check each again first: the level read afresh (an off-hours window may have closed), and `decide`'s `wide` conditions (no sensitivity flag, no stakeholder category, no persisted-data or published-contract consequence; for a thread, a recorded `escalate` ruling of the class `escalated`). Where one fails, park the item again under its class (§ 4). Otherwise decide it this round, provisionally and with a reply outcome only: a thread with `provisional-reply.ts`, a finding with `decide`'s ruling recorded as `decide-provisional` (§ 8) |

### Autonomy: what the pass decides without a person

**exact** — Read the level at each decision point; act on the column it names.

The repository's `autonomy` section sets how far a pass decides without
asking ([configuration](../../../CONFIGURATION.md#autonomy)). Read the level
afresh before each decision below, never once per round:

```bash
bun "<skill-dir>/../../shared/autonomy.ts"
```

It prints the effective level and where it came from: the repository's
`level`, a person's own layer or the environment, capped by the repository's
`max_level`. Inside one of the `autonomy.off_hours` schedule's windows (the
machine's local time) a driver pass runs at the off-hours level instead,
capped the same way, and the line tags it: `autonomy: wide (off_hours) (…)`.
A session with a person in it (no `$DRIVE_PR_TARGET`) reads `attended`
unless that person chose a level, and never runs at the off-hours level.

In a pass, the ceiling and the park classes come from the pull request's
base branch, at the commit the driver names in `$DRIVE_PR_POLICY_BASE`, and
the line ends `policy from the base branch at <commit>`. For a stacked layer
the integration branch's policy, at `$DRIVE_PR_POLICY_BOUND`, bounds the layer
below: the lower ceiling and the union of the park classes apply. What this pull
request changes in `max_level` or `park_classes` does not apply to its own
drive. When the line says the base branch's policy cannot be read, run at
`attended` and park new decisions on the table below under
`human-decision` (§ 4), naming in the record that the policy could not be
read. Carry out an already-decided deferral through its protocol.
Never set `$DRIVE_PR_POLICY_BASE` or `$DRIVE_PR_POLICY_BOUND` yourself.

| Decision | `attended` | `unattended` | `wide` |
|---|---|---|---|
| File any other tracker issue a skill needs, such as a follow-up or reflection escalation | `file-issue` confirms first | File it with the filed-by line | Same |
| Carry out a deferral ruled by the triage rubric or Review Arbiter | Follow the [deferral protocol](../../resolve-review-comments/references/deferral-protocol.md#who-decides-a-deferral) without confirmation | Same | Same |
| A technical choice `decide` rules reversible inside one pull request | Decide and record | Same | Same |
| A technical choice `decide` would rule underdetermined | Rule it `underdetermined`: name the missing evidence in a spike issue, or a comment on the existing issue | Gather the missing evidence within the round's budget, then apply the ladder; a call it still cannot settle is escalated | Same |
| A technical choice `decide`'s last row would escalate: no sensitivity flag, no stakeholder category, no persisted-data or published-contract consequence | Escalate | Escalate | Decide it, marked provisional: record it as `decide-provisional` (§ 8) |
| A bot-review thread the arbiter rules `escalate` with `class: escalated` and no recorded human decision behind it | Park under `escalated` (§ 4) | Same | Reply provisionally with a reply outcome, resolve and record it (below) |
| A bot-review thread the arbiter rules `escalate` with any other class | Park under its `class:` (§ 4) | Same | Same |
| Unpark unanswered items after `HITL_PARKED` (conflict repair leaves them parked) | Never | Never | The re-arm hands `escalated` items with no person's answer to the first round to decide provisionally; any dispute or item of another class stays parked |

The registry's classes are on no row: no level decides them, and a park
outside them is refused (§ 4). Every decision taken is recorded where a
person can reverse it (§ 8).

**A provisional reply** answers a thread with `rejected`, `wont-fix` or
`deferred` and the rationale, never a fix, so it never grows the diff.
Write the reply as § 3 does, then post, record and resolve it in one call:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun "<skill-dir>/../../shared/command.ts" --stdin-file .context/scratch/reply.md -- bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr provisional-reply <THREAD_NODE_ID> [PR] --class escalated --what "<what was decided, one line>"
```

It refuses (exit `3`) below `wide`, and unless the arbiter's ruling you
recorded for the thread (its `rule` record, § 4) is `escalate` with the
class `escalated` and no person's decision behind it: park the thread under
its class instead (§ 4). A re-run completes a reply already posted, with
its posted outcome and at any level, and refuses (exit `3`) one a person
commented after. The reply carries
`**provisional**` after its outcome token and says how to reverse it. A
thread standing on a provisional reply is never triaged again:
`triage-thread.ts` refuses it (exit `3`), `reconcile-replied-threads.ts`
skips it, and the gate counts it as no work even when a person unresolved
it. A person reverses it by commenting on the thread (or, for a `decide`
ruling, on the pull request with a line `answer <key>: …`) as an owner,
member or collaborator, whatever the comment says: before the next gate,
the driver records the reversal, unresolves the thread and parks the item
under `human-thread`, so it waits for that person. Once they answer and the
drive is re-armed, supersede the provisional reply with the outcome their
answer leads to (`reply-to-thread.ts`), then triage the thread as usual;
`triage-thread.ts` refuses only while the provisional reply stands. A
`**deferred**` provisional reply links the follow-up issue or the pull
request's `## Deferred` section, as any deferral does. An unresolve alone
changes nothing.
