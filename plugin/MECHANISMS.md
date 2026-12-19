# Where the model is in the loop: Jig's deterministic and reasoned parts

Some of Jig's parts are programs that run the same way every time. Others
are an AI model reading instructions and deciding. A team that adopts Jig
needs to know which is which. That tells it what it can trust without
reading it, what a model may change, and who notices when something breaks.
Without one page that says so, the line between the two is spread across
every skill's documentation and the code behind it. A reader then has to
trace the scripts to learn that the drive's loop control runs with
no model in it, or that the drive ledger is written only by the driver.

This page maps Jig **by mechanism**. For each part it names the
[deterministic part](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
that owns it (the script, where its state lives, what it refuses), the
[reasoned parts](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
that use it and what they are trusted to decide there, and who notices a
failure and who is asked to fix it. It is a view of the same
system: the
[lifecycle map](https://github.com/jig-harness/jig/blob/main/docs/LIFECYCLE.md)
walks it by stage, with the skill that owns each,
[FACTORY.md](https://github.com/jig-harness/jig/blob/main/FACTORY.md) walks it
by station, and [RECORDS.md](RECORDS.md) lists it by record: every file,
table, comment and label the parts below share, where it lives, who writes
it and what guards it.

**How paths are written.** A path in the plugin is written in full from the
plugin directory (`gc/install.ts`,
`skills/drive-pr/scripts/drive.ts`); once a section has given a file's full
path, or the folder a list of files sits in, it names those files by file
name. A path in Jig's own repository outside
the plugin starts with its top-level folder (`scripts/`, `modules/`,
`website/`, `.claude/`), none of which the plugin has. A path starting with
`~` or `.context/` is on the machine or in the working tree of the
repository being worked on.

Contents: [the two kinds of part](#the-two-kinds-of-part) ·
[when a model reads or writes Jig's code](#when-a-model-reads-or-writes-jigs-own-code) ·
[the map at a glance](#the-map-at-a-glance) ·
[each part](#each-part) ·
[the other skills](#the-other-skills) ·
[where the boundary rests on instructions](#where-the-boundary-rests-on-instructions)

## The two kinds of part

A **deterministic part** is a script with no model in it. Given the same
records it does the same thing, and when a record is missing or unreadable
it refuses or reports instead of guessing. Its state is a file on the
machine or a record on the forge (the code host, GitHub today) that another
script reads back. Examples: the gates, `jig gc`,
`skills/drive-pr/scripts/drive.ts`, the tracker scripts, the release step.

A **reasoned part** is a model session working from a skill's instructions.
These are the reasoned parts Jig has:

- **A skill's session**: a person starts `/jig:do-item`,
  `/jig:audit`, a follow-up command and the like, and the model follows its
  `SKILL.md`.
- **A drive pass**: one round of a
  [PR drive loop](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  (a *drive*, run by [drive-pr](skills/drive-pr/README.md)). `drive.ts`
  starts each pass as a fresh agent process that gets one prompt and has no
  person at its terminal, for example
  `claude -p "/jig:drive-pr --bots-only <PR> <pass role>"`, the role
  saying it is one round of the running drive, not an arm. It triages, fixes,
  validates, commits and pushes (through
  `skills/drive-pr/scripts/finish-round.ts`), then ends.
- **An implementer**: the agent `do-item` hands the change to, chosen by its
  [route](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), with read-only
  [scouts](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) sent ahead
  of it.
- **The [Review Arbiter](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)**:
  the [`review-arbiter`](agents/review-arbiter.md) agent, which rules on
  contested review findings. It is given only the `Read`, `Grep` and `Glob`
  tools, so it reads and never edits.
- **The review's semantic tier and its lenses**: the reviewers `/jig:review`
  runs over a diff.
- **The audit's judgement**: the scores the audit session gives every
  criterion no [probe](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  settles.
The two kinds meet in one pattern almost everywhere: **a model decides, and
a script writes the record.** A pass chooses a thread's outcome;
`skills/resolve-review-comments/scripts/reply-to-thread.ts` posts it, and
refuses a reply that does not open with one of the outcome words unless
the caller passes `--no-outcome`, which is for a reply that is not an
outcome, such as a clarifying question. `do-item` decides to take an item;
`skills/do-item/scripts/tracker.ts claim` writes the claim, and refuses an
item that someone else holds. So a model's decision reaches a shared record
through a script that checks it.

What a model may change, and what only a script changes:

| A model may change | Only a script changes |
|--------------------|-----------------------|
| the repository's code, tests and documents, on a branch | the drive's state, locks, leases and its ledger comment (`skills/drive-pr/scripts/drive.ts`, `skills/drive-pr/scripts/drive-state.ts`) |
| a review reply's outcome and its reason (posted by a script that checks it) | the push of a drive's round (`skills/drive-pr/scripts/finish-round.ts`, `skills/drive-pr/scripts/guarded-push.ts`) |
| a change note, a decision record, an issue body | the drive's mailbox, lease and ledger records |
| an audit score where no probe decides | the follow-up marker, once claimed |
| a directive in a drive's mailbox, from the session that armed it; an answer to a question a drive [parked](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), when the model is the person's own session | the changelog's release sections, the plugin version and the tags (the release step) |

The right-hand column is protected by different things: some of it by the
forge, some by checks, and some only by the instructions every skill
follows.
[Where the boundary rests on instructions](#where-the-boundary-rests-on-instructions)
lists the parts that only the instructions protect.

## When a model reads or writes Jig's own code

**At run time, never by design.** In a repository that uses Jig, the
programs that run with nobody at the keyboard are deterministic: the
resource collection (`jig gc`), the launcher the
scheduled jobs run (`runtime/launcher.ts`), and the drive's loop control
(`skills/drive-pr/scripts/drive.ts`). They start sessions and read how they
ended. The only reasoning is inside the sessions they start: a drive pass,
a pickup's `do-item` session, a follow-up pass. Those sessions read
Jig's `SKILL.md` files and run Jig's scripts, but what they write is the
repository's own code, replies and records. The plugin they run is an
installed copy, and a change to it reaches a machine only as a released
version ([releases](README.md#releases)).

**In the repository's own work, a model writes the code.** What a session
writes in a repository that uses Jig is that repository's code and records,
and it is held to that repository's gates, review rounds and a person's
merge. A defect in one of Jig's scripts is a change to Jig, shipped as a
version. How Jig itself is developed, and what its own changes must pass, is
in [CONTRIBUTING.md](https://github.com/jig-harness/jig/blob/main/CONTRIBUTING.md).

## The map at a glance

One row per part. "Noticed by" is the first thing that sees a failure;
"asked to fix" is who gets the work. A defect in a script itself is always a
change to Jig, made by an implementer or a drive pass during Jig's
development and shipped as a version.

| Part | Deterministic owner | Reasoned users, and when | Failure noticed by | Asked to fix |
|------|---------------------|--------------------------|--------------------|--------------|
| [Gates](#gates-and-the-validation-plan) | `gates.command`; CI | implementer before the push; drive pass every round | the session that ran them; CI's required check | the session whose change failed them |
| [Change areas](#gates-and-the-validation-plan) | `skills/change-areas/scripts/` | review, drive pass, fix-ci, through the plan | the session that read the plan (exit 2) | whoever maintains the catalog |
| [`jig` command and timers](#the-jig-command-and-its-timers) | `jig.ts`, `runtime/verbs.ts`, `gc/install.ts`, `runtime/launcher.ts`, `runtime/upgrade.ts`, `runtime/scheduled-upgrade.ts`, `runtime/upgrade-record.ts`, `runtime/doctor.ts` | none | `jig doctor`; the jobs' receipts; the scheduler's own log; a person | a Jig change |
| [Resource collection](#resource-collection-jig-gc) | `gc/` | none | its receipts (`jig receipts gc`) | a person; a Jig change |
| [Follow-up marker](#the-follow-up-marker) | `shared/records/forge-claims.ts`, `shared/records/shared-forge.ts` | the follow-up session | the follow-up session (exit 1, 2 or 3) | a person deletes or marks the marker |
| [The drive](#the-drive-driver-locks-leases-ledger) | `skills/drive-pr/scripts/drive.ts` and its libraries | drive passes; the session that arms it | its exit state | a person, or a re-arm by hand |
| [Steering a drive](#steering-a-running-drive-the-mailbox-and-the-ci-hold) | `skills/drive-pr/scripts/mailbox.ts`, `skills/drive-pr/scripts/ci-hold.ts` | the session that armed the drive; a person | `guarded-push.ts`'s exit 17; the drive's exit 18, 19 or 1 | the sender resumes the directive; a person removes a leftover label |
| [Review threads](#review-threads-and-the-arbiter) | `skills/resolve-review-comments/scripts/` | drive pass; the arbiter | the pass (non-zero exit), then `drive.ts` | the next pass, or a person on a park |
| [Review and lenses](#review-and-lenses) | `skills/review/scripts/` | review's semantic tier and lens reviewers | the reviewing session (exit 2) | the session, or the repository's lens owner |
| [Tracker and forge](#the-tracker-and-the-forge) | `skills/do-item/scripts/tracker.ts` and its adapters; `gh` under deadlines | every skill that files, reads or claims | the calling session (exit 1 or 2, or the failure class's own, 5 to 11); the tick's report | a person (credentials); a Jig change (an adapter) |
| [Pickup](#pickup-claim-routing-pull-request-plan-intent-chain) | `do-item`'s claim, routing, pull-request plan and intent chain scripts | the `do-item` session; its implementer | the `do-item` session | the session stops and says why; a person |
| [Conflicts and CI repair](#conflicts-and-ci-repair) | `skills/resolve-conflicts/scripts/`, `skills/fix-ci/scripts/` | the drive's repair rounds; a person's session | the check before the merge concludes; CI | the pass or session repairing |
| [Changelog and release](#the-changelog-and-the-release) | `skills/changelog/scripts/`, the release workflow | implementer writes the note; the pass keeps it true | the changelog check; the release run; the follow-up | the session that wrote the note; a person for the release |
| [Hooks](#hooks) | `hooks/turn-budget-guard.ts` | every session (it acts on them) | the session (a hook error) | a Jig change |
| [The audit](#the-audit-probes-and-judgement) | `skills/audit/scripts/` | the audit session's judgement | `record.ts check`; Jig's audit-fit gate | the audit session |
| [Decisions, documents, reflection](#decisions-documents-and-reflection) | the `decide`, `adr`, `docs`, `reflect` and `review-reflections` scripts | the skills' sessions | the session (non-zero exit); the docs gates | the session; a person approves |
| [The other skills](#the-other-skills) | each skill's `scripts/`, where it has one | the skill's session | the session | the session |
| [Jig's own site and post-merge pass](#in-jigs-own-repository-the-site-and-the-post-merge-pass) | the site build and deploy workflow, `scripts/website-sync.ts` | follow-up and site-update sessions | the deploy run; the follow-up's website arm | the follow-up session, in a follow-up pull request |

## Each part

### Gates and the validation plan

- **Deterministic.** The repository's gate command (`gates.command` in its
  configuration, [CONFIGURATION.md § gates](CONFIGURATION.md#gates)) and CI,
  which is the authority. A drive validates each round by the
  [validation plan](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md):
  `drive.validation_plan_command` reads the changed files and prints the
  checks they owe, and without one the plan is the gate command alone.
  `skills/change-areas/scripts/resolve.ts` prints such a plan from the
  repository's
  [change-area catalog](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
  and `skills/change-areas/scripts/check.ts` checks the catalog itself. No
  state of its own beyond the catalog file. Refuses: a failing check fails
  the run; the catalog check exits 2 on a schema error.
- **Reasoned.** The implementer runs the gates before the first push; a drive
  pass runs the plan on the cumulative tree every round and does not push
  until it passes; `fix-ci` reads a red run. They decide how to fix what
  failed, never whether a failure counts.
- **Boundary.** A model changes the code until the checks pass; it does not
  change the gates' verdict. A drive has no path that skips the repository's
  hooks or the plan (there is no `--no-verify` path,
  [drive-pr § What it will never do](skills/drive-pr/README.md#what-it-will-never-do)).
- **If it fails.** The session that ran the check sees it first; on a pull
  request, CI's required check does, and the drive's repair round takes it.
  The session whose change failed the check fixes it. A broken gate is a
  change to the repository that owns it.

### The `jig` command and its timers

- **Deterministic.** `jig.ts` is one command-line parser over the
  components (`gc/component.ts`), which
  implements `runtime/component.ts`; it refuses a malformed command line
  with exit 2. The lifecycle verbs (`runtime/verbs.ts`) reach the
  components only through that interface. `jig install` prints each
  scheduled job first and writes it only with `--yes`: a systemd user
  timer, a launchd job or a crontab line (`runtime/scheduler.ts`), and the
  `jig` command, `~/.local/bin/jig` (`runtime/path-command.ts`). Each job
  runs a launcher copied under its own state folder,
  `~/.local/state/jig/gc/launcher/` for collection
  (`runtime/scheduler.ts` joins the job's state root), and the `jig`
  command runs its own copy under `~/.local/state/jig/launcher/`. At each
  run the launcher reads the agent tool's local plugin registration and cache
  for the installed plugin copy, falling back to `claude plugin list --json`
  or `codex plugin list --json` when those local records are missing,
  malformed or ambiguous. An update therefore reaches the job and command
  without a new install (`runtime/launcher.ts`). It refuses to run a script that lives inside a git
  checkout, which a worktree cleanup could remove. For a job it also checks
  that the copy is a released one before the job runs anything from it
  (`runtime/released-copy.ts`, copied beside the launcher). It computes the
  copy's git tree id, the hash git gives its file paths, git modes and bytes (the
  bookkeeping entries Claude Code adds at the top, `.in_use` and
  `.orphaned_at`, left out), and compares it with the clone of the `jig`
  marketplace the agent tool that named the copy keeps: the copy must equal
  the `plugin` tree of the clone's current commit, which is what the tool
  installs from (a release channel commit, the tag a pin names, or `main` for
  a machine that follows development), or the `plugin` tree of a commit in
  the clone that records the copy's version in its `Jig-Version` trailer (a
  full clone whose channel has moved past the installed version), unless a
  `Jig-Withdrawn` trailer says a rollback took that version off the channel.
  The version in the copy's manifest must be the one the tool reports
  installed. Git reads the clone's own object store with every `GIT_*`
  variable of the caller dropped, no system or user configuration, and no
  fetch of a missing object. The check reads at most 20,000 entries and
  256 MiB of the copy. The launcher checks the first agent tool's copy it
  finds and does not fall back to the other tool's when it refuses it, so an
  edited copy is reported and not routed around. A copy that fails is refused
  with one of four stable reasons and exit 1: `modified-copy` (the clone
  holds a tree for the copy's version and this is not it), `no-release-record`
  (the marketplace is registered from a local folder or is no git clone,
  holds no plugin folder, has withdrawn the copy's version, or has moved to
  another version and none of its newest 5000 commits records the copy's),
  `loaded-in-place` (Claude Code loads the plugin from a local folder) or
  `unverifiable` (the copy, the marketplace list or git could not be read).
  The refusal goes to stderr and to `refusal.json` beside the launcher
  (written whole, then renamed), which a verified run removes. The check runs
  on the copy the job starts with and again on the copy it would run after
  the scheduled upgrade, whatever the upgrade reported, and for a woken tick;
  the scheduled upgrade checks the copy a plugin update has just installed
  before it runs that copy's `jig upgrade --jobs-only`. The `jig` command a
  person runs is not checked. `jig upgrade` has each
  agent tool update the plugin on the channel it follows
  (`runtime/harness.ts`), printing each command first, then runs the newly
  installed copy's `jig upgrade --jobs-only`, which refreshes each job's
  launcher copy and rewrites the job from what it holds, keeping its
  environment, schedule and programs, and the `jig` command the same way
  (`runtime/refresh.ts`, `runtime/installed-job.ts`). It writes nothing
  where nothing differs. A tool that updates the plugin on its own
  ([automatic updates](README.md#automatic-updates)) leaves the launcher
  copies as they were. Before `gc --scheduled`, the
  launcher runs the installed copy's `jig upgrade --scheduled` under its own deadline, then
  asks the agent tool again which copy is installed and runs the job on it;
  whatever the upgrade came to, the job runs, and gets the upgrade's line
  for its receipt in `JIG_SCHEDULED_UPGRADE`. The `jig` command's script
  marks its launches (`JIG_LAUNCHER_ROLE`) and does not upgrade.
  `jig upgrade --scheduled` (`runtime/scheduled-upgrade.ts`) reads the user
  file's `upgrade` setting, withholds the upgrade on a machine that opted
  out, takes the interval under a file lock (`shared/file-lock.ts`) by
  writing a stamp naming its process (`runtime/upgrade-stamp.ts`) unless the
  latest one is younger than `upgrade.every` (an attempt whose process
  died counting as a failed one) or names a process still running it, withholds it for a harness pinned to a tag or ref, skips
  a plugin loaded in place from a local folder (a job's launcher refuses
  that copy before this runs), and otherwise runs the same
  update and refresh as `jig upgrade`, leaving a loaded launchd job's file
  alone. `jig doctor` (`runtime/doctor.ts`) checks Bun, the
  agent tools, the plugin in each tool, each launcher copy, the latest
  scheduled upgrade, the programs
  each job names, each component's own needs (`Component.doctor`), the
  last receipts and the repository's configuration fit, and names a fix for
  each failure; it changes nothing.
- **Reasoned.** None. A person installs and checks, a person or a timer
  upgrades; no session is involved.
- **If it fails.** A job that cannot find the installed copy stops with a
  message naming what to run; the scheduler's own log holds it, and
  `jig doctor` names the check that fails and its fix. A job whose copy is
  refused runs nothing and leaves `refusal.json`; `jig doctor` fails the
  job's launcher check naming the reason until a verified run clears the
  record, and the fix is what the refusal says: `jig upgrade`, or for a
  changed copy deleting it and reinstalling the plugin through the agent tool.
  A scheduled upgrade that updates the marketplace and then fails to update
  the plugin leaves the copy behind its marketplace. Where the clone still
  records the copy's version, as a full clone does, the jobs go on running it;
  where the record is gone, as in a shallow clone that advanced, they stay
  refused until a person runs `jig upgrade`: the check runs before the next
  scheduled upgrade, so the jobs cannot repair it themselves. On a
  machine that follows `main`, whose commits between releases share one
  version, a marketplace that moved on without the plugin is refused as
  `modified-copy`. A person reads it.
  A defect is a Jig change.

### Resource collection (`jig gc`)

- **Deterministic.** `gc/` inventories the leftovers a repository declares
  (scratch folders, tool state, worktrees) and reports, with the evidence,
  which of them it could collect ([resource collection](gc/README.md)).
  Scratch folders and tool state are report-only: collection stays off for
  each until every process that creates them takes part in its admission
  protocol. A worktree Orca manages is eligible for collection when the machine entry
  names Orca's command, and an eligible one is removed only in a collecting
  run (`--collect`, or `--scheduled` on the configured weekday or under disk pressure) once its proof of death
  holds; an ordinary run reports it as `would-collect` and removes nothing.
  Orca's registry stands in for the admission the opener does not hold, the
  base branch's copy of the remove hook runs, the unsent reflection findings
  are parked, and `orca worktree rm` removes it
  ([worktrees Orca manages](gc/README.md#worktrees-orca-manages)), under an
  admission in the [launch guard record](gc/README.md#the-launch-guard-record)
  that Jig's plugin for Orca reads to refuse launches into it. A worktree
  an agent tool makes under the clone's `.claude/worktrees/` is eligible
  without configuration: the idle guard and the absence of a process holding
  it stand in for admission, and `git worktree remove` removes it once the
  proof still holds for the commit and branch it proved
  ([worktrees an agent tool makes](gc/README.md#worktrees-an-agent-tool-makes)).
  Every other worktree is reported. It also removes its own receipts past their
  retention. State: one receipt per run under `~/.local/state/jig/gc/<date>/`. Refuses: an
  unreadable process identity or forge answer keeps the resource, and an
  admission token that may still be held blocks collection.
  Each admission token holds its creator's
  [process identity](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  (`shared/liveness.ts`): a collector removes the token when its record names
  this host and the host proves its process gone, and otherwise the refusal
  names the creator and why it counts as gone, and `jig doctor gc` raises
  one host need for a person to inspect it.
- **Reasoned.** None. Sessions only take part as owners: a scratch creator
  holds shared admission while it creates its folder (`shared/gc-lock.ts`).
- **If it fails.** Exit 1 and a receipt that records the failure.
  Nothing notifies anyone: a person reads `jig receipts gc`. A defect is a
  Jig change.

### The dispatcher

The dispatcher (`jig dispatch`) runs from [`main`'s release](https://github.com/jig-harness/jig/blob/main/plugin/MECHANISMS.md#the-dispatchers-tick)
until the hosted hub's cutover; this line has no tick, wrapper, receipts,
outcome log, dashboard or notifications. A drive armed by hand keeps
its own records (ledger, lease, mailbox), described below.

### The follow-up marker

- **Deterministic.** The
  [follow-up marker](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), a
  hidden-marker comment on a merged pull request, claims its follow-up. It is
  a [forge claim](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) of
  the shared module `shared/records/forge-claims.ts`, which posts it, reads
  it back (again a few times while the listing does not show it yet) and
  decides it by the claims' one rule. Of the markers the rule weighs, the
  earlier comment holds the follow-up. Refuses: exit 3 when an earlier marker
  holds the follow-up, exit 2 for a comment that is not a trusted marker,
  exit 1 when the markers cannot be read or the read-back never lists the
  marker it posted.
- **Reasoned.** The follow-up session decides what the merge still owes and
  does it; it calls the marker commands at the points its instructions name.
- **If it fails.** The follow-up session stops on any non-zero exit; a person
  deletes the marker or marks it done.

### The drive: driver, locks, leases, ledger

- **Deterministic.** `skills/drive-pr/scripts/drive.ts` is the loop
  control: it starts one pass per round, reads the result, and stops in
  exactly one [terminal state](skills/drive-pr/README.md#the-exit-states--what-you-do-now)
  with its exit code. Its machine state lives in one SQLite database per
  machine, `~/.local/state/jig/drive-pr/state.sqlite`
  (`skills/drive-pr/scripts/lib/state/db.ts`, opened through
  `shared/records/db.ts`), every row keyed by the clone: the verified head,
  parked and held items as one JSON document per pull request, the review
  round record (`review_rounds`, `skills/drive-pr/scripts/lib/state/review-rounds.ts`),
  one row per head counted, which a hand-driven review loop counts into too,
  so the drive's rounds, its ledger and `current-round.ts` read one number, and
  the locks, [leases](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  and claims as rows. A lock or lease names its holder by the shared
  [process identity](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  (`shared/liveness.ts`), whose host id is compared before the host name, so
  a renamed machine still knows its own driver, and a lock whose holder is
  judged dead is recovered at once; a release deletes the row and leaves
  nothing behind. A lease's generation only grows, so a command admitted on
  one generation is refused at the moment it mutates once another session
  took the lease. The clone's folder beside the database,
  `~/.local/state/jig/drive-pr/<clone>/`, keeps the driver log and the
  files a pass is handed; a folder an earlier release wrote is read into the
  database once, at its first open, and left in place. The
  [drive ledger](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  mirrors its resumable part as one comment on the pull request, written by
  the driver at each round boundary, park,
  [takeover](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (another
  driver claiming a drive whose driver has stopped answering) and stop
  (`skills/drive-pr/scripts/lib/state/ledger.ts`,
  `skills/drive-pr/scripts/lib/state/ledger-forge.ts`); a ledger counts only
  when the drive's own login or a verified repository writer wrote it.
  A takeover is a
  [forge claim](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
  read back and decided by `shared/records/forge-claims.ts`: per ledger
  generation the earliest trusted claim wins, with the lease window as its
  lapse window. So is the merge-ready announcement
  (`skills/drive-pr/scripts/announce-merge-ready.ts`, through
  `skills/drive-pr/scripts/lib/announce.ts`): one per pull request and head,
  posted only while the head's merge readiness holds, and of two the earlier
  stands and the later is withdrawn.
  A round's finish is one script,
  `skills/drive-pr/scripts/finish-round.ts`, which sequences the CI hold,
  the push (`skills/drive-pr/scripts/guarded-push.ts`, which re-checks the
  pull request is still open at the moment it pushes), the head-sync wait,
  and resolving each held thread. Refuses: a second drive of the same pull
  request from this clone (exit 11) or while the ledger names a running
  driver elsewhere (exit 13); a push while a thread on a touched file is not
  fully triaged (`finish-round.ts` exit 7); a post from a pass whose lease
  was revoked (`skills/drive-pr/scripts/assert-post-allowed.ts`); a ledger
  version it cannot read (exit 1).
- **Answers to parked decisions.** One parser reads whole-comment
  `approve` and `choose <option>` answers and their notes for re-arm. It uses each person's latest edit,
  keeps other text as a free answer, and leaves conflicting choices or
  notes disputed. Any person's answer prevents a provisional decision.
- **Base-branch autonomy policy.** The driver resolves the base from the
  forge before each round and exports its fetched commit. For stacked pull
  requests it also exports the integration branch's commit as a bound.
  The drive treats a pass's environment as trusted (accepted risk). The
  driver and pass run under the same account, which can change the exported
  values and local refs. Checking ancestry against a local ref would still
  trust data writable by that account. When the snapshot is unreadable,
  autonomy falls back to attended and `record-decision` refuses with
  `POLICY_UNREADABLE` (exit 3). The pass parks the decision under
  `human-decision`. Recovery can still record a provisional reply already
  posted, so the boundary sweep can find it.
- **Reasoned.** Each pass decides, for every finding, its outcome and its
  fix, at the repository's
  [autonomy level](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  ([drive-pr § Autonomy](skills/drive-pr/SKILL.md#autonomy-what-the-pass-decides-without-a-person)).
  It parks what only a person decides, and parks only under the registry's
  classes. It changes drive state only through
  `skills/drive-pr/scripts/drive-state.ts`, behind its lease. The session
  that arms a drive (`skills/drive-pr/scripts/arm-drive.ts`, from `do-item`
  or a person) decides when to start it.
- **Boundary.** The drive never merges, approves or requests changes, and
  never resolves an accepted thread before its fix is verified on the
  remote head ([drive-pr § What it will never do](skills/drive-pr/README.md#what-it-will-never-do)).
- **If it fails.** The exit state says what happened. `INDETERMINATE`
  (exit 1) asks the caller to run it again. A
  defect in the driver is a Jig change.

### Steering a running drive: the mailbox and the CI hold

- **Deterministic.** The
  [drive mailbox](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is a
  pair of append-only files under `.context/drive-mailbox/`, written through
  `skills/drive-pr/scripts/mailbox.ts`: any sender appends to the inbox, and
  only the driver appends to the outbox. Its directives are enforced
  by scripts, not by the pass:
  `hold-push` makes `skills/drive-pr/scripts/guarded-push.ts` refuse the push (exit 17, which a
  later round recovers from), and `skills/drive-pr/scripts/push-hold-recheck.ts`,
  where the repository runs it last in its pre-push hook, catches a hold
  sent while that hook runs; `pause` holds the driver at its next check,
  and ends it with exit 19 after `DRIVE_PR_PAUSE_MAX_SEC` (30 minutes by
  default); `stop` ends it at the next round boundary with exit 18. A `stop`
  may name a driver generation, the number each driver draws at its start,
  prints and carries in its lock's claim (`skills/drive-pr/scripts/lib/state/mailbox-stop.ts`):
  it ends that driver alone, and a later driver ignores it; a `stop` naming
  none ends every later driver in the tree until `resume --target stop`.
  `skills/drive-pr/scripts/drives.ts --stop` is a send of the same directive,
  addressed to the live driver's generation and marked `now`: the driver
  reads its mailbox for it every quarter second and cancels its active pass
  at once. The driver appends an `ack` of each directive it acted on to the
  outbox, so a sender sees it took effect. An
  unreadable mailbox stops the drive with exit 1. The
  [CI hold](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is a label
  (`ci.hold_label`) the drive puts on the pull request between rounds so
  the repository's workflows skip their expensive jobs;
  `skills/drive-pr/scripts/ci-hold.ts` adds and removes it, using the
  label's own timeline event as the proof that the drive, not someone
  else, made the change it undoes.
- **Reasoned.** The session that armed a drive, or a person, sends a
  directive or a note; a pass may read the notes (`mailbox.ts check`), and
  they never change what a round does. No reasoned part touches the CI hold
  label.
- **If it fails.** The drive's exit names the directive, and the outbox its
  `ack`. A `pause`, or a `stop` naming no generation, is resumed by whoever
  sent it (`resume --target <directive>`) before the drive is re-armed; a
  `stop` addressed to one generation needs nothing. A
  drive that stopped can leave the CI hold label behind; a person removes
  it by hand.

### Review threads and the arbiter

- **Deterministic.** The thread scripts in
  `skills/resolve-review-comments/scripts/`: `list-unresolved-threads.ts`
  reads them; `reply-to-thread.ts` posts a reply in the thread and refuses
  one that does not open with an outcome word, except under
  `--no-outcome`; `resolve-thread.ts` resolves a thread by its id;
  `triage-ladder.ts` gives the mechanical verdict on a finding against the
  [decline ladder](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md);
  `file-deferred.ts` files the findings a pull request deferred through the
  tracker adapter, reusing an issue already filed for the same entry.
  `converge.ts` repeats passes when no drive runs.
- **Reasoned.** The pass (or a person's session) reads each finding and
  chooses its outcome. Findings the rubric and the ladder do not settle go
  to the [review arbiter](agents/review-arbiter.md), which rules
  (fix now, rejected, won't fix, defer, escalate) and edits nothing.
- **Boundary.** A comment counts as a person's answer to a thread or to a
  parked question when the author is the signed-in GitHub credential or
  has verified write access or stronger on the repository
  (`shared/trusted-authors.ts`).
- **If it fails.** The pass sees the script's non-zero exit and stops or
  parks; `skills/drive-pr/scripts/drive.ts` reads the round's outcome. The next pass, or a person on
  a park, carries it on.

### Review and lenses

- **Deterministic.** `skills/review/scripts/`: `review.ts` sets up the
  review from the base branch's snapshot, so the change under review cannot
  rewrite the policy it is judged by; `effective-diff.ts` reads the diff
  with every git setting that could hide an edit fixed on the command line;
  `select-lenses.ts` chooses the
  [review lenses](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) a
  change triggers and reports a lens file the change adds as `proposed`,
  never run; `lens-verdict.ts` caps every lens finding at a warning, and one
  without evidence at information. Refuses: a mistyped lens id or pattern
  exits 2.
- **Reasoned.** The review's semantic tier and each selected lens's
  reviewer read the diff and report findings. `do-item` runs the same tiers
  before the first push.
- **If it fails.** The reviewing session stops on exit 2 and says why. The
  session fixes its call, or the repository's owner of the lens fixes the
  lens.

### The tracker and the forge

- **Deterministic.** Almost every skill reaches the issue tracker through
  `skills/do-item/scripts/tracker.ts` and the
  [tracker interface](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  behind it (`skills/do-item/scripts/lib/tracker/`, with adapters for GitHub
  Issues, Linear and Jira); `skills/do-item/scripts/get_issue.ts` and
  `skills/do-item/scripts/list_comments.ts` read through the same interface.
  The forge is GitHub, reached through the signed-in `gh` client: each drive
  call goes through `ghCall` with a deadline
  (`skills/drive-pr/scripts/lib/proc.ts`). Refuses: `get_issue.ts` exits 2 when the
  tracker cannot be reached; `list_comments.ts` never prints a partial list.
- **Reasoned.** `file-issue`, `do-item`, `work-batch`, the deferral step and
  `reflect` decide what to file, label or comment; the scripts write it.
  `file-issue` checks labels against the repository's taxonomy
  (`skills/file-issue/scripts/validate-labels.ts`) and asks a person first
  unless the autonomy level says otherwise
  (`skills/file-issue/scripts/confirm-step.ts`).
  Every transport and every `ghCall` reports a failed call as one of the
  closed [failure classes](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  (`shared/outbound/failure.ts`, the `gh` runs read once in
  `shared/outbound/github.ts`); a tracker read the system did not answer is
  sent once more within its deadline (`shared/outbound/retry.ts`), and in a
  tick a system that did not answer is asked nothing more until the next
  tick's probe (`shared/outbound/hold.ts`). A process with no Linear key
  whose `linear` client says it holds no credential (or is not installed)
  learns it at that first call and sends Linear nothing more: every later
  call fails as `unauthorized` with "no Linear key configured" before it
  leaves, and the cost ledger keeps such calls under no credential, with no
  requests (`shared/outbound/missing-credential.ts`).
- **If it fails.** The calling session sees exit 1 or 2, or `tracker.ts`'s
  exit for the failure class (5 to 11), and stops. `jig budget` and `jig doctor`
  name a missing key with its callers. A person fixes
  credentials or configuration; a missing adapter is a Jig change.

### Pickup: claim, routing, pull-request plan, intent chain

- **Deterministic.** `skills/do-item/scripts/tracker.ts claim` starts an
  issue for the tracker identity: it refuses an item already in progress or
  assigned to someone else (exit 3) and, after writing, stands down when a
  re-read finds another assignee, no longer finds this identity assigned,
  or finds no issue or a state other than `in_progress` (exit 4). Two
  concurrent claims on this host share a file mutex across worktrees. In an
  interactive session it refuses an item with an open or unreadable blocker
  too (exit 3), unless the person passes `--override-blockers "<reason>"`,
  which clears only that refusal and is recorded on the item.
  `claim --for <identity>` preserves the served person's sole assignment
  and checks writer provenance, holds, blockers and inherited ancestry live.
  GitHub adds an inherited assignee without replacing another one; Linear
  and Jira, which hold one assignee and offer no conditional write, assign
  and then verify through the issue's history that the assignment replaced
  nobody, putting back anyone it did replace
  (`skills/do-item/scripts/lib/tracker/assign-verified.ts`); either way a
  detected race stands down. The mutex is machine-local, and two hosts
  claiming with the same identity write the same assignee and state, which
  the re-read cannot tell apart. With `do_item.claim_marker`, the claim
  marker is the token between hosts
  (`skills/do-item/scripts/lib/claim-token.ts`): posted before the claim
  writes, read back, and of the live markers on the item the earliest wins;
  the other claim withdraws its marker and refuses with nothing written to
  the item. Two read-backs that each lag past the other's post can still
  both win.
  `work-batch` claims each issue of its
  batch with the same command. `skills/do-item/scripts/determine_route.ts`
  derives the implementer's agent, complexity tier, model and effort from
  the item's type, size and labels and the repository's `routing` rules,
  with the rule behind each
  part. `skills/do-item/scripts/pr-plan.ts` applies the repository's
  pull-request policy: the branch name, the base, the draft or ready state,
  the size budget. `skills/do-item/scripts/intent-chain.ts` writes the item's
  [intent chain](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  under `.context/intent-chain/`, and
  `skills/drive-pr/scripts/capture-intent-chain.ts` pins it to the pull
  request once, when the drive is armed.
- **Reasoned.** The `do-item` session reads the item, decides what to build,
  writes the change through its implementer, and reviews it. It follows the
  route and the plan the scripts print rather than choosing its own.
- **If it fails.** The `do-item` session stops on a refused claim and says
  so. A person settles a claimed item that has no running session.

### Conflicts and CI repair

- **Deterministic.** `skills/resolve-conflicts/scripts/check-resolution.ts`
  fails a resolution while a path is unmerged or conflict markers remain;
  `skills/resolve-conflicts/scripts/conflict-map.ts` names each side;
  `skills/resolve-conflicts/scripts/record.ts` records the decisions.
  `skills/fix-ci/scripts/parse-ci-log.ts` fetches a failed run's log, and a
  failing commit status's through the repository's `ci.log_command`, and
  sorts their errors in the order to fix them. `shared/ci-infra.ts` reads the
  same log for a failure of the infrastructure rather than the code (a lost
  runner, a setup step's network failure, no code diagnostic); the drive
  re-runs such checks, or moves the head to run them again, instead of
  spending a repair round on them.
- **Reasoned.** The drive's conflict and CI repair rounds, or a person's
  `/jig:resolve-conflicts` or `/jig:fix-ci` session, decide each resolution
  and each fix.
- **If it fails.** The check before the merge concludes, then CI. The pass
  or session doing the repair fixes it; a conflict the repair budget cannot
  settle stops the drive for a person.

### The changelog and the release

- **Deterministic.** Where a repository turns it on (`changelog.file`), a
  pull request adds a
  [change note](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) and
  never edits the changelog or the version; the check
  (`skills/changelog/scripts/check.ts`) refuses a branch that adds to the
  changelog's open section or moves the version, and reads its settings from
  the base branch, so a branch cannot switch it off. After the merge, the
  release step (`skills/changelog/scripts/release.ts`, run by the skill's
  action in CI) writes the notes in, moves the version and deletes the
  notes; `skills/changelog/scripts/tag.ts` plans the tags, which are created
  once the release commit's checks pass. In Jig, the release workflow's
  `push` job mints the App token and pushes the release commit, and its
  `tag-push` job mints a token to create the tags: `main`'s ruleset lets
  only that App, and the repository's administrators, push past it.
- **Reasoned.** `do-item` writes the note before it opens the pull request;
  drive passes and `resolve-review-comments` keep it true through review;
  `resolve-conflicts` converts a branch's changelog edits into a note.
- **Boundary.** The note's words are a model's; the changelog's release
  sections, the version and the tags are the release step's.
- **If it fails.** The changelog check fails the branch, and the session
  that wrote the note fixes it. A failed release run is seen by the
  follow-up pass (in Jig, its tagging arm reads
  `skills/changelog/scripts/status.ts`), which reports it owed; a person
  reruns or repairs it.

### Hooks

- **Deterministic.** The plugin registers an
  [agent-runtime hook](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  (`hooks/hooks.json` for Claude Code; for Codex, an entry `jig upgrade`
  writes into the Codex home): the turn-budget guard
  (`hooks/turn-budget-guard.ts`),
  which counts turns before every tool call. It asks Claude Code to wrap up
  near its cap and reports the count for information on Codex. OpenCode
  runs no guard. The guard reads local files
  only and lets the call through whenever it cannot count. A repository's
  own git hooks (in Jig, `lefthook.yml` at the repository root) run its
  checks on commit and push.
- **Reasoned.** Every session, which the guard acts on; the session decides
  how to write its handoff.
- **If it fails.** The session sees a hook error and the call goes through.
  A defect is a Jig change.

### The audit: probes and judgement

- **Deterministic.** `skills/audit/scripts/score.ts` tests every criterion
  that has a probe against the tracked files and scores one whose
  precondition is missing `absent`; `skills/audit/scripts/config-fit.ts`
  checks the repository's configuration against the schema and the
  repository; `skills/audit/scripts/record.ts check` refuses a record with a
  criterion unscored or without evidence; `skills/audit/scripts/report.ts`
  renders the audit sheet. In Jig, a gate holds Jig's own record and
  configuration to the audit skill (`scripts/check-audit-fit.ts`).
- **Reasoned.** The audit session scores every criterion no probe decides,
  with file-path evidence, and writes the recommendations. A probe's hint
  informs that judgement; it does not replace it.
- **If it fails.** `record.ts check` names what is missing; the audit
  session fixes the record.

### Decisions, documents and reflection

- **Deterministic.** `skills/decide/scripts/resolve-precedent.ts` searches
  the repository's decision records and settled policy before any ruling;
  `skills/adr/scripts/validate-rules.ts` checks the rules derived from
  decision records; the `docs` skill's gates (`skills/docs/scripts/`) check
  frontmatter, the generated index, dates and review scars;
  `skills/reflect/scripts/reflect.ts` and
  `skills/review-reflections/scripts/review.ts` read and write the
  reflection store.
- **Reasoned.** `/jig:decide` rules or escalates; `/jig:adr` writes the
  record; `/jig:reflect` names each finding's class;
  `/jig:review-reflections` proposes, and a person approves, each change.
- **If it fails.** The session sees the non-zero exit; the docs gates fail
  in the repository's CI. The session fixes it, and a person approves what
  changes the scaffolding.

### In Jig's own repository: the site and the post-merge pass

These parts are Jig's own, not the plugin's; they show the same split on
Jig itself.

- **Deterministic.** The site in `website/` renders the repository's
  documents at build time, and its build checks its own links; the website
  workflow deploys every push to `main`. `scripts/website-sync.ts` lists the
  commits since the site was last checked and writes that record
  (`website/content-sync.yaml`) with `--advance`.
- **Reasoned.** The follow-up session (`/followup`, in
  `.claude/skills/followup/`) checks the
  deploy and what the merge changed on the site; the site-update session
  edits the hand-written copy the build does not reach.
- **If it fails.** A failed deploy run is owed in the follow-up's website
  arm, and its fix goes in the follow-up pull request.

## The other skills

Each of these is run by its own session, which notices a script's failure
and fixes its call. What the script settles, and what the model decides:

| Skill | Its scripts settle | The model decides |
|-------|--------------------|-------------------|
| [code-stats](skills/code-stats/README.md) | everything: `skills/code-stats/scripts/code-stats.ts` classifies every tracked file and counts its lines | nothing; a session only runs it and reads the result |
| [descar](skills/descar/SKILL.md) | which subtrees to work first (`corpus-order.ts`), which lines read like history (`reading-list.ts`, a reading list, not a verdict), and which documents other open pull requests change (`open-pr-docs.ts`), all in `skills/descar/scripts/` | what to remove or rewrite in each document |
| [explain](skills/explain/SKILL.md) | the sheet's rendering (`skills/explain/scripts/explainer-sheet/`) | what the explanation says and which sources it cites |
| [red-team](skills/red-team/README.md) | the plan of personas, a fresh agent process per persona where the runtime has no subagents, checking what each reported, and the one report (`skills/red-team/scripts/red-team.ts`) | each persona's reading and findings |
| [plan-epic](skills/plan-epic/README.md) | the read of the epic and its relations to the end, the lint, the priorities from one rule, the changeset and its approval digest, the writes in a fixed order with each target read again before it is written, and the rendered section (`skills/plan-epic/scripts/`) | which children are obsolete or duplicates, which order between two children is real, the lanes and the one-line intent, and showing the rows that need approval to a person |
| [accept-epic](skills/accept-epic/README.md) | the read of the epic and every child to the end (a partial list is refused), the census, the child watermark, the description hash, the fetched integration commit, the status-page entries an epic names and whether they are still on that commit, the operator checks it owes, refusing a verdict those facts contradict or a reviewed snapshot that went stale, and the verdict comment with its `epic-acceptance-meta` envelope and last-line marker (`skills/accept-epic/scripts/`); the closure a person confirms afterwards, re-read and bound to the confirmation (`skills/do-item/scripts/epic-sweep.ts --close-accepted`, `--settle-followups`) | whether each acceptance criterion is met by what merged, which leftovers are follow-ups rather than missing scope, the verdict, and the gap sub-issues a rejection proposes for a person to approve |
| [work-batch](skills/work-batch/README.md) | the proposed batch: solo-only issues and issues another person holds left out, the point budget filled in rank order (`skills/work-batch/scripts/candidates.ts`); each issue's claim (`skills/do-item/scripts/tracker.ts claim`) | whether the issues form one coherent change, and the change itself |
| [design-brief-builder](skills/design-brief-builder/SKILL.md) | the returned bundle's landing and its browser check (`skills/design-brief-builder/scripts/handback.ts`, `browser.ts`) | the brief, and how the returned design is merged against the repository's fixes |
| [github-actions](skills/github-actions/SKILL.md), [programmatic-execution](skills/programmatic-execution/SKILL.md), [promote-memory](skills/promote-memory/SKILL.md) | none: they have no scripts of their own | all of it: the workflow review, the analysis script it writes, the lesson promoted |

## Where the boundary rests on instructions

Several parts of the right-hand column above are kept by the instructions
every skill follows and by the forge's own trust rules, not by a check that
stops a model. A team that runs passes unattended should know which:

- **Applying a chosen option.** A
  [structured answer](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) gives the pass the
  chosen option, the framed decision and any note. The pass's instructions
  require it to apply that option, permit a note only to narrow it, and
  park again when the note conflicts or asks for more. No script checks
  that the changes implement the option's prose. A follow-up or pickup
  started on a person's answer to the decision its earlier pass framed is
  handed the option the same way, under the same instructions.

- **Comments a script trusts by their author (accepted risk).** For the shared GitHub rule,
  a comment counts when it comes from the signed-in credential or GitHub
  verifies that the author has write access or stronger on the repository.
  A GitHub author association reports the author's relationship to a
  repository or organization. It can describe an organization member or
  collaborator who can only read the repository. The governed forge
  transport verifies permissions once per login within a read. If permission
  cannot be verified, the comment remains visible and carries no authority.
  A login that is no user account, as an app's bot is, cannot write: that
  answer is settled, not unverified.
  Where leaving it out could change a decision, the decision waits instead: a
  listing with such a coordination record does not read, a park or need whose
  would-be answer carries it stays unanswered, a provisional ruling's reversal
  reads as unknown, and a person's review comment still binds the round
  (`unverifiedAuthority`, `checkedCoordinationListing`).
  This rule covers shared forge claims, drive ledgers, finding and park
  answers, and a pickup's reuse of Scout Findings comments
  (`shared/trusted-authors.ts`, `shared/records/forge-claims.ts`,
  `skills/drive-pr/scripts/lib/state/ledger.ts`,
  `skills/do-item/scripts/select_scout_finding.ts`). Linear and Jira keep
  their workspace membership rule for Scout Findings. A pass using the same
  credential as a person, or holding the person's tracker credential, can still
  post a comment those scripts would trust. Only the instructions prohibit those actions.
  Delegated-merge admission does not compensate for this risk: it does not
  authenticate these comments, and the App credential is readable by a pass
  running as the host user. Revisit this boundary only when a pass has an
  identity that cannot act as the person or the merge App. What
  a pickup does with the rest of an issue's comments is instruction-only.
- **The machine's state folders.** The drive's state, leases and mailbox are files under `~/.local/state/jig/`,
  writable by unrestricted sessions running as the same operating-system
  user. Leases and tokens fence the scripts that write them. The ability of an unrestricted
  session to change both the state and the data used to check it is an
  accepted risk. Revisit it if the state writer or verification data can
  be protected from the pass.
- **Closing an epic on its verdict.** `/jig:accept-epic` posts a verdict
  and never closes the epic, moves a tail or files an issue; a person
  confirms closure with a reply whose last line binds the scope input, the
  verdict comment and what the closure moves, and `epic-sweep.ts
  --close-accepted` closes only a clean `ACCEPT` re-read from the tracker and
  the integration branch (`--settle-followups` settles an
  `ACCEPT-WITH-FOLLOWUPS` and never closes). Where an unattended pass shares
  the person's tracker login, it can post that confirmation itself: the
  confirmation is process evidence, and that a pass never posts one is a rule
  of its instructions. Revisit this when a pass has a credential that cannot
  write as the person or closure reads an attested human confirmation a pass
  cannot create.
- **Resolving a thread (direct mutation outside the hook and push verification
  are accepted risks).**
  `skills/resolve-review-comments/scripts/resolve-thread.ts` refuses resolution
  without a reply from the resolving login after the last substantive reviewer
  comment (and when the owning pull request is closed, merged or unreadable).
  The drive's canonical transparent bot follow-up after that reply requires no
  further answer; standalone installs without the drive stay strict. In an
  unattended drive pass, the
  [drive pass guard](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#drive-pass-guard)
  refuses direct `gh api graphql` calls carrying `resolveReviewThread` on
  Claude Code and Codex (when its registered hook is trusted), so thread
  resolution goes through `resolve-thread.ts`. For `--input -`, the hook
  checks a single literal here-document or here-string. The `PATH` shim
  checks the JSON query on standard input and forwards the same request,
  refusing one over 1 MiB or still open after 10 seconds.
  Both refuse merge mutations and file-backed queries, since a file could
  change before `gh` reads it. These limits remain and are recorded as accepted risks:
  first, a pass running outside the pre-tool hook (OpenCode, custom pass
  commands, an untrusted Codex hook, a script file, an executable name built by an expansion, or a direct HTTP/GraphQL
  client using the forge credential) can still send `resolveReviewThread`
  directly because the forge credential does not enforce a prior-reply check;
  second, `resolve-thread.ts` verifies the posted reply rather than whether a
  fix commit was pushed before resolution (during a drive, `finish-round.ts`
  and `drive-state.ts` hold accepted and moot threads until the push lands,
  while standalone `resolve-thread.ts` relies on the skill's instructions).
  Revisit the direct-mutation bypass only when a pass runs under a separate
  forge credential or server-side rule that cannot call `resolveReviewThread`
  without the reply check.
- **The push and the merge.** The driver enforces direct push and merge
  refusal at two layers, both scoped to unattended drive passes so a
  person's own session is unaffected. First, the driver's pass marker
  switches on the
  [drive pass guard](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#drive-pass-guard),
  the pre-tool hook check that refuses, in unattended passes, direct Git
  pushes, direct Git merges (other than `--abort` and `--quit`),
  direct `git pull` (it fetches and merges), git invocations carrying an
  `alias.*` configuration, `hub`-forwarded pushes, merges and pulls,
  pull-request merge commands, shell scripts built by expansion or read
  from standard input, unreadable `gh api` GraphQL request documents and
  write endpoints, and non-object JSON hook payloads for Claude Code and for
  Codex when its registered hook is trusted (a script-file operand such as
  `bash <script file>` is outside the hook's static check). Second, on
  POSIX hosts the driver prepends a
  [pass-guard shim directory](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#pass-guard-shim-directory)
  on `PATH` for those of
  `git`, `gh`, `glab` and `hub` (`shared/drive-pass-shim.ts`) found on
  `PATH` at installation — a tool missing then has no wrapper, so one
  installed later into an already searched directory is unguarded where the
  hook does not cover the pass — around every
  spawned pass — covering OpenCode passes, custom pass commands, Codex
  passes whose hook is not loaded, and commands executed from script files
  inside a pass — reusing the same Git and forge refusal rules while
  allowing test operations only in positively identified scratch
  repositories: both the common directory the invocation resolves and the
  effective work tree git would write into (a `--work-tree` pointing at a
  real checkout makes a scratch `.git` no longer scratch) must live inside
  the OS temp directory. A git invocation whose *environment* supplies
  configuration (`GIT_CONFIG_COUNT` with its key/value pairs, a relocated
  `GIT_CONFIG_GLOBAL`, git's own `GIT_CONFIG_PARAMETERS`) can define an
  alias no command-string layer sees, so the shim resolves the
  subcommand's alias under that very environment and refuses any answer —
  git never expands an alias over one of its own builtins, so a resolved
  "no alias" proves the invocation safe. A push destination
  is validated for the one `git push` writes to — the first positional,
  also beside `--all` and `--mirror` (they select refs, never remotes),
  resolved through `url.*.pushInsteadOf` / `insteadOf` rewrites exactly as
  git applies them, never in its unreadable local spelling — and
  optional-value options (`--force-with-lease`, `--signed` and their kind)
  never consume the following argument. Git accepts unambiguous
  abbreviations of its long options (`--rep=` for `--repo=`), so any
  option token the destination parser cannot classify leaves the push's
  destination unreadable and the push is refused rather than validated
  against remotes the invocation may override. Installing the shims is
  load-bearing: when they cannot be installed, the driver refuses to spawn
  the pass rather than run it with the boundary silently disarmed. The
  guarded push (`skills/drive-pr/scripts/guarded-push.ts`) owns its own Git
  subprocess — invoking the real binary by absolute path
  (`realBinaryForAuthorizedCall`), so that one call bypasses the shims
  while each child it launches keeps the shimmed `PATH` — and arms the
  mailbox's `hold-push` recheck; `start-merge.ts` merges only the pull
  request's validated base: inside a guarded pass (or while a pass-guard
  shim directory is active — unsetting the marker alone leaves the exempt
  absolute-path merge resolving the real binary, so the shim demands the
  same verification) the merge is bound to the driven pull request
  (`--pr` must name `$DRIVE_PR_TARGET`), its worktree, that worktree's
  common git directory, the repository's configured remote, and the
  forge-confirmed base branch whose head commit the local remote ref must
  carry (a caller-chosen pull request, remote or `--base`, a forge that
  cannot answer, a fetched base ref that is not the pull request's base
  head, or a worktree of another repository, is refused). Every git call
  that merge makes runs under an environment that cannot re-point it or
  substitute its commits: git's location overrides are scrubbed, so a
  hook's `GIT_DIR` cannot make a `-C <root>` read answer for another
  repository while `rev-parse --show-toplevel` still reports this one, and
  replacement objects are off, so a `git replace` ref cannot make the
  verified commit read as another one's content. The recorded identity
  itself is installed on every platform, so a native Windows pass binds
  its exempt merge to the same record rather than refusing every base
  merge for want of POSIX shims. `base-sync.ts` reaches that same merge
  through `prepared-merge.ts`.
  **Accepted risks:** a pass still runs as the same operating-system user
  with the host's forge and Git credentials, so an unrestricted pass that
  bypasses `PATH` (invoking an executable by absolute path, rewriting
  `PATH`, or sending HTTP or Git requests directly with another client)
  still holds the account's access outside both layers; the pass-guard
  installation's own recorded identity is a file in the pass's temporary
  directory that the same operating-system user can rewrite, so it bounds
  what the pass's environment can substitute rather than enforcing a
  boundary against the pass itself, and the exempt entries bind to
  whatever that record says; command aliases
  pre-arranged in Git or forge configuration (`alias.*` in a gitconfig
  file, `gh alias set`) and shell functions or wrappers defined outside
  the pass resolve to commands whose names never appear in the arguments,
  so both layers refuse the literal subcommands and the inline alias
  definitions they can read — attached spellings included
  (`-c<alias.…>=…`, `--config-env=<alias.…>=…`), in every casing git
  accepts for the section name — and treat pre-arranged
  aliases like every other same-user escape; git prepends its own
  exec-path directory ahead of `PATH` for every child it spawns, so a
  hook that an authorized Git call launches resolves a bare `git` name
  through that exec path, outside the `PATH` shims — the shims still hold
  every other name the hook invokes (`gh`, `glab`, `hub`, script files,
  everything they spawn), and a hook that wants a direct push must be
  written into the repository, a loud and lasting artifact; on native Windows,
  passes outside the Claude Code and Codex pre-tool hook rely on pass
  instructions because batch `.cmd` shims cannot forward multiline
  arguments safely, and the guard records its identity there all the same. Revisit these boundaries only when a pass runs under a
  separate forge credential that cannot push directly or merge.
  A pass bypasses permission prompts only on the host's say. The
  configuration reader refuses the setting in a repository's file
  (`shared/config-layers.ts`). A
  checkout's own `.claude/settings.json` is outside that check, and a pull
  request can edit it
  ([a host's opt-in](CONFIGURATION.md#a-hosts-opt-in-to-bypass)).
  In Jig, `main`'s ruleset requires the gates and resolved threads but no
  approving review.
- **A loosened ratchet (accepted risk).** The ratchet accepts a
  `Ratchet-Loosen` trailer in any commit of the range. A pass sharing the
  person's login can commit a trailer that counts. Only the repository's
  instructions reserve the decision to loosen a check for the person
  (`modules/M1-gates-enforcement-ladder/reference/ratchet/ratchet.ts`).
  Delegated-merge admission does not compensate for this risk: it neither
  authenticates the trailer nor prevents the pass from supplying one. Revisit
  this boundary only when the ratchet verifies a person's authorization from
  evidence a pass cannot create or alter.
- **The site's sync record.** Jig's gates check that
  `website/content-sync.yaml` has exactly a full commit hash and a calendar
  date. The update script checks that the commit is on the first-parent
  history of `origin/main` and is an ancestor of the target, and that the date
  is between the commit date and today. A plausible hand edit passes those
  checks. The record changes through a pull request a person merges, where
  the new public commit is visible in the diff. A false advance can skip
  content updates, which a later update review or a reader of the site can
  spot. Jig accepts that risk.
- **The installed copy.** The launcher refuses a plugin copy that does not
  match a release (`runtime/launcher.ts`, `runtime/released-copy.ts`), which
  holds against an edit to the copy alone. The marketplace clone it checks
  against, the launcher's own copy, the job's definition and the `git` found
  on the job's `PATH` are all under the same user's control, so a session that
  changes those as well gets past the check; this is an accepted risk. A copy
  whose marketplace moved past it without the plugin following (Claude Code's
  clone is shallow) is refused as `no-release-record` until `jig upgrade` or
  the agent tool's own update brings the two together again; the job's own
  scheduled upgrade cannot repair it, because the check runs first. The check
  runs once per launch and does not lock the copy: an edit made between the
  hashing and Bun opening the files reaches that run, as does one made while
  the job runs, since a job reads files from the copy after it starts (modules
  it loads later, the skill scripts a tick starts). Only the next launch
  refuses the copy. The `jig` command a person runs is not checked.
