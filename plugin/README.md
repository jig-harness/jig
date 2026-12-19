# Jig's skills: the `jig` plugin

Agent procedures (*skills*) that many repositories use should have one
maintained source, so a fix reaches every repository at once and no copy drifts.
Without that, each repository carries its own copy of the same procedure, the
copies diverge, and every agent tool on every machine needs its own setup step
before a new working copy can use them.

Jig ships its skills as one installable **plugin**. You install it **once per
machine user** in Claude Code or Codex. [Antigravity CLI](#antigravity-cli) converts
the plugin's skills for interactive sessions; for contested findings, it uses
the installed arbiter rubric rather than the Claude Code review agent.
The skills are then available in new repositories, workspaces and
[worktrees](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) you open
with that tool. Each repository keeps only its own values (its gate command,
reviewer names, issue team) in one configuration file, which the skills read
when they run.

The skills come in groups, each in the order its skills are used. The groups
say what a skill is; for the order work takes through them, from steering to a
closed epic, with the skill that owns each stage and the artifact it hands on,
see the [lifecycle map](https://github.com/jig-harness/jig/blob/main/modules/M6-feature-delivery-pipeline/README.md#the-lifecycle-map),
whose template a repository fills with its own owners. The
last column says how a skill connects to the others: what starts it, what it
runs, what it hands over to.

**Find your way.** `jig` says which skill a task needs and what comes after it, where the plugin's reference is, and how to report a Jig bug.

| Skill | What it does | Invoke as | Works with |
|-------|--------------|-----------|------------|
| [jig](skills/jig/README.md) | Answers which skill fits a task and how the skills hand work on, from the reference installed with the plugin (these tables, the configuration reference, each skill's pages) and Jig's repository at the installed version's tag; when Jig itself is wrong, decides whether the fault is Jig's, searches for an existing issue, and drafts a bug report in the fields of Jig's bug form, with the repository's own names replaced, for a person to confirm before it is filed on jig-harness/jig | `/jig:jig` | Names the skill that does the work and hands over to it; sends a lesson that is not a defect to [reflect](skills/reflect/README.md), and in Jig's own repository files the bug through [file-issue](skills/file-issue/README.md) |

**Deliver a change.** One item of work, from the tracker to a merged pull request. `file-issue` puts the item on the tracker, labelled by the repository's label taxonomy; `plan-epic` orders an epic's sub-issues as native relations with an execution plan, and `accept-epic` records whether the finished epic delivered its designed scope; `do-item` opens the pull request and arms `drive-pr`, and `work-batch` does the same for several small issues closed in one pull request; `drive-pr` runs one `resolve-review-comments` pass per review round, works a conflict through `resolve-conflicts`, and repairs red CI in its own repair round; `fix-ci` is the repair by hand when no drive runs or its budget is spent; `followup` settles what the merge still owes. Each also works by hand.

| Skill | What it does | Invoke as | Works with |
|-------|--------------|-----------|------------|
| [file-issue](skills/file-issue/README.md) | Files a new tracker issue from a discussion, or plans an existing one (re-labels it, splits it into sub-issues, records its relations): writes a durable issue body, derives the labels from the change's areas or its description, checks them against the repository's label taxonomy, and searches for a duplicate before anything is written; sweeps the open issues for one filed without a type, a priority or a size, and moves those facets from one store to another | `/jig:file-issue` | Writes through [do-item](skills/do-item/SKILL.md)'s tracker scripts, and files what do-item and [work-batch](skills/work-batch/README.md) later pick up; derives labels from [change-areas](skills/change-areas/README.md); holds the label-taxonomy lint and the label validator |
| [plan-epic](skills/plan-epic/README.md) | Orders an epic's sub-issues and keeps that order current: reads the epic and its children through the tracker interface, records each real dependency as the tracker's own `blocks` relation, derives priorities from one rule, and writes the epic's plan section with its `execution-plan-v1` block; run again when the epic's shape moves, it applies the mechanical changes on its own and asks one approval for the changes that need judgment; ranks every open epic by plan health (`sweep`) | `/jig:plan-epic` | Reads and writes only through [do-item](skills/do-item/SKILL.md)'s tracker port; writes the block that do-item reads; takes its filed children from [file-issue](skills/file-issue/README.md) and its batch candidates from [work-batch](skills/work-batch/README.md) |
| [accept-epic](skills/accept-epic/README.md) | Reviews a finished epic with fresh context against its designed scope and records an `ACCEPT`, `ACCEPT-WITH-FOLLOWUPS` or `REJECT` verdict: its script reads the epic and every child, binds the verdict to a child watermark, the description's hash and the integration commit, checks the epic's status-page entries and operator checks, and refuses a verdict those facts contradict; it never closes the epic, moves a tail or files an issue | `/jig:accept-epic` | Reads through [do-item](skills/do-item/SKILL.md)'s tracker port; its verdict is what do-item's epic sweep closes on (`epic-sweep.ts --close-accepted`, `--settle-followups`) under a person's confirmation |
| [do-item](skills/do-item/SKILL.md) | Picks up one work item from its tracker adapter, routes it to the right agent, implements it, opens a pull request as the repository's pull-request policy says and starts `drive-pr` on it | `/jig:do-item` | Starts [drive-pr](skills/drive-pr/README.md) on the pull request it opens; runs its own pre-pull-request review in the same tiers as [review](skills/review/SKILL.md), plus each review skill its declared gates name; escalates a dilemma to [decide](skills/decide/SKILL.md) |
| [work-batch](skills/work-batch/README.md) | Groups several small, independent issues from one area of the code into one pull request, one commit each: proposes a ranked batch within a point budget, holds back every issue a sensitivity flag makes solo-only, claims the batch, opens the pull request and drives it once; after the merge, closes out every issue in it | `/jig:work-batch` | The batched form of [do-item](skills/do-item/SKILL.md), whose batch check suggests it; opens the pull request under do-item's pull-request policy and starts [drive-pr](skills/drive-pr/README.md) on it |
| [drive-pr](skills/drive-pr/README.md) | Runs a pull request's review rounds unattended until it reaches one named end state (converged, waiting on a human, conflicting, …); each round is a fresh agent process, so a long drive never depends on one session surviving | `/jig:drive-pr` | Started by [do-item](skills/do-item/SKILL.md); runs [resolve-review-comments](skills/resolve-review-comments/README.md) every review round; calls [resolve-conflicts](skills/resolve-conflicts/SKILL.md) when the branch conflicts; repairs red CI in its own repair round, with the repository's CI-repair skill if it has one |
| [resolve-review-comments](skills/resolve-review-comments/README.md) | Walks every unresolved pull-request review thread to an explicit outcome, fixes, verifies, and resolves; repeats until reviewers settle | `/jig:resolve-review-comments` | One review round of [drive-pr](skills/drive-pr/README.md); hands contested findings to the `review-arbiter` agent and design questions to [decide](skills/decide/SKILL.md) |
| [resolve-conflicts](skills/resolve-conflicts/README.md) | Resolves a stopped merge, rebase or cherry-pick: names each side by role, traces why each side changed, regenerates lockfiles and generated files (those the repository lists in its configuration or declares in its change-area catalog), records every decision in the commit message, checks that no change was silently dropped, verifies staged work belongs to the operation, and applies repository obligations to the whole resolved diff; replays past merges to report where they conflicted, why, and the change that removes each cause | `/jig:resolve-conflicts` | Runs in [drive-pr](skills/drive-pr/README.md)'s conflict round; [fix-ci](skills/fix-ci/SKILL.md) takes over for checks that fail after the merge |
| [fix-ci](skills/fix-ci/SKILL.md) | Fetches a failed CI run's log, sorts the errors, fixes them and verifies locally before pushing | `/jig:fix-ci` | The repair by hand when no [drive-pr](skills/drive-pr/README.md) drive is running; [github-actions](skills/github-actions/SKILL.md) reviews the fix when it changes a workflow |
| [followup](skills/followup/README.md) | After a merge, settles what it still owes, one arm at a time with the evidence that settled it: the tracker item and its epic, deferred review findings, out-of-tree steps, the release and its tags, temporary scaffolding and live drivers, live verification where the change was deployed, the next step, and the arms the repository declares of its own (`followup.arms`); carries out what its fixed authority table allows and files the rest. On an open pull request, previews what the merge will owe and carries out nothing | `/jig:followup` | Started by hand, or by a host's scheduler; moves the item under [do-item](skills/do-item/SKILL.md)'s post-merge status rule and leaves an epic's close to do-item; files through [file-issue](skills/file-issue/README.md) and the deferral step of [resolve-review-comments](skills/resolve-review-comments/README.md); reads the release from [changelog](skills/changelog/README.md) and the post-deploy actions from [change-areas](skills/change-areas/README.md); hands small next items to [work-batch](skills/work-batch/README.md) |

**Review a change.** Check work against the repository's own standards before and during review: `change-areas` says what the change owes, `review` and `github-actions` check it.

| Skill | What it does | Invoke as | Works with |
|-------|--------------|-----------|------------|
| [change-areas](skills/change-areas/README.md) | Resolves a change against the repository's change-area catalog: which areas it touches, which checks, reviews, tracker labels and post-deploy actions it owes, printed as JSON, GitHub Actions outputs or a path-filter spec; checks the catalog's schema and invariants | `/jig:change-areas` | Its JSON is the validation plan [drive-pr](skills/drive-pr/README.md), [review](skills/review/SKILL.md) and [fix-ci](skills/fix-ci/SKILL.md) read through `drive.validation_plan_command`; [review](skills/review/SKILL.md) resolves the catalog with it when no plan command is set |
| [review](skills/review/SKILL.md) | Reviews a diff, plan or pull request in tiers (pattern checks, contract checks, semantic review) against the repository's decision rules and change-area catalog | `/jig:review` | Its tiers are the ones [do-item](skills/do-item/SKILL.md)'s pre-pull-request gate runs; reads the rules [adr](skills/adr/SKILL.md) derives; posts none of its findings to the pull-request threads [resolve-review-comments](skills/resolve-review-comments/README.md) settles, which come from the pull request's own reviewers |
| [github-actions](skills/github-actions/SKILL.md) | Reviews GitHub Actions workflow changes for security, pinning, concurrency keys, caching and the repository's own workflow conventions | `/jig:github-actions` | The workflow-specific form of [review](skills/review/SKILL.md); sends a red CI run to [fix-ci](skills/fix-ci/SKILL.md) |

**Understand, decide and record.** Design-level work: learn how it works today, settle the question, declare the priorities, challenge the requirements and the architecture, write the answer where the next session finds it.

| Skill | What it does | Invoke as | Works with |
|-------|--------------|-----------|------------|
| [explain](skills/explain/SKILL.md) | Writes a cited, commit-dated explainer sheet (HTML and Markdown) of how part of the system works today | `/jig:explain` | Comes before [decide](skills/decide/SKILL.md) and shares its sheet kit; cites the records [adr](skills/adr/SKILL.md) keeps |
| [orchestrate](skills/orchestrate/README.md) | Turns a large, loosely bounded topic into recorded decisions, a reviewed plan and started issues; one session stays with the person while fresh sessions survey the tracks, keep the plan and file work | `/jig:orchestrate` | Prepares work for [file-issue](skills/file-issue/README.md) and [do-item](skills/do-item/README.md), uses [decide](skills/decide/SKILL.md) and [adr](skills/adr/SKILL.md) for decisions |
| [priorities](skills/priorities/README.md) | Validates a repository's priorities record (`.config/priorities.yaml`) and the host's lane weights, prepares a record change as a pull request plan or a weights change as a local diff, and shows how the shortlist would move; never starts work or edits a tracker Priority | `/jig:priorities` | Reads the shortlist the priorities record ranks; asks [work-batch](skills/work-batch/README.md)'s eligibility mode which issues may be batched; hands starting work to [do-item](skills/do-item/SKILL.md) |
| [decide](skills/decide/SKILL.md) | Settles a technical dilemma: searches the repository's precedent first, then rules or escalates to a human with a cited decision sheet | `/jig:decide` | Called by [do-item](skills/do-item/SKILL.md) and [resolve-review-comments](skills/resolve-review-comments/README.md) when a call is architectural; routes an outcome that clears the bar to [adr](skills/adr/SKILL.md) |
| [adr](skills/adr/SKILL.md) | Creates, updates and checks architecture decision records and the machine-readable rules derived from them | `/jig:adr` | Records what [decide](skills/decide/SKILL.md) rules; its rules are what [review](skills/review/SKILL.md) checks against |
| [red-team](skills/red-team/README.md) | Reviews a requirements or architecture document adversarially: personas (a critical chief technology officer, a security auditor, a performance engineer, a cost optimizer and, for requirements, more who stand for the people who use and approve it) each read it in fresh context, and one report gives each persona's verdict and every finding with the passage, the risk and the question the author must answer; never edits the document | `/jig:red-team` | Questions the document from the standpoint of the people it affects, before any plan or code, where [review](skills/review/SKILL.md) checks the same document against the repository's standards and decisions: run both, since one does not replace the other; a dilemma a finding raises goes to [decide](skills/decide/SKILL.md), and the revised document gets a [descar](skills/descar/SKILL.md) pass before it is accepted |
| [design-brief-builder](skills/design-brief-builder/SKILL.md) | Assembles the numbered brief bundle for an external design session (Claude Design, so far), then merges and checks the returned bundle | `/jig:design-brief-builder` | Stands alone: the design-prototype station, ahead of the delivery skills |

**Learn from the work.** What a session learned about the scaffolding goes into a shared store; a person approves what changes; lasting lessons end up in the repository's own documents.

| Skill | What it does | Invoke as | Works with |
|-------|--------------|-----------|------------|
| [reflect](skills/reflect/README.md) | Records what a session learned about the repository's scaffolding (instructions, skills, gates) in a store every repository shares: merges duplicates, names each finding's class, escalates a class that keeps recurring to one tracker issue. On only when the configuration has a `reflection` section | `/jig:reflect` | Offered at the end of a [drive-pr](skills/drive-pr/README.md) and by [do-item](skills/do-item/SKILL.md); its findings are what [review-reflections](skills/review-reflections/README.md) reads |
| [review-reflections](skills/review-reflections/README.md) | Turns the stored findings into changes a person approves: reconciles approved fixes with what merged, groups what recurred, proposes a change, deferral, dismissal or escalation per group, and records each decision | `/jig:review-reflections` | The second half of [reflect](skills/reflect/README.md): run it periodically, or when a class of finding keeps recurring |
| [promote-memory](skills/promote-memory/SKILL.md) | Turns an agent's private memory into a reviewed, shared document in the repository | `/jig:promote-memory` | Sends an architectural lesson to [adr](skills/adr/SKILL.md); a page it promotes gets a [descar](skills/descar/SKILL.md) pass before it becomes a permanent, approved document |
| [descar](skills/descar/SKILL.md) | Removes review history, correction ledgers and finished-work rows from a promoted document, keeping what a reader needs now | `/jig:descar` | The pass a page [promote-memory](skills/promote-memory/SKILL.md) promoted gets before it becomes a permanent, approved document; runs on any docs page before it is promoted |

**Inspect and analyse.** Tools that inspect the repository: `audit` records its findings; `code-stats` measures what it is made of; `docs` checks its docs tree; `changelog` keeps its changelog and version; `programmatic-execution` runs read-only analysis.

| Skill | What it does | Invoke as | Works with |
|-------|--------------|-----------|------------|
| [audit](skills/audit/README.md) | Audits the repository against Jig's practice modules: checks its `.config/jig.yaml` against the repository, scores every module's maturity criteria with evidence, and records the result in the repository so the next audit reports what changed | `/jig:audit` | Opens the pull request for an applied recommendation under [do-item](skills/do-item/SKILL.md)'s pull-request policy and offers [drive-pr](skills/drive-pr/README.md) on it |
| [code-stats](skills/code-stats/README.md) | Measures what the repository is made of: classifies every tracked file by area (what it is for), kind (what it is), language and module, counts its lines of code, and reports in the terminal, as JSON or as an interactive HTML report, with the share it could not classify. Detects without configuration; `.config/jig.yaml` corrects it, and `--explain` names the rule behind any file | `/jig:code-stats` | Stands alone for now; its JSON is meant as measured evidence for [audit](skills/audit/README.md) |
| [docs](skills/docs/README.md) | Checks a docs tree in one pass against the docs-governance module's gates (frontmatter schema, generated index, `last_updated` dates, review scars, deferrals), flags drafts left stale, and lists the documents the project's type calls for and the tree lacks; holds those gates for a repository's hooks and CI | `/jig:docs` | Sends the scars it reports to [descar](skills/descar/SKILL.md); finds the decision records [adr](skills/adr/SKILL.md) keeps |
| [changelog](skills/changelog/README.md) | Keeps a repository's changelog and version from change notes: each pull request adds a small note instead of editing the changelog, a release step writes the notes in after the merge, and the skill's commands check a branch and show the next release; a GitHub Action and workflow template run the check, the release and the tags in CI, and `/jig:changelog setup` walks through turning it on. On only where the repository's `.config/jig.yaml` sets `changelog.file` | `/jig:changelog` | Where it is on, [do-item](skills/do-item/SKILL.md) writes the note before it opens the pull request, [drive-pr](skills/drive-pr/SKILL.md) and [resolve-review-comments](skills/resolve-review-comments/SKILL.md) keep it true through review, and [resolve-conflicts](skills/resolve-conflicts/SKILL.md) converts a branch's changelog edits into a note before merging |
| [programmatic-execution](skills/programmatic-execution/SKILL.md) | Runs bulk read-only analysis as one script instead of many tool calls, so large outputs stay out of the conversation | `/jig:programmatic-execution` | Supports every other skill; none depends on it |

The plugin also ships agents (a [subagent](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is a separately prompted helper
that a skill hands a narrow job to):

| Agent | What it does | Available as |
|-------|--------------|--------------|
| [review-arbiter](agents/review-arbiter.md) | Rules on contested review findings the triage rubric cannot settle (fix now, reject, won't fix, defer or escalate to a human); reads code, never edits | `jig:review-arbiter` (Claude Code; see [Codex notes](#codex-notes)) |

Which of these parts are scripts with no model in them, which are a model
deciding, who owns each record the skills share and who notices when one
fails is mapped in [MECHANISMS.md](MECHANISMS.md), by mechanism rather than
by stage. Every record the plugin keeps, on the machine, in the working
tree, on the forge and on the tracker, with where it lives, who writes it
and what keeps two writers apart, is listed in [RECORDS.md](RECORDS.md), by
record.

Contents: [set up from an agent session](#set-up-from-an-agent-session) ·
[the `jig` command](#the-jig-command) ·
[the standalone harness](#the-standalone-harness) ·
[machine resource collection](#machine-resource-collection) ·
[the dispatcher](#the-dispatcher) ·
[requirements](#requirements) ·
[install](#install-the-plugin) · [use](#use-a-skill) ·
[configure a repository](#configure-a-repository) ·
[drive loop and issue pickup](#the-drive-loop-and-issue-pickup) ·
[procedure skills](#the-procedure-skills) ·
[Codex notes](#codex-notes) ·
[update or remove](#update-pin-or-remove) ·
[release channels](#release-channels) ·
[where it works](#where-it-works) · [troubleshooting](#troubleshooting) ·
[how it works](#how-it-works) ·
[release](#releases) ·
[moving from the `groundwork` plugin](#moving-from-the-groundwork-plugin) ·
[moving off the per-worktree installer](#moving-off-the-per-worktree-installer)

## The `jig` command

The plugin also ships `jig`, a command line for the tools that run on the
machine rather than in a session. Its component is
[resource collection](#machine-resource-collection) (`jig gc`), and the same
commands install, remove, report on and run it; `jig upgrade` and
`jig doctor` keep the plugin itself current and check it, and `jig budget`
reports what the outbound calls and each provider account spent.
The dispatcher (`jig dispatch`) is not part of this line; see
[the dispatcher](#the-dispatcher).
The first install runs
from the installed plugin copy, with trusted Bun startup, and puts `jig` on
`PATH`:

```sh
bun --no-env-file --config=<plugin>/gc/bunfig.toml <plugin>/jig.ts install --yes
```

Replace `<plugin>` with the absolute installed plugin path (`claude plugin
list --json` names it). Run it from the repository to register, or add
`--repo <path>`. After that, from any repository:

```sh
jig install   [COMPONENT...] [--repo <path>] [--no-upgrade] [--yes]
jig uninstall [COMPONENT...] [--repo <path>] [--machine] [--yes]
jig upgrade   [--claude | --codex] [--channel latest|stable] [--source <marketplace>] [--jobs-only] [--json]
jig upgrade   --scheduled [--claude-program=<path>] [--codex-program=<path>]
jig doctor    [COMPONENT...] [--json]
jig status    [COMPONENT...] [--json]
jig receipts  COMPONENT [<date> | <run-id>]
jig run       [COMPONENT...]
```

- **`jig install`** previews each component's scheduled job, and writes it
  with `--yes`. Without a component named, it installs resource collection,
  registering this repository (or `--repo`). It also writes the `jig` command, `~/.local/bin/jig`
  (`jig.cmd` on Windows), and says so when that directory is not on `PATH`.
  Windows has no scheduler for the jobs, so there `jig install` with no
  component named writes only `jig.cmd`: it registers no repository and
  schedules nothing. `--no-upgrade` opts the machine out of the timers'
  [automatic updates](#automatic-updates), writing `upgrade.enabled: false`
  to the user file (`~/.jig/jig.yaml`).
- **`jig uninstall`** removes this repository's entry in resource
  collection; the jobs stay while they serve other repositories. Resource
  collection's job goes with its last registration, unless receipts are
  kept. `--machine` removes each component's job as well, and, with no
  component named, the `jig` command too.
- **`jig upgrade`** updates the plugin in Claude Code and Codex, whichever
  is on `PATH`, to the newest release of the [channel](#release-channels)
  each follows, and installs it in one that lacks it (following `stable`,
  unless `--channel latest` says otherwise). Then the installed plugin copy,
  now the new release, refreshes what runs it: each installed job's
  launcher copy and its job (the systemd units, the launchd job or the
  crontab line), and the `jig` command's launcher copy and script, so a
  change to the launcher in a release reaches them. A job keeps the
  environment, schedule and programs its install recorded; only what the
  release writes differently changes, nothing is written where nothing
  differs, and a job that was enabled or running stays so. Every command
  that changes state is printed before it runs (read-only queries, such as
  a version or a plugin list, are not), and `--json` prints what became of each
  harness and job. In Claude Code it also refreshes each project- and
  local-scope install of the plugin from its directory, once per repository,
  and removes from Claude Code's install record each whose directory no
  longer exists. Claude Code's update reaches one install per repository
  whichever worktree it runs in, so an install it cannot reach (it refreshed
  another directory, or another worktree of the repository is current) is
  refreshed in the install record itself, pointed at the user-scope
  install's version, and reported as `rewritten`; one it cannot bring there
  safely it leaves as it was, saying why, and the upgrade then exits 1. `--jobs-only`
  refreshes the jobs and the command without updating the plugin, for after a tool updated it on its own. Each tool
  command is limited to `JIG_SETUP_TIMEOUT_SECONDS` (default 300).
  `--scheduled` is what the timers run before each job
  ([automatic updates](#automatic-updates)); it prints one line of JSON.
- **`jig doctor`** checks the machine and the repository it runs in, and
  names the command that fixes each failure: Bun's version against the one
  Jig tests; `claude` and `codex` resolving outside every git checkout (a
  job never records an agent tool inside one, so a development shim ahead
  of the real tool on `PATH` leaves the jobs without it); the plugin in
  each harness and the channel it follows; every project- and local-scope
  install of it in Claude Code, with its directory and version, failing
  one older than the user-scope install or whose directory is gone; the
  `jig` command's launcher
  copy; a job's launcher that last refused the installed plugin copy, with the reason;
  the latest scheduled upgrade, which fails while that upgrade failed,
  naming it and the agent tool's error; for each component, or those named, its machine file, its job's
  launcher copy against the installed plugin's, the programs its job names
  and its last run's receipt; and the audit's
  [configuration fit](skills/audit/README.md#what-it-does) of the
  repository, offline (the audit itself also reads the forge and the
  tracker). Outside a repository that check is skipped. It exits 1 when
  any check fails; `--json` prints every check. This checks installation and
  configuration, not individual drives. For a stopped driver or stranded CI
  hold, use the
  [drive doctor](skills/drive-pr/README.md#recovering-a-stranded-ci-hold).
- **`jig status`** says whether each component's job is installed, where,
  its schedule and next run, and its last run's receipt.
- **`jig receipts gc`** lists the receipts of earlier runs;
  a date lists that day's, a run id prints that run. A run a timer started
  carries an `upgrade` line: what the scheduled upgrade before it came to.
- **`jig run`** runs now what each component's timer runs:
  `jig gc --scheduled`.

The `jig` command runs the launcher the scheduled jobs run, from its own copy
under `~/.local/state/jig/launcher/`: at each run it reads the agent tool's
local plugin registration and cache for the installed copy, falling back to
`claude plugin list --json` or `codex plugin list --json` when those records
cannot decide, and runs that copy. A plugin update therefore reaches `jig`
without a new install. It runs in your shell's environment, recording only
the paths of Bun and the agent tools, so run `jig install` again after
moving either. A file at `~/.local/bin/jig` that `jig install` did not
write is never replaced or removed. The component forms `jig gc install`
and `jig gc receipts` do
the same as the commands above and keep working, unlisted in the help.

A scheduled job runs only a plugin copy that is a release: before anything
from the copy runs, its launcher computes the copy's git tree id (the hash
git gives a folder's file paths, git modes and bytes) and compares it with the
`jig` marketplace clone that Claude Code or Codex keeps. The copy must equal
what the clone's current commit holds (so a marketplace
[pinned](#update-pin-or-remove) at a tag, or following `main`, keeps working)
or what a commit in the clone records for the copy's version, unless a
rollback has withdrawn that version. A copy that was changed after it was
installed, one whose version the clone no longer records, one that cannot be
checked, one Claude Code loads in place from a local folder and one whose
marketplace is registered from a local folder are refused. The launcher checks
the copy of the first agent tool that names one (Claude Code before Codex)
and does not fall back to the other tool's copy when it refuses it. A refused
job runs nothing, prints `jig launcher: refused <reason>` and leaves a record
that `jig doctor` reports until a later run passes the check. The reason says
what to do: for a changed copy (`modified-copy`), delete the folder it names
and reinstall the plugin through the agent tool, since an update keeps a copy
of the same version; for a copy behind or ahead of its marketplace,
`jig upgrade`. The `jig` command you run yourself is not checked. A job checks
from the first run of a launcher copy that has the check: a scheduled upgrade
refreshes the copies, and a machine with upgrades off or pinned needs
`jig upgrade --jobs-only` once.

`jig --help` (or `jig help <command>`) lists every command and its options,
and `jig completion bash`, `zsh`, `fish`, `pwsh` or `nu` prints a completion
script for that shell.

## The standalone harness

The [standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
is a `jig` program installed once on the machine, apart from the plugin and
with releases of its own. It is meant to take over the local work the plugin's
scripts do today, so that the copy each agent tool keeps of the plugin can stay
small. No release of it is published yet and no skill starts it, so there is
nothing to install. The plugin carries the launcher that will start it:

```sh
bun --no-env-file --config=<plugin>/runtime/bunfig.toml \
  <plugin>/runtime/standalone-harness.ts [--operation <operation,...>] -- <harness arguments...>
```

- **How it finds the program.** Through the installation record the harness's
  installer writes, `~/.jig/harness/installation.json` (`JIG_HOME` moves
  `~/.jig`). It never looks on `PATH`, in a checkout or in the plugin cache,
  and it never downloads anything.
- **How a caller pins the installed set it expects.** With these options, given
  together: `--harness` and `--digest`, the absolute path of the installed
  program and its digest (`sha256:...`); `--manifest`, the absolute path of its
  release manifest; and `--key`, the public key that signed it, in base64. They
  do not replace the installation record: the harness reads it when it is asked
  to confirm itself, and refuses when there is none or it names another set.
- **What it checks.** Before every start, and without the network: that the
  record, the signed release manifest and the program belong to this user or
  the administrator and nobody else can write to those files; that every
  folder above them belongs to this user or the administrator and cannot be
  written by its group or everyone (a sticky folder protects the entries
  inside it);
  that they lie outside every checkout and outside the folder it is started
  in; that the signature and the digests match; that the release has this
  platform and every operation that the plugin and `--operation` need. Then it
  asks the program to confirm the same. The program's digest and the folders
  above it are checked again right before it is started.
- **What the folders above it need.** The installer keeps the harness's own
  folder private to the user. A folder above it that its group or everyone
  can write to refuses the start until the person closes it.
- **What the program gets.** The arguments after `--`, unchanged and through no
  shell, and the launcher's environment without the variables that make a
  program load other code (`BUN_*`, `NODE_OPTIONS`, `NODE_PATH`, `LD_*` and
  `DYLD_*`). The exit code is the program's.
- **When something does not match.** The program gets no arguments. The launcher
  prints `jig: version-incompatible: <reason>` and how to reinstall the tested
  set (once: a harness that refuses to confirm itself may already have said
  it), and exits `4`. A program the system would not start is named with the
  system's error code, such as `EACCES` for a missing permission. The launcher
  exits `2` when its own options are wrong and `11` on a fault of its own.

[The standalone harness installation](RECORDS.md#the-standalone-harness-installation)
gives the form of the record and the manifest, and each check.

This is not the launcher that the [`jig` command](#the-jig-command) and the
scheduled jobs run (`runtime/launcher.ts`), which runs the installed plugin's
own code. That one goes once the `jig` command, `jig gc`, `jig doctor`,
`jig upgrade` and the dispatcher have moved into the harness.

## Machine resource collection

`jig gc` reports registered machine-local leftovers and writes a receipt;
`jig gc --collect` removes what the evidence shows is finished, within the
bounds confirmed at install, and `jig install gc` registers a repository
and its daily job. Collecting runs use the install-recorded base
declaration and stay within the confirmed bounds. See
[resource collection](gc/README.md) for supported kinds and collection
limits, and [configuration](CONFIGURATION.md#gc) for both configuration
layers.

## The dispatcher

The dispatcher (`jig dispatch`) runs from [`main`'s release](https://github.com/jig-harness/jig/blob/main/plugin/README.md#the-dispatcher)
until the hosted hub's cutover. This line of the plugin has no dispatcher, no
`dispatch` command, no `steward` or `capacity` skill, and no dispatcher
timers or state. Keep a host that runs the dispatcher on `main`'s release.
The `dispatch:` keys of `.config/jig.yaml` stay readable, because that
release reads them; see [their reference](CONFIGURATION.md#dispatch).

Without the dispatcher you run the delivery loop yourself: `do-item` picks up
an item, `drive-pr` drives its pull request, and `followup` settles what the
merge owes.

### The closing report

Released changelog entries link to the closing report here. It belonged to
the dispatcher, which runs from `main`'s release; see [`main`'s copy of this
page](https://github.com/jig-harness/jig/blob/main/plugin/README.md#the-closing-report).

## Set up from an agent session

An agent can do the setup with you: check what is installed, tell you the
one step it cannot take, and run the first audit. Installing is the step it
leaves to you: the plugin changes every repository on the machine, and a
session loads a plugin only when it starts, so the session that installs it
could not use it anyway. Paste this into a session of Claude Code or Codex
started in the repository you want to adopt Jig in:

```text
Set up Jig (https://github.com/jig-harness/jig) in this repository, then audit it.

1. If this agent tool has no plugin support, say so, give me these steps
   and stop: clone https://github.com/jig-harness/jig.git; copy or link every
   folder of its plugin/skills/ into this tool's user skill directory (for
   example ~/.claude/skills/ or ~/.agents/skills/), side by side, and its
   plugin/shared/ into a shared/ folder beside that directory; then start a
   new session and run the audit skill, under its bare name.
2. If the jig:audit skill is available in this session, run it and follow
   it; stop here.
3. Otherwise look for jig@jig in `claude plugin list` or
   `codex plugin list`. Act on what it shows:
   - Installed and enabled: this session started before the install. Tell
     me to run /reload-plugins (Claude Code) or start a new session
     (Codex), and stop.
   - Installed but disabled: tell me to enable it, with
     `claude plugin enable jig@jig` (Claude Code) or by setting
     `enabled = true` under `[plugins."jig@jig"]` in
     ~/.codex/config.toml (Codex), then to run /reload-plugins or start a
     new session, and stop.
   - Not listed: go on to step 4.
4. Check the requirements: Bun, git 2.36 or later,
   and the GitHub CLI 2.48 or later, signed in (`gh auth login`) to the
   repositories you work on. Tell me what is missing and how to install it.
5. Then give me the install command for this tool and stop. I run it in a
   terminal and start a new session in this repository, since a plugin
   loads only when a session starts.
   - Claude Code 2.1.292 or later:
     claude plugin install jig --marketplace https://github.com/jig-harness/jig.git#stable
     Older Claude Code: claude plugin marketplace add
     https://github.com/jig-harness/jig.git#stable, then claude plugin install jig@jig
   - Codex:
     codex plugin marketplace add https://github.com/jig-harness/jig.git --ref stable
     codex plugin add jig@jig
```

The prompt carries everything the agent needs, so it fetches nothing. In
the new session, run the audit: `/jig:audit` in Claude Code, or ask for the
`jig:audit` skill in Codex ([use a skill](#use-a-skill)).

## Bootstrap setup

The [bootstrap guide](https://github.com/jig-harness/jig/blob/main/tools/plugin/bootstrap.md) provides shell and
PowerShell entry points from a reviewed source checkout. They preview the
machine and marketplace state, prepare missing prerequisites only with
explicit opt-in, and install through the agent marketplace only with an
explicit apply flag. Authentication stays explicit, and scheduled jobs
remain a separate action. Cross-platform authenticated validation is still
open; the guide lists the evidence it needs.

## Requirements

| Tool | Version | Needed for |
|------|---------|------------|
| **Claude Code** and/or a **Codex CLI** with plugin support | Claude Code 2.1.292 or later for the one-step install below (older: the two-step install), and 2.1.285 or later for a drive's [long background commands](skills/drive-pr/README.md#the-background-time-limit). Codex: tested with 0.159 | Every skill. Either tool is enough; install for each one you use |
| **[Bun](https://bun.sh)** on `PATH` | The version in [mise.toml](https://github.com/jig-harness/jig/blob/main/mise.toml), which Jig tests; an older Bun may lack an API a script uses | Every skill's scripts, which are TypeScript run by Bun. The repository being worked on needs no Bun of its own |
| **git** | 2.36 or later (`--path-format` for absolute paths and `git worktree list -z`; `resolve-conflicts` needs 2.41, to reconstruct automatic merge results and read attributes from the index with `--attr-source`, and its history report 2.43, or 2.45 in a partial clone) | Every skill that reads the repository |
| **GitHub CLI** (`gh`), signed in with access to the repositories you work on | 2.48 or later (`gh api --slurp`) | Every skill that works on pull requests. Jig supports GitHub as its only forge ([extending](EXTENDING.md#forge-github)) |
| **The `gh-stack` extension** | Any | Only `pull_requests.stacking: native` |
| **Issue-tracker access** | — | `do-item`, and `drive-pr`'s tracker reads. With the default GitHub adapter, the signed-in `gh` above and nothing more. With the Linear adapter: `LINEAR_API_KEY` or `LINEAR_API_TOKEN` in the environment, or the Linear MCP server or `linear` command line tool signed in. With the Jira adapter: `JIRA_EMAIL` and `JIRA_API_TOKEN` in the environment, an Atlassian account's email address and an API token made for it, or an OAuth access token or an API token with scopes in `JIRA_BEARER_TOKEN`, or a command that prints one in `JIRA_TOKEN_COMMAND` ([environment variables](CONFIGURATION.md#environment-variables)) |

Most skills do not check these versions when they run: an older tool fails
on the command it lacks. The `resolve-conflicts` history report is the
exception: it checks git's version first, and refuses an older git, or a
partial clone on a git that cannot be kept from fetching.

- **macOS, Linux and Windows, including PowerShell.** Skill commands use
  Bun with plain arguments. Shell composition and generated input are handled
  inside scripts; commands that read generated text take a file argument.
  Git Bash is optional for the skills' own commands. A consumer's configured
  setup or check command still needs its own runtime and tools. Native Windows
  tests run in CI, but the complete authenticated
  pickup → draft pull request → drive round → stop smoke test, under Claude
  Code and under Codex with PowerShell, is still pending. See [drive-pr](skills/drive-pr/README.md) and
  [do-item](skills/do-item/README.md) for the current validation limits.

## Install the plugin

**Setup entry points.** The shell and PowerShell [bootstrap](#bootstrap-setup)
is available from a reviewed source checkout; authenticated cross-platform
validation remains open. An own Homebrew tap requires a later maintainer
decision after validation. The
[distribution design](https://github.com/jig-harness/jig/blob/main/design/distribution.md)
records the order and update ownership. The marketplace commands below
remain the direct installation path.

Run these once per machine, in a terminal (not inside an agent session).
They follow the `stable` [release channel](#release-channels), which
receives a version once it has proven itself; put `latest` in place of
`stable` to receive every version as soon as it is released.

**Claude Code** (one step: it registers the marketplace and installs; on
Claude Code older than 2.1.292, run `claude plugin marketplace add <address>`
and then `claude plugin install jig@jig` instead):

```sh
claude plugin install jig --marketplace https://github.com/jig-harness/jig.git#stable
```

**Codex**:

```sh
codex plugin marketplace add https://github.com/jig-harness/jig.git --ref stable
codex plugin add jig@jig
```

**Both at once**, from a checkout of this repository (it installs for each tool
it finds on `PATH`, following `stable` unless `--channel latest` says
otherwise, and updates when already installed). Once
[the `jig` command](#the-jig-command) is on `PATH`, `jig upgrade` does the
same and more:

```sh
bun tools/plugin/setup.ts
bun tools/plugin/setup.ts --channel latest
```

**Check** what is installed: `jig doctor` reports the plugin in each tool
and the channel it follows, beside its other checks, and exits 1 when one
fails. Without the `jig` command, the tools list their plugins:

```sh
claude plugin list        # shows jig@jig, enabled
codex plugin list         # same for Codex
```

Claude Code can also hold the plugin per directory, at project or local
scope (`claude plugin install --scope project`), alongside the user-scope
install above. Where both exist, Claude Code (2.1.311) loads the user-scope
copy, but `claude plugin update jig@jig` without `--scope` updates the most
specific one, so a forgotten project-scope copy falls behind unseen.
`jig doctor` lists each and fails one older than the user-scope install or
left behind by a deleted directory; `jig upgrade` refreshes or removes them.
`claude plugin update --scope project` updates the first install of the
repository its directory belongs to, not that worktree's own, so where
several worktrees of one repository hold an install, `jig upgrade` runs it
once for the repository and refreshes the others in Claude Code's install
record. Configuration directories that share one plugins directory share
that record: after the first upgrade, the others find every install current.

Start a **new** session afterwards. Sessions that were already open load the
plugin after `/reload-plugins` (Claude Code) or a restart (Codex).

For an organization, an administrator can install it on every machine instead.
Claude Code reads `extraKnownMarketplaces` and `enabledPlugins` from
[managed settings](https://code.claude.com/docs/en/plugins/org); name the
channel as the source's `ref`:

```json
{
  "extraKnownMarketplaces": {
    "jig": {
      "source": {
        "source": "git",
        "url": "https://github.com/jig-harness/jig.git",
        "ref": "stable"
      }
    }
  },
  "enabledPlugins": { "jig@jig": true }
}
```

A Codex workspace administrator can sync a GitHub marketplace for the team;
point it at the `stable` branch where the sync lets you choose one.

## Antigravity CLI

Use Antigravity CLI (`agy`) for interactive Jig sessions. Opt-in bounded
read-only headless passes (`agy -p`, CLI `>= 1.5.30`) run through the
standalone harness and host dispatcher admission path on an isolated Linux
execution host bound to one named user's own eligible seat; the plugin's
`drive-pr` pass route does not register Antigravity until its launch boundary
can enforce the same read-only settings and admission. Keep Google sign-in
inside the native Antigravity client's isolated profile; never proxy raw model
inference through Antigravity, never share, pool or resell a personal seat, and
never route Google consumer logins through third-party harnesses. For an
unattended read-write review loop, run `drive-pr` in an agent whose policy
and permissions allow it.
[Google Antigravity frequently asked questions](https://antigravity.google/docs/faq/#can-i-use-antigravity-cli-headless-mode-from-another-harness-or-share-accounts)

Install Bun, Git and Antigravity CLI first. Tracker and review commands also
need the credentials and tools listed under [Requirements](#requirements).
With Antigravity CLI 1.5.19, you can clone Jig's `latest` release channel and
let Antigravity convert the shipped Claude Code plugin. Run these commands
from a directory that will remain the parent of the `jig-release` checkout,
not from the repository where you will later work.

```sh
git clone --branch latest --single-branch https://github.com/jig-harness/jig.git jig-release &&
  agy plugin install ./jig-release/plugin &&
  agy plugin list --json
```

To update, return to that same parent directory, fast-forward the checkout and
repeat the local install. Antigravity replaces its installed copy and reports
the version in the plugin list.

```sh
git -C jig-release pull --ff-only &&
  agy plugin install ./jig-release/plugin &&
  agy plugin list --json
```

After each install or update, open `hooks.json` in the installed directory
reported by the plugin list. Set `"enabled": false` inside the top-level
`"jig"` entry, beside `"PreToolUse"`. The converter registers the Claude Code
turn-budget guard, whose input format differs from Antigravity's. With that
hook disabled, use short rounds and ask for a handoff before ending a long
session. Antigravity uses its own hook settings and leaves the Codex hook
registration unused. [Antigravity hook configuration](https://antigravity.google/docs/hooks/)

Start a fresh Antigravity session in the repository you want to work in.
Use `/orchestrate`, `/do-item`, `/review` or `/decide`, or ask for the skill
by name. Give the session the absolute path from the plugin list plus
`/skills/<name>/SKILL.md` and ask it to read the full file in sections as
needed. Antigravity CLI 1.5.19 injects only the first 24,000 bytes of long
skills. In commands,
substitute that file's parent directory for `${CLAUDE_SKILL_DIR}` and keep
the working directory in your repository. For a structured choice, ask the
skill to use its plain-text numbered question. Antigravity skips the
Claude Code arbiter because its tool list uses Claude Code frontmatter.
For contested review findings,
use the no-subagent procedure in
[resolve-review-comments](skills/resolve-review-comments/SKILL.md) with the
installed `agents/review-arbiter.md` as the rubric.

## Use a skill

Claude Code and Codex qualify plugin skills with the plugin name.

- **Claude Code:** type `/jig:` and pick the skill, for example
  `/jig:resolve-review-comments 123`. Claude also uses a skill on its
  own when the request matches its description.
- **Codex:** ask for it by name ("use the jig:resolve-review-comments
  skill on PR 123"), or type `@` and choose it.

For example:

```text
/jig:do-item ENG-123           # pick up an issue; opens a PR and starts a drive
/jig:drive-pr 456              # start an unattended drive of PR 456 in the background
/jig:drive-pr --interactive 456   # one round in this session, then stop
/jig:resolve-review-comments 456  # one review-resolution pass, no drive
```

Skills call the `review-arbiter` agent themselves when a finding is
contested; you do not invoke it by hand.

Run the agent from inside the repository you want it to work on. The skills
read that repository's configuration. `resolve-review-comments` (and with it
every `drive-pr` round) and `do-item`'s tracker scripts refuse to run in a
repository that has none; the other skills fall back to their defaults.

## Configure a repository

A repository adopts a skill by committing its values. Nothing else is
committed: no copy of the skill, no install script, no generated files.

1. **Create `.config/jig.yaml`** with the values the skill needs.
   This file is the *consumer overlay* (see the [glossary](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)):
   the repository's own values, laid over the shared procedure. JSON is valid
   YAML, so a JSON-formatted file works too. The minimum for
   `resolve-review-comments`:

   ```yaml
   gates:
     command: make check             # the full local checks before a push
   review:                           # optional
     bots: ["example-review[bot]"]   # your AI reviewer's login
     deferral_team: ENG              # issue-tracker team for deferred findings
   ```

   Only `gates.command` is required: the review skill works every reviewer's
   threads without a `review` section, and asks for the deferral team only
   when it defers a finding.

   Every field of every skill, its type, its default and what the skills
   derive instead of asking for, is in the
   [configuration reference](CONFIGURATION.md); the skill's own
   [configuration table](skills/resolve-review-comments/README.md#consumer-configuration)
   explains its fields. What a repository can adapt beyond values (its own
   commands, other trackers and stores, other platforms) is in
   [EXTENDING.md](EXTENDING.md).
   Fields a skill does not read are ignored, so other tooling can share the
   file. Check it by running the skill's first step from the repository:
   `bun <plugin>/skills/resolve-review-comments/scripts/consumer-config.ts`
   prints the values or says what is missing, and
   `bun <plugin>/skills/audit/scripts/config-fit.ts` checks every field
   against the plugin's schema and the repository (misspelt or deprecated
   fields, commands and paths that do not exist, required checks that never
   run).

   Values that are yours rather than the repository's go in `~/.jig/jig.yaml`,
   which every repository on the machine reads below its own file; an
   environment variable overrides both for one run. How far this host trusts
   a drive's passes is only yours to say: a repository's file refuses
   [those fields](CONFIGURATION.md#a-hosts-opt-in-to-bypass). The
   [configuration layers](CONFIGURATION.md#configuration-layers) section
   explains the order, and
   `bun <plugin>/skills/resolve-review-comments/scripts/jig-config.ts` shows
   which layer set each value.

2. **Tell agents and people where the skill comes from.** Add a short section
   to the repository's `AGENTS.md` (or equivalent), for example:

   ```markdown
   ## Shared skills (Jig)

   `/jig:resolve-review-comments` comes from the `jig` plugin,
   installed once per machine (see
   https://github.com/jig-harness/jig/blob/main/plugin/README.md#install-the-plugin).
   This repository's values are in `.config/jig.yaml`.
   If the skill is not listed, install the plugin and start a new session.
   ```

3. **Optional: let Claude Code offer the plugin to everyone who opens the
   repository.** Commit this in `.claude/settings.json` (merge it with any
   existing content):

   ```json
   {
     "extraKnownMarketplaces": {
       "jig": {
         "source": {
           "source": "git",
           "url": "https://github.com/jig-harness/jig.git",
           "ref": "stable"
         }
       }
     },
     "enabledPlugins": { "jig@jig": true }
   }
   ```

   Claude Code applies the marketplace entry only in a folder the person has
   trusted, so this is a convenience, not a replacement for the one-time
   install. It also names the plugin in the repository, which helps people
   discover it.

4. **Optional: pre-approve the gate command.** The skill pre-approves `git`,
   `gh` and `bun`. If the repository's gate command uses another tool (for
   example `pnpm`), add it to the repository's Claude Code permissions
   (`"permissions": { "allow": ["Bash(pnpm *)"] }` in `.claude/settings.json`)
   or approve it when asked.

The skills find each other beside themselves in the plugin: `drive-pr` runs
`resolve-review-comments` for each round, and `do-item` starts `drive-pr`.
One exception: when the repository keeps its own copy of `drive-pr` in
`.claude/skills/drive-pr`, the review skill uses that copy instead of the
plugin's. Delete such a copy when you adopt the plugin's version.

## The drive loop and issue pickup

`drive-pr` and `do-item` read the same configuration file as the review
skill. Every field below has a default except `issue_tracker.team`, which the
tracker scripts require on Linear and Jira (`issue_tracker.adapter: linear` or `jira`), and, on Jira, `issue_tracker.jira.site`; on GitHub
Issues, the default, the key is the repository's own
(`issue_tracker.github.repository`, by default the git remote's: `repository.remote`, else `origin`), so no
team is set. A drive does not need an AI reviewer: without one it
converges on review threads and CI alone. A repository that has one names it
with `review.reviewer_app` (or `review.reviewer_check_pattern`), and the drive
then also waits for the check run, sticky comment and reviewed-commit marker,
or for a reviewer that submits pull-request reviews (CodeRabbit, named by
`reviewer_app: coderabbitai` alone) its review of the head, as described in the
[drive-pr README](skills/drive-pr/README.md#consumer-configuration). Add a
field only when its default does not fit. The
[configuration reference](CONFIGURATION.md) lists every field, including the
`pull_requests` policy below.

```yaml
repository:
  base_branch: develop        # default: the repository's default branch on GitHub
pull_requests:                # how agents open and stack pull requests
  stacking: none              # none | native (GitHub stacks) | branch (plain chains); default none
  open_as: draft              # draft | ready; default draft
  mark_ready: 1               # drive marks a draft Ready after round N | converged | never; default 1
  branch_name: "{key_lower}-{slug}"   # must contain {key} or {key_lower}
  issue_link: closes          # closes | refs | none
  size_budget: 600            # changed lines per pull request; default: no budget
review:
  reviewer_app: example-review   # GitHub App whose check runs show the AI reviewer ran; naming it (or reviewer_check_pattern) is what makes drive-pr wait for a reviewer; default: none, no reviewer expected
drive:
  validation_plan_command: "<your plan command>"
                              # reads changed files on stdin, prints a JSON validation plan; default: run gates.command
  load_guard_command: "<your load-guard command>"   # returns once the machine can take heavy checks; default: none
  change_areas_catalog: docs/change-areas.yaml      # change-area catalog for area-aware reports; default: none
  reviews_drafts: true        # does the AI reviewer review draft pull requests
  max_rounds: 10              # default round budget of a drive-pr run; --max-rounds overrides; default 10
  max_total_rounds: 8         # round ceiling per pull request across re-arms; at most 50; default 8
  max_wall_clock_hours: 12    # hours a pull request may be driven from its first launch; default: no cap
  pass_deadline_retries: 2    # passes one drive restarts (deadline or background task), across re-arms; default 2
  pass_transport_retries: 2   # passes one drive restarts after a provider transport reset, across re-arms; default 2
  ci_repair_rounds: 2         # CI-repair passes per head and failing check on red final CI; 0 stops on red; default 2
  pass_model: sonnet          # model each pass runs on: a model id, a Claude Code alias or a routing tier; default sonnet
ci:
  required_checks: [build, test]   # check runs that must complete on the final head; default: what the base branch's protection requires
  hold_label: ci:hold         # label your workflows honour to skip heavy jobs between review rounds; default: none (every push runs full CI)
issue_tracker:
  adapter: github             # which tracker adapter to use: github (GitHub Issues, the default), linear or jira
  # team: ENG                 # Linear's team key or Jira's project key, required by those adapters
  file_command: /jig:file-issue   # how an agent files an issue by hand
  taxonomy: label-taxonomy.yaml   # the label taxonomy file-issue validates against; default label-taxonomy.yaml
  states:                     # the tracker's own names for the workflow states
    backlog: Backlog
    todo: Todo
    in_progress: In Progress
    in_review: In Review
    done: Done
    canceled: Canceled
    triage: Triage
    ops_pending: Ops Pending
    duplicate: Duplicate
do_item:
  agents:                     # which agent implements an issue
    default: general-purpose
    integrator: integrator
    labels: { frontend: frontend-dev }          # issue label → agent
    catalog: { api: backend-dev }               # catalog agent name → agent
    codearea_areas: { "area:billing": billing } # issue label → change-area key
  scouts:                     # agent → the scouts sent ahead of it (a list per agent)
    backend-dev: [schema-scout, api-scout]
  gates:                      # extra review skills a pickup must run first
    - { labels: [db-migration], paths: ["migrations/**"], skill: db-migration-review }
  execution_plan_block: execution-plan-v1   # fenced block name read from an epic's description
  arm_drive: auto             # how do-item and drive-pr start a drive: auto (a terminal tab in Orca, else the background), tab, background or print; default auto
work_batch:                   # how work-batch sizes a batch
  point_budget: 16            # default 16
  max_items: 6                # default 6
  sizes: [xs, small, medium, large, xl]     # example, no default: every size label, for the labelling-gap report; unset, that report is off
fleet_health:
  config: .config/fleet-health.yaml         # fleet-health settings file
  snapshot_dir: ~/.local/state/jig/dashboard   # where snapshots are written; `~` is expanded
```

The agent and scout names above are examples; use the agents your repository
defines. Note the direction of `do_item.scouts`: it maps an **agent** to the
list of scouts that run before it, not a label to a scout.

**Add `.context/` to `.gitignore`.** A drive keeps working files there, at
the root of the working tree, and refuses to push or certify a tree with
untracked files. The skills write throwaway working files under
`.context/scratch/`, and a working directory of Jig's that nothing needs once
the work is finished carries a `CACHEDIR.TAG` file; `jig gc` keeps anything
else under `.context/` until it is preserved, except a drive's handoff file
(`pr-drive-<PR>.md`), which it sets aside whole without archiving: keep nothing
you need in it.

**Continuous integration.** Without configuration a drive waits, on the final
head, for the checks the base branch's protection requires, and every push
runs the repository's normal CI. `ci.required_checks` names the checks instead;
`ci.hold_label` lets workflows written for it skip expensive jobs between
review rounds (see the [drive-pr README](skills/drive-pr/README.md#ci-hold)).

**Where a drive keeps its state.** A drive records its rounds, locks and
leases (a [lease](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is a short-lived claim that one session owns the pull
request's threads) outside the repository, in one SQLite database per
machine, `~/.local/state/jig/drive-pr/state.sqlite` by default, keyed by
clone, with a per-clone folder beside it for its logs:
`~/.local/state/jig/drive-pr/<clone>/`. Set `DRIVE_PR_STATE_DIR` to relocate
that root. A clone's folder an earlier release filled with state files is
read into the database once and left in place. Existing flat overrides
refuse until their artifacts' owners are established. To move the root, stop
every drive, move it whole and export the new one (see the
[drive-pr README](skills/drive-pr/README.md#relocating-the-state-dir)). The
[verification-fit](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) log (the agent's recorded verdicts on whether each round's
required validation was worth its cost) defaults to the Jig state
folder too; `JIG_VERIFICATION_FIT_LOG` overrides it.

**How the skills reach the issue tracker.** `do-item` and `drive-pr` talk to
the tracker only through a small [tracker interface](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (read an issue with its
comments, list its children, change its state, post a comment, run the
reports' queries). An *adapter* implements that interface for one tracker;
`issue_tracker.adapter` chooses it: `github` for GitHub Issues (the default), `linear` or `jira` (Jira Cloud).
`issue_tracker.states` translates the skills' state names (`in_progress`,
`done`, …) into the tracker's own; on GitHub Issues an open state is a label
or a Projects board's option, and a closed one the reason the issue was
closed ([`issue_tracker.github`](CONFIGURATION.md#issue_tracker)). Supporting another tracker means adding an
adapter, not changing the skills.

The remaining knobs are environment variables named `DRIVE_PR_*` (round
limits, timeouts, repair budgets); the [drive-pr README](skills/drive-pr/README.md)
lists them.

## The procedure skills

Every skill except `do-item`, `drive-pr` and `resolve-review-comments`
(the drive loop, above), `reflect` and `review-reflections` (on only
with a `reflection` section) and `changelog` (on only where
`changelog.file` is set) needs no configuration: each one detects what
it can from the repository (its base branch, package manager,
decision-record folder, documentation root) and falls back to generic
guidance where a repository has nothing to detect. They read
the fields the drive loop uses when present (`repository.base_branch`,
`gates.command`, `drive.validation_plan_command`,
`drive.change_areas_catalog`, `issue_tracker.*`, `review.bots`). Set one of
these only when detection picks the wrong thing:

```yaml
adr:
  directory: docs/adr                 # decision records; default: detected (docs/adr, doc/adr, docs/decisions, …)
  rules_file: docs/adr/rules.yaml     # machine-readable rules (Jig M5); default: detected, else none
descar:
  lint_command: "bun scripts/check-descarring-scars.ts"   # scar lint taking document paths; default: detected, else the docs skill's lint
docs:
  root: docs                          # the governed docs tree; default: detected (docs/, doc/, documentation/)
  schema: docs/.frontmatter-schema.yaml   # default: detected under the docs tree, else no frontmatter check
  stale_after_days: 180               # a draft older than this is reported stale; default: 180
  promoted_statuses: [approved, active]   # statuses the scar lint holds to no review scars; default: [approved]
promote_memory:
  lint_command: "<your memory lint> --dir {dir} --file {file}"   # exit 0 = clean; default: none
  target_dir: docs/retrospection      # where promoted pages go (YYYY/MM/ below it); default: docs/retrospection
fix_ci:
  regenerate_commands:                # commands that regenerate committed generated files CI checks; default: none
    - bun run generate:api
resolve_conflicts:
  generated:                          # files rebuilt, never hand-merged, on a conflict; default: the built-in lockfile table
    - paths: ["src/generated/**"]
      command: bun run generate
github_actions:
  conventions_doc: docs/ci.md         # the repository's workflow conventions; default: searched for, else generic guidance
design_brief:
  kit: docs/design-kit                # voice, colours and type, rubric, logo; default: detected, else the design-language document
  design_language: docs/design.md     # design-language document; default: detected
  prototypes: design/prototypes       # where finished design bundles land; default: ask
decide:
  policy_files: [AGENTS.md]           # files whose ## sections are standing policy; default: [AGENTS.md]
  rules_directory: .claude/rules      # conditional rules, one per .md file; default: .claude/rules
  glossary_file: CONTEXT.md           # canonical vocabulary (**Term**: / _Avoid_: lines); default: CONTEXT.md
  architect_agent: architect          # subagent that rules in phase 3; default: a briefed general-purpose subagent
  escalation_labels: [agent:architect]   # extra labels on an escalated issue, beside hitl; default: none
explain:
  figure_build_command: "<your figure build command>"   # builds one figure, given its stem; default: explainers have no figures
```

Every field, with its default and the detection behind it, is in the
[configuration reference](CONFIGURATION.md#procedure-skills).

`decide` and `explain` render with one shared sheet kit, which lives in
`decide`; `decide` also checks the prose of a decision request with a
Simplified Technical English linter, a TypeScript port of a third-party tool
(see its [README](skills/decide/scripts/ste-lint/README.md)).

`review` finds the decision rules through `adr`'s locator, and `fix-ci` runs
its validation plan through `drive-pr`'s round planner, so the plugin keeps
them together.

## Codex notes

- **Skills** work in Codex as in Claude Code. Codex does not fill in
  `${CLAUDE_SKILL_DIR}`; each `SKILL.md` tells the agent to substitute the
  skill's own directory, and `bun run gates` (`scripts/check-skill-runtime-forms.ts`)
  fails a skill that does not. The same check fails a skill that names
  `AskUserQuestion` without the plain-text numbered fallback, or hands a
  finding to the arbiter without the no-subagent fallback.
- **The turn-budget hook is registered in Codex's own `hooks.json`.** Codex
  skips a plugin's hooks until their current definition and the plugin's
  contents are trusted (`/hooks`), and asks again whenever a release changes
  any file of the plugin, so the Codex plugin ships none
  (`.codex-plugin/plugin.json` names an empty hooks file). `jig upgrade`
  registers the guard in `$CODEX_HOME/hooks.json` (`~/.codex` by default)
  instead, as one `PreToolUse` entry whose command never changes: it runs
  `~/.local/state/jig/hooks/<home key>/codex-turn-budget-guard.ts` (one directory per Codex home, started with Bun's environment files and checkout configuration off), which runs the guard
  of the installed plugin copy. Codex trusts a hook there by its definition
  alone, so approve it once with `/hooks` and every later release keeps that
  approval. Another Codex home (an account's own) gets the entry when
  `jig upgrade --codex` runs with `CODEX_HOME` set to it, and a host that
  rewrites that file loses the entry until the next upgrade writes it again.
  `jig uninstall --machine --yes` removes the entry and the shim. The guard
  counts distinct response ids from Codex token usage records, resets at each
  task-start event, and reports the count near the configured budget. Codex
  has no turn cap, so the hook never asks it to wrap up.
- **An unattended Codex pass skips hooks nobody approved.** Codex runs only
  trusted hooks, and a headless `codex exec` cannot ask. Approve the guard once
  per Codex home before the first unattended pass (`/hooks` in an interactive
  session of that home). Where a host cannot, and it vets the hooks that home
  loads itself, it sets
  [`drive.codex_pass_args: [--dangerously-bypass-hook-trust]`](CONFIGURATION.md#a-hosts-opt-in-to-bypass)
  in its user file, and every Codex pass it arms
  runs the enabled hooks without persisted trust. `drive.codex_bypass` does
  not imply it. The flag skips Codex's review of every hook source, the
  user's and a repository's among them.
- **The `review-arbiter` agent is Claude Code only.** Codex plugins carry
  skills, MCP servers, apps and hooks, but not agents; Codex reads custom
  agents only from its own agent folders (`~/.codex/agents/` or a
  repository's `.codex/agents/`). In a Codex session, hand a contested
  finding to a subagent that is given
  [`agents/review-arbiter.md`](agents/review-arbiter.md) as its
  instructions, or define the arbiter once as a Codex custom agent from that
  file. A harness with no subagents at all has the calling session rule
  contested findings itself, with the same rubric and the same file.
- **A drive pass waits on a long step through Codex's own command session.**
  Codex's default Linux sandbox ends the processes a tool call started when
  the call returns, so drive-pr's foreground wait, which starts a step in one
  call and waits on it in later ones, refuses under Codex as a conservative
  policy and names the fallback: run the step
  through `exec_command` and poll that session with `write_stdin`
  ([drive-pr § Driver pass](skills/drive-pr/SKILL.md#driver-pass-you-are-headless-and-one-shot)).
- **The drive has a pass command for each.** Claude Code's
  (`claude -p "/jig:drive-pr <PR> <pass role>"`) is the default; Codex's
  (`codex exec "Use the jig:drive-pr skill: /jig:drive-pr <PR> <pass role>"`,
  its prompt stating that it is one round of the running drive, with
  `--dangerously-bypass-approvals-and-sandbox` on a host that set
  [`drive.codex_bypass`](CONFIGURATION.md#a-hosts-opt-in-to-bypass)) is the one
  a drive armed from a Codex session runs
  ([start command](skills/drive-pr/README.md#how-to-start-it)). A Codex
  pass runs on the standard tier of `routing.models.codex`, by default
  `terra` (given as `gpt-5.6-terra`); `--pass-model` overrides it with a
  model, a family alias or a tier from `routing.models.codex`. `drive.pass_model` is Claude Code's. Both
  skills arm Codex through a terminal tab or its managed background command
  tool; where the host ends children with the session, keep it alive until
  the drive ends or use an external terminal. The pass deadline
  (`DRIVE_PR_PASS_TIMEOUT`, 90 minutes by default) is what ends one that runs
  on, so keep it on for a Codex drive.

## Call a skill's scripts from repository code

Normally only the agent runs a skill's scripts. When a repository's own code
also needs them (for example a sibling skill that imports a shared module, a
status board that runs `await-round.ts`, or a dashboard that asks
`work-batch`'s `candidates.ts --eligibility` which issues may be batched), it
must find the installed copy,
because the repository holds none. Look in this order and fail
with a clear message when none is found:

1. `JIG_SKILLS_DIR`, set by the caller (CI jobs and tests point it at
   a checkout of this repository's `plugin/skills`).
2. Claude Code: its local `installed_plugins.json` registration for
   `jig@jig` in the user scope: `readFromFolder` when present (a plugin
   loaded in place from a local marketplace), otherwise `installPath`; append
   `/skills` and check that the directory exists. A missing or malformed
   registration falls back to `claude plugin list --json`.
3. Codex: `codex plugin list --json`. Codex's local `config.toml` can confirm
   that `jig@jig` is enabled, but does not identify its active cached version,
   so the command is authoritative for the installed copy.

The modules more than one skill uses (the configuration reader, process
runner, retry and polling policies, cleanup registry, timing traces and YAML
parser) are in `shared/`, beside that `skills` directory.

Paths inside the cache change with each release, so never store them.

## Update, pin or remove

- **Update** to the newest version of the channel the machine follows:
  `jig upgrade`, which also refreshes the installed jobs
  ([the `jig` command](#the-jig-command)), or by hand
  `claude plugin marketplace update jig && claude plugin update jig@jig --scope user`
  and `codex plugin marketplace upgrade jig && codex plugin add jig@jig`.
  A tool installs a version only when the plugin's `version` changes, up or
  down (see [release](#releases)). To update without asking, see
  [automatic updates](#automatic-updates).
- **Pin** a machine to one version: add the marketplace at its tag,
  `claude plugin install jig --marketplace https://github.com/jig-harness/jig.git#v0.3.0`,
  or `codex plugin marketplace add https://github.com/jig-harness/jig.git --ref v0.3.0`.
  A pinned machine receives nothing until you move the pin; a tag holds the
  source tree, tests included, where a channel holds the plugin as built.
  Versions are chosen per machine, not per repository: every repository on a
  machine uses the same release, so releases keep reading older configuration
  files unless [CHANGELOG.md](https://github.com/jig-harness/jig/blob/main/CHANGELOG.md) says otherwise.
- **What `main` means:** a marketplace added without a ref follows `main`,
  the source. It receives each version as soon as its release commit lands,
  before that commit's gates have passed, along with the development files.
  It is for working on Jig; every other machine follows a
  [channel](#release-channels). `jig upgrade` says so on a machine that
  follows `main`.
- **Remove**: `claude plugin uninstall jig@jig` and
  `codex plugin remove jig@jig` (add
  `claude plugin marketplace remove jig --scope user` /
  `codex plugin marketplace remove jig` to forget the source too).

## Release channels

A [release channel](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is a branch of this repository that the
tools install from. It
holds the plugin as the tools install it: the two marketplace files and
`plugin/`, without the tests (`__tests__/`) and the instructions for agents
working on Jig itself (`AGENTS.md`, `CLAUDE.md`). Everything else under
`plugin/` is what a skill may rely on at run time. The channels are
generated: every commit on them is written by the release tooling, built
from a version's tag, and records in its message which version it carries
and which commit it was built from.

| Channel | What it carries | When it moves | For |
|---------|-----------------|---------------|-----|
| `stable` | A version that spent 72 hours on `latest` without an open regression | When Jig's maintainers promote a version, or roll back | Most machines, organization rollouts, container images |
| `latest` | Every version | When a version is tagged, which happens once its release commit has passed the gates | Jig's maintainers, and teams that want each change as soon as it ships |

**[Promotion](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md).** A version moves from `latest` to `stable` only when all of
these hold, and the promotion command refuses otherwise, naming each
reason:

- it is tagged on `main`, and the tagged commit passed the gates;
- it has been on `latest` for at least 72 hours; a version tagged before
  `latest` existed counts from its tag, since `main` was then the one
  address machines installed from;
- no open issue labelled `regression` is filed against a version the
  promotion would bring to `stable` (one after `stable`'s current version, up
  to this one); a regression issue that names no version blocks every
  promotion until it does;
- it is newer than `stable`'s current version, and no rollback withdrew it.

**Rollback.** When a version on `stable` turns out bad, `stable` goes back to
a version it carried before, as a new commit. Machines on `stable` install
the earlier version on their next update, since both tools install whenever
`version` changes. The versions rolled back over are withdrawn: they never
reach `stable` again, and the fix ships as a new version that goes through
`latest` like any other. A rollback across a breaking release is refused
unless asked for explicitly, since repositories may already have changed
their configuration for it. `latest` has no rollback; it is fixed forward.

**What `stable` gained.** A promotion brings every version after `stable`'s
previous one up to the promoted one; their sections in
[CHANGELOG.md](https://github.com/jig-harness/jig/blob/main/CHANGELOG.md) are what changed. The
[`stable` branch's history](https://github.com/jig-harness/jig/commits/stable)
lists each promotion and the versions it brought.

**Switching channels.** Neither tool re-adds a registered marketplace from
another ref, and removing the marketplace uninstalls the plugin, so a switch
is three steps, and the plugin is uninstalled between the first and the last.
Remove the user-level registration only (`--scope user`): without it, Claude
Code also removes a declaration a repository committed in its
`.claude/settings.json`. The plugin's id stays `jig@jig`, so repositories
that enable it need no change.

```sh
claude plugin marketplace remove jig --scope user
claude plugin install jig --marketplace https://github.com/jig-harness/jig.git#latest

codex plugin marketplace remove jig
codex plugin marketplace add https://github.com/jig-harness/jig.git --ref latest
codex plugin add jig@jig
```

`jig upgrade --channel latest` (or `stable`) on a machine registered at the
other channel stops and prints the removal command for each tool. Switch one
tool at a time (`--claude`, then `--codex`): run its removal command, then
`jig upgrade --claude --channel latest`, which installs it again. The `jig`
command runs the plugin copy a tool names, so it needs one tool that still
has the plugin; with neither, install with the commands above, or with
`bun tools/plugin/setup.ts --channel latest` from a checkout.

### Automatic updates

- **The timers keep the plugin current.** Before resource collection's
  daily run, the job's launcher
  runs the installed plugin copy's `jig upgrade --scheduled`: the update
  `jig upgrade` makes, on the channel each tool follows, then the launcher
  copies and the `jig` command refreshed from the new release. It runs at
  most once per `upgrade.every` (an hour) whichever timer fires first, so
  two runs within the hour upgrade once, and the job then runs the copy
  the upgrade installed. A run already started keeps its files: each
  version is installed in a directory of its own. An upgrade that fails is
  not tried again inside the interval, and the job still runs on the copy
  that is there, unless that copy is not a release: then the job is refused,
  writes no receipt and leaves `refusal.json` beside its launcher for
  `jig doctor` to report. Each run's receipt carries an `upgrade` line (withheld,
  skipped, unchanged, `0.114.0 -> 0.115.0`, or failed with the tool's
  error), `jig doctor`
  fails while the latest one failed, or while an upgrade's process died
  before it finished; a `jig upgrade` you run that succeeds clears it. A
  failing tool's output is shortened in each line, so a flood of it never
  stops a job. A machine [pinned](#update-pin-or-remove)
  to a tag receives nothing. A plugin Claude Code loads in place from a
  local marketplace folder is not a release: the job's launcher refuses it
  before the upgrade or the job runs, and the folder is left to whoever
  maintains it. `jig install --no-upgrade`,
  or `upgrade: off` in the user file, opts the machine out
  ([CONFIGURATION.md](CONFIGURATION.md#upgrade-user-file-only)). The `jig`
  command never upgrades first: only collection's run does. Only a launcher copy this release or a later one wrote runs
  the upgrade: on a machine whose jobs an earlier release installed, run
  `jig upgrade` (or `jig upgrade --jobs-only`) once, which refreshes each
  job's launcher copy and turns the upgrades on. A machine with no timer
  installed stays on the tools' own updates below, `jig upgrade`, or
  `bun tools/plugin/setup.ts` from a checkout.
- **Claude Code** updates a marketplace added from a Git address only when
  asked, unless auto-update is on for it: `/plugin` → **Marketplaces** →
  `jig` → **Enable auto-update**. On `stable`, turn it on: updates are few,
  and each was proven on `latest` first. On `latest`, it brings several
  versions a day; turn it on if you want each one as it ships.
- **Codex** refreshes a Git marketplace on
  `codex plugin marketplace upgrade jig`, then installs the new version on
  `codex plugin add jig@jig`. `jig upgrade` runs both; run it on a
  schedule if you want updates without asking.
- **The installed jobs** run a launcher copied out of the plugin, which an
  update a tool makes on its own does not refresh. `jig upgrade` refreshes
  them after its own update, the timers after theirs, and
  `jig upgrade --jobs-only` after one a tool made; `jig doctor` says when a
  copy differs from the installed plugin's. A loaded launchd job is
  rewritten only by a `jig upgrade` a person runs, since rewriting it stops
  it.

A session keeps the version it started with; a new session uses the update.

## Where it works

The plugin lives in each tool's user-level plugin directory
(`~/.claude/plugins/`, `~/.codex/plugins/`), so it applies wherever that tool
runs as you:

| Where | What to do |
|-------|------------|
| A terminal session in any clone or worktree | Nothing beyond the one-time install |
| Herdr, Orca, Conductor, or any tool that creates worktrees and starts sessions | Nothing: new workspaces are ordinary directories on a machine that has the plugin |
| `claude -p`, `codex exec`, scripts and loops | Nothing; plugins load in headless runs too |
| A container image or CI runner that runs an agent | Install at image build: run the install commands with git credentials available. For Claude Code, build a read-only *seed* with `CLAUDE_CODE_PLUGIN_CACHE_DIR=/opt/claude-seed claude plugin install jig --marketplace https://github.com/jig-harness/jig.git#stable`, set `CLAUDE_CODE_PLUGIN_SEED_DIR=/opt/claude-seed` at run time, and enable it with `enabledPlugins` ([details](https://code.claude.com/docs/en/plugins/org#seed-containers-and-ci)). For Codex, run the two install commands in the image, or copy `plugin/skills/*` to `/etc/codex/skills/` and `plugin/shared/` to `/etc/codex/shared/`: the scripts import the shared code from the folder beside the skills folder |
| CI jobs that only run tests and gates | Nothing: they do not need the skills |
| A runner that gives each session its own Claude Code configuration directory (`CLAUDE_CONFIG_DIR`) | A user-level install lives in the default directory and is not seen there. Build a seed once (as for containers) and set `CLAUDE_CODE_PLUGIN_SEED_DIR` in the runner's environment; repositories enable the plugin through `enabledPlugins` in `.claude/settings.json` |
| A tool without plugin support | Copy or link every folder of `plugin/skills/` into that tool's user skill directory (for example `~/.claude/skills/` or `~/.agents/skills/`), side by side, and `plugin/shared/` into a `shared/` folder beside that directory (`~/.claude/shared/`, `~/.agents/shared/`): skills import scripts from their siblings and code from `shared/`, so one skill alone, or the skills without `shared/`, do not run. The `jig` skill also reads the plugin's own files from the folder two levels above its `SKILL.md` (the directory that holds the skills folder, such as `~/.claude/`): copy `plugin/README.md`, `plugin/CONFIGURATION.md` and one manifest folder, `plugin/.claude-plugin/` or `plugin/.codex-plugin/`, there too, or its answers come from Jig's repository at a tag and a bug report records the plugin version as unknown. The command name is then the bare skill name |

## Troubleshooting

- **The skill is not in the `/` menu.** Run `jig doctor`
  (or `claude plugin list` / `codex plugin list`). If it is installed, the
  session started before the install: run `/reload-plugins` (Claude Code) or
  start a new session.
- **Install fails with a "repository not found" error.** The address is
  mistyped, or git is set to use a credential that is no longer valid.
  Check with `git ls-remote https://github.com/jig-harness/jig.git`, which
  needs no login. If the error names the ref, check the channel's name: the
  channels are `stable` and `latest`.
- **A scheduled job fails, or stops with "Cannot find the installed jig
  plugin".** Run `jig doctor`: it names the check that fails (an agent
  tool on `PATH` inside a git checkout, a Bun or agent tool the job names
  that has moved, a launcher copy older than the installed plugin, the last
  run's exit) and the command that fixes it.
- **"Already added from a different source"**, or `jig upgrade` saying the
  marketplace is registered elsewhere: the machine follows another channel
  or address. See [switching channels](#release-channels).
- **"Jig configuration not found"** — the agent is working in a
  repository that has not [configured](#configure-a-repository) the skill, or
  outside any repository. Start the agent in the repository, or add the
  configuration file.
- **"lacks required values"** — the configuration file exists but misses a
  required field; the message names it.
- **`bun: command not found`** inside a session — the tool's shell does not
  see Bun. Install Bun globally or make sure the version manager that provides
  it (for example mise) is active in non-interactive shells.
- **A script path starts with `/scripts/`** — the command was run with an
  unexpanded `${CLAUDE_SKILL_DIR}`. In Codex the agent must substitute the
  skill's directory itself; [SKILL.md](skills/resolve-review-comments/SKILL.md) tells
  it to. Re-run with the skill's absolute directory.
- **Old behaviour after an update** — the tool still has the previous version
  cached; a release reaches a machine only when `version` changes. Run the
  update commands above and start a new session.

## How it works

This repository is a marketplace (a catalog a tool installs plugins from) for
each tool, listing one plugin, the `plugin/` directory. Each
[release channel](#release-channels) carries the same layout, built from a
version's tag without the development files:

```text
.claude-plugin/marketplace.json          Claude Code marketplace: one plugin, source "./plugin"
.agents/plugins/marketplace.json         Codex marketplace: one plugin, source "./plugin"
plugin/.claude-plugin/plugin.json        Claude Code plugin manifest
plugin/.codex-plugin/plugin.json         Codex plugin manifest
plugin/skills/<name>/SKILL.md            the skills both tools load
plugin/skills/<name>/scripts/            the scripts the skills run
plugin/shared/                           code more than one skill's scripts import
plugin/agents/<name>.md                  agents Claude Code loads (Codex: see Codex notes)
plugin/hooks/hooks.json                  the agent-runtime hooks Claude Code registers
plugin/hooks/codex-hooks.json            the Codex plugin's hooks file, empty: jig upgrade registers Codex's
plugin/hooks/<name>.ts                   the hook scripts, each tested in hooks/__tests__/
```

The plugin is a directory of its own rather than the repository root for two
reasons: Claude Code installs a plugin's package dependencies when its root has
a `package.json` (this repository's development dependencies would then be
downloaded onto every machine), and Codex finds skills only in a subdirectory of the plugin.
Both tools copy `plugin/` into their plugin cache at install time and load
every `skills/<name>/SKILL.md`. One `SKILL.md` serves both: Claude Code fills
in `${CLAUDE_SKILL_DIR}` with the skill's directory, and the procedure tells
any other tool to do the same. Each script finds its repository by walking up
from the directory the agent runs it in, then reads that repository's
`.config/jig.yaml`.

Why per machine rather than per repository: an agent tool lists the skills it
can see when a session starts. A skill installed into each worktree therefore
needs something to run in every new directory before the session starts, and
every tool creates directories differently; a skill installed once per machine
is already visible everywhere. The trade-off is that versions are chosen per
machine, so skills stay compatible with older configuration files wherever
they can; a change that needs a configuration edit is a breaking release (see
[release](#releases)), and the skill's first step names the edit.

The plugin also registers an [agent-runtime hook](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), the
turn-budget guard (`hooks/turn-budget-guard.ts`). Before each tool call it
counts turns from the transcript. On Claude Code it asks the agent to wrap
up and write a handoff before the turn cap, by default within 50 turns of
1000. On Codex the count is informational because Codex has no turn cap.
OpenCode runs no guard because it has no hook support.

The guard reads local files only. If it cannot count, it reports a hook
error and lets the call through. Set `JIG_TURN_BUDGET=0` to disable counting.
The settings are in
[CONFIGURATION.md § Environment variables](CONFIGURATION.md#environment-variables)
and the practice is [M1's rung](https://github.com/jig-harness/jig/blob/main/modules/M1-gates-enforcement-ladder/README.md#core-pieces).

The same hook refuses direct push and merge commands (and non-object JSON
hook payloads) that the harness receives during an unattended drive pass.
That check uses the pass environment and runs independently of the turn
budget. On POSIX hosts, the driver also wraps every spawned pass with a
[pass-guard shim directory](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#pass-guard-shim-directory)
on `PATH` for those of `git`, `gh`, `glab` and `hub` found at installation
so OpenCode passes, custom pass commands, Codex passes without hook
trust, and script files run inside a pass face the same refusal rules; a
tool missing at installation gets no wrapper, so one a pass installs later
into an already searched directory faces no shim.

## Releases

Every merged change to `plugin/` is released as a new version, tagged
`v<version>` and described in [CHANGELOG.md](https://github.com/jig-harness/jig/blob/main/CHANGELOG.md). A release run
writes the waiting changes that ask for a release as one version, the largest
bump any of them asks for, so merges that landed before the run share a
version. Each tagged version reaches the `latest`
[channel](#release-channels), and a version that proves itself there is
promoted to `stable`. Machines receive a version on their next update.
Repositories need no change unless the changelog says so.

The plugin's name, `jig`, and the marketplace's never change: a new name
would be a new plugin to every machine and every repository that enables
`jig@jig`. Both plugin manifests carry the version, and it moves with every
release.

## Moving from the `groundwork` plugin

Up to 0.11.0 the plugin was called `groundwork` (`groundwork@groundwork`, with
`/groundwork:` commands). From 0.12.0 it is `jig@jig`, with `/jig:` commands.
**This is a clean break: no old name is read anywhere.** The old
configuration file, the `GROUNDWORK_*` variables and the old folders are
ignored without a notice, so each of them has to be moved by hand:

| Before | Now | What happens to the old one |
|--------|-----|-----------------------------|
| `.config/groundwork-overlay.yaml` | `.config/jig.yaml` | ignored; a skill reports the repository as unconfigured |
| `GROUNDWORK_*` variables | `JIG_*` | ignored |
| `~/.local/state/groundwork/drive-pr/` | `~/.local/state/jig/drive-pr/` | ignored; a drive starts from empty state |
| `~/.local/state/groundwork/dashboard/` | `~/.local/state/jig/dashboard/` | ignored |
| `~/.local/state/groundwork/verification-fit.jsonl` | `~/.local/state/jig/verification-fit.jsonl` | ignored; move the file to keep its history |
| `~/.cache/groundwork/gh-cache/` | `~/.cache/jig/gh-cache/` | ignored; the cache refills on its own |

**On each machine**, for both tools:

1. Stop the drives running there (`bun <drive-pr skill>/scripts/drives.ts`
   lists them; [Call a skill's scripts](#call-a-skills-scripts-from-repository-code)
   says where a skill's folder is). A running drive keeps the code it started
   with, and removing the old plugin deletes the scripts it calls.
2. From a checkout of this repository, run `bun tools/plugin/setup.ts`. It
   installs `jig@jig` and leaves the old plugin alone, so remove that by hand:
   `claude plugin uninstall groundwork@groundwork --scope user` and
   `claude plugin marketplace remove groundwork`, and for Codex
   `codex plugin remove groundwork@groundwork` and
   `codex plugin marketplace remove groundwork`.
3. To keep the history of the drives' state, move each per-clone directory
   under `~/.local/state/groundwork/drive-pr/` to
   `~/.local/state/jig/drive-pr/` before the first drive runs; the database
   reads each one in at its first open. An override already containing
   per-clone directories needs no move for this rename. A flat
   `DRIVE_PR_STATE_DIR` still needs the explicit relocation in the
   [drive-pr README](skills/drive-pr/README.md#relocating-the-state-dir).
4. Rename any `GROUNDWORK_*` variables in shell profiles, launch agents and
   CI configuration to `JIG_*`.

**In each repository** that uses the plugin:

1. Rename the configuration file: `git mv .config/groundwork-overlay.yaml .config/jig.yaml`.
2. Change `/groundwork:` to `/jig:` in its instructions (`AGENTS.md`, skills,
   rules) and `groundwork:` to `jig:` where it names an agent.
3. Where `.claude/settings.json` enables the plugin by id
   (`enabledPlugins`), change `groundwork@groundwork` to `jig@jig`.
4. Code that [finds the installed skills](#call-a-skills-scripts-from-repository-code)
   looks for `JIG_SKILLS_DIR`, the id `jig@jig` and the cache folder
   `plugins/cache/jig/jig/` instead of the `groundwork` names.

## Moving off the per-worktree installer

Releases up to `v0.1.1-review-pilot` were installed into each worktree by an
installer rather than as a plugin. A repository still on one of those tags
moves to the plugin like this:

1. Rename `.config/groundwork-overlay.yaml` to `.config/jig.yaml`. If it
   sets `review.job_pattern`,
   also set `review.required_checks`, or set the pattern to `null`; the
   review skill refuses the file otherwise. `harness.*` fields are ignored:
   tools a skill needs beyond `git`, `gh` and `bun` go into the repository's
   permissions (`permissions.allow` in `.claude/settings.json`).
2. Remove the installer: `.groundwork/`, the links under `.claude/skills` and
   `.agents/skills`, its `postinstall` line, its git hook (a
   `.git/hooks/post-checkout` whose second line is
   `# groundwork:managed post-checkout`), its CI steps and its `.gitignore`
   block. Code that imported `.groundwork/lib/` or ran a script by its old
   path must [find the installed copy](#call-a-skills-scripts-from-repository-code)
   instead.
3. Rename `/resolve-review-comments` to `/jig:resolve-review-comments`
   in the repository's instructions, add the `AGENTS.md` section from
   [Configure a repository](#configure-a-repository), and install the plugin
   on each machine.
