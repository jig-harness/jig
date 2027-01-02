# Configuration reference: `.config/jig.yaml`

The Jig skills hold the procedure; each repository holds its own
values. Without one place listing those values, a repository adopts a skill
by trial and error: an agent improvises what the repository never stated (how
to name a branch, whether pull requests may stack), and a
misspelt field silently keeps its default. This document lists every field
the skills read, its type, what it does, what happens when it is absent, and
which skill reads it. It is the complete reference; the skill READMEs explain
the behaviour behind each field.

The file is the repository's [consumer overlay](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md): its own
values, laid over the shared procedure. Values that belong to a person or a
machine rather than to one repository go in a user file instead, and a single
run can override either through environment variables: see
[configuration layers](#configuration-layers). Every field is optional unless
its row says otherwise. Add a field only when its default does not fit.

Contents: [the file](#the-file) ·
[configuration layers](#configuration-layers) ·
[what is derived, not declared](#what-is-derived-not-declared) ·
[`gates`](#gates) · [`review`](#review) · [`repository`](#repository) ·
[`pull_requests`](#pull_requests) · [`drive`](#drive) ·
[`autonomy`](#autonomy) · [`ci`](#ci) ·
[`issue_tracker`](#issue_tracker) · [`do_item`](#do_item) ·
[`specs`](#specs) · [`work_batch`](#work_batch) ·
[`file_issue`](#file_issue) · [`routing`](#routing) ·
[`fleet_health`](#fleet_health) · [`verify`](#verify) ·
[`reflection`](#reflection) · [`changelog`](#changelog) ·
[`code_stats`](#code_stats) · [`followup`](#followup) · [`gc`](#gc) · [`dispatch`](#dispatch) ·
[`workspace`](#workspace) ·
[procedure skills](#procedure-skills) ·
[environment variables](#environment-variables) ·
[complete example](#complete-example)

## The file

- **Location.** `.config/jig.yaml` at the root of the
  repository. The root is the nearest folder above the working directory that
  holds `.git`; `JIG_CONSUMER_ROOT` overrides it, and
  `JIG_OVERLAY` points the skills at a different file altogether.
- **Format.** YAML. JSON is valid YAML, so a JSON file works too.
- **Missing file.** `resolve-review-comments` and the tracker scripts of
  `do-item` refuse to run: an installed skill in a repository that has not
  adopted it says so rather than guessing. `drive-pr`, the pull-request
  policy and the procedure skills run on their defaults.
- **Unknown fields** are ignored at the top level and inside most sections, so
  other tooling can share the file. The maps whose keys the skills look up
  are strict instead: there a misspelt key would silently keep the default it
  was written to change, so it is an error. They are `pull_requests`,
  `issue_tracker.states` (keys are canonical states),
  `issue_tracker.labels` (keys are label roles), `review.lenses` (including
  each `triggers` entry), `resolve_conflicts`
  (including each `generated` entry), `reflection`, `specs`, `verify` and `code_stats`
  (including each `areas` entry, and `kinds`, whose keys are kinds). In `review.taxonomy` every
  key other than `provenance_label` and `epic_label` is read as a list of
  distinct, nonempty strings, so an unrelated key there is an error too.
- <a id="workspace_name"></a>**Retired sections** are ignored like unknown fields, and the audit's
  configuration check notes each one once, so the section can be removed:
  `workspace_name`, which named a workspace after the stage its work was at,
  has no effect, since no skill renames a workspace.
- **Wrong types** are refused with an error that names the field, except by
  a few best-effort `drive-pr` readers, which treat a wrong-typed value as
  absent and use the default instead: `review.bots` when it is not a list
  (entries that are neither a login nor a mapping with a `login` are
  dropped), `drive.escape_baseline_doc`,
  and the `fleet_health` fields. The checks below report refused values
  only, and only for the fields they print.
- **Check it.** `jig skill resolve-review-comments jig-config`
  prints every field set in any layer, its value and the file or variable
  that set it (`jig-config.ts review` narrows it to one section, `--json`
  for a script);
  `bun <plugin>/runtime/standalone-harness.ts -- skill audit config-fit` checks the repository's
  file against the plugin's machine-readable
  [schema](skills/audit/config-schema.yaml) and against the repository:
  unknown, refused, deprecated and mistyped fields, commands and paths that do
  not exist, required checks that never run, and declared values the
  repository contradicts; with `--draft` it prints a starter file instead,
  each value the repository implies with the fact it came from;
  `jig skill resolve-review-comments consumer-config`
  prints the review skill's values or what is missing;
  `bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" skill do-item pr-plan open` prints the pull-request
  policy as it applies to the current branch.
- **One list of fields.** The schema and this document list the same fields
  with the same readers, and the schema's value sets are the ones the reading
  skills accept; the audit skill's tests fail when they differ. A field added
  to a skill is added to both in the same pull request, with `since:` the
  plugin version that adds it, so an audit can report it as new. The pull
  request writes `since: next`, and Jig's release step replaces it with the
  version it releases.
- **The audit record.** `/jig:audit` keeps what it found in
  `.config/jig-audit.yaml` beside this file; it is not configuration, and no
  other skill reads it.

## Configuration layers

The skills read their values from up to three
[configuration layers](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md). A higher layer overrides a lower one:

| Layer | Where | Holds |
|-------|-------|-------|
| 1. User | `~/.jig/jig.yaml`; `JIG_HOME` moves the `~/.jig` folder | One person's or one machine's values, for every repository: a personal default, a folder shared by all repositories, how far this host trusts a drive's passes |
| 2. Repository | `.config/jig.yaml` ([the file](#the-file)); `JIG_OVERLAY` names a different file | The repository's own values |
| 3. Environment | `JIG__<SECTION>__<FIELD>` variables | One run's values |

Command-line flags, where a script has them, override all three.

- **Merging.** Sections merge field by field: a user file that sets
  `review.sticky_marker` and a repository file that sets `review.bots` give
  both. Any other value (text, a number, a date, a list, `null`) replaces the
  lower layer's value whole. Reflection's [class vocabulary](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#class-vocabulary) combines
  entries from the active layers as described under [reflection](#reflection).
- **Environment variables.** Two underscores separate the levels and the
  names are read in lower case: `JIG__ISSUE_TRACKER__TEAM=ENG` sets
  `issue_tracker.team`. `true`, `false`, `null`, decimal numbers (`400`,
  `+400`, `-0.5`, `.5`, `1e3`), and lists or maps written in YAML's bracket
  form (`[a, "b[bot]"]`) take their type; anything
  else is text as written. A value in quotes is the text inside them
  (`JIG__REPOSITORY__BASE_BRANCH="'1.10'"`), which keeps a value that looks
  like a number, `true` or a bracketed shell command as text; a field given
  the wrong type refuses it and names the variable. An empty variable is not
  set. Two variables for one field, or one that sets a value and another
  that sets a field inside it (`JIG__DRIVE` beside
  `JIG__DRIVE__REVIEWS_DRAFTS`, whatever `JIG__DRIVE` holds), are an error. The older per-field variables
  (`DRIVE_PR_BASE_BRANCH` and the others under
  [environment variables](#environment-variables)) still work and override
  all three layers.
- **Fields only a repository sets.** `gates.command`,
  `repository.base_branch`, `repository.icon`, `issue_tracker.team`, `issue_tracker.jira.site`,
  `issue_tracker.jira.api_base`, `review.repo_slug`,
  `review.repo_label`, `ci.required_checks`, `ci.hold_sentinels`,
  `ci.advisory_checks`, `ci.rerun_failed_once`, `ci.log_command`, `docs.root`, `docs.schema`,
  `autonomy.max_level`, `autonomy.park_classes`, every `changelog`,
  `code_stats` and `specs` field describe one repository. Set in the user file
  they would apply to every repository on the machine, so the user file
  refuses them with an error naming the field. An environment variable may still override them for one run,
  except the `changelog` fields, which the `changelog` skill reads from the
  repository's own file alone and refuses from any other layer
  ([`changelog`](#changelog)), `ci.hold_sentinels` and `ci.advisory_checks`,
  which a running drive reads from the base branch's snapshot without
  consulting the environment layer, and `autonomy.max_level` and
  `autonomy.park_classes`, the ceiling a person's level is capped by and the
  classes a drive may park on, which an environment variable is refused for
  too ([`autonomy`](#autonomy)).
- **Fields only a user file sets.** [`clones`](#clones-user-file-only)
  describes one machine, [`drive.pass_args`, `drive.codex_pass_args` and
  `drive.codex_bypass`](#a-hosts-opt-in-to-bypass) say how far this host
  trusts a drive's passes, and
  [`issue_tracker.linear.app.client_id` and `client_secret`](#a-linear-application-beside-the-personal-key)
  name a credential the host holds. A repository's file refuses these fields with an error
  naming the field, whatever it sets them to (an empty list and `null`
  included), and so does a file `JIG_OVERLAY` names, which is the repository's
  layer. A section above one of them in that layer that is not a mapping
  (`drive: null`, `drive:` or `issue_tracker:` with nothing under it,
  `issue_tracker.linear: null`) is refused the same way where the host's
  user file sets a field under it, since it would replace the host's whole
  section; on a host whose user file sets none, the repository's file loads.
  An environment variable may still set them for one run.
- **Adoption is the repository's file.** A user file alone does not make a
  repository look adopted: `resolve-review-comments` and the tracker scripts
  still refuse to run without `.config/jig.yaml`. The skills that run on
  their defaults read the user file and the environment either way.
- **Paths** in any layer are relative to the repository root, as in the
  repository's file, except the clone paths of `clones`, which are absolute.
- **Errors** name the file or variable that set the field at fault, and
  `jig-config.ts` shows which layer set each field. It writes a key that
  holds a dot in quotes (`do_item.agents.title_keywords."node.js"`), and
  accepts a field written the same way.
- **Shape.** No layer may hold a `__proto__` key, a value that contains
  itself (a recursive YAML alias), or more than 10,000 values once its
  aliases are expanded; each is an error naming the file or variable. The
  environment layer is every `JIG__*` variable together, so the bound holds
  for them combined as well as for each one.
- **Leaving the user layer out.** `JIG_USER_LAYER=off` reads the repository
  file and the environment only. The independent review sets it, so its
  policy comes from the base branch's file alone.

## What is derived, not declared

Jig reads a fact from the repository when the repository already
states it, instead of asking for it twice. These have no field, or have a
field only to override the derivation:

| Fact | Where it is read | Used for | Override |
|------|------------------|----------|----------|
| Integration branch (the branch pull requests land on) | The clone's `origin/HEAD` (drive-pr and do-item: the `HEAD` of `repository.remote`), else GitHub's default branch | Pull-request base, round diffs, CI policy | `repository.base_branch`, `DRIVE_PR_BASE_BRANCH` |
| Repository icon | The first valid SVG or PNG (≤ 64 KiB) at `favicon.svg`, `public/favicon.svg`, `apple-touch-icon.png`, `public/apple-touch-icon.png`, `favicon.png`, `public/favicon.png`, `icon.svg`, `public/icon.svg`, `icon.png`, `public/icon.png`, `logo.svg`, `public/logo.svg`, `logo.png`, or `public/logo.png` | Identifying the repository in the hosted Hub and its dashboard | `repository.icon` |
| Pull-request template | `pull_request_template.md` (or `.txt`, any letter case) in the root, `.github/` or `docs/`, and regular `.md`/`.txt` files of a `PULL_REQUEST_TEMPLATE/` folder there, read from the base commit | The body a `do-item` or hosted Hub pickup agent fills in | none: edit the template |
| Title convention | A commitlint configuration (`commitlint.config.*`, `.commitlintrc*`, `commitlint` in `package.json`) that names the Conventional Commits rules, such as `@commitlint/config-conventional`; else at least 80% of the last 30 non-merge trunk commit subjects following [Conventional Commits](https://www.conventionalcommits.org/), and at least five such subjects to judge from | Whether titles take `type(scope): summary` | `pull_requests.title_format` |
| Delete head branches on merge | GitHub repository settings | Warning for `branch` stacking: without it GitHub does not retarget the layer above a merged one | none: change the setting |
| Code owners | `.github/CODEOWNERS`, `CODEOWNERS` or `docs/CODEOWNERS` | Reported only: GitHub requests those reviewers itself | none |
| Required checks | The protection and rulesets of the branch the pull request (or its stack) lands on | Which checks certify a converged head | `ci.required_checks` |
| Draft or Ready on opening | `drive.reviews_drafts: false` means Ready | How a pull request opens | `pull_requests.open_as` |
| Agent runtime | The variables the runtime sets (`CLAUDECODE` for Claude Code, `CODEX_…` for Codex) | Which row of `routing.models` and `routing.efforts` a route is translated through | none |

## Configuration a drive reads from the base branch

The driver and its passes read the repository layer for these settings from
`.config/jig.yaml` at the commit in `DRIVE_PR_POLICY_BASE`, the base of the
pull request. When that base is not the integration branch (a stacked pull
request), they read it from the integration branch, at the commit in
`DRIVE_PR_POLICY_BOUND`. Nobody has reviewed the layer below yet, so it cannot
drop a required check, name another reviewer or raise a limit for the layers
above it. The user file, environment overrides and command-line options keep
their usual precedence. Interactive sessions continue to use the working tree.

`JIG_OVERLAY` still names another file. A file outside the checkout belongs to
the host, where no pull request can edit it, and is read as it is. A file
inside the checkout is read as the same commit holds it. A drive stops when the
file that `JIG_OVERLAY` names does not exist there.

A pull request that targets another long-lived branch, such as a release
branch, is judged by the integration branch as well. To judge it by its own
base, name that branch in `DRIVE_PR_BASE_BRANCH` for the run.

- Reviewer identity and evidence come from `review.reviewer_app`,
  `review.reviewer_check_pattern`, `review.reviewer_evidence`, `review.bots`,
  `review.sticky_marker`, `review.reviewed_sha_marker`,
  `review.skip_notice_marker` and `review.severity_formats`. The timing of the
  Ready transition comes from `pull_requests.mark_ready`.
- Code-scanning findings count as `review.code_scanning_severities` and
  `review.scanner_apps` say.
- CI certification uses `ci.required_checks` and `ci.hold_label` from the base.
- The driver reads `drive.max_total_rounds` and `drive.max_wall_clock_hours`
  from the base when it sets the launch's round and wall-clock limits, and
  `drive.ci_repair_rounds`, `drive.pass_deadline_retries` and
  `drive.pass_transport_retries` when it sets how often a pass may be tried
  again.
- The size budget (`pull_requests.size_budget`) and the growth signal
  (`drive.growth_rounds`, `drive.growth_ratio`, `drive.growth_floor_lines`)
  come from the same commit, always from `.config/jig.yaml` at the top of the
  repository. They take no value from the host's files or from the environment.
- A pass selects its local validation from `gates.command`,
  `drive.validation_plan_command` and `drive.change_areas_catalog` on the base.
  Commands run in the worktree so they can check the proposed changes.
  The catalog setting selects the path. Catalog contents follow the reader's
  own base lookup rules. The post-merge `followup` procedure reads its
  validation-plan command from its working tree.

The drive names a setting above once if the pull request proposes another value
in the file that the drive reads. It does not name the size budget and the
growth settings while `JIG_OVERLAY` names another file or `JIG_CONSUMER_ROOT` a
folder below the top of the repository, nor any setting while the file lies
outside the checkout. The new value takes effect once it lands
on the branch that the drive reads. If the driver cannot read or validate the configuration of the base or,
for a stacked pull request, of the integration branch, it stops and names the
reason. It reads again for about 40 seconds first, so a short network failure
does not end a drive. A spent GitHub rate limit is waited for between rounds
when its reset is near, and otherwise stops the drive until the reset.
A base that has no configuration file yet takes the ordinary defaults and the
host's configuration layers. The drive stops instead when `.config/jig.yaml` is
in the checkout but git does not track it there, or when its folder on the base
is a link or a submodule (a link to a folder that the base holds without such a
file is harmless). The drive would otherwise ask for no reviewer and no check.
To drive such a repository, name a file outside it in `JIG_OVERLAY`, an empty
one if nothing is to be set. A size budget behind such a link or submodule does
not apply then, because the budget is only ever read from the repository.

`drive.max_rounds` still supplies the checkout's default for `--max-rounds`.
It sets the launch's budget within the base's total ceiling. Polling settings
control how long or how often to look for evidence. `drive.reviews_drafts`
supplies an explanation while waiting for the reviewer and helps choose how to
open new pull requests. These settings use the checkout because they govern
launch, timing or diagnostics. Configuration the gate command itself consumes,
such as `gates.dispatch_fast`, is read by the command under its own rules.
The review skill's `review.job_pattern` and `review.required_checks` describe
its own publication checks and still use the checkout. The drive verifies its
reviewer's evidence and the required CI checks independently.

## `gates`

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `gates.command` | shell command | **Required by `resolve-review-comments`**, which refuses without it. `drive-pr` then has no local checks unless `drive.validation_plan_command` is set | resolve-review-comments, drive-pr, fix-ci, resolve-conflicts, descar | The repository's complete local checks, run before every push; a session the dispatcher starts, a pass of a drive a dispatched session armed, or a pass of a drive that opted in, may run fewer, as `gates.dispatch_fast` says. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. |
| `gates.dispatch_fast` | boolean | Full local gates | jig-gates | Jig’s repository gate command runs the [targeted local checks](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#targeted-local-checks) (fast checks and targeted tests) in the sessions the dispatcher starts, in the passes of a drive a dispatched session armed, and in the passes of a drive that opted in (`arm-drive.ts --targeted-checks`), when this repository-only setting is true. CI keeps its existing required checks and selection policy. Without the setting an opted-in drive's passes run the manual selection as any other. Other repositories can honour it in their own gate command, using the dispatch launch identifier in `JIG_LAUNCH` or, in a drive a dispatched session armed, in `JIG_DISPATCHED_FROM`, or the drive's own choice in `JIG_TARGETED_CHECKS` (`1`). |
| `gates.single_file_test_cap` | `fail` or `warn` | `fail` | jig-gates | What a test file over Jig's 90 s single-file cap does to a run that checks test durations (`bun run test` on Linux CI outside the nightly run, or where the check is switched on explicitly): `fail` fails the run unless the file is in the slow-tests baseline; `warn` reports an unbaselined file as a warning and the run passes. A baselined file still prints its baseline note, and a failing test still fails the run. Meant for an integration branch that lands its first pull requests before the slow files are split; the default branch keeps `fail`. Repository-only; `null` is refused. |

## `review`

How review threads are resolved, how the drive recognises its AI reviewer,
and which [review lenses](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
the `review` skill's semantic tier runs.

Deferred findings file through `issue_tracker.adapter` on GitHub, Linear and
Jira. The scripts keep one open backlog issue per repository, pull request
and issue type, append later findings to it, set its highest priority and
union of categories, and add native related links to the originating issue
and epic without parenting it. `defer-in-pr.ts route` returns `defer-batch`
when the configured adapter can file; otherwise the pull request's
`## Deferred` section retains the entry until `file-deferred.ts` can file it
under the same key. The [epic closure sweep](skills/do-item/README.md#the-epic-closure-sweep) uses
`issue_tracker.person_checks` for checks that still need a person.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `review.bots` | list of logins, or of `{login, confirmation_marker, chat_marker}` | The known reviewer app’s bot login, when available | resolve-review-comments, drive-pr, review, dispatch | Reviewer accounts (for example `example-review[bot]`). An explicit list replaces the known app’s default, including an empty list. Quote logins that contain brackets in YAML flow lists, as in `bots: ["example-review[bot]"]`. The review skill works every unresolved thread whether or not it is set; `--bots-only` keys on GitHub App authorship, not on this list. Without `review.reviewer_app`, the drive accepts the reviewer's summary comment only from these logins. Dispatch uses these logins for sticky-evidence recovery when no reviewer app is configured; review-object recovery uses the app profile. A comment posted after a held reply is **transparent**, resolved with the hold and never triaged or answered, when no line of it opens with an outcome token and it carries its author's `confirmation_marker`, or, for a bot this list names, its `chat_marker` and no severity line of the bot's finding shape (its [severity formats](EXTENDING.md#severity-formats)); anything else is triaged. A bot absent from the list, or one without a severity format known to be its own (one `review.severity_formats` declares, or a built-in one; not the Jig format assumed for the configured reviewer, whether named by `review.reviewer_app` or by this list), gets no transparent chat follow-ups, while a confirmation marker measured on that bot's own comments still applies: the [CodeRabbit mapping](https://github.com/jig-harness/jig/blob/main/modules/M7-pr-lifecycle-review/mappings.md#what-each-automated-reviewer-meets-of-the-reviewer-evidence-contract) names its login and markers, with confirmations read listed or not and chat markers when the effective list includes that login. CodeRabbit V2 can disable chat replies at the source with `chat.auto_reply: false` in `.coderabbit.yaml`; V3 keeps automatic replies on and rejects that unknown key. |
| `review.job_pattern` | regular expression, or `null` | Reviewer checks recognised by name | resolve-review-comments | Which check runs the review skill waits on. Setting it requires `review.required_checks`. `--job-pattern` overrides it |
| `review.required_checks` | list of distinct check names | none | resolve-review-comments | Reviewer checks that must each complete before a round is judged. Required when `review.job_pattern` is set. Unrelated to `ci.required_checks` |
| `review.deferral_team` | team key | `issue_tracker.team` | resolve-review-comments | Linear team that deferred findings are filed into, falling back to `issue_tracker.team`. `--team` overrides it on Linear and is refused on other adapters |
| `review.repo_label` | label | Repository slug becomes the batch key's repository value | resolve-review-comments, work-batch, dispatch | Repository label put on filed follow-ups, and the one a batch item must carry; dispatch also leaves a served item that carries another label of `review.taxonomy.repos` and not this one to that repository's checkout (an item with no repository label is started only by its tracker namespace's default repository, `serve_defaults` in the machine file, on a Linear or Jira tracker, and reported once as needing a repository label where there is none; a GitHub repository reading its own issues is not affected); must be one of `review.taxonomy.repos`. work-batch does not ask an issue to carry it where the tracker is the GitHub adapter and `review.taxonomy.repos` names no repository besides this label, since every issue in that tracker belongs to the repository already. Only letters, digits and `. _ : @ + / -`: the label is part of a deferral batch's key, which the review skill refuses to write otherwise |
| `review.repo_slug` | `owner/name` | Derived from the pull request's forge URL | resolve-review-comments | Repository whose links a deferred finding must point into |
| `review.taxonomy.types` | list of labels | none | resolve-review-comments, work-batch | Type labels a follow-up may carry, one of which a batch item must carry. Requires `ownership_prefixes`. Only letters, digits and `. _ : @ + / -`: the label is part of a deferral batch's key, which the review skill refuses to write otherwise |
| `review.taxonomy.repos` | list of labels | none | resolve-review-comments, drive-pr (fleet health), work-batch, dispatch | Repository labels a follow-up may carry, and the labels by which dispatch tells another repository's served item from this one's (with `review.repo_label`). Requires `ownership_prefixes`. Only letters, digits and `. _ : @ + / -`: the label is part of a deferral batch's key, which the review skill refuses to write otherwise |
| `review.taxonomy.sizes` | list of labels | `[xs, small]` | resolve-review-comments, work-batch | Size labels a batch of follow-ups may carry |
| `review.taxonomy.categories` | list of names | only `unknown` | resolve-review-comments | Allowed finding categories |
| `review.taxonomy.context_prefixes` | list of prefixes | none | resolve-review-comments, work-batch | Prefixes of labels carried from the pull request onto its follow-ups. Requires `ownership_prefixes` |
| `review.taxonomy.ownership_prefixes` | list of prefixes | none | resolve-review-comments | Prefixes of ownership labels retained as context; the batch key remains pull request and type. Required when `types`, `repos` or `context_prefixes` is set |
| `review.taxonomy.provenance_label` | label | `pr-followup` | resolve-review-comments, drive-pr (fleet health) | Older name for `issue_tracker.labels.followup`, still read when that is unset; the two may not disagree |
| `review.taxonomy.epic_label` | label | `epic` | resolve-review-comments, drive-pr (fleet health) | Older name for `issue_tracker.labels.epic`, still read when that is unset; the two may not disagree |
| `review.scanner_apps` | list of GitHub App slugs | `[sonarqubecloud]` | resolve-review-comments | Apps whose check-run annotations are findings to triage: a static-analysis app that decorates the pull request with annotations instead of review threads (SonarQube Cloud does). Listed by `list-scanner-annotations.ts`, which waits for each configured app to report on the head; the default app is read only where it runs |
| `review.reviewer_app` | GitHub App slug | none | drive-pr, dispatch | App whose check runs and `<app>[bot]` summary comment or pull-request reviews are the AI reviewer's evidence. Setting it, or `review.reviewer_check_pattern`, is what makes the drive expect an AI reviewer; with neither, the drive waits for none and converges on threads and CI. An app Jig knows brings its own check name, evidence and default bot login, so naming it is enough: `coderabbitai` (CodeRabbit) implies `reviewer_check_pattern: "^CodeRabbit$"`, `reviewer_evidence: review_object` and `bots: ["coderabbitai[bot]"]` when `review.bots` is omitted. `DRIVE_PR_REVIEWER_APP` overrides it |
| `review.reviewer_check_pattern` | anchored regular expression | The known app's own (`^CodeRabbit$` for `coderabbitai`), else `^ai[ _-]?review(\s*\(.+\))?$`, used once a reviewer is expected | drive-pr, dispatch | Name of the posting reviewer's check run. Matched case-insensitively, so `^ai review$` also matches `AI Review`; POSIX classes such as `[[:space:]]` are accepted. Without `review.reviewer_app`, reviewer checks are recognised by name from any app and the summary comment is accepted only from `review.bots`. `DRIVE_PR_REVIEWER_CHECK` overrides it |
| `review.reviewer_silent_pulls` | integer from 2 to 100 | 3 | hub | The number of distinct monitored heads on the managed base that must each have waited for the configured reviewer for at least 30 minutes. The hub monitors pull requests it opens or takes over, including those from configured authors. If GitHub shows no activity from that reviewer in the same interval, Jig holds new pickups and affected repair rounds until the reviewer reports again or no heads wait. Drafts count when `drive.reviews_drafts` is true or the reviewer has a pending check on the head. |
| `review.reviewer_evidence` | `sticky` or `review_object` | The known app's own (`review_object` for `coderabbitai`), else `sticky` | drive-pr, dispatch | Where the reviewer records the commit it reviewed. `sticky`: a summary comment carrying `review.sticky_marker`, stamped with `review.reviewed_sha_marker`. `review_object`: the pull-request reviews `<app>[bot]` submits, each naming its commit, read with the reviewer's check run on the head: a review naming the head, or a run completed on the head with no later review, is a review of it, and the findings in those reviews' bodies that no thread carries (CodeRabbit's outside-diff, nitpick, duplicate and follow-up comments) are summary-only findings the drive answers before it converges (only for a reviewer whose built-in profile names a body format, today `coderabbitai`, whether it is the configured reviewer or a named draft-skipping reviewer; another review-object reviewer's bodies are not read); a run titled `Review paused…` or `Review skipped…` stops the drive with [`REVIEW_SKIPPED`](protocol/drive-exits.md), except a draft skip, which on a draft the drive marks Ready and waits on, and on a Ready PR waits on. With no check run, CodeRabbit's current skip comment from `<app>[bot]` is a draft skip only when it includes the `Draft PR not reviewed` heading. `review_object` needs `review.reviewer_app`, and where a reviewer is expected (`review.reviewer_app` or a check-run pattern is set), `arm-drive.ts` refuses it without an app, or `sticky` for an app known to submit reviews. `DRIVE_PR_REVIEWER_EVIDENCE` overrides it |
| `review.draft_skipping_reviewers` | list of GitHub App slugs | none | drive-pr | Reviewers that skip draft pull requests. A drive that converges on a Ready pull request (one it just marked Ready included) waits until each has a check run on the head that started after the pull request was last marked Ready (the newest `ready_for_review` event on its timeline): a known app's run recognised by its check name, any other by its app. It then gates once more so what they posted is worked like any other round's findings, and only then reports convergence. The wait is bounded per head by `DRIVE_PR_READY_REVIEW_WAIT` (default 1800 seconds, `0` stops on the first reviewer that has not reported); when it is spent the drive exits `4`, or `1` when the forge could not be read. A reviewer that answers the Ready pull request with a run titled `Review paused…` or `Review skipped…` ends the drive at once with exit `4`. The wait comes before the CI hold is released and before a red final CI is repaired. Name only a reviewer that really runs on every Ready head: one that skips or pauses keeps the drive from converging. The merge-ready announcement (`announce-merge-ready.ts`) waits, exiting `4`, on the same condition. Listing the app that supplies the `review_object` evidence is redundant when convergence already waited for its run after the latest Ready mark. If the same commit is marked Ready again, a run after the new Ready mark is needed. Read only from the base branch's `.config/jig.yaml` (the commit in `$DRIVE_PR_POLICY_BASE`, which a standalone status gate, announcement or summary enumeration resolves itself), so the user file, `JIG_OVERLAY`, `JIG__` variables and the pull request's own file never set it; a stacked layer's list adds to the integration branch's. If the draft-skipping reviewer list cannot be read after the driver has validated its base configuration, the reader uses the list it last read there, or before that the list in its user or environment configuration (never the pull request's own checkout or an overlay), and says so; when neither names it, the drive fails closed (exit `1`) rather than converge without knowing which reviewers it must wait for. A named reviewer whose built-in profile names a review-body format has its review-body summary-only findings read beside the configured reviewer's. The first positive observation on a head gates once more, even when the drive had not waited, so findings posted between the converged gate and that check are read; the re-gate is bounded to one per head |
| `review.reviewer_poll_max_seconds` | positive integer | `300` | drive-pr | Ceiling for the wait between polls on the same head in `AWAITING_REVIEWER` or `STALE_REVIEW`. It starts at `--interval` (30 seconds by default) and doubles after each poll until it reaches the ceiling. Set the ceiling at or below `--interval` to keep a fixed interval |
| `review.sticky_marker` | text | The [reviewer markers](protocol/comment-markers.md#the-kinds-that-carry-markers) | drive-pr, dispatch | Text identifying the reviewer's summary comment. Read only when a reviewer is expected. `DRIVE_PR_STICKY_MARKER` overrides it |
| `review.reviewed_sha_marker` | text | `ai-reviewed-sha` | drive-pr, dispatch | Marker for the commit the reviewer reviewed, inside that comment. Read only when a reviewer is expected. `DRIVE_PR_SHA_MARKER` overrides it |
| `review.skip_notice_marker` | text | `ai-review-skip-notice` | drive-pr, dispatch | Marker around the reviewer's notice, inside that comment, that it did not review a pushed commit: `<!-- <marker> -->`, the notice naming the commit, then `<!-- /<marker> -->`. A skipped head whose pull-request diff equals the reviewed one's converges on that review. A skip without a stamp or an earlier selected review stamp uses `review.skip_excluded_paths`. A current-head skip without sufficient review evidence stops the drive with [`REVIEW_SKIPPED`](protocol/drive-exits.md). Read only when a reviewer is expected. `DRIVE_PR_SKIP_NOTICE_MARKER` overrides it |
| `review.skip_excluded_paths` | list of paths | unset | drive-pr | Exact, case-sensitive file paths relative to the repository root that the reviewer excludes (non-empty, no `.` or `..` segments, no leading `/` or `\`, no drive prefix, and no null byte, carriage return, line feed, U+2028 or U+2029 character; a list with any other path is rejected whole), read from the pull request's base commit (or the reviewed integration-branch commit for a stacked pull request). Jig accepts a current-head skip without a stamp only when this list is configured and covers every path in the pull request's diff. Use `[]` to accept only an empty diff. Missing configuration, an unreadable diff, or a remaining path stops the drive with `REVIEW_SKIPPED`. |
| `review.severity_formats` | list of `{login, shape, severities}` | none: the [built-in formats](EXTENDING.md#severity-formats) only | drive-pr, resolve-review-comments | How a reviewer writes a finding's severity, so the decline ladder can use it: a reviewer with no built-in format, or words or a shape a built-in format does not read. `login` is the reviewer's GitHub login (`[bot]` optional); `shape` is `bold-token` (`🟡 **Major**`), `badge` (a `![P1 Badge]` image), `html-badge` (an `<img alt="P1">` image), `pipe-fields` (`**category** \| **Major** \| **effort**`) or `icon-fields` (`**<picture>…</picture> Major** · **category** · **effort**`); `severities` maps each of the reviewer's words to `blocker`, `high`, `medium` or `low`. Read before the built-in formats, which still apply to a comment no entry reads, and only on comments that login posted. `null` means not set |
| `review.code_scanning_severities` | map of alert level to Jig severity | `critical: blocker`, `high: high`, `medium: medium`, `low: low`, `error: high`, `warning: medium`, `note: low` | drive-pr, resolve-review-comments | Partial overrides of GitHub code-scanning alert rule levels to `blocker`, `high`, `medium` or `low`. A recognized `rule.security_severity_level` takes precedence over `rule.severity`. Code-scanning threads take severity from their linked alert, not `review.severity_formats`; unreadable alerts stay `unknown`. The same mapping feeds thread triage and loop metrics. `null` means defaults |
| `review.lenses.dir` | path | none: only the plugin's seed lenses run | review, do-item | Folder of the repository's own lens files, one Markdown file per lens in the plugin's lens format, read from the base branch. A repository lens keeps its `LENS-NNN` number; the `jig.` prefix is the seed lenses'. A lens file the change under review adds is reported as proposed and not run |
| `review.lenses.off` | list of lens ids | none | review, do-item | Lenses not to run. `--lens=<id>` still runs one. An id that names no lens stops the review |
| `review.lenses.triggers` | map from lens id to `{paths, exclude, added_lines, removed_lines}`, each a list | none | review, do-item | Patterns appended to a lens's own trigger, never replacing them, so a repository fits a seed lens to its languages and layout: `paths` and `exclude` are globs, `added_lines` and `removed_lines` regular expressions matched against one changed line at a time. An unknown id, an unknown key or a pattern that is not a regular expression stops the review |

The [resolve-review-comments README](skills/resolve-review-comments/README.md)
and the [drive-pr README](skills/drive-pr/README.md) explain how these are used.

### The review-triage file

In late review rounds, `resolve-review-comments` can decline a finding it
would otherwise fix, because every pushed fix summons the reviewers for
another full round. This is the
[decline ladder](skills/resolve-review-comments/references/triage-rubric.md#the-decline-ladder).
Which rounds decline what is the repository's choice, in its own file:
`.config/review-triage.yaml` (`JIG_REVIEW_TRIAGE_CONFIG` names another
file). During a pull request review the ladder reads the file from a trusted
policy branch, never from the review checkout, so a pull request cannot loosen
the ladder that decides its own findings. In a driver pass it reads the commit
in `$DRIVE_PR_POLICY_BOUND` (the integration branch) for a stacked pull
request, else `$DRIVE_PR_POLICY_BASE` (the pull request's base branch). Outside
a driver snapshot it reads the forge's tip: the pull request's base branch when
that branch is the default branch or requires a pull request for changes,
otherwise the default branch, and refuses a retarget. Only a `--local` run,
one that reviews no pull request outside a driver pass, reads the working tree.
Without the file, when the pull request cannot be identified (gh finding none
for the branch included), or when the policy branch, commit, or file cannot be
read or fails the checks below, the ladder is off (every finding the rubric accepts is fixed) and
each verdict reports why. An unknown key is an error.

| Field | Type | Required | What it does |
|-------|------|----------|--------------|
| `version` | `1` | yes | Schema version |
| `severity_order` | exactly `[low, medium, high, blocker]` | yes | The reviewer severities, weakest first |
| `categories` | non-empty list of distinct names, not `unknown` | yes | The finding categories that `--category` and the bands' clauses use |
| `fail_open.inert_when_unknown` | list drawn from `severity`, `category`, `tier`, `self_inflicted`; may be empty | yes | Inputs whose `unknown` value turns the ladder off for that finding |
| `bands` | non-empty list of `{id, from_round, through_round, minimal_diff, accept_if}` | yes | Round ranges, contiguous from round 1; the last one has `through_round: null`. A finding is kept when it meets any clause of its band's `accept_if` (`unconditional`, `min_severity`, `categories`, `max_tier`, `self_inflicted`) and declined otherwise. `minimal_diff: true` limits the fix of a kept finding to the smallest change |
| `reply.marker`, `reply.wont_fix`, `reply.deferred` | text | yes | The reply posted on a declined thread. Each template ends with a `<!-- {marker} -->` line, which the loop-cost reports look for |
| `severity_mapping` | map from each severity, and `unknown`, to `{priority, acceptance}` | no | The tracker priority (1 urgent to 4 low) and acceptance tier each severity corresponds to; checked when present, not used by the ladder. `unknown` is 3: a finding of unknown severity files as medium (0, written before, is still accepted, and the finding still files as medium). `linear_priority` is accepted as an alias of `priority` |
| `calibration` | any | no | Notes for people; not read |

The [test fixture](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
`review-triage.yaml`, beside the `resolve-review-comments` tests in Jig's
repository, is a complete example.

## `repository`

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `repository.base_branch` | branch name, without the remote's prefix (`origin/`) | Derived: the clone's `origin/HEAD` (drive-pr, do-item and gc: the `HEAD` of `repository.remote`), else GitHub's default branch | drive-pr, do-item, review, descar, changelog, docs | The integration branch: where pull requests land, unless `pull_requests.base_rules` names another base for an item. A round diffs against its pull request's own base, so a stacked layer's round covers that layer alone; it diffs against this branch only on a branch with no pull request, and refuses when the pull request's base cannot be read or fetched, or the remote (`repository.remote`) is not the pull request's repository. The required checks come from the protection of the pull request's base and, for a stacked layer, of the branch the stack's bottom layer targets; a walk down the stack stops at this branch, and an unknown integration branch is an error. Set it when that is not the default branch (a `develop` flow). `DRIVE_PR_BASE_BRANCH` overrides it. changelog: the integration branch its release, tag plan, status and `release-access.ts` work on. docs: the base its `last_updated` check compares a branch with, and against which it finds the documents a branch adds; a value that resolves neither as `origin/<branch>` nor as `<branch>` stops the pass (exit 2). Without the field docs does not ask GitHub for the default branch: it takes the first of `origin/HEAD`, `origin/main`, `main`, `origin/master` and `master` that resolves, and skips the `last_updated` check when none does, so set the field when the default branch is named otherwise and `origin/HEAD` is unset |
| `repository.remote` | git remote name: ASCII letters, digits, `.`, `_`, `-` and `/`; no leading `-`, and none of the sequences a ref name refuses (`..`, `//`, a leading or trailing `/`, a trailing `.`, a component starting with `.` or ending in `.lock`) | `origin` | drive-pr, do-item, fix-ci, resolve-conflicts, work-batch, file-issue, reflect, gc, jig | The git remote of the clone the skills push to and fetch from. drive-pr: it fetches the pull request's head branch from it to attach the pull request to a working tree (and to place one), fetches the pull request's base from it, diffs against `<remote>/<base>`, derives the integration branch from `<remote>/HEAD`, pushes the round's commits to it, and refuses to fetch or push when the remote's addresses do not name the pull request's repository; the conflict fix it prints names it. do-item: `do-item pr-plan open` measures the change against `<remote>/<base>` and prints the remote (`remote:`) the branch is pushed to. fix-ci: the default of `probe-base.ts --remote`. resolve-conflicts: `<remote>/HEAD` names the default branch, and its merge commands fetch from it. gc: the `worktrees` kind reads a worktree's pull requests and its integration branch (`<remote>/HEAD`) through it, and a detached tree a drive attached through the remote its record names. do-item, work-batch, file-issue, reflect: with GitHub Issues and no `issue_tracker.github.repository`, the remote's address names the repository. Set it when the clone names that remote otherwise (`upstream`, or a fork setup where `origin` is the fork). A person may set it in the user file for every clone; an unusable name, `null` included, is an error naming where it was set, and so is a `repository` section that is `null` or not a mapping |
| `repository.icon` | path to an SVG or PNG file (≤ 64 KiB), relative to the repository root | Derived from the first conventional icon file (`favicon.svg`, `public/favicon.svg`, `apple-touch-icon.png`, `public/apple-touch-icon.png`, `favicon.png`, `public/favicon.png`, `icon.svg`, `public/icon.svg`, `icon.png`, `public/icon.png`, `logo.svg`, `public/logo.svg`, `logo.png`, `public/logo.png`) | dispatch | The visual icon identifying this repository in multi-repository views (the dispatch dashboard and hub). Set it only when the repository keeps its icon at a non-standard path (for example under a monorepo package or brand folder). Paths outside the repository root, links escaping the repository, oversized files and unreadable or non-SVG/PNG files are ignored rather than failing a tick, and the read is authorized by the open file itself, so a platform that exposes no view of an open file's path reads no icon; a declared but invalid value — a blank string, a wrong type, an absolute or parent-climbing path, another suffix — is reported by the audit's fit check and shows no icon rather than falling back to a conventional one |

## `pull_requests`

How agents open and stack pull requests. `do-item` applies it through
its `pr-plan` script when it opens a pull request; `drive-pr` applies
`mark_ready` as a drive runs, and `drive-pr`, `fix-ci`, `resolve-conflicts`
and `do-item` apply `commit_prefix` before they push. A person merges by
default; [§ Delegated merge](#delegated-merge) says who reads each
`pull_requests.merge` key.
Without the section the policy is: one pull request
per change against the integration branch, branch named `{key_lower}-{slug}`,
opened as a draft, marked Ready after the first review round, closing its
issue on merge, merged by a human.

| Field | Values | When absent | What it does |
|-------|--------|-------------|--------------|
| `pull_requests.stacking` | `none`, `native`, `branch` | `none` | Whether a pull request may be based on another open pull request's branch instead of the integration branch. See [stacking](#stacking) |
| `pull_requests.max_stack_depth` | whole number ≥ 1 | no cap | Most pull requests one stack may hold, the new one included. Needs `stacking` other than `none` |
| `pull_requests.open_as` | `draft`, `ready` | `ready` when `drive.reviews_drafts` is `false`, else `draft` | How a new pull request opens |
| `pull_requests.mark_ready` | whole number ≥ 1, `converged`, `never` | `1` | When `drive-pr` marks a draft Ready for review: after round N completes, only once the draft-reviewing reviewer has nothing left (`converged`), or never (a person marks it). A draft that converges before round N is marked at convergence, since reviewers that skip drafts would otherwise never see it. Marking Ready summons those reviewers, so a later number spends their review on a cleaner head; the drive then waits for the ones `review.draft_skipping_reviewers` names before it reports convergence |
| `pull_requests.branch_name` | pattern | `{key_lower}-{slug}` | Branch name for an issue. Placeholders: `{key}` (`ENG-12`), `{key_lower}` (`eng-12`), `{slug}` (the issue title in lowercase words joined by `-`, at most 40 characters). Must contain `{key}` or `{key_lower}`: the issue key in the branch name links the pull request to its issue (the follow-up reports it and never closes the item on the branch alone). Placeholders must be separated by at least one character, the key must not have a digit beside it, and `{slug}` may appear once, or the key cannot be read back from a branch. Example: `feature/{key_lower}-{slug}`. `do-item` and `dispatch` both read it |
| `pull_requests.issue_link` | `closes`, `refs`, `none` | `closes` | The line linking the pull request to its issue: `Closes ENG-12` (merging closes the issue), `Refs ENG-12` (linked, left open), or none. `do-item` reads it from the merged configuration, and the hosted Hub's pickup harness reads declared values from the base commit. The post-merge follow-up moves only an item the pull request closes: under `refs` it reads the `Refs <KEY>` line as the item the merge delivers, and under `closes` and `none` a key named without a closing keyword, or carried only by the branch name, is left in its state |
| `pull_requests.size_budget` | whole number ≥ 1 | no budget | Most changed lines (added plus deleted, against the pull request's base) one pull request may carry; the audit record `.config/jig-audit.yaml`, which every audit rewrites whole, is not counted, and `do-item pr-plan` names it beside the size. Over it, `do-item pr-plan` refuses: split the change (into a stack when stacking is allowed), or state why it cannot be split with `--accept-oversize <reason>` and put the reason in the body |
| `pull_requests.labels` | list of label names | none | Fixed labels added when the pull request opens, such as `agent-authored`. With `drive.change_areas_catalog`, `do-item pr-plan` also adds `tracker.labels` and `tracker.flags` from the areas the diff directly touches (including generated sources), deduplicated with this list; implied areas add none. Each label must already exist in the repository |
| `pull_requests.labels_from_issue` | map from an issue label to a label name | none | Labels the pull request carries for the issue's own labels, so branch protection, CODEOWNERS or a merge rule can enforce what the issue's kind of change needs, such as `{ "kind:db-migration": needs-dba-review }`. `do-item pr-plan open --issue-json <file>` reads the issue's labels from the issue JSON do-item writes when it picks the item up and adds the label each matching key maps to (matched as [rule matchers](protocol/rule-matchers.md) say: a `lookup` over the item's labels); a touched change area's `pr.labels` add theirs. Each label must already exist in the repository: `do-item pr-plan` stops naming a missing one, and the audit reports it |
| `pull_requests.reviewers_from_issue` | map from an issue label to a list of reviewers | none | Reviewers requested for the issue's own labels (`gh pr create --reviewer`), matched as [rule matchers](protocol/rule-matchers.md) say (a `lookup` over the item's labels), beside a touched change area's `pr.reviewers`. A reviewer is a login or `org/team`, with or without `@`. See [reviewers on a draft](#reviewers-on-a-draft) |
| `pull_requests.title_format` | `conventional`, `free`, `pattern` | Derived by `do-item` (see [above](#what-is-derived-not-declared)); Hub pickup follows declared values only | Whether titles follow Conventional Commits, a pattern of your own, or no convention. `do-item` reads it from the merged configuration (deriving from history when unset), and the hosted Hub's pickup harness reads declared values from the base commit. With squash merges the title becomes the trunk commit, so it matters. `pattern` needs `pull_requests.title_pattern`, and is never derived |
| `pull_requests.title_pattern` | pattern | none | The title a pull request takes under `title_format: pattern`, for a repository whose protected branches require the tracker key in every commit. `do-item` reads it from the merged configuration, and the hosted Hub's pickup harness reads declared values from the base commit. The pattern is one line. Placeholders: `{key}` (the issue key as the tracker writes it: `ENG-12`, or `#12` on GitHub Issues) and `{summary}`, each exactly once, such as `{key}: {summary}`. `do-item pr-plan open` prints the title with the key filled in and `<summary>` left for the title (`ENG-12: <summary>`), or, given `--issue-json <file>` too, with the issue's title as the summary (`ENG-12: Fix the export`); the audit checks the pattern against the integration branch's last 30 commit subjects, a squash merge's ` (#n)` suffix aside, warning when fewer than 80% follow it (a pattern ending in a GitHub `(#n)` key is left unchecked, as is a history the clone cannot establish, since a squash merge's suffix looks the same). Set only with `title_format: pattern` |
| `pull_requests.base_rules` | list of `{when: {labels}, base}` | none: every pull request is based on the integration branch | The base branch a pull request is cut from and opened against, chosen by the item's labels, for a product whose fixes land on a maintained [release line](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md). Each `when` is a rule over the item's labels, and the first rule that matches (as [rule matchers](protocol/rule-matchers.md) say) names its `base`, a branch name without the remote's prefix; with none, the base is the integration branch (`repository.base_branch`). A label may be one an `issue_tracker.jira.field_labels` entry reads from a field: Jira's Fix versions behind `fixversion:` gives `fixversion:2.4` for an item targeted at 2.4. `do-item pr-plan branch` prints the base to cut the branch from, `do-item pr-plan open` opens against it, names the rule and label that chose it in the matcher's wording (`pull_requests.base_rules[0], for the item's label hotfix`), and refuses a base the remote does not have; both need `--issue-json` while rules are declared. The drive already reviews each pull request against its own base. The audit warns of a base the repository does not have. Example: `[{ when: { labels: ["fixversion:2.4"] }, base: release/2.4 }]` |
| `pull_requests.commit_prefix` | pattern | none: commit messages are not checked | What every commit message on the pull request's branch starts with, for an organisation that refuses commits without a tracker key on its protected branches. Placeholder, required: `{key}`, the key the branch name carries under `branch_name` (`ENG-12` on `eng-12-fix-the-export`). Example: `"{key}: "`. drive-pr's `finish-round.ts` runs [the standalone harness command `skill drive-pr commit-prefix`](skills/drive-pr/references/round-finish.md#0-the-pre-push-refusals) before every round's push (refusing the push, exit `9`, when the check cannot run), and fix-ci and resolve-conflicts (before a push) and do-item (before the first push) run it, which rewords each unpushed commit that lacks the prefix, merge commits included, keeping its tree and author, and reports one already pushed (exit `4`): rewriting that needs a force-push a person decides on. A reworded commit loses a signature it had |
| `pull_requests.instructions` | path of a file, relative to the repository root | none | Repository-only path to a regular file (≤ 32 KiB) with the repository's own instructions for writing pull requests (title, description, what to mention, size). Read from the base commit by both `do-item` and the hosted Hub's pickup harness, never from a pull request's own head; symbolic links and paths outside the repository are refused. Treated as repository instructions under the harness's precedence rules, so it shapes `pr-draft` and cannot authorize pushing or waiving required checks |
| `pull_requests.trusted_automation` | list of bot logins, or of `{login, paths, update_types, signed, committers}` | none: no trusted-automation exception (a pull request's own author association still counts) | Bots whose converged pull requests count as the repository's own for the Ready predicate's condition 8, under the rules in [Trusted automation](#trusted-automation). Read from the default branch only, by `drive-pr`'s merge-ready announcement and the dispatcher. A list that does not read trusts nobody, and each bot's card says why |

Before opening, `do-item pr-plan` warns when a merge commit brings in commits from
a parent outside the planned base, naming those commits. Merges of the base
produce no warning. A failed history or configured catalog read stops planning.

### Pull-request template and instructions

An agent that opens a pull request, through `do-item` or the hosted Hub, writes
its text by two files of your repository. Both are optional:

- **The template** is GitHub's own pull-request template. Commit it, for example
  as `.github/pull_request_template.md`; there is nothing to set. The agent
  keeps its headings, fills them in, and ticks a box only for what it ran.
- **The instructions** say in your own words how a pull request is written.
  Commit a file and name it in `pull_requests.instructions`:

  ```yaml
  pull_requests:
    instructions: docs/pr-instructions.md
  ```

  An example of `docs/pr-instructions.md`:

  ```markdown
  - Write the title as one plain sentence about what the user notices.
  - Start the description with the problem, then the change.
  - Say how to undo the change if it touches stored data.
  - Name every new setting and its default.
  - Keep the description under 300 words.
  ```

Both are read from the commit the work starts from, so a change to them counts
once it is merged, and a pull request cannot bring its own. They shape the text
only: they cannot allow a push or excuse a check. A file is left out, with the
reason in the log or the plan's warnings, when it is a symbolic link, lies in a
submodule, is larger than 32 KiB or is not UTF-8; the work goes on without it.
Of a template folder, at most 20 files and 48 KiB are read. Write the path in
the exact letter case Git has.

Update the Jig plugin and every dispatcher before you add
`pull_requests.instructions`: an older `do-item` refuses a setting it does not
know, and an older dispatcher then waits for approval before it publishes.

### Publishing

A finished pickup on the hosted Hub opens its draft pull request at once, unless
it changes a path in the fixed approval list or one matched by
`pull_requests.publish.protected_paths` in `.config/jig.yaml` on the branch the
pull request goes into. Dashboard merges use the same fixed list, matched
without regard to letter case: `.github/**`, `.config/**`, any `CODEOWNERS`,
`action.yml`, `action.yaml`, `.gitmodules`, `.mcp.json` or `hooks.json`, git
hook and hook-manager paths (`.githooks/`, `.husky/`, `.lefthook/`, Lefthook,
`pre-commit`, Overcommit, `rusty-hook` and `simple-git-hooks` files), agent and
editor folders at any depth (`.claude/`, `.codex/`, `.cursor/`, `.gemini/`,
`.agents/`, `.opencode/`, `.vscode/` and their peers), and every `hooks/`
folder. The one exception: a regular JavaScript, TypeScript, Vue or Svelte file
in a `hooks/` folder below `src/` or `app/` (such as
`apps/web/src/hooks/use-auth.ts`; not `.mjs`, `.cjs`, `.mts` or `.cts`) without
the executable bit, unless its path has a git hook name, a hidden folder, a
`script`, `scripts`, `tool`, `tools`, `git`, `ci` or `bin` folder, or a folder
whose name contains `plugin`, `extension` or an agent's name (`claude`, `codex`,
`cursor`, `gemini`, `opencode`). Publishing also waits for any symbolic link or
submodule, wherever it lies. The dashboard reads file modes only for such source
files and for paths that an exclusion names, and exempts no renamed one. Neither
place sees what a hook, an agent setting or a package script calls, or a local
`core.hooksPath`: list such files, and scripts that branch-push workflows run,
in `pull_requests.publish.protected_paths` and
`pull_requests.merge.protected_paths`.

The publisher reads the committed regular file `.config/jig.yaml` on the base
branch directly (never from the user layer or environment overrides). When
`pull_requests.publish.protected_paths` is absent from a readable file, only
the fixed list asks for the host owner's approval; when `.config/jig.yaml` is
missing, a symlink, larger than 65,536 characters, or unreadable, or when
`pull_requests` / `pull_requests.publish` has an unknown key, a `null`, more
than 128 patterns, or a pattern that is empty, longer than 512 characters or
malformed, every changed file asks for approval.
`pull_requests.merge.protected_paths` guards merges only and does not affect
publishing. A Jig release without this field refuses the whole `pull_requests`
section when it finds it: add it to a branch only once every Jig that reads that
branch knows it.

| Field | Type | Default | Read by | What it is |
|-------|------|---------|---------|------------|
| `pull_requests.publish.protected_paths` | list of path globs | none (fixed list alone) | dispatch | Additional paths that ask for the host owner's approval before the hosted Hub's publisher pushes or opens a pull request |

In the hosted Hub's publisher and dashboard merge lists, a quoted glob
starting with `!` excludes matching regular files from configured protection.
Exclusions take precedence over other configured globs regardless of order.
For example, pair `"service/**"` with `"!service/**/*.md"` to exempt
ordinary Markdown files in that directory. Fixed paths such as
`.github/**`, `.config/**`, `CODEOWNERS` and checked-in hooks retain their
protection. Exclusions require plain repository-relative paths and evidence
of regular file modes. Dashboard merge keeps both rename paths under the
positive globs. The publisher checks the old and new paths as separate
changes, with the mode at each path. The delegated-merge
reader of release v0.442.6 does not apply these exclusions.

### Delegated merge

Delegated merge, where the dispatcher merges an eligible pull request through
a configured GitHub App at the certified head, is not built on the hosted Hub.
Release v0.442.6's dispatcher was the last to run it; its
[reference](https://github.com/jig-harness/jig/blob/v0.442.6/plugin/CONFIGURATION.md#delegated-merge)
has the policy's behaviour, its classes and the App's key.
[ADR-0030](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
records the decision.

On the hosted Hub, a person merges, from the dashboard or at GitHub. The Hub
reads `check`, `protected_paths` and `when_ready` from `.config/jig.yaml` on the
pull request's base branch, and its publisher reads `method` there at the exact
base commit it merges into. Nothing reads `mode`, `identity.*` or `classes`:
they are still accepted, and the audit warns when a repository sets them. A host
that still runs v0.442.6 reads those keys and `protected_paths` from the default
branch, and refuses the policy when `check`, `method` or `when_ready` stands
beside them. Every `pull_requests.merge` field is repository-only: its readers
take it from the committed file, never from the user layer or environment
overrides.

A present but unusable value offers no merge rather than falling back to the
default: a `merge` section or a `protected_paths` that is `null`, more than 200
protected globs, or a malformed glob leaves the Hub without dashboard merges,
and a `null` `method` sends nothing. The audit reports each as an error.

| Field | Type | Default | Read by | What it is |
|-------|------|---------|---------|------------|
| `pull_requests.merge.mode` | `merge`, `shadow` | `merge` | none (last read by release v0.442.6's dispatcher) | Whether the delegated-merge policy merges, or only records what it would do. Has no effect now; the audit warns when it is set |
| `pull_requests.merge.check` | `none`, `always` | `always` | hub (base branch) | Whether the Hub requires a separate Jig check before it will send a dashboard merge |
| `pull_requests.merge.method` | `merge`, `squash` | none: `merge` if the repository and its branch rules allow it, else `squash` if they allow that; if they allow neither, nothing is sent | dispatch (publisher, target base commit) | Method the publisher sends for a dashboard merge, read from `.config/jig.yaml` on the target base commit; an explicit choice that the repository or a branch rule disallows sends nothing, with no fallback (upgrade dispatchers before setting `squash` on dual-method repositories) |
| `pull_requests.merge.identity.app_id` | positive integer | none | none (last read by release v0.442.6's dispatcher) | The dedicated GitHub App that makes the delegated merge. Has no effect now; the audit warns when it is set |
| `pull_requests.merge.identity.installation_id` | positive integer | none | none (last read by release v0.442.6's dispatcher) | The App installation, which must select exactly the target repository. Has no effect now; the audit warns when it is set |
| `pull_requests.merge.protected_paths` | list of path globs, at most 200 | none (fixed protections still apply) | hub (base branch) | Additional paths whose change needs a confirmation on a computer to merge from the dashboard and is never offered **Merge when ready**; does not affect publishing |
| `pull_requests.merge.when_ready` | boolean | `false` | hub (base branch) | Allows a person's **Merge when ready** switch in the dashboard; the switch is never offered when the pull request touches protected paths |
| `pull_requests.merge.classes` | ordered list | none | none (last read by release v0.442.6's dispatcher) | The classes of pull request the delegated-merge policy may merge, each with its selectors and checks. Has no effect now; the audit warns when it is set |

#### Shadow mode

In release v0.442.6, `pull_requests.merge.mode: shadow` ran the delegated-merge
policy against live pull requests and merged none. On the hosted Hub, where no
delegated-merge policy runs, the key has no effect.

### Trusted automation

A dependency bot's pull request (Renovate, Dependabot) is usually an
outside author's to the Ready predicate: its association is typically neither `OWNER`,
`MEMBER` nor `COLLABORATOR`. Without a qualifying approval or a trusted-automation
exception, an outside author adds an approval requirement, so a converged pull
request waits in **approve first** (when the rest of the predicate permits
it), even where the forge requires no approval. A repository can name
the bots it trusts, so that their converged pull requests can reach **merge
now** when the rest of the predicate permits it (the rules below say what
else it needs), where a person still merges:

```yaml
pull_requests:
  trusted_automation:
    - login: renovate[bot]
      update_types: [patch, minor, pin, lockfile]
    - dependabot[bot]
```

A listed bot's pull request meets condition 8 only when all of these hold.
Any fact that does not read withholds the exception, and the card's fact
names the rule. Where an own author association or a person's qualifying
approval already satisfies condition 8, the pull request is placed on that
evidence, and the other rows (a draft, a branch behind its base, branch
protection) still decide its lane:

1. Its head is in the repository, not a fork.
2. Every commit's author, as the forge links it, is the bot or one of
   `committers` (by default the people `dispatch.adopt.authors` names,
   whose sessions push a drive's repairs). Unless `signed: false`, each
   such commit must also carry a valid signature and name the same account
   as its committer, so a signature is bound to the account the commit is
   attributed to. The forge verifies the commits an app makes through its
   API only when the request is authenticated as that app and sets no
   custom author, committer or signature: confirm that your bot's commits
   show as verified before you list it, or set `signed: false` for a bot
   that commits unsigned, which trusts the author attribution alone.
3. Every changed file, and the original path of a file the forge reports as renamed or copied, matches one of
   `paths`. By default those are `package.json` and the JavaScript
   lockfiles (`bun.lock`, `bun.lockb`, `pnpm-lock.yaml`, `yarn.lock`,
   `package-lock.json`, `npm-shrinkwrap.json`) anywhere in the repository;
   a repository in another ecosystem lists its own. The default gives a bot
   authority over executable configuration and dependency resolution:
   `package.json` can declare lifecycle scripts that run on install, and a
   lockfile decides which packages resolve. Without `update_types`, a bare
   login is not restricted to the dependency fields of those files, so set
   `update_types` to bind the manifest document comparison to dependency
   updates. Listing
   CI definitions (`.github/workflows/**`) lets a merged change run with the
   repository's secrets: do it only on purpose.
4. Where `update_types` is set, the forge's base and head `package.json`
   documents are read in full at the verified base and head commits and
   compared as JSON, and every dependency change is one of them, so a pull
   request grouping a minor and a patch update needs both listed: `major`,
   `minor` or `patch` by the version numbers before and after (with the
   same range operator), `pin` for a range made exact with a full version
   (a bare partial version such as `1.3` is a range of its own and never
   equals an exact one), `lockfile` when only lockfiles changed. Both
   documents must be strict JSON objects, so a document that is not JSON or
   repeats a key does not read. Numbers compare by their exact value. Any
   added, removed or modified top-level field outside the four root dependency sections (`dependencies`,
   `devDependencies`, `peerDependencies`, `optionalDependencies`) does not
   read, whatever its formatting or indentation: `scripts`, `overrides`,
   `exports` or a nested object named like a dependency section withholds
   the exception. Inside those sections, every changed entry must be an
   update of an existing string version range: a dependency added or
   removed, a changed non-string value, a decrease, a prerelease version,
   or a range change that moves the operator with the numbers does not
   read. Formatting-only changes outside or inside the dependency sections
   neither hide a semantic edit nor count as one. A file the forge reports
   as moved or copied to a lockfile name from a name that is not a
   recognized lockfile does not read (a copy the forge lists as a plain
   addition is judged on its destination alone). The branch, title and
   description are not read: they are text the bot or the upstream wrote.
   A changed file other than a lockfile that is not named `package.json`
   does not read.

   Without `update_types` no manifest document is read. The manifest reads
   are cold-path forge calls through the same transport and shared deadline
   as the pull request's reads, at most 20 changed
   manifests' base and head pairs and 1 MiB per document. A failed read, an
   oversized answer or a document that does not parse withholds the
   exception, and a completed read is reused while the head and base commit
   are unchanged.

   A lockfile may accompany an allowed manifest update without `lockfile`
   being listed; `lockfile` is needed only when lockfiles alone change. The
   Ready predicate never validates a lockfile's contents, whether it
   accompanies a manifest update or is the only change, and never checks it
   against the manifest. Every changed `package.json`, a renamed or copied
   one included, must show at least one classifiable change to an existing
   dependency's version or range; a manifest with no dependency version
   change withholds the exception for the whole pull request even when
   another manifest holds an allowed bump. The document comparison does not
   see file modes, so review a file-mode change separately, and it judges a
   moved or copied manifest at its old and new paths, so review the
   effective install configuration at both locations: unchanged fields such
   as `packageManager` can change their effect at the new location (a
   manifest moved to the repository root can start to govern root lockfile
   selection) and moving a manifest away can remove the preference from its
   former directory. A lockfile-only change can qualify when `update_types`
   is unset or includes `lockfile`, subject to the other trust rules. A
   withheld exception changes only the exception; a qualifying approval can
   still allow merge now, and the ordinary placement rules still apply to a
   behind branch or another blocker, and to forge facts that are incomplete
   or a mergeability not yet known.

**The drive can install dependencies before the Ready decision.** To review
install inputs before a listed bot's drive starts, set
`dispatch.adopt.trusted_automation: false` and start each drive after review.
Pause dispatch on every host that dispatches this repository, including
ticks the change probe starts, and let each host's active ticks finish first
(a tick that already passed its fresh read can still launch a first drive
under a label removed afterwards, and a tick on a host left running keeps its
old policy), then stop any running drives, retire every outstanding `drive`
and `rearm` request (remove the labels) and resume dispatch once the policy is
in effect: a request made before the switch can still start a drive without a
new review. Start from a trusted baseline: the base branch's installer configuration,
manifests and lockfiles, not the bot's branch. Compare every effective install
input of the merged tree (or resolved index) against that baseline, since an
edit already on the bot's branch is identical in the merge and its first
parent. Then, for a clean base merge, compare the merged tree with its first
parent (the pre-merge branch), or for a conflict resolution the resolved index
with that branch, to isolate what the merge or resolution adds. Before preparing
any checkout or merge, review the Git hooks they run, the merge drivers and
the checkout and clean filters (smudge, process and clean) the host configures and the
branch's path attributes can select; or use an isolated checkout that carries
no unreviewed executable Git configuration. Then prepare and review the actual
merge before the drive starts, in the drive's own worktree: the drive merges
there and installs right after, so a filter that depends on local state can
produce different bytes under identical commits and configuration. Use a
scratch checkout instead only when you can establish that it resolves the same
effective merge drivers, filters and hooks as the drive's worktree and
produces the same effective install inputs; otherwise prepare the worktree
first and start the drive in it. The drive installs right after its own clean
merge and cannot wait for a recheck, so keep the base branch from moving
between that review and the install, and when the head or base has moved since
the review, repeat it before starting the drive. Keep the pull request's head
fixed from the review through the drive's attachment and installation: the
attach advances a checkout to a newer head of the same branch, so start the
drive in the reviewed worktree with the head you reviewed, and review again if
the head differs when the drive attaches. Recheck when the head, base or resolution changes the
inputs. Review the
contents of any newly selected lockfile, including an unchanged lockfile
selected after a manifest edit or after a lockfile is added, removed, moved
or copied. Verify the executable, version and source the host resolves for
the install command, including any shim or override. For the built-in Yarn
command, the presence of `.yarnrc.yml` selects `--immutable`, with
`--frozen-lockfile` used otherwise. Verify that the resolved Yarn supports
the selected flag.

**Review the commands, not only the inputs.** The opt-out controls automatic
starts only. A drive the operator starts resolves its policy from its bound or
base configuration when present, otherwise from layered configuration in the
checkout and environment it runs in, so verify the actual checkout,
environment and effective policy the drive will use, and repeat the review if
they differ from the ones reviewed. The environment, an overlay and catalogs
read from disk can select a command neither repository snapshot holds. Before
any drive that can install, review each selected install job's full command,
working directory, executable and effective environment, whether it comes from
a `drive.dependency_install` override or from the built-in command for the
lockfile's own directory. Before any start or restart that can enter conflict
repair (a first drive included, whatever a restarted drive stopped on, a
parked drive whose pull request conflicts included), review the effective
inputs of every command the resolution would run, before that command runs
(a regeneration can run before its result is staged, and a conflicted
lockfile is an input): a migration sequence's command, a
`resolve_conflicts.generated` entry, the change-area catalog's generator, the
built-in lockfile table, or a generator the operator finds and records for a
derived path, with its working directory, against the base's configuration and
the staged configuration both. Also review the Git hooks a merge or commit
runs, and the obligation commands and the validation plan or gate that
validation runs. A drive does not pause between a regeneration and the install that follows
it during validation. To review a regenerated lockfile and the effective tree
before anything installs, resolve the conflict and regenerate yourself, push,
and only then start the drive.

Restart a stopped drive by the procedure for its stop (answer every parked
decision; for a usage-limit stop, follow "Picking up a stopped drive" in the drive-pr skill: a pass that
bills a known account different from the account recorded on the stop may pick
the drive up now, while the same account, or one that either side cannot
identify, is admitted once the recorded reset has passed. When no reset was
recorded, or earlier than the reset, a person who knows the window reopened
passes `--window-reopened`; grant a spent
round budget). What needs a restart depends on how the drive ended:

- A drive a person stopped stays stopped.
- A drive that stopped `TAKEN_OVER` stays stopped: its successor's ledger says
  whether it can restart.
- A drive converged on a head that is still its verified head and mergeable
  needs no restart. A base that merely advanced does not stale it.
- A head the dispatcher proves moved only by a clean base merge is refreshed,
  not restarted, once the refresh records the convergence: it needs the merge
  proof, an applicable review witness, passing checks on the new head and a
  standing announcement on the previously verified head. The refresh runs only
  while the pull request is open, not a draft, mergeable, and neither held nor
  busy, in a repository listed on the owning host with the `rearm` stage
  enabled, from an apply tick of that host's dispatcher that reads the forge
  successfully; it skips disputed and out-of-scope pull requests. Check that
  scope before waiting for a refresh. The refresh also needs the stopped
  ledger's generation to be above every takeover claim in the ledger snapshot
  (launch records and merge-ready announcements are not generation blockers), and the
  merge-ready announcement to succeed, so a pull request with another Ready
  blocker (one outside the merge-now and approve-first lanes) falls back. When
  the pull request is held or busy, release the hold or wait for the busy
  drive; when mergeability reads `UNKNOWN` or cannot be read, recheck it. A
  `CONFLICTING` result is not a wait, and not a new stop either: once the
  ledger reading identifies the head and base, a previously converged drive
  reads `stale` while its ledger still records `CONVERGED`. Review the
  effective conflict-resolution inputs, then re-drive that stale convergence by
  hand. A drive whose head or base cannot be identified stays `unplaced`
  (recheck it). A
  `MERGEABLE` head that differs from the verified head reads `stale`: when the
  refresh has fallen back, restart it by hand as the next bullet says.
  Until the refresh records the convergence the head is stale, and
  dispatch can withhold a re-drive while verification of the new head is
  pending. A refresh that is still unresolved (verification pending, a held
  drive slot, an unconfirmed ledger write) can show as `unplaced`, but so can a
  fallback that leaves the drive `stale`: read the row's reason and check the
  canonical ledger before choosing between waiting and a manual restart.
- When a refresh falls back, check the canonical ledger before restarting: a
  fallback can follow a ledger that already carries the new verified head, in
  which case the convergence holds. When the ledger still shows the old head,
  the pull request stays `stale`, which under the opt-out waits for a manual
  restart.
- Any other moved head is a new stop to restart, or a ledger recovery when
  the ledger reading shows the prior convergence no longer settles the pull
  request. A new conflict on a converged drive is not a stop the ledger
  records: the ledger still says `CONVERGED` and the drive reads `stale`, so
  re-drive it by hand as above; only a drive that actually stopped with
  `PR_CONFLICTING` is a stop to restart.

An entry
without `update_types` skips manifest classification, so such an edit can
still qualify for the exception and approval is not owed on that ground; an
entry with `update_types` set withholds the exception for a direct edit to the
top-level `packageManager` field, which fails classification.

For trusted automation the review of the head must
still be witnessed by the reviewer app's check run, so where
`review.reviewer_app` names none, a person's approval is still the witness
and the setting changes nothing for the approval requirement. The list is read from the default branch
by the board and the drive's merge-ready announcement alike,
never from the pull request's own configuration; for a listed bot the
announcement takes the reviewer app, its check pattern and both hold
labels from the default branch too. The
commits and files are read from the pull request's own commit and file
listings, with the pull request read before and after: the read counts only
when its head and base are unchanged both times and its commit and file
counts equal what the listings hold. Each page is checked as it arrives for
its shape, its count, duplicates and the final commit's head; the records
themselves are parsed once the closing read is confirmed, so a malformed
record is refused after the listings are read. A count no single listing page
can hold is refused before any listing is requested. The requests share one
deadline, and none starts once the enclosing bound has ended.
They are made only for a pull request by a listed bot whose condition 8
nothing else satisfies and where a reviewer app is named; a pull request with
a full page of either does not read whole.
The dispatcher keeps the read between ticks, keyed by the head and the base
commit, and the drive's announcement keeps it for the run.

With `dispatch.adopt` on and its trusted automation option enabled, a listed
bot's pull request is adopted even if `adopt.authors` omits the bot. It is
driven to convergence while healthy and again when its head moves, so the
board can place it. Adoption
needs a head known to be in the repository, a recent update and no hold; the
commit, path and update-type rules apply only afterwards, when the board
places it, so a listed pull request can be driven and still not reach merge
now. The
review prompt still reads its description as data.

### Reviewers on a draft

GitHub notifies the reviewers requested on a draft pull request only when
it is marked Ready. Under the default policy a pull request opens as a draft
and `drive-pr` marks it Ready after the round `pull_requests.mark_ready`
names, so the reviewers that `reviewers_from_issue` or an area's
`pr.reviewers` request are notified then; with `mark_ready: never` they are
notified when a person marks it Ready, and with `open_as: ready` at once.
`do-item pr-plan` says so in its warnings when it plans reviewers for a draft. A
label is on the pull request from the start, so a merge rule that reads it
holds while the pull request is still a draft.

### Stacking

A *[stacked pull request](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)* is based on another open pull
request's branch rather than the integration branch, so dependent work can be
reviewed before what it builds on merges. Stacks have a cost: any tool that
reads its settings from a pull request's base (an AI reviewer that loads its
policy from the integration branch, branch-protection rules, deploy previews)
has to work out where the stack finally lands, and a stack built by hand gives
it nothing to work from but the chain of branches.

- **`none`**: every pull request targets the integration branch.
  `do-item pr-plan open --stack-on <branch>` refuses. Dependent work waits for its
  predecessor to merge, or goes into the same pull request.
- **`native`**: dependent pull requests form a GitHub stack, which records
  each pull request's final target in GitHub's own stack metadata. The agent
  opens the pull request against its predecessor's branch, then links it with
  the [gh-stack](https://github.com/github/gh-stack) extension.
  `do-item pr-plan` reads the stacks GitHub already records (its Stacks API) and
  prints the link command: when the predecessor is the top of an existing
  stack, `gh stack link <stack number> <new>`, which appends and lets the
  extension carry every existing member forward, merged ones included;
  when no layer is in a stack yet,
  `gh stack link --base <integration branch> <bottom> … <predecessor> <new>`.
  Every pull request is given by its URL, never its number: the extension
  reads a number that is also a local branch's name as that branch, and
  pushes it.
  It refuses a predecessor below a stack's top (the extension only appends),
  a stack that lands on another branch, a chain that disagrees with the
  stack (its open members, bottom to top, must be exactly the chain of
  bases), a layer the extension will not add to a new stack (auto-merge
  enabled, or queued for merge), an append when a local branch has the
  stack's number as its name (the extension would read the number as that
  branch), and a missing extension; it fails when the Stacks API, the
  layers' eligibility, or whether such a local branch exists cannot be read. These are the checks the extension
  makes only after the pull request exists, so a refusal here keeps it from
  being created outside the stack.
  `max_stack_depth` counts every member the stack keeps, merged ones
  included, because the extension carries them all forward.
- **`branch`**: plain base-branch chaining, with no stack metadata. Tools
  must walk the chain themselves. `do-item pr-plan` warns when the repository
  does not delete head branches on merge, because then GitHub does not
  retarget the layer above a merged one, and the walk breaks at the merged
  layer until someone retargets it by hand.

For `native` and `branch`, `--stack-on` must name the head branch of exactly
one open pull request from this repository, whose chain of bases reaches the
integration branch; anything else is refused, because base-scoped tools could
not resolve it either.

## `drive`

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `drive.validation_plan_command` | shell command | The plan is `gates.command` alone | drive-pr, fix-ci, resolve-conflicts, review, descar | Says which checks and reviews a change needs. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. The [change-areas resolver](skills/change-areas/README.md) supplies one implementation; a repository may compose its own plan around it. |
| `drive.load_guard_command` | shell command | No load guard | drive-pr | Waits until the machine can take a round's heavy checks. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. |
| `drive.dependency_install` | map of recognized lockfile names to shell commands | Use the built-in frozen install for each recognized lockfile | drive-pr, resolve-conflicts | Replaces the command run from the lockfile's directory before validating a base merge that changed dependency inputs. Use a command that fails if the lockfile would need rewriting. A driver pass reads this setting from its trusted policy. The [repository commands chapter](protocol/repo-commands.md) gives the invocation and deadline. |
| `drive.change_areas_catalog` | path, relative to the root or absolute | No catalog: `--area` unchecked, no area-based agent routing, no serialized areas | drive-pr, do-item, review, decide, work-batch, change-areas, resolve-conflicts, resolve-review-comments, dispatch | The repository's [change-area catalog](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (YAML with an `areas:` map). The [change-areas](skills/change-areas/README.md) skill validates the whole catalog against [its schema](skills/change-areas/README.md#the-catalog) and resolves a change against it. The plugin reads each area's `paths` and `generated[].source` globs, `labels`, `tracker.labels` and `tracker.flags` (`linear:` is the older spelling of the `tracker:` block), `serialize` and `agent`, through one reader that refuses an area whose globs, labels, `tracker` block or `serialize` are malformed, with the field at fault; `agent` and the rest of the area are passed through unchecked. `resolve-conflicts` also reads each area's `generated[].outputs` and `command` (see `resolve_conflicts.generated`), and its history report proposes `serialize` for the areas its conflict hotspots lie in (`history.ts --propose-serialize`). The dispatcher reads the catalog from the default branch as the forge holds it, as it reads its `dispatch` section, so it must be a repository-relative path there; an area marked `serialize: true` has its pull requests driven one at a time, and no pickup whose footprint reaches it starts while other work in flight touches it, except that an [expedited pickup](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#expedited-pickup) (`dispatch.overlap.expedite`) is not held behind an open pull request ([`dispatch`](#dispatch)). `file-deferred.ts` (resolve-review-comments) reads each area's `tracker.labels` for the label of each group the label taxonomy requires beyond the size, from the areas covering the file a deferred finding's review thread is on. `do-item determine_agent --catalog` overrides it for one run |
| `drive.change_areas_fields` | map with optional `area` and `validation` maps, each from a field name (non-empty, without whitespace or dots, not a built-in field, `__proto__`, `prototype` or `constructor`) to its type: `boolean`, `string`, `string[]`, or a nonempty list of distinct non-empty, non-whitespace strings | Only built-in catalog fields are accepted; unknown fields fail closed | change-areas, review, followup, file-issue | Extra fields the repository adds to its change-area catalog (`drive.change_areas_catalog`) on each area or its `validation` block, using the same `FieldExtensions` types a composer passes in code. Explicit composer `options.fields` win wholesale, and an explicit `--catalog` flag or composer `options.catalogPath` is standalone and does not read Jig configuration; otherwise `change-areas resolve`, `change-areas check`, `file-issue` (via `change-areas resolve`), and `followup` (when `drive.validation_plan_command` is unset) read this declaration from the merged configuration layers (user, repository `.config/jig.yaml`, environment). Where `change-areas resolve` is given a base (`--worktree --base`, a pull request's base branch, `--files` with `--base`; `followup` gives the commit of its policy branch), the repository file and the catalog are read from that base, never from the change: a branch cannot declare a field for itself, and a base without the catalog, or one this clone does not hold, is refused. `change-areas check` reads the checkout. `review` (when `drive.validation_plan_command` is unset) reads it from the trusted base snapshot with `JIG_USER_LAYER=off`. Undeclared catalog fields fail closed with their area and field name; built-in field redeclarations are rejected at their configuration path (`drive.change_areas_fields.<scope>.<field>`) |
| `drive.status_poll.waiting_share` | number from 0 to 1 | `0.25` | drive-pr | Fraction of each GitHub quota below which waiting reads slow down. The status probe and the driver's optional final-CI and takeover polls use the more restrictive of REST core and GraphQL in the quota owner's local budget. Below the share, polling slows. At or below one fifth of the share (5% of either quota by default), optional polls wait for reset within their existing deadlines. Set the share to `0` to disable budget-based delays. The outbound cost ledger attributes the delay to the limiting window. Without a usable balance, unchanged evidence still backs off. |
| `drive.status_poll.max_interval_seconds` | whole number of seconds from 5 to 3600 | `300` | drive-pr | Maximum interval for an unchanged pull request or a low balance, subject to the base interval set by `--interval`. A change in the observed head, checks, review or threads restores the base cadence, subject to the budget. A pause for a nearly exhausted budget may last longer, within the probe's wall-clock timeout. |
| `drive.reviews_drafts` | `true`, `false` | Unknown | drive-pr, do-item | Whether the AI reviewer reviews draft pull requests. The drive uses it to explain a draft waiting for a review; `false` also makes new pull requests open Ready unless `pull_requests.open_as` says otherwise |
| `drive.max_rounds` | whole number ≥ 1 | `10` | drive-pr | The default round budget of a drive: how many review rounds it runs before it stops with [`MAX_ROUNDS`](protocol/drive-exits.md). The `--max-rounds` flag overrides it for one run. A re-arm a person asks for after a `MAX_ROUNDS` stop (`--rearm-budget`) grants one more budget of this size, never past the pull request's round ceiling (`drive.max_total_rounds`); the steward's and the tick's re-drives never do. A value that is not a whole number of at least 1 stops the drive, unless the flag names the budget |
| `drive.max_total_rounds` | whole number from 1 to 50 | `8` | drive-pr | The pull request's [round ceiling](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md): the most distinct reviewed heads it may spend across every launch, re-arm and takeover. A drive enforces the smaller of its round budget and this ceiling, and a re-arm's grant never reaches past it. Reaching it stops the drive with [`HITL_PARKED`](protocol/drive-exits.md) on a `round-ceiling` decision that states the rounds spent, the hours since the first launch and the ceiling, and refuses automatic re-arming. Only a person raises it, by one `--max-rounds` block, recorded in the drive state and its ledger: by answering the decision with its override option and re-arming, or by arming with `--past-ceiling`. The dispatcher's re-drives never pass that flag. A value that is not a whole number from 1 to 50 stops the drive with a message naming the field |
| `drive.max_wall_clock_hours` | number of hours, at least `0.1` | No cap | drive-pr | A cap on how long a pull request is driven, measured from its first launch, which the drive state records once and never resets on a re-arm or takeover. Reaching it stops the drive with the same `round-ceiling` decision, naming the cap; a person's override moves it on by one more cap from then. A cap on reviewer cost is not supported: the drive state records no reviewer cost. A value below `0.1` or that is not a number stops the drive with a message naming the field |
| `drive.growth_rounds` | whole number from 1 to 12 | `2` | drive-pr | The number of counting rounds since the pull request became ready for review before the change-growth advisory may raise. The signal is advisory: it changes no state and no exit code. Together with `drive.growth_ratio` and `drive.growth_floor_lines` it reports `growthEscalationDue` in the gate report, and the pass steps back before patching as [the growth advisory](skills/drive-pr/references/round-triage.md#the-growth-advisory) describes |
| `drive.growth_ratio` | number from 0 to 1 | `0.5` | drive-pr | The share of the change's current non-test changed lines that must be growth since the pull request became ready for review before the change-growth advisory may raise (`grown non-test lines / current non-test lines`) |
| `drive.growth_floor_lines` | whole number ≥ 0 | `100` | drive-pr | The least number of grown non-test lines since the pull request became ready for review before the change-growth advisory may raise; test lines are reported apart and never count toward it |
| `drive.churn_rounds` | `0`, or a whole number from 2 to 12 | `4` | drive-pr | The structural-churn brake: how many consecutive rounds one file may draw findings, none of them `high` or `blocker`, and change between each pair of consecutive reviewed heads, before the drive parks itself under the `structural-churn` class with [`HITL_PARKED`](protocol/drive-exits.md#when-the-drive-parks-itself-on-structural-churn). The same brake parks a file that returns to an earlier content. `0` turns the brake off, both kinds. At most 12, the longest streak the drive's state can hold. `DRIVE_PR_CHURN_ROUNDS` sets it for one run and wins over the file. Any other value stops the round as `INDETERMINATE` ([the structural-churn park](skills/drive-pr/README.md#the-structural-churn-park)) |
| `drive.pass_deadline_retries` | whole number ≥ 0 | `2` | drive-pr | How many passes one drive restarts, whether a pass was killed at its deadline or exited with a process it started still running in the background, whether or not it left work in the tree (the driver stops the process first). The count is kept in the drive state across re-arms and takeovers until the drive converges or the pull request closes: the driver reports what the pass left in the tree, leaves it there and starts the next round. Past this many a pass killed at its deadline stops the drive with [`PASS_DEADLINE`](protocol/drive-exits.md), saying the budget is spent, and a pass that left a background process is taken as finished once the process is stopped; `0` stops at the first. A value that is not a whole number of at least 0 stops the drive |
| `drive.pass_transport_retries` | whole number ≥ 0 | `2` | drive-pr | How many passes one drive restarts after a confirmed transient provider transport reset (`ECONNRESET` from a harness's `Transport:` event or the provider forwarder's `502 jig_upstream_error` response carrying `transport: ECONNRESET`), whether a review pass or a CI-repair pass. The count is kept in the drive state across re-arms and takeovers until the drive converges or the pull request closes (`transportRetries`): the driver reports what the pass left in the tree, leaves it there and starts the next round without charging `drive.ci_repair_rounds` or parking the account. Past this many it stops with a diagnostic naming the budget; `0` stops at the first. A value that is not a whole number of at least 0 stops the drive |
| `drive.ci_repair_rounds` | whole number ≥ 0 | `2` | drive-pr | How many CI-repair passes a drive spends per head and failing check once the final CI on the converged head comes back red; `0` disables repair and diagnosis. Spending a positive budget starts one diagnosing session on the head. The repository's CI cost and flake posture, so every host that drives it spends the same. `DRIVE_PR_CI_REPAIR_ROUNDS` sets it for one run and wins over the file. A failed-job retry (`ci.rerun_failed_once`) and an infrastructure re-run spend none of it |
| `drive.pass_model` | one word: a model id, a Claude Code alias, or a complexity tier (`simple`, `standard`, `complex`; `execution` and `strategic` read as `standard` and `complex`) | `sonnet`, the Sonnet family alias | drive-pr, do-item | The model each pass of a drive runs on: the arm command both skills build carries it as `claude --model <model> -p …`, and `drive.ts` adds it after `claude` to a pass command that names no model of its own. A tier resolves through the same tier-to-model table as the implementer's route (`routing.models`, row `claude-code`). The pass command's own `--model` takes precedence over this setting and is kept as written. The explicit `--pass-model` flag overrides the command for one drive. A compatible subscription Claude Code client receives the catalog model ID for Jig's own defaults (`claude-sonnet-5-5` for `sonnet`): the `claude` executable the pass starts names a supported release in its path or its `--version`. An alias-only launcher keeps the alias, as does a client whose environment or account or checkout settings map a model (`ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_*_MODEL`), so the mapping still applies. A model ID pinned in the command passes as written, and a provider account's pin or custom endpoint keeps its spelling. Claude Code's Agent tool and subagent roles keep family aliases. In a drive the dispatcher starts, a tier resolves through the `rearm` row of `routing.stages` first, whose `claude-code.standard` cell is also the model when this field is not set. The driver log and the `drives.ts` listing name the model. A configured `ci_repair` role selects the model for automated CI repair passes unless the drive was started with `--pass-model` or its pass command already pins a model on a provider account whose harness cannot qualify models by provider (Claude Code, Codex). This also applies to a Claude Code command with a model whose custom endpoint or provider switch (`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_*`) is set in the environment or in the `env` of the account's or the checkout's Claude Code settings. A pass with a declared context window keeps its original model argument when the role matches, and refuses a different CI-repair model. The setting is Claude Code's; `--pass-model` also overrides a Codex pass and resolves tiers through `routing.models.codex`. Without that flag, a Codex pass runs on its own `-m`, else the standard tier of `routing.models.codex` (by default `terra`, given as `gpt-6.1-terra`), and any other pass command chooses its own model. A value must not start with a dash or contain whitespace, commas, semicolons, equals signs or NUL; otherwise the drive stops |
| `drive.pass_args` | list of words, each a string without spaces, such as `[--permission-mode, bypassPermissions]`. Only the host's user file or one run's environment sets it | `[]`: the pass command carries no extra arguments | drive-pr, do-item, dispatch | Extra arguments for a Claude Code pass command on this host: the arm command both skills build carries them before `-p` (`claude --model <model> <words> -p …`), and `drive.ts` adds them before `-p` to a pass command that carries no arguments of its own, as the dispatcher's wrapper does to a follow-up's headless pass. A command that carries its own (the arm command, or a re-arm or takeover command a stopped drive printed) is kept as written. The `--pass-args "<words>"` flag of `drive.ts` and of `arm-drive.ts` overrides it for one drive: one value, split on spaces, and empty for none. The driver log and the `drives.ts` listing name the [permission mode](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) each pass runs in (`inherited` when the command sets none: Claude Code's own settings decide). A headless Claude pass can commit only where its approval source allows it: a permission mode `drive.pass_args` names, or an allow rule of Claude Code's own settings (`--allowedTools`, `permissions.allow`). Where nothing allows the commit, a conflict re-drive stops with [`PR_CONFLICTING`](protocol/drive-exits.md) again at the same change and the dispatcher notifies a person. A repository's file that sets it, an empty list included, stops the drive with an error naming the field; [a host's opt-in](#a-hosts-opt-in-to-bypass) says why, and what the setting risks. It cannot hold `--model` (set `drive.pass_model`) or `-p`/`--print` (the drive writes the prompt), and it cannot end in an option that needs a value, such as `--permission-mode`, since the drive's `-p` would be read as that value; `--pass-args` follows the same rules. A Codex pass takes `drive.codex_pass_args` instead; a pass command of any other tool ignores both fields, and the driver log says so. A value that is not a list of words stops the drive with a message naming the field |
| `drive.codex_pass_args` | list of words, each a string without spaces, such as `[--dangerously-bypass-hook-trust]`. Only the host's user file or one run's environment sets it | `[]`: a Codex pass command carries no extra arguments | drive-pr, do-item, dispatch | Extra arguments for a Codex pass command on this host, after `codex exec` (after `--dangerously-bypass-approvals-and-sandbox` when `drive.codex_bypass` adds it) and before the prompt. An arm from a Codex session writes them into the pass command; `drive.ts` adds them to a Codex pass command that carries no arguments of its own (`codex exec`, its `-m`, the bypass and the prompt) and keeps one that carries its own as written, so a re-arm or takeover command a stopped drive printed runs the arguments it shows; words the command already carries are not added twice. The dispatcher reads it with `drive.codex_bypass`, and the launch record keeps what the run read, so the drive, follow-up, pickup or steward pass it launches on a Codex account carries those words. There is no flag for one drive: `--pass-args` is Claude Code's, and its empty value means no extra arguments for either. A repository's file that sets it, an empty list included, stops the drive with an error naming the field ([a host's opt-in](#a-hosts-opt-in-to-bypass)). It cannot hold `-m`/`--model` or `-c model=…` (`routing.models.codex` sets the model), `--dangerously-bypass-approvals-and-sandbox` (`drive.codex_bypass` adds it), `-i`/`--image` (it would read the prompt as an image), `-` or `--`, or a word that is neither an option nor an option's value, which Codex would read as the prompt or a subcommand such as `exec`; and it cannot end in an option that needs a value, such as `--sandbox` or `--service-tier`, since the prompt would be read as that value. The value-taking options are those Codex 0.180.0 lists on `codex exec`; the check reads a static list without a Codex version, so it accepts the options newer releases added rather than refusing them by version: `--effort` needs Codex 0.180.0 or later, since 0.159.0 to 0.179.0 refuse it. A value that is not such a list stops the drive, fails an arm from a Codex session and keeps the dispatcher from admitting a Codex account, naming the field |
| `drive.codex_bypass` | `true`, `false`. Only the host's user file or one run's environment sets it | `false`: a Codex pass carries no bypass, and Codex's own configuration decides | drive-pr, do-item, dispatch | Whether a Codex pass on this host runs with `--dangerously-bypass-approvals-and-sandbox`, which means no sandbox and no approvals. An arm from a Codex session writes it into the pass command. The dispatcher admits a Codex account only where it is `true`, for any launch, and says why on every run where it is not ([the machine's dispatch file](#the-machines-dispatch-file)); the launch record keeps what the run judged, so the launched pass does what was admitted. `drive.ts` adds no bypass to a Codex pass command, so one armed without the setting still starts and its driver log says `inherited`. A repository's file that sets it stops the drive with an error naming the field ([a host's opt-in](#a-hosts-opt-in-to-bypass)). A value that is neither `true` nor `false` fails an arm from a Codex session and keeps the dispatcher from admitting a Codex account, naming the field |
| `drive.escape_baseline_doc` | path, relative to the root | `docs/review-loop-baseline.md` | drive-pr | Document recording the human-judged defect-escape baseline that the loop-cost reports compare against |

### A host's opt-in to bypass

A drive's pass, and a follow-up's pass the dispatcher starts, runs with nobody at a terminal, so whatever would ask a person
is denied instead. Under Claude Code's prompting modes that includes every
write under a protected path such as `.claude/skills/**`; under Codex's
sandbox it includes a push and a write to the worktree's git directory. A host
lets its passes skip those checks in its own user file, and nowhere else:

```yaml
# ~/.jig/jig.yaml
drive:
  pass_args: [--permission-mode, bypassPermissions]   # a Claude Code pass
  codex_bypass: true                                  # a Codex pass
  codex_pass_args: [--dangerously-bypass-hook-trust]  # a Codex pass's hooks
```

**What you accept.** With bypass on, a pass can do anything this host's
account can: use every credential it holds, push wherever those credentials
may push, change any other checkout on the machine, and call anything the
network lets it reach. So opt in after checking what that account reaches:
[`jig doctor` reports it](#what-a-pass-can-reach-from-this-host).
Claude Code's `bypassPermissions` still honours explicit ask rules, tools that
need a person and the checks before removing critical paths; Codex's flag runs
with no sandbox and no approvals at all. The drive's command hook refuses
direct pushes and merge commands when the harness runs it, and on POSIX
hosts a
[pass-guard shim directory](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#pass-guard-shim-directory)
on `PATH` enforces the same Git and forge rules for
OpenCode, custom pass commands, Codex passes without hook trust, and script
files run inside a pass. Guarded pushes
target the pull request's branch. The hook
covers command calls the harness sends to it, while same-user bypasses
outside `PATH` and native Windows passes outside the hook remain accepted
risks ([MECHANISMS.md](MECHANISMS.md#where-the-boundary-rests-on-instructions)). A host can further restrict
Claude Code with `permissions.deny` rules or hooks in the account's own
settings, since a pull request can edit the checkout's.

**Hook trust under Codex.** A pass's `codex exec` runs only the hooks Codex
has been told to trust, and it cannot ask. The turn-budget guard the standalone
harness's `jig install` and `jig upgrade` register needs one approval per Codex home (`/hooks`), after which it keeps it
across releases ([Codex notes](README.md#codex-notes)). A host that cannot
approve sets `codex_pass_args: [--dangerously-bypass-hook-trust]`, which every
Codex pass the host arms or the dispatcher launches then carries: Codex runs
the enabled hooks without persisted trust, skipping its review of every hook
source, the user's and a repository's among them. So the host first vets the
hooks its Codex home loads. It is separate from `drive.codex_bypass`, which
neither sets nor implies it.

**Why a repository's file cannot say.** It is shared by everyone who clones it,
so it cannot know what a host's account reaches, and a drive reads it from the
pull request's own checkout, so a pull request could give its own passes bypass
or cancel the host's choice. The whole field is refused, not only its
permission words, because other options widen a pass as well (Claude Code's
`--settings`, `--allowedTools`, `--mcp-config`, `--add-dir`, `--plugin-dir`;
Codex's `-c`, `--add-dir`, `--enable`).

**For one drive.** `--pass-args` on `arm-drive.ts` and `drive.ts` (Claude
Code's words, or none for either tool), and a pass command given after
`drive.ts`'s `--`, are a person or an agent on the host choosing for that
drive. A re-arm or takeover command a drive prints carries the
words the drive itself started with.

**What this does not cover.** A checkout's own `.claude/settings.json` is the
pull request's to edit too, and Claude Code reads it in a pass whatever the host
chose. As of Claude Code 2.1.311, in a directory it has not been told to trust,
hooks there run and a `permissions.defaultMode` of `acceptEdits` applies, while
`bypassPermissions` there and allow rules do not. Treat a drive of a pull request
you do not trust as running that pull request's code on this host.

### What a pass can reach from this host

`jig doctor` probes what the pass of a standalone drive could reach if the
drive were started from the same shell, for each recorded tool a drive has a
pass for. Three checks per tool, `pass:<tool>:places`, `:network` and
`:environment`, say what is:

- **reachable** (a warning): a private place in the home directory opens for
  reading (the tool's own folder, with its sign-in, among them), a connection to an address outside opens, or a variable named like
  a credential is set;
- **denied**: the probe itself was refused, or, on Linux, the pass has no
  network interface but loopback. For the network this speaks of a direct connection
  to that one address, not of others or of a relay inside the confinement;
- **could not be tested**: the probe had no answer, a folder cannot be listed
  but may still give a file by name, a place, or a folder a link to it leads through, is closed only by a mode that this
  account owns and can change, a variable names a proxy where no direct
  connection opens, or the tool's own configuration can put a
  sandbox around a pass's commands (Codex without `drive.codex_bypass`), which
  the doctor cannot look into.

For Codex, the places and network checks report an account-reachable target as
reachable by a pass only when `drive.codex_bypass: true` and
`drive.codex_pass_args` is empty. With any `drive.codex_pass_args`, these
targets are reported as "could not be tested" because the doctor has not tried
the arguments against Codex. The environment check warns when a variable named
like a credential is set, regardless of either setting.

To ask about the network, each run opens one connection to `1.1.1.1`, port 443,
sends nothing and closes it. With `jig doctor --offline`, Jig opens no
connection of its own and asks Claude Code not to; the network check
then says "could not be tested (switched off)", never "denied". Without it,
Claude Code can go online when the doctor has it list its plugins.

A place that does not exist is listed as not there. The list of places is
fixed: a tool's folder moved by a variable such as `CODEX_HOME` is not on it.
The doctor opens a place and closes it unread, and prints names, never a value. The report changes no exit code and
stops no drive. It is probed on Linux and macOS and skipped elsewhere.

It says what the operating system lets the pass do. Claude Code's permission
rules can still refuse a single call, but a command they allow runs with the
whole account's reach; a sandbox set in Claude Code's own settings is not
looked at. A drive the dispatcher's service starts has that service's
environment, not this shell's.

## `autonomy`

How far an agent may decide without asking a person. The level changes
nothing the repository's human-in-the-loop registry reserves: a park is
refused outside `park_classes` at every level, and every decision an agent
takes is recorded where a person can reverse it. The effective level is read
at each decision point, so a change applies to the next decision; the drive
prints it, with where it came from, at the start of every round
(`bun <plugin>/shared/autonomy.ts` prints the same line).

The repository sets `level` and the ceiling `max_level`. A person's user
file or the environment (`JIG__AUTONOMY__LEVEL`) may choose a level up to the
ceiling, never above it; a level above it is capped, and the printed line
says by what. A session with a person in it, rather than a drive's pass
(`$DRIVE_PR_TARGET` unset), reads `attended` unless that person set a level
in their own file or the environment.

**In a drive, the policy comes from the base branch.** `max_level` and
`park_classes` bound what every agent in the repository may decide, so a
drive's pass reads them from `.config/jig.yaml` on the branch the pull
request targets (its base branch), not from the pull request's own checkout.
An edit to either field therefore applies to a pull request's drive once the
edit is on that branch, never through the pull request that makes it. For a
stacked layer the branch it targets is the layer below, whose policy no one
has reviewed yet, so the integration branch's policy bounds it (the
branch the default branch's committed `repository.base_branch` names, else
the default branch; the pull request's own checkout never names it): the ceiling
is the lower of the two, and the park classes are the union of the two lists.
A layer below can narrow what the integration branch allows and never widen
it. The ceiling's fallback comes from the base too: the
base's `max_level`, else the base's own `level`, else `attended`; the pull
request's `level` is still the level chosen, capped by that ceiling.
`JIG_OVERLAY` does not redirect these fields in a drive. The driver resolves
the base branch's commit at its start and before every round, so a pull
request retargeted at another base is read from the new one at the next
round. When that commit or its file cannot be read (the base is not in the
clone, git fails, the file does not parse or names an invalid ceiling or
class list), the [driver stops with the reason](#configuration-a-drive-reads-from-the-base-branch).
A pass that meets such a policy fails closed: the ceiling is `attended`, the only
park classes are `escalated`, `human-decision` and `human-thread`, and the
printed line tells the pass to park every new decision under
`human-decision` until the policy reads; a deferral already decided is carried
out without confirmation. A default class list could be weaker than the
repository's own, so none stands in for it. A session with a person in it
reads both fields from the working tree.

`off_hours` widens the level during the hours nobody is there to ask: inside
one of its schedule's windows, a drive's pass runs at `off_hours.level`
instead, capped by `max_level` like any other choice, and the printed line
names the effective level and records the off-hours choice and the cap; outside every window the base level
stands. A person's session never runs at the off-hours level.

Environment settings take precedence over the user file, which takes precedence
over the repository file for both `off_hours.level` and `off_hours.schedule`.
A mapping can inherit either field from a lower layer. Setting `off_hours: null`
clears the whole section from lower layers. A higher layer can then supply its
own settings, with the default schedule if it supplies only a level.

```yaml
autonomy:
  level: unattended
  max_level: wide
  off_hours:
    level: wide
    schedule:              # the default once off_hours.level is set
      - "Mon-Fri 20:00-07:00"
      - "Sat-Sun"
      - "Mon 00:00-07:00"
```

What each level permits:

| Decision | `attended` | `unattended` | `wide` |
|---|---|---|---|
| File any other tracker issue a skill needs, such as a follow-up or reflection escalation | Confirm first | File it with the filed-by line | Same |
| Carry out a deferral ruled by the triage rubric or Review Arbiter | Follow the [deferral protocol](skills/resolve-review-comments/references/deferral-protocol.md#who-decides-a-deferral) without confirmation | Same | Same |
| A choice `decide` rules reversible inside one pull request | Decide and record | Same | Same |
| A choice `decide` would rule underdetermined | Rule it `underdetermined`, naming the missing evidence in a spike issue (or a comment on the existing issue) | Gather the missing evidence, then apply the ladder, escalating a call it still cannot settle | Same |
| A choice `decide`'s last row would escalate, with no sensitivity flag, no stakeholder category and no persisted-data or published-contract consequence | Escalate | Escalate | Decide it, marked provisional |
| A review thread the arbiter rules `escalate` with the class `escalated` and no recorded human decision behind it | Park it | Same | Reply with a provisional `rejected`, `wont-fix` or `deferred`, never a fix; resolve it. A `high` or `blocker` finding gets no provisional `rejected` or `wont-fix`; it is parked under `human-decision` |
| Re-arm after `HITL_PARKED` with items unanswered | Never | Never | Once every unanswered item is of the class `escalated`, handed on to be decided provisionally |

No level decides a class the registry reserves. A person reverses a
provisional decision by commenting on its thread (or on the pull request
with a line `answer <key>: …`) as the signed-in user or an author with verified repository write access; the drive
then parks it under `human-thread`. An unresolve alone reverses nothing.

**`wide` and `off_hours` are not yet validated.** They ship opt-in as a
recorded exception to Jig's rule against shipping unvalidated dials, to be
revisited once a working repository has run them for a month with at least ten counted
provisional decisions and fewer than one in ten of them reversed before the merge (`loop-metrics.ts`
reports the share per pull request). A decision counts once its pull request
has merged or closed, since only then has a person had the chance to reverse
it. Until then, opt in only to take part in that measurement.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `autonomy.level` | `attended`, `unattended` or `wide` | `attended`, today's behaviour | drive-pr, resolve-review-comments, file-issue, decide, dispatch | The level a drive's pass decides at outside the off-hours windows, per the table above. `wide` is not yet validated (above) |
| `autonomy.max_level` | `attended`, `unattended` or `wide` | The repository's own `level`, else `attended` | drive-pr, resolve-review-comments, file-issue, decide, dispatch | The highest level any layer may choose. Only the repository's file sets it: the user file refuses it, and an environment variable for it is an error. A drive reads it from the pull request's base branch (above). The dispatcher reads it from the default branch when checking a widened steward record. Both fall back to the same branch's `level` |
| `autonomy.off_hours.level` | `attended`, `unattended` or `wide` | Off-hours is off | drive-pr, resolve-review-comments, file-issue, decide, dispatch | The level a drive's pass decides at inside a window of `off_hours.schedule`, capped by `max_level`. Any layer may set it; the repository's ceiling still bounds it. Not yet validated (above) |
| `autonomy.off_hours.schedule` | nonempty list of windows | `Mon-Fri 20:00-07:00`, `Sat-Sun` and `Mon 00:00-07:00`, once `off_hours.level` is set | drive-pr, resolve-review-comments, file-issue, decide | When off-hours applies, in the machine's local time zone. A window is `<days> [HH:MM-HH:MM]`: a day (`Mon`), a range (`Mon-Fri`; `Fri-Mon` wraps across the end of the week) or a comma list of those, then optionally times; without times it is those days whole; times alone (`22:00-06:00`) mean every day. An end at or before the start closes the next day, so a window crosses midnight; the days name the day it opens, which is why the default names Sunday night's end, `Mon 00:00-07:00`, on its own. A schedule without a level is an error |
| `autonomy.park_classes` | list of distinct class names (lower-case words joined by hyphens) | `ready`, `merge`, `release`, `scope`, `human-thread`, `reviewer-posture`, `next-item`, `reopen-or-waive`, `dark-dial`, `rules`, `destructive`, `legal`, `copy`, `escalated`, `human-decision`, `structural-churn` | drive-pr | The decision classes a drive may park on: the rows of the repository's [human-in-the-loop registry](https://github.com/jig-harness/jig/blob/main/modules/M7-pr-lifecycle-review/templates/HITL-REGISTRY.md), by default the template's. Set, it replaces the default list; `escalated` and `human-decision`, which the review arbiter emits, `human-thread`, which a reversed provisional decision is parked under, and `structural-churn`, the drive's own brake (`drive.churn_rounds`), are kept whatever it lists. Only the repository's file sets it: the user file refuses it, and an environment variable for it is an error. A drive reads it from the pull request's base branch (above) |

## `ci`

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `ci.rerun_failed_once` | boolean | `true` | drive-pr | Before charging a CI-repair pass, retry a failing code check's failed workflow jobs once per head and check name. A second failure on that head uses the repair budget, which also belongs to each head and check. `false` disables this retry independently of `drive.ci_repair_rounds: 0` (or `DRIVE_PR_CI_REPAIR_ROUNDS=0` for one run), which disables repairs. The forge must confirm an open, unheld pull request and a completed run on the same head. Held events, unreadable provenance and commit statuses are not retried. Infrastructure failures retain their separate recovery bounds and [`CI_INFRA_PERSISTED`](protocol/drive-exits.md). Counts live in the driver process; a new drive receives fresh allowances. The user file cannot set it |
| `ci.required_checks` | list of distinct check names; `[]` means none | Derived from the protection and rulesets of the pull request's base, and of the branch its stack lands on; for changelog, of the integration branch | drive-pr, changelog | drive-pr: checks that must complete on the converged head before the drive certifies it. Required, and not empty, when `ci.hold_label` is set. changelog (`tag.ts`, `status.ts`): checks that must pass on a releasing commit before its version is tagged, `[]` tagging without any, read from the integration branch's `.config/jig.yaml` only, never from a person's file or the environment. Set, it wins over the branch's rules for both. Unset, and with no check the integration branch's rules require, tagging fails closed: no required checks known. Name only checks that run on the integration branch: one that runs only on pull requests never reports there, and its versions would wait for their tag forever |
| `ci.hold_label` | label | No hold: every push runs full CI | drive-pr | A label the repository's workflows honour by skipping expensive jobs on intermediate pushes; the drive removes it once review converges. See the [drive-pr README](skills/drive-pr/README.md); the workflow side is [M13's CI hold](https://github.com/jig-harness/jig/blob/main/modules/M13-pipeline-economy/README.md#7-hold) |
| `ci.hold_sentinels` | list of distinct check names | `[]` | drive-pr | Additional held-head checks whose failure means CI is held while `ci.hold_label` is present. The drive also recognises M13's held-head check shape. Held failures spend no repair pass; after the label is removed, the checks are judged normally. Read from the pull request's base branch; only the repository's file sets it |
| `ci.advisory_checks` | list of distinct check names | `[]` | drive-pr | When every failing check on the converged head is listed, the drive spends no repair pass and parks once under `reviewer-posture`, offering **Fix the finding**, **Waive it**, or **Leave it to me**. A mixed failure still repairs the non-advisory checks. The key has no effect when `autonomy.park_classes` omits `reviewer-posture`; the configuration check warns. Read from the pull request's base branch; only the repository's file sets it |
| `ci.log_command` | shell command | none: a failing commit status's log is read by hand from the page it links to | fix-ci | Reads the failed log of a commit status, for a CI service that reports as commit statuses and keeps its logs where only the repository knows how to reach them. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. Its temporary copy of the branch the work merges into holds tracked files only, so a command needing dependencies must install them or be self-contained; give `gh` an explicit repository because the copy has no Git directory. Repository file only. |
| `ci.repair_skill` | skill name, bare or with its plugin (`ci-support`, `plugin:skill`) | none: the pass repairs with `fix-ci`'s procedure | drive-pr | The skill a drive's CI-repair pass loads before it repairs, such as the repository's own skill for its CI service; the pass receives it in `DRIVE_PR_ROUND_REPAIR_SKILL`. The audit reports a name that resolves to no skill installed for the repository or on the machine |

## `issue_tracker`

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `issue_tracker.adapter` | adapter name | `github` | do-item, drive-pr, decide, work-batch, dispatch | Which [tracker adapter](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) answers: `github`, `linear` or `jira`. `github` (GitHub Issues) uses the signed-in `gh` command-line client, which also reads `GH_TOKEN` or `GITHUB_TOKEN`; with `JIG_GITHUB_GRAPHQL_URL` set it sends requests to that GraphQL endpoint (a GitHub Enterprise Server) with the token from `GH_TOKEN` or `GITHUB_TOKEN`. `linear` reads `LINEAR_API_KEY` or `LINEAR_API_TOKEN`, or uses a signed-in `linear` command-line client; with neither, the first call fails as `unauthorized` with "no Linear key configured" and the process sends Linear nothing more, and a dispatcher tick then says so once on its receipt and, when nothing else failed, exits 9. The process asks the client again after five minutes, so a login made meanwhile is found. With `issue_tracker.linear.app` set in the host's user file, the reads the adapter makes for its own bookkeeping go on a Linear application's token beside that key, and everything that acts for a person stays on the key ([a Linear application beside the personal key](#a-linear-application-beside-the-personal-key)). `jira` (Jira Cloud, through its REST API version 3) signs every request with the first credential the environment holds: `JIRA_BEARER_TOKEN`, then `JIRA_TOKEN_COMMAND`, then `JIRA_EMAIL` and `JIRA_API_TOKEN` ([environment variables](#environment-variables)); its settings are under `issue_tracker.jira`. A file that sets `issue_tracker.team` without `issue_tracker.adapter` (or with it empty) is refused, since the default adapter has no team: add `adapter: linear` or `adapter: jira` |
| `issue_tracker.team` | team key such as `ENG` | **Required by the Linear and Jira adapters**; refused unless `issue_tracker.adapter` is set too | do-item, drive-pr, review, work-batch, dispatch, jig | The key issue identifiers carry (`ENG` for `ENG-123`): the Linear team's key, or the Jira project's key. A Jira project key with `_` in it cannot be used, since a key is a capital letter followed by capital letters and digits. GitHub Issues keys are `#123`, of the repository `issue_tracker.github.repository` names |
| `issue_tracker.states` | map from state key to the tracker's name | Each key title-cased (`in_progress` → `In Progress`), except `pr_open` and `blocked`, which stay unset | do-item (status moves, which sub-issue states count as parked, and how a sub-issue state with no category is read), drive-pr, work-batch, dispatch | The tracker's own names for the workflow states. Keys: `triage`, `backlog`, `todo`, `in_progress`, `pr_open`, `blocked`, `in_review`, `ops_pending`, `done`, `canceled`, `duplicate`; any other key is an error. `pr_open` is optional: an item whose pull request is open, waiting for review, is active work, unlike `in_review`, which is merged and parked. With it set, `do-item` and `work-batch` move an item there once its pull request opens, before the drive arms, and the dispatcher's tick, on the host that owns the repository, moves a claimed item with no running session there from `in_progress` when an open pull request whose head is the branch of that host's launch of the item links it (`Closes <KEY>` or `Refs <KEY>` in its description), with a comment naming the pull request; the parent roll-up reads it like `in_progress`; the dispatcher's stall and double-claim watch counts it as claimed; a claim refuses an item in it; and `dispatch.states` may not list it. Unset, nothing ever moves an item there. `blocked` is optional too: an item whose pull request's drive stopped with only parked work left (the `jig:parked` state label), waiting on a person. With it set, and the pull request state labels on (`dispatch.labels.enabled`), the projection that writes those labels moves each item the pull request links (`Closes <KEY>` or `Refs <KEY>` in its description, as `pull_requests.issue_link` writes it; a pull request that links several items moves each, one that links none moves nothing) to `blocked`, with a comment naming each park's class from `autonomy.park_classes` and its reason, or the stop's own where no park framed it, and a hidden marker recording the pull request, the stop and the state the item left; on Jira it writes `issue_tracker.jira.blocked_fields`. Once the ledger reads driving, converged or stale again (the park answered and the drive re-armed), it returns the item to the state the marker recorded and clears those fields. It writes from the drive when its ledger changes and from the dispatcher's tick, only where the tracker disagrees, best effort, never on a pull request carrying `jig:hold` or `jig:held`; a stop blocks an item once, so an item a person moves out of `blocked` stays where they put it, and an item a person moved into `blocked` is never moved out by the projection. `blocked` is never a claim's start: a claim (`do-item`'s, a served person's) refuses an item in it, a served queue never offers one, `work-batch` reads it as started work, the parent roll-up reads it like `in_progress`, and `dispatch.states` may not list it. Unset, nothing reads or moves anything. Each state needs its own name (`blocked` shares none), except that `triage`, `backlog` and `todo` may share one, and so may `in_review` and `ops_pending` (a tracker with no operations state holds a merged issue in review), and `canceled` and `duplicate`. `pr_open` may share its name with `in_review` (and with `ops_pending` when that shares it too): a tracker with one review status, used while the pull request is open and after the merge. That shared name reads back as `pr_open`, since the tracker cannot say whether the pull request merged. The parent roll-up (`do-item` Step 5a, which `work-batch` and the post-merge follow-up run too) tells the two waits apart by each child's linked pull request, read from the code host: a child whose pull request merged into the integration branch reads as `in_review`, merged and parked; one whose pull request is open, that has none, or whose pull request cannot be read reads as `pr_open`, and keeps its epic `in_progress`. So with `do_item.post_merge_state: in_review`, an epic whose children have all merged rolls up to `in_review`. The pull request is found through the link in the item's comments or through its issue-link line (`Closes <KEY>`, `Refs <KEY>`). Under distinct names nothing is read from the code host. The dispatcher's stall and double-claim watch leaves a shared name out, since merged items wait under it too. On GitHub Issues, `done`, `canceled` and `duplicate` are an issue closed as completed, not planned or duplicate, and each open state is the label (or, with `issue_tracker.github.states_from: project`, the board option) of that name; `todo` carries no label, so a new issue is in `todo`. On Jira, each name is matched to a status name ignoring case, and a status no name matches is read by its status category (To Do: not started, In Progress: started, Done: completed); `done`, `canceled` and `duplicate` may share one status when `issue_tracker.jira.resolutions` gives each its own resolution. A move takes one transition: the one out of the issue's current status into a status of the state's name, refused (naming the transitions there are) when none or several match. A Jira workflow suits this with a status per state the repository uses, transitions into In Progress, In Review and Done that any status can take, and a resolution field on the Done transition's screen |
| `issue_tracker.github.repository` | `owner/name` | The repository the git remote (`repository.remote`, else `origin`) points to on github.com | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | GitHub Issues only: the repository whose issues the skills work on |
| `issue_tracker.github.states_from` | `labels` or `project` | `labels` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | GitHub Issues only: where an open issue's workflow state is kept. `labels`: a label per state, named by `issue_tracker.states`. `project`: the option of a Projects board's single-select field; an open issue with no option is in `todo`, and one whose option names no open state is refused; the token then needs the `project` scope (`gh auth refresh -s project`) |
| `issue_tracker.github.project` | a board's web address, `https://github.com/orgs/<org>/projects/<n>` or `https://github.com/users/<user>/projects/<n>` | **Required when `states_from` is `project`** | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | GitHub Issues only: the board whose field holds the state. Moving an issue to an open state adds it to the board when it is not there |
| `issue_tracker.github.status_field` | field name | `Status` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | GitHub Issues only: the board's single-select field that holds the state |
| `issue_tracker.github.priority_labels` | map from `urgent`, `high`, `medium`, `low` to a label, or to a list of labels | `priority: urgent`, `priority: high`, `priority: medium`, `priority: low` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch, resolve-review-comments | GitHub Issues only: the label that carries each priority (1 to 4); an issue with none has no priority. A list is read in any of its labels and written as its first (`urgent: [P0, "sev: 1"]`); setting a priority takes the others off. Each priority needs its own labels, none repeated across two, which with `states_from: labels` is also no state's label. These are the priority facet's labels: set, they keep priority in labels until `issue_tracker.facets.priority` names another store, and labels named there must be the same ones |
| `issue_tracker.jira.site` | the site's address, starting with `https://`, such as `https://example.atlassian.net` | **Required by the Jira adapter** | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: the Jira Cloud site whose project `issue_tracker.team` names. The address has no port. The host must end in `.atlassian.net`, since the credential is sent to it; the environment variable `JIRA_ALLOWED_HOSTS` (comma separated) names other hosts, and redirects are never followed. Every field of `issue_tracker.jira` is checked whatever the adapter, and a field the section does not have is refused |
| `issue_tracker.jira.api_base` | `https://api.atlassian.com/ex/jira/<cloud id>` | None: requests go to `site` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: sends every request through Atlassian's API gateway for the site instead of to the site itself, which an API token with scopes and an OAuth access token require. The cloud id must be the one of `site`: Atlassian documents `https://<site>/_edge/tenant_info` for finding it without signing in, but does not present that address as a versioned REST API contract; an OAuth app reads it from `GET https://api.atlassian.com/oauth/token/accessible-resources` with its access token. Only that host and that path, with one cloud id of letters, digits and hyphens, are accepted: no port, no further path, no query; `JIRA_ALLOWED_HOSTS` does not widen it, and redirects are never followed. `site` stays required, since issue links still point at the site |
| `issue_tracker.jira.states_by_type` | map from native issue type name to state map | none: every type uses `issue_tracker.states` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: overlay each type’s entry on the repository’s state map, including its defaults. Type names match ignoring case and outer whitespace; a missing or unknown type uses the repository map. Each state takes a nonempty status name or `null`, which marks it absent from that type’s workflow: a move to it is skipped and reported without choosing another state. Ambiguity checks apply to each effective map. Reads and transitions use the issue’s native Jira type; population queries include every type’s names, then check each issue against its own map. The parent roll-up recognizes each child’s workflow and resolves its target in the parent’s workflow. `do-item tracker states` keeps the repository map at the top level and adds `states_by_type` with every configured type’s effective map. Example: `{Epic: {in_progress: In Delivery, in_review: null}, Story: {in_review: Dev Complete}}` |
| `issue_tracker.jira.issue_type` | issue type name | `Task` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: the issue type a new issue gets, and an issue created under an Epic (or another parent above the standard level). Where `issue_tracker.facets.type` keeps type in the issue types, it is the issue type of a new issue whose type has no standard issue type of its own name (and no other name in `values`), and of one created under an Epic, each keeping its type in its label; a type label wins over this issue type when the issue is read. A child whose issue type would not be below its parent's is refused before anything is written |
| `issue_tracker.jira.subtask_type` | issue type name | The project's one sub-task issue type; refused when it has none or several | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: the type of an issue created under a standard issue. Creating an issue under a sub-task is refused. Where `issue_tracker.facets.type` keeps type in the issue types (`store: native`), a sub-task keeps its type in its label, and a type label wins over a sub-task type when the issue is read; where it keeps type in a custom field, a sub-task keeps its type in that field like any other issue. A child whose issue type would not be below its parent's is refused before anything is written |
| `issue_tracker.jira.priorities` | map from `urgent`, `high`, `medium`, `low` to a Jira priority name, or to a list of them | `Highest`, `High`, `Medium`, `Low` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: the priority that carries each of Jig's priorities (1 to 4). A list is read in any of its names and written as its first, so a site with more priorities than four reads each as one of Jig's (`urgent: [Blocker, Critical, Highest]`). An issue with a priority no list names has none (0). No name may stand for two priorities. A Jira issue always has a priority, so moving one to no priority is refused, and a new issue with none is created with the project's default. These are the priority facet's `values`: `issue_tracker.facets.priority.values` may name them instead, and where both are set they must agree. A name is resolved to its id through `priority/search`, or through `GET priority` where the gateway refuses a scoped or OAuth token the search; `do-item tracker facet-stores` and the audit check, for a native priority store, that every name of every list is one of the site's priorities, and that the first name of each list, the one a write uses, is among the values of the priority field on the create screen of each issue type a filing uses (`issue_tracker.jira.issue_type`, the `subtask_type` where it is named, the project's one sub-task type where it is not, and the issue types a native type is kept as). The other names are checked against the site only: with `urgent: [Highest, Critical]`, a `Critical` the site has but no screen offers still reads healthy |
| `issue_tracker.jira.resolutions` | map from `done`, `canceled`, `duplicate` to a resolution name, or to a list of them | `Done`, `Won't Do`, `Duplicate` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: the resolution set when an issue moves into one of these states, where the transition's screen has a resolution field, and read back to tell the three apart when they share one status. A list is read in any of its names and written as its first (`canceled: ["Won't Do", "Won't Fix", Declined]`); an issue whose resolution no list names reads as `done`, unless its status alone identifies a closed state (a uniquely configured Canceled status stays canceled). No name may stand for two states |
| `issue_tracker.jira.link_types` | map from `blocks`, `related`, `duplicate` to an issue link type name, or to a list of them, each a name or `{ name, inverted }` | `Blocks`, `Relates`, `Duplicate` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: the issue link types that carry each relation between issues; links of any other type are ignored. A list such as `blocks: [Blocks, { name: "Depends", inverted: true }]` lets several link types carry one relation, for a site whose planning app records dependencies on a link type of its own: every listed type is read, an edge two types carry is reported once, and a new link is written with the first. `inverted: true` reads a type whose outward side means the relation's inverse ("depends on" for `blocks`, meaning "is blocked by"), and a new link of that type is written the other way round. Read a planning app's type before marking it: one whose outward side means "has to be done before", such as a Gantt app's "Gantt End to Start", reads as `Blocks` does and takes no `inverted`. `related` has no direction, so it takes no `inverted`. A plain name means what it always has. Each name is resolved against the site's link types, ignoring case, the first time a relation is read or written, and one that matches none or several is refused; a name may appear only once across all relations |
| `issue_tracker.jira.field_labels` | map from a field's name or id to a label prefix, such as `{ Size: "size:" }` | No field is read as labels | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: fields whose values the skills read as labels beside the issue's own, each behind its prefix: a select field `Size` holding `M` gives the label `size:M`, and a multi-select gives one label per value. Single-line text, number, select, checkbox, labels and version fields qualify; a version field (Fix versions, Affects versions, a version picker) gives one label per version, by its name, so `{ "Fix versions": "fixversion:" }` reads an issue targeted at 2.4 as `fixversion:2.4` (a multiline text field, the description and the environment hold rich text and are refused); a field of another type, or a name that matches no field of the site or several (name one by its id, `customfield_10050`), is refused, by the first read that needs the fields and by the audit, which resolves each entry against the site when it reaches the tracker. Values are trimmed. A pool, a population or a ledger selected by such a label is selected by the field in JQL, except a text field's, which JQL matches only by words and is refused; an option whose value carries surrounding spaces is matched in JQL only by its exact value, so trim the option on the site. An entry whose labels are a facet's values, such as a `Size` field behind `size:` where the label taxonomy's sizes are `size:S`, `size:M` and `size:L`, is that facet's field store (where `issue_tracker.facets` names no other store for it): the facet is written to the field when an issue is filed or changed, each value as the field's value behind the prefix, and its values still show as labels. The adapter never writes another entry's field through labels, and adding a label behind any prefix is refused, pointing at the facet where the field keeps one. An update may remove a real Jira label behind a prefix when the issue's own labels carry it, even when the field presents the same value as a label; removing a value represented only by the field stays refused. A prefix has no whitespace, and no prefix may begin another; choose prefixes no Jira label of the project starts with, since a label behind a prefix is taken for the field's value. In the label taxonomy, a category whose prefix is an entry's that keeps no facet is declared `field_only: true` ([file-issue's label taxonomy](skills/file-issue/README.md#the-label-taxonomy)): `validate-labels.ts` then knows its values instead of refusing them as unknown, warns that each is set on the field after filing, and leaves them out of the labels it checks against the tracker and a filing writes |
| `issue_tracker.jira.pool_issue_types` | list of issue type names | Every issue type | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Jira only: the issue types every candidate pool and population is limited to, such as `[Task, Bug]`, for a shared project whose other issue types belong to other teams or other lanes. It limits the pools `work-batch`, `jig dispatch` and the queues pick from, the issues assigned to an identity, the unassigned items of the dispatcher's ready pool (`dispatch.pool`), the open population the facet census and `file-issue`'s sweep count, and the fleet metrics' read of every issue created or completed in a window. Reads of an issue by its key, an issue's children, and the fleet metrics' reads a label defines (a ledger, an epic's activity, a labelled window) are not limited, so an epic of another type is still followed through its children. Each name is matched to one of the project's issue types, ignoring case, when the tracker is first reached (the audit's tracker check) or before the first limited read, and a name the project lacks is refused. The project's issue types are read from its create metadata, so the credential must be allowed to create issues of each named type. There is no free JQL clause: a query from the configuration could not be checked before it runs |
| `issue_tracker.jira.blocked_fields` | map of `reason` and `since` to a field's name or id, such as `{ reason: "Blocked Reason", since: "Blocked Since" }` | No field is written | do-item, drive-pr, dispatch | Jira only: the fields an item gets when the projection moves it to `blocked` (`issue_tracker.states.blocked`), and that it clears (writes empty) when the item returns. `reason` gets each park's class and reason on one line, in a single-line text field (cut at 255 characters) or a multi-line one; `since` gets the time of the move, in a date, date-time or text field. Either may be left out. Each is resolved against the site's fields by id, else by name ignoring case, the first time it is written; a name matching none or several, one field named for both, or a field of another type, is refused, and the move itself stands without the fields unless its transition requires them. A field the transition into the blocked status carries on its screen is sent with the move, so a validator on that transition that requires it passes; the rest are written by an update after the move. A field the transition requires must therefore be on the transition's screen. A move Jira still refuses is reported with the transition's name, Jira's message, and which fields went with it and which were not on its screen. The return move takes its transition first, then clears the fields with an update |
| `issue_tracker.linear.app.client_id` | a credential reference, such as `op://vault/linear-app/client-id`. Only the host's user file or one run's environment sets it | None: every Linear call goes on the personal key | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Linear only: the client id of a Linear OAuth application whose client-credentials token the adapter reads on, beside the personal key, as [a Linear application beside the personal key](#a-linear-application-beside-the-personal-key) says. A reference, never the value: the machine file's [`credential_command`](#the-machines-dispatch-file) resolves it, only when a token must be obtained. Needs `client_secret` beside it, `issue_tracker.team`, and a personal credential (`LINEAR_API_KEY`, `LINEAR_API_TOKEN` or a signed-in `linear` client); without one of them every call goes on the personal key as before. A repository's file that sets it is refused, naming the field, and so is anything but a reference (a scheme, `://` and a path), with the value withheld |
| `issue_tracker.linear.app.client_secret` | a credential reference, such as `op://vault/linear-app/client-secret`. Only the host's user file or one run's environment sets it | None | do-item, drive-pr, file-issue, reflect, work-batch, dispatch | Linear only: the reference the machine file's `credential_command` resolves to the application's client secret, as `client_id`'s is. The secret is sent only in the token request and kept in no file, record or message |
| `issue_tracker.labels.epic` | label | `review.taxonomy.epic_label`, else `epic` | do-item, resolve-review-comments, drive-pr (fleet health), work-batch, file-issue, reflect, dispatch | Marks an issue whose sub-issues are each delivered as their own pull request: a `do-item` session takes one of them, and the dispatcher starts them in parallel alongside other ready work |
| `issue_tracker.labels.epic_types` | list of issue type names | None: only the label marks an epic | do-item, resolve-review-comments, drive-pr (fleet health), work-batch, file-issue, reflect, dispatch | Jira and GitHub: an issue whose own issue type is one of these, such as `[Epic]`, is an epic wherever the skills ask, as if it carried `issue_tracker.labels.epic`: it needs no size, a batch never takes it, a claim walks its children and its closing waits for an acceptance verdict. Names are matched ignoring case. A read of the issues carrying the epic label takes the issues of these types too (on Jira `labels = "epic" OR issuetype in (…)`, on GitHub a second read by issue type), and the label is never written on them. `do-item get_issue` prints `isEpic`, and `do-item tracker labels` prints the list beside `epic`. A name the tracker lacks is refused: on Jira by every read by the epic label, which Jira refuses; on GitHub by a ledger of the epic label, while its other reads by that label find nothing of that type. Where fleet health's own `labels.epic` names another label, its tracker reads by that label leave the listed types out. Linear has no issue types, so there it marks nothing |
| `issue_tracker.labels.hitl` | label | `hitl` | do-item, decide, work-batch | The human-in-the-loop flag; its facets are `<hitl>:<stakeholder>` |
| `issue_tracker.labels.manual_ops` | label | `manual-ops` | do-item, work-batch, followup, dispatch, accept-epic | A step a person performs outside the code. A merged item carrying it is the home of the steps its merge still owes: the post-merge follow-up, the hosted Hub's included, parks it in `ops_pending` and files no item of its own for those steps, while any other merged item ends done and each owed step gets an item of its own. An archived item cannot host that checklist: the follow-up files its unchecked steps separately and ends failed for a person to resolve the checklist and any outstanding state move. The ordinary parent roll-up parks an epic at `ops_pending`. The epic closure sweep transfers outstanding operator steps to the person-checks list before closing. An epic carrying it gets no clean `ACCEPT` from `/jig:accept-epic` and is not closed by `do-item epic-sweep --close-accepted` until the label is removed. With the dispatch labels on, the dispatcher also puts it on a pull request whose `## Out-of-tree follow-ups` section lists a step not yet checked off; it then must hold no comma and be none of the dispatcher's own labels (under `dispatch.labels.prefix`, `automation` or `automation:…`), or the dispatcher writes no owed-steps label and says so |
| `issue_tracker.labels.followup` | label | `review.taxonomy.provenance_label`, else `pr-followup` | do-item, resolve-review-comments, drive-pr (fleet health), work-batch | Marks an issue filed from a review finding |
| `issue_tracker.labels.bug` | list of labels | `[bug, type:bug]` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch, resolve-review-comments | Any of these marks a bug |
| `issue_tracker.labels.pattern_prefix` | text | `pattern:` | do-item, reflect, review-reflections | A recurring pattern's label is `<prefix><slug>`; a [reflection class](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#reflection-class)'s issue is `<prefix><class>` |
| `issue_tracker.labels.batch_sizes` | list of sizes | `[xs, small, medium]` | do-item, work-batch | Sizes whose issues the batch check may group into one pull request. Each entry is read as a size value or as the label of one, so the list keeps working whatever store the size facet is in |
| `issue_tracker.labels.extractable_tails` | list of labels | `<hitl>`, `<hitl>:legal`, `<hitl>:tactical`, `<manual_ops>`, `<followup>` | do-item, accept-epic | Labels on open sub-issues an epic may hand off at closure. A configured list replaces the label defaults. The configured `ops_pending` state also identifies a person check |
| `issue_tracker.person_checks` | issue key | The sweep refuses to transfer person checks | do-item | Key of the standing open issue that receives person-only checks and outstanding operator steps at epic closure, or when `do-item epic-sweep --settle-followups` closes an epic on an `ACCEPT-WITH-FOLLOWUPS` verdict |
| `issue_tracker.types` | map from a [work type](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) to a list of labels | `bug`, `feature`, `improvement`, `task` and `spike`; `bug` marked by `issue_tracker.labels.bug`, each other type by `<type>` and `type:<type>` | do-item, drive-pr, file-issue, reflect, work-batch, dispatch, resolve-review-comments | The repository's work types and the labels that mark each. Its keys are the type set: a default type left out is dropped with its row in `do_item.work_types`, and a type outside the default list needs a complete row there. A type name is lowercase letters, digits, `-` and `_`; `unknown` is never one. Refused: a label listed under two types (ignoring case), a label the GitHub adapter uses for a workflow state or a priority (it removes those from an issue's labels), an empty map, and `bug` naming other labels than `issue_tracker.labels.bug` when both are set. `do-item determine_type` types an item by the first of: its type facet, as the work type whose entry lists it (or that it names); the tracker's own issue type matched to a type name ignoring case (GitHub's issue types; Linear has none); the title's Conventional Commits prefix where `pull_requests.title_format` is `conventional` (`fix` bug, `feat` feature, `chore` and `docs` task, `refactor` and `perf` improvement); else the item is `unknown`. Labels of two types on one item read as no type facet. The type facet reads them too: with a [label taxonomy](https://github.com/jig-harness/jig/blob/main/modules/M9-tasks-memory/README.md) its types are the type values, each kept as the label of its own name, and an entry's other labels read as the type of its key; without one, each type here is a type value, written as its first label and read from any of them. Set, it keeps type in labels until `issue_tracker.facets.type` names another store |
| `issue_tracker.facets` | map from `type`, `priority` and `size` to `{ store, values, field, labels, prefix }` | On Jira and Linear, type and size as labels and priority in the tracker's own priority field; on Jira, a type or a size whose labels an `issue_tracker.jira.field_labels` entry gives in that entry's field. On GitHub Issues, each facet where detection finds it: in labels where a key above names its labels or any issue carries one; in the repository's own field where an issue has a value there (the issue type, the organization's Priority field, an Effort field whose options are the sizes); with neither, in that field where the organization has it, else in labels | do-item, drive-pr, file-issue, reflect, work-batch, dispatch, resolve-review-comments | Where the tracker keeps each [issue facet](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), an issue's type, priority and size. `store` is `native` (the tracker's own field: GitHub's or Jira's issue type; on GitHub the organization's Priority issue field, on Jira and Linear the priority field; Linear's estimate for size), `field` (a field that `field` names: on GitHub an issue field of the repository's organization, single-select, number or text; on Jira a custom field of the site by its name or its id, such as `customfield_10016`, single-line text, number, select, multi-select, checkbox or labels) or `label` (a label per value). `values` maps a canonical value (a type of the label taxonomy, `urgent` to `low`, a size of its size group) to the issue type, option or number that holds it, or to a list of them, read in any and written as the first (`feature: [Story, Improvement]`); a value it leaves out is kept under its own name, matched ignoring case. `labels` maps a value to its label, or to a list read in any and written as the first, or `prefix` makes each value's label the prefix followed by the value; by default a value's label is its own name, and on GitHub a priority's is `priority: <name>`. Which stores each adapter holds for each facet, and why it refuses the others, is in the Jig Protocol's [tracker facets chapter](protocol/tracker-facets.md#the-stores-each-adapter-holds); outside GitHub a priority kept in labels names its `labels` or a `prefix`. On Jira, a type kept in the issue types is filed as the standard issue type of its name, or the one `values` names (`feature: Story`); a type with no such issue type and no other name in `values`, an issue created under an Epic and a sub-task keep the type in its label beside `issue_tracker.jira.issue_type` or the sub-task type, and a type label wins over that fallback issue type, while any other two different values read as no type. A Jira issue always has an issue type, so a type its issue type holds cannot be removed. Jira changes an issue type by an edit only between issue types of one workflow and field configuration, so a type change crosses workflows only by a move in Jira: a change is refused before anything is written when the issue's edit screen lists the issue type choices and the new issue type is not among them, naming both issue types and the remedies (move the issue in Jira, or keep type in labels or a field); where the screen omits the issue type choice list, Jira decides and its rejection is explained afterward, while a screen that offers an empty list refuses every target. An issue whose type has no context for a facet's Jira field, which Jira leaves out of the issue, reads as having no value in it. A Jira field named by a name several fields of the site share is refused, naming each one's id, as is one field for two facets; before anything is written, a filing or a change whose field is not on the create or edit screen of the issue's type is refused, naming the facet, the field and the issue type, and an option is checked against the options of that screen. `do-item tracker facet-stores`, and the audit with it, reads the create screens of `issue_tracker.jira.issue_type`, the sub-task type (`issue_tracker.jira.subtask_type`, or the project's only one), each issue type a type is kept as and `issue_tracker.jira.pool_issue_types`, and names each one that lacks a facet's field, leaving out for size the issue types `issue_tracker.labels.epic_types` lists, which are asked no size. On Jira, filing can omit a facet kept in a custom field absent from the selected issue type's create screen. Supplying that facet still produces the screen diagnostic. The weekly sweep passes over a missing facet when its field is absent from both the create and edit screens, and reports the count by facet. `check-fields.ts move` refuses a destination with a create-screen gap. On Linear, a size kept in the estimate maps the sizes in order, smallest first, onto the team's estimate scale from 1 (exponential 1, 2, 4, 8, 16; Fibonacci 1, 2, 3, 5, 8; linear 1 to 5; T-shirt `XS`, `S`, `M`, `L`, `XL`, kept as 1, 2, 3, 5, 8; an extended scale adds two points, and a team that allows zero has 0), unless `values` names every size's point, as a number or on a T-shirt scale as its name (a list reads each point as the size and writes the first); a team with estimates off, a scale with fewer points than the sizes and a value that is no point of the scale are refused at the first read or write that needs the estimate, and an estimate no size has reads as no size. Refused when read: another facet or key, an entry with no `store`, a store the adapter cannot hold, a `values` or `labels` key outside the facet's values, an empty list, a name listed twice, two values given one tracker value or one label (counting every name in every list), a list for Linear's native priority, `labels` beside `prefix`, a label that is also a state's or another facet's, a store for size when the taxonomy has no size group, and labels or priorities that disagree with `issue_tracker.types`, `issue_tracker.github.priority_labels` or `issue_tracker.jira.priorities` where those are set too. When the taxonomy fails its lint, explicit type and size stores remain available for recovery reads such as `facet-stores` and `listLabels`; their facet slots are unreadable, facet writes are refused, and filing is refused. A value that names nothing in its store (an issue type the organization lacks, an option the field lacks) is refused at the write, before anything is written. `do-item tracker create` and `update` take `type`, `priority` and `size` and write each to its store, and refuse a label a label store owns among the labels they add, pointing at the facet. Every filing through the tracker requires the applicable facets and a label of each required taxonomy group and category. Priority is 1 to 4. An epic needs no size, whether it carries `issue_tracker.labels.epic` or its issue type appears in `issue_tracker.labels.epic_types`. A refusal names what the filing lacks before anything is written; an issue filed around that check (an issue form, `gh issue create`) is caught by `file-issue`'s weekly sweep (`check-fields.ts check`), and `check-fields.ts move` carries a repository's facets from one store to another, after which this section names the new stores. The skills read the facets, never the labels behind them. On GitHub, a facet this section does not name waits on detection before its first read or write: detection reads which of the facet's labels and native values the repository's issues carry and what its organization offers, answered from a cache on this machine for an hour (`JIG_FACET_CACHE_DIR`, or `JIG_FACET_CACHE=off`), keyed by repository and a salted hash of the credential. A facet whose issues carry both its labels and native values is in conflict: its reads and writes fail, naming both stores, until this section names one; a failed detection read fails them too, and never falls back to labels. A repository whose credential cannot read its organization's issue types and fields, or whose issue forms or people set native values beside labels, names every store here. `do-item tracker facet-stores` prints each facet's store and why it is in force (the reasons are in [the tracker facets chapter](protocol/tracker-facets.md#why-a-store-is-in-force)), the field a facet kept in labels could move to, a named store's health, and what detection and the organization's discovery saw, without moving any facet |
| `issue_tracker.by_hand_labels` | list of labels of the label taxonomy, or a category's whole prefix (`start:`) for all of its labels | Not said, so filing takes no label where a hub manages the repository | do-item, file-issue | The labels only a person sets, because they start work or clear an issue for it. Where a hub manages the repository, `tracker create` refuses an issue that carries one. It reads the list from the default branch, never from a person's own file or the checkout. An entry the taxonomy does not have, or a value that is not a list, refuses every label. The same goes for a label the taxonomy lacks, also one that a type, a priority or a size is written as, such as `priority: high`. Issues kept in another repository need the list and the taxonomy there too. Set `[]` when no label starts work |
| `issue_tracker.file_command` | text | Ask the user to file the issue | do-item, decide, resolve-review-comments, descar, github-actions, promote-memory, reflect, review-reflections | How an agent files a new issue by hand, such as a slash command. `/jig:file-issue` files it through the tracker scripts, with its labels checked against the label taxonomy |
| `issue_tracker.taxonomy` | path, relative to the root or absolute | `label-taxonomy.yaml` | file-issue, do-item, drive-pr, reflect, work-batch, dispatch, resolve-review-comments | The repository's [label taxonomy](https://github.com/jig-harness/jig/blob/main/modules/M9-tasks-memory/README.md): every label an issue may carry, in families, with the rules between them. `file-issue` checks each issue's labels against it before writing, and refuses to file while it is missing or fails its lint. Every skill that opens the tracker reads its `types` as the type facet's values and its `size` group as the size facet's: with no taxonomy the work types are the types and there is no size facet, and a taxonomy that fails its lint leaves type and size unread (none) and refuses a write that sets them |

### A Linear application beside the personal key

All of a person's Linear API keys share one rate limit, and the
dispatcher's own reads can spend most of it. A Linear OAuth application
gets an [application token](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
with its own limit (5,000 requests and 2,000,000 complexity points an
hour) through OAuth's client-credentials grant. With
`issue_tracker.linear.app` set in the host's user file, the Linear adapter
sends the reads it makes for its own bookkeeping on that token and keeps
everything that acts for a person on the personal key:

| Operation | Credential |
|-----------|------------|
| Queue and pool reads, the assigned lane, issues and their children, parents and relations, comments and attachments read, labels, states, projects and fields | the application token |
| The user the key acts as (`viewer`), a claim's read-back of its own assignment, a person looked up for an assignment, team membership, assignment and state history | the personal key |
| Every write: claims, starts and assignment changes, comments, issues created or updated, relations, attachments | the personal key |

Every operation the adapter sends has a credential in its routing table.
An operation outside the table uses the personal key. Assignment and state
history use the personal key to read the team membership of the person who
made the change.

- **The token.** It is asked for with scope `read`, lasts about 30 days and
  comes with no refresh token. It is kept for the host in
  `$JIG_HOME/linear-app/<digest of the client-id reference>.json`, in a
  directory only the host user can enter (mode `0700`) and a file only it
  can read (mode `0600`), written whole, and shared by the dispatcher and
  every session it starts. The file holds the token, when it expires, the
  application's ledger key and which teams the application was found to
  see; never the client id or secret. A new token is obtained once less
  than a day of its lifetime is left (a tenth of the lifetime when that is
  shorter), under a machine-local lock, so processes that need one at once
  ask Linear once. Callers in a process share an in-flight renewal. Cancelling
  a caller ends its wait, and any remaining callers still get the answer.
- **When the token cannot be used.** A token Linear refuses (HTTP 401 or
  an authentication error) is replaced once, and the read is tried again.
  If Linear refuses the replacement, the token request fails, a credential
  reference cannot be resolved, or the cache lock cannot be created, the
  process logs the reason once and uses the personal key for application
  reads for five minutes. The OAuth endpoint has its own outage hold, so the
  fallback can still reach the GraphQL API. If another process holds the
  cache lock past its wait, the one read uses the personal key and the next
  can try again. A token fetched successfully stays usable in the process
  even if it cannot be saved to disk. A spent application allowance fails
  the read on that credential.
- **A changed application.** The cache is keyed by the reference to the
  client id, so pointing that reference at another application's id leaves
  the old token in use until it expires; the team records are dropped when
  the next token comes from a different application. Clear
  `$JIG_HOME/linear-app/` when changing the application.
- **Private teams.** An application sees public teams only. Before its
  first read, the adapter asks on the application token whether it can see
  `issue_tracker.team`, keeps the answer in the cache and asks again after a
  day. Concurrent reads share the probe while their callers are still waiting.
  A team it cannot see is read through the personal key, said once
  when the answer is new or changes, not on every tick: a private team
  needs the personal key. A read of one issue of a team the application
  cannot see, reached from the configured one, answers it "not found" (or
  "forbidden"), and that read is sent again on the personal key.
- **Issues across private and public teams.** A read that lists issues
  (a team's queue, an issue's relations, its parent or children, the issues
  that changed since the last tick) is expected to leave out an issue of a team
  the application cannot see, rather than report it (Linear answering the
  list without it; this is assumed, not yet confirmed against a live
  workspace). So where issues of the configured team relate to issues of a
  private team (a blocker, a parent, a sub-issue), the application's reads
  miss those links and the dispatcher may start work a private issue
  blocks. Such a workspace should leave `issue_tracker.linear.app` unset
  until those reads are sent on the personal key.
- **Budget.** The application's calls go through the same governed
  transport as every Linear call, under the application's own credential
  in the machine's budget record and the [cost ledger](#outbound-cost-reports),
  keyed by its client id so a renewed token keeps one record: `jig budget`
  shows the two credentials apart. The token request is recorded there as
  `LinearAppToken`.

A host with no `issue_tracker.linear.app` sends every call on the personal
key, as before. The hub's own Linear token (`webhooks.linear.token_file`)
is separate.

## `do_item`

A section named `do_issue` (the skill's former name) is refused, not ignored:
`do-item` stops and asks for it to be renamed `do_item` (the fields are the
same), rather than running without the repository's routing and gates.

A claim reads its policy from the default branch or the reviewed base the item
is routed to. It takes the policy remote from Git metadata. In a clone with
several remotes, set `jig.policyRemote` in local Git configuration to the
trusted remote's name. Claims and `tracker start` use the address Git fetches
from for that remote (`url.*.insteadOf` applied), to derive the GitHub Issues repository when
`issue_tracker.github.repository` is absent. `tracker start` refreshes its
dispatch settings from that remote’s default branch. A claim refuses when no default
branch can be read, and when one of these `issue_tracker` settings differs in
the working tree from the branch the policy is read from, or from the default
branch when its `pull_requests.base_rules` route the item: `adapter`, `team`,
`states`, `labels.epic`, `labels.epic_types`, `github.repository`, `github.states_from`, `github.project`,
`github.status_field`, `github.priority_labels` (or the labels
`facets.priority` names), `jira.site`, `jira.api_base`, `jira.states_by_type`,
`jira.resolutions`, `jira.field_labels` and `jira.link_types`. On GitHub, a
claim also refuses a key that names an issue of another repository than the
one these settings give.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `do_item.agents.default` | agent name | `general-purpose` | do-item | Agent that implements an issue no rule routes |
| `do_item.agents.integrator` | agent name | `do_item.agents.default` | do-item | Agent that coordinates when more than two agents match |
| `do_item.agents.catalog` | map from catalog agent name to agent | none | do-item | Translates the change-area catalog's `agent` values into the repository's agent names |
| `do_item.agents.codearea_areas` | map from issue label to area key | none | do-item, work-batch | Routes an issue to a change area by label, matched as [rule matchers](protocol/rule-matchers.md) say; these labels name the area a batch is drawn from |
| `do_item.agents.labels` | map from issue label to agent | none | do-item, work-batch | Label routing when the catalog gives no answer, matched as [rule matchers](protocol/rule-matchers.md) say |
| `do_item.agents.title_keywords` | map from keyword to agent | none | do-item | Last-resort routing on a keyword in the title, matched as [rule matchers](protocol/rule-matchers.md) say |
| `do_item.scouts` | map from agent to a list of scouts | none | do-item | Scouts that run before each agent. The key is the **agent**, not a label |
| `do_item.gates` | list of `{labels, paths, skill}` | none | do-item | Review skills that must approve a change before it is pushed. Each entry's `labels` and `paths` are a rule; every gate whose rule matches the issue or its change applies, as [rule matchers](protocol/rule-matchers.md) say. `do-item determine_agent` prints the gates that apply, and those only the change's paths could, under `gates` |
| `do_item.guidance` | list of `{labels, paths, skills, notes}` | none | do-item | Implementation guidance: skills and notes the implementing agent is given. Each entry's `labels` and `paths` are a rule; every entry whose rule matches applies, as [rule matchers](protocol/rule-matchers.md) say. Each entry names labels or paths, and skills or notes. `do-item determine_agent` prints the union of the matching entries and of the matched change areas' `implementation` blocks and own `notes`, in entry order and then catalog order, and do-item's delegation prompt lists them under `## Implementation guidance`. An area is matched by a label `do_item.agents.codearea_areas` maps to it, one of its `tracker.labels`, or a path its globs claim among those `--paths` names. Separate from `do_item.gates`, which it never replaces; a label may appear in both. Guidance every item needs belongs in the repository's own agent instructions. A skill that resolves to nothing installed (the repository's `.claude/skills` or `.agents/skills`, the user's skills, this plugin's, or another plugin's as `<plugin>:<skill>`) is named in do-item's status message, and the audit refuses it |
| `do_item.execution_plan_block` | name | `execution-plan-v1` | do-item, dispatch | Name of the fenced block in an epic's description that holds its machine-readable execution plan. A claim never reads the plan block. The retired standalone dispatcher (`v0.442.5`) read the name from the default branch, for its queue and its launch checks, so changing it in a working tree did not change what it selected until the change merged; on `main`, the readers of the plan use the working tree's value |
| `do_item.arm_drive` | `auto`, `tab`, `background`, `print` | `auto` | do-item, drive-pr | How `/jig:do-item`'s § Arm the drive and `/jig:drive-pr`'s § Arm start the drive (both through drive-pr's `arm-drive.ts`). `auto`: in a terminal tab of the pull request's workspace where the session can open one (in an [Orca](https://www.onorca.dev) workspace on a macOS or Linux host), and in the background elsewhere or when Orca refuses the tab or the tab's drive is not listed in time. `tab`: a terminal tab, or a reported failure. `background`: a detached drive for a pickup, or the agent's background command tool when arming by hand without `--detach`. `print`: the command only, for a person to run. The tab is a fresh login shell of the user's, so `bun`, the agent's command (`claude` or `codex`) and the account or profile come from it, not from the session. The tab closes when the drive ends with nothing for a person, and stays open after a park or a failure until the pull request is armed again. A Windows host opens no tab, since Orca's tab there can run `cmd.exe` or PowerShell and the drive's command is quoted for a POSIX shell: `auto` arms in the background, and `tab` fails. The drive uses its session's agent tool for passes. A session of any other tool prints Claude Code's command whatever the setting, and so does a human checkpoint the run has no clearance for. In `v0.442.5`, a pass `jig dispatch` started ran with background tasks off and could not spawn: where the setting led to the background, it started no drive, recorded its result with the pull request and reported the unstarted command, and the dispatcher drove a completed pickup through its ordinary admission checks; `dispatch.adopt` and the `drive` label were that dispatcher's background fallback, subject to `dispatch.labels.only_labeled`. |
| `do_item.preflight_command` | shell command | none | do-item, work-batch, dispatch | The repository's own start rules, run by every claim of an item: by do-item, by work-batch for each member, and by a dispatched pickup. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. A person clears a refusal by changing the item or command; a refusal for open blockers alone, which the command tags with a second output line `kind: blockers`, a person may also start ahead of with `claim --override-blockers "<reason>"` in an interactive session (see `do_item.override_label`). The dispatcher retries after the item's `updatedAt` moves; in a batch, only refused members are held, each at its own timestamp. |
| `do_item.claim_from` | list of canonical states | none: the claim's own restrictions apply (no `in_progress`, `pr_open` or `blocked` item) | do-item, work-batch, dispatch | The states a claim may start work from. A claim of an item in any other state, or in a tracker status that maps to no canonical state (a side state such as a blocked or reopened status with its own name), is refused: nothing is written, and `claim` exits 3 with `"why": "state"`, naming the state and the allowed ones. It applies to `/jig:do-item` and `/jig:work-batch` claims alike. Unset, a claim keeps those own restrictions and is not limited to `dispatch.states`; `/jig:audit` warns when both are set and differ. It cannot list `in_progress` or `pr_open`: an item there is already someone's. Read from the branch the item's work merges into, as `do_item.preflight_command` is: a branch cannot change it until the change merges. The claim refuses when the working tree's tracker settings differ from that snapshot, as this section's opening lists them. It also refuses when a known base cannot be fetched or read, or when no default branch can be read. Repository file only |
| `do_item.claim_marker` | `true`, `false` | `false` | do-item, work-batch, dispatch | A claim posts the claim marker on the item before it writes the item's assignee or state: a comment carrying the [tracker-claim marker](protocol/comment-markers.md#the-kinds-that-carry-markers) and its record (the attempt, the session, the host as a digest, the branch and the claimant; see [RECORDS.md](RECORDS.md)) and one line a person reads. It reads the item's markers back, and of the trusted markers posted within 10 minutes of its own the earliest wins: a claim that finds an earlier one, or cannot post or read back its own, removes its marker and refuses (exit 3, `"why": "marker"`) with nothing written to the item, and one that finds an earlier one after writing, or no longer finds its own, settles who holds the item from the chapter's outcome record each attempt posts when it ends (claimed, released or unresolved), without undoing its writes: it keeps the claim when its own marker still shows and every earlier attempt released (`"recovery": "reclaimed"`), stands down when one claimed (`"held"`, exit 4), and stands down `"unresolved"` (exit 4), leaving the item for a person, when no outcome shows within 90 seconds, its own marker is gone, or the markers cannot be read. A claim whose own writes outlasted those 10 minutes stands down the same way (`"held"` or `"unresolved"`) when a later claim's marker still holds. Each attempt's outcome comment stays on the item. Set it wherever more than one host picks up from one queue: unset, claims serialize on one host only. Two claims whose read-backs each miss the other's marker can still both win. Read from the branch the item's work merges into, as `do_item.claim_from` is. Repository file only |
| `do_item.override_label` | label | none: no label | do-item | The label a claim adds when a person starts the item ahead of its open blockers. A claim without `--work-batch` refuses an item with an open `blocked_by` relation, or one whose blocker cannot be read (exit 3, `"why": "blockers"`, nothing written, the blockers and the consequence in its JSON), in a dispatched session as in an interactive one; a person who decides to start it anyway claims again with `--override-blockers "<reason>"`, which only an interactive session takes (never with `JIG_LAUNCH` set or `--work-batch`). That clears the blocker refusal and a preflight refusal tagged `kind: blockers`, nothing else. Before it writes, the claim prints the open blockers and the consequence; once it lands, Jig tries to post an attempt-marked comment with the claim identity, reason and blocker keys as literal text, including blocker metadata where the adapter verifies shared visibility. The claim stands if the comment fails, and the result reports the failure or an indeterminate write. With `do_item.claim_marker`, the marker records the identity, reason, blocker keys, visible states and `preflight: "blockers"` if such a refusal was cleared. The claim's JSON prints its override details and Jig adds this label where it is set. Jig never removes the label and never creates it: a label the repository does not have is reported and the claim stands. Read from the branch the item's work merges into, as `do_item.claim_from` is. Repository file only |
| `do_item.post_merge_state` | `done`, `ops_pending`, `in_review` | `done` | do-item, work-batch, followup | The last state the post-merge rule moves a merged item to, for a team whose `done` means merged and verified by someone else. It applies wherever the rule applies: a standalone item, each sub-issue, an epic's roll-up (a parent whose children are all done is capped there), `/jig:work-batch after-merge`, and the post-merge follow-up. An item carrying the manual-operations label still parks at `ops_pending`. A value other than `done` needs `pull_requests.issue_link: refs`, since with `closes` the forge closes the item on merge whatever the skills do; the configuration reader refuses any other combination before a claim writes. A post-merge move to `done` (`do-item tracker transition <key> done --post-merge`) is then refused; a person's own `do-item tracker transition` without the flag still works |
| `do_item.post_merge_closer` | text | A sentence saying a person closes the item | do-item, work-batch, followup | Who closes an item the post-merge rule leaves short of `done` (a role such as "the release lead"), for the closing comment. Checked whenever the section is read (a blank value is refused even under `done`), and used when `do_item.post_merge_state` is not `done` or when an item carrying the manual-operations label remains in `ops_pending` |
| `do_item.work_types` | map from a work type to fields of its row in the depth table below | The table's defaults | do-item | How much each delivery station does for an item of each type. An entry overrides single fields and keeps the rest of the row; a type outside the default list must set every field. Refused: an entry for a type outside `issue_tracker.types`, an entry for `unknown`, a field the table does not have, and a value outside a field's set. do-item prints the type and its row when it picks up an item |

The routing order and the gates are explained in
[do-item's SKILL.md](skills/do-item/SKILL.md).

### The depth table

Each row says how much the delivery stations do for one work type. A type
lowers depth only where nothing else raises it: a flag label, a mandatory
review the change-area catalog names, a gate in `do_item.gates` and the
`hitl` label keep their force whatever the type. In this version do-item
derives an item's type and prints its row when it picks the item up; what
each station does is otherwise unchanged
([design](https://github.com/jig-harness/jig/blob/main/design/work-types.md)).

| Field | Values | `bug` | `feature` | `improvement` | `task` | `spike` |
|-------|--------|-------|-----------|---------------|--------|---------|
| `pre_scouts` | list of `pattern` (the pattern pre-scout), `spec` (the item's linked requirements) | `[pattern]` | `[spec]` | `[spec]` | `[]` | `[]` |
| `test_first` | `required` (a failing test before the change), `new_behaviour` (required for new behaviour), `as_needed`, `none` | `required` | `new_behaviour` | `as_needed` | `none` | `none` |
| `review_tiers` | list of review tiers `1`, `2`, `3` | `[1, 3]` | `[1, 2, 3]` | `[1, 2, 3]` | `[1]` | `[]` |
| `review_skip_lines` | the most changed lines at which the review is skipped, `never`, or `none` (no review to skip) | `20` | `never` | `20` | `50` | `none` |
| `change_note` | `required` (where the repository keeps a changelog), `not_required` | `required` | `required` | `required` | `not_required` | `not_required` |
| `batchable` | `yes`, `within_batch_sizes` (sizes in `issue_tracker.labels.batch_sizes`), `no` | `within_batch_sizes` | `no` | `within_batch_sizes` | `yes` | `no` |
| `autonomy` | `full`, `hitl` (a person decides the deliverable) | `full` | `full` | `full` | `full` | `hitl` |
| `pr_body_sections` | list of section names | `[reproduction, cause, fix]` | `[requirements_covered, left_out]` | `[before_and_after]` | `[what_changed]` | `[findings, recommendation]` |

An item whose type cannot be derived is `unknown`, which is not a row a
repository sets: it is computed from the effective rows as the strictest
value of each field. Its pre-scouts, review tiers and body sections are the
union of every row's, each default type's default row included,
`test_first` is `required`, the review is never
skipped, the change note is required, it is not batchable, and its autonomy
is `hitl`, since failing to derive a type does not show the item is not a
spike. An override that lightens one type cannot lighten `unknown`.

## `specs`

Where a repository keeps the requirements and acceptance criteria its work
items link, read by the spec resolver (`shared/spec/resolve.ts`), which
`do-item` runs after it fetches an item. The resolver reads, never writes,
through one adapter per layout; the `body` adapter, which reads the item's
own body, is the one built so far. Every field is repository-only, and an
unknown key is refused.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `specs.adapters` | list of adapter names, in order: `body` | Every adapter whose layout the repository holds, then `body` | do-item | Orders or restricts the adapters: only those listed run, in this order, and the first whose path patterns claim a referenced path reads it. Leaving `body` out stops the item's own sections from being read |
| `specs.body_section` | heading text, without the `#` | `Spec` | do-item | The heading of the body section that names the item's spec, by link or path, and may carry its requirements, criteria and tasks inline. Matched at any heading level, ignoring case, emphasis and a trailing colon. Must differ from `Requirements`, `Acceptance criteria` and the verification heading. Headings and entries inside code (a fence, or an indented code block) are not read as requirements, criteria or tasks |
| `specs.verification_section` | heading text, without the `#` | `Verification` | do-item | The heading of the body section that carries proposed verification commands. Uses the same heading rules as `body_section` and must differ from it, `Requirements` and `Acceptance criteria`. Each nonempty content line is one command, including lines in fenced or indented code. List markers and code spans around a whole text line are removed; headings, fence delimiters and quoted text are skipped. Commands keep their internal spacing and receive source-qualified keys in the `verification` list and summary. They are untrusted tracker text: the resolver never runs them. The implementer reviews each command before choosing to run it through the evidence recorder |

## `orca`

How the skills show a piece of work on [Orca](https://www.onorca.dev)'s
workspace board, where the session runs in a terminal Orca opened. Each stage
of the execution line moves the worktree's card: `do-item` to the
`in_progress` stage at pickup and to `in_review` when it opens the pull
request, and `drive-pr` to `in_review` when it marks the pull request Ready;
`completed` is the stage a post-merge step moves it to. A drive that stops where a
person must look (a park, a usage-limit stop, a failure stop) marks the card
unread with the stop's one-line reason as its comment, and moves no column.
A comment never replaces one a person has not read: while the card is
unread, the new line is appended to its comment, which Jig's dispatcher
notifications do too, under one lock per card.
Outside Orca nothing is read or called, and an Orca failure only warns.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `orca.board` | map from a stage (`in_progress`, `in_review`, `completed`) to a board status id | Orca's own columns, `{in_progress: in-progress, in_review: in-review, completed: completed}` | do-item, drive-pr | The column each stage moves the card to, for a board with custom columns. An entry overrides one stage and keeps the rest; a stage outside this set, or a value that is not a status id (letters, digits, `-` and `_`), only warns and moves nothing |

From the repository root, `bun "<plugin>/shared/orca-board.ts" [in-progress|in-review|completed] [--pr <number>] [--unread] [--comment <text>]`
moves the card by hand, `<plugin>` being the installed plugin's directory.
The stage is written with a hyphen there, as Orca's default column is named.

## `work_batch`

How `work-batch` sizes and ranks a batch of small issues for one pull
request. The labels it reads come from the sections above: the batchable
sizes and label roles from `issue_tracker.labels`, the repository, type and
context labels from `review`, the labels that name an area from
`do_item.agents.codearea_areas`, and the catalog's flags from
`drive.change_areas_catalog`.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `work_batch.point_budget` | whole number ≥ 1 | `16` | work-batch | The main limit: the points a batch may cost. `--budget` overrides it for one run |
| `work_batch.size_points` | map from batchable size to a whole number ≥ 1 | `{xs: 1, small: 2, medium: 6}` | work-batch | What each batchable size costs. Its keys must be exactly `issue_tracker.labels.batch_sizes`; set it whenever those differ from the default sizes |
| `work_batch.max_items` | whole number ≥ 1 | `6` | work-batch | The item limit: how many issues one review round holds. `--limit` overrides it for one run |
| `work_batch.solo_flags` | list of labels | none | work-batch | Labels added to the solo-only flags, which are otherwise derived: `issue_tracker.labels.hitl` and its facets, `issue_tracker.labels.manual_ops`, and every catalog area's `tracker.flags`. No setting removes a derived one. The flags are one rule over the item's labels, matched as [rule matchers](protocol/rule-matchers.md) say |
| `work_batch.sizes` | list of sizes | none: where the label taxonomy has a size group, the size facet's values; otherwise the labelling-gap report for issues with no size is off, and the known sizes are the batchable sizes and `review.taxonomy.sizes` | work-batch | Every size, batchable or not, each a size value or the label of one. Where the label taxonomy has a size group, work-batch reads the size facet: the pool is the issues whose size is batchable, and an issue with no size or no priority is a labelling gap, with no list needed. Without a size group, it reads size labels: the list lets an issue with no size label be told from one too large to batch, and two sizes on one issue be caught, and without it a size label named nowhere (a `large` the repository never lists) is not recognised as a size. Must include every batchable size; `review.taxonomy.sizes` is always added to it |
| `work_batch.ranking.sizes` | map from batchable size to a whole number ≥ 0 | `{xs: 2, small: 1, medium: 0}` | work-batch | The score of each batchable size; a size it leaves out scores 0 |
| `work_batch.ranking.provenance` | whole number ≥ 0 | `3` | work-batch | The score of the follow-up label (`issue_tracker.labels.followup`) |
| `work_batch.ranking.shared_area_label` | whole number ≥ 0 | `1` | work-batch | The score of each shared area label an issue carries |

`dispatch` reads `work_batch.size_points`, `point_budget`, `max_items` and
`solo_flags` to form fixed batches of served items. An urgent item, and one
with no priority, which the proposal holds back as a labelling gap, never
joins a fixed batch; a member whose priority is cleared after the batch is
formed is left for its own pickup by the batch's pass. When fewer than two
members remain, whether such a member may be the one the pass starts is
`dispatch.missing_priority` as the dispatcher read it from the default
branch: the batch's launch record carries that value, and the pass hands it
to its proposal rather than reading the workspace's configuration. The most expensive
batchable size (`medium` by default; none when every size costs the same) needs
a person's verdict to stay in a batch, so it never joins a fixed batch: such an
item is picked up on its own, with no question, and the other items go on as
the batch. When fewer than two remain, each is its own pickup. A member that
reaches that size after the batch is formed, or whose size no longer fits a
batch, is left out the same way by the batch's pass. A run with a person at the
keyboard still asks for the verdict.

An unknown field in `work_batch` or `work_batch.ranking` is refused. The
[work-batch README](skills/work-batch/README.md) explains the budget, the
ranking and the solo-only flags.

## `file_issue`

How `file-issue`'s weekly sweep (`check-fields.ts check --yes`, in
[the file-issue skill](skills/file-issue/SKILL.md#check-the-open-issues))
treats an open issue outside triage that lacks a type, a priority or a size.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `file_issue.sweep.move` | `true` or `false` | `true` | file-issue | The check of one issue as it is opened (`check-fields.ts check --issue`) follows this setting too. Whether the sweep moves each such issue not yet started back to `triage`. `false` is for a lane where only a person may move a ready issue back: the sweep posts its comment, with its marker, and leaves the issue in its state. The issue then stays in every later listing, so one that already carries the marker for what it lacks is passed over before the 50-a-run budget is counted, and is never commented on twice. Run it with `check-fields.ts check --yes --position <file>`, the file kept between runs, so each run resumes where the last one left off in creation order and a population past the read cap of 20 pages of 100 is reached in turn; without the option every run reads from the oldest issue |

An unknown field in `file_issue` or `file_issue.sweep` is refused.

## `routing`

Which [complexity tier](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
which model and which effort the agent that implements an item runs on: its
[route](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), derived
from the item's work type, its size, its labels and the change-area catalog
by rules kept here as data. Routing is opt-in: without a `routing` section,
do-item derives and prints each route and applies none, so a repository sees
what the rules would choose before it turns them on. `routing: {}` declares
the section and accepts every default; a `routing` key left empty (YAML's
null) reads as absent. No route writes a model or a tier onto the issue. In
this version do-item prints the route and forwards it only in a pass
`jig dispatch` started, whose prompt carries the `route: rules` line: there
the implementer it delegates to runs on the route's model and effort, and
the pass itself keeps the agent's own
([design](https://github.com/jig-harness/jig/blob/main/design/agent-routing.md)).

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `routing.complex_flags` | list of labels | `[has-migration, api-change, dpa-relevant]`, the sensitivity names `decide` uses | do-item | Labels that make an item `complex` at any type and size, matched as [rule matchers](protocol/rule-matchers.md) say: one the item carries, or one an area it seeds (through `do_item.agents.codearea_areas`, and their `impliedBy` closure) declares under `tracker.flags`. `[]` turns the rule off. A catalog that is declared and cannot be read is taken to carry one. To force the complex tier without a sensitivity, name a flag whose only meaning is that — one that fires no review, gate or promotion block and is outside the applicable `routing.raise.flags` (or a catalog area's `tracker.flags` where `routing.raise.flags` is `catalog`) — and list it here; the route record names it as the reason for the tier where it is the first matching entry in this list |
| `routing.types` | map from a work type to `{tier, effort}` | The table below | do-item | Each type's effort (`low`, `medium`, `high`, `max`), and a tier (`simple`, `standard`, `complex`) that replaces the [complexity table](#the-complexity-table)'s for that type; a complex flag still sets `complex`. An entry overrides single fields and keeps the rest of the row; a type outside the default list must set both. `execution` and `strategic`, the tier names of earlier releases, read as `standard` and `complex`. Refused: an entry for a type outside `issue_tracker.types`, an entry for `unknown`, and a value outside the lists |
| `routing.pickup_tiers_by_size` | map from `xs`, `s`, `m`, `l` or `xl` to `simple`, `standard` or `complex` | The type override or the table below | do-item, dispatch | Sets the pickup tier for a known type and a matching issue size. For an issue tracker with an Effort size field, `{xs: simple, s: simple}` makes those sizes simple for known types without an explicit tier. Unlisted, missing and unrecognized sizes use the existing type and table rules. Complex flags still force `complex`. Hosted pickups read these rules and their tracker facets from the offered base commit |
| `routing.raise.flags` | list of labels, or `catalog` | `catalog`: every flag the catalog's areas declare under `tracker.flags` | do-item | Flag labels that move the effort up one step, matched as [rule matchers](protocol/rule-matchers.md) say |
| `routing.raise.sizes` | list of sizes | The known sizes (the size facet's values where the label taxonomy has a size group, with `work_batch.sizes`, else `issue_tracker.labels.batch_sizes`, and `review.taxonomy.sizes`) outside `issue_tracker.labels.batch_sizes`; `[large]` where that leaves none | do-item | Sizes that move the effort up one step, matched as [rule matchers](protocol/rule-matchers.md) say: against the item's size facet where the repository has one, else against its labels. A batchable size never raises by default |
| `routing.raise.reviews` | `true` or `false` | `true` | do-item | Whether an area with a mandatory review (`review.skills` naming a skill) among the areas the item's labels reach through `do_item.agents.codearea_areas`, and every area their `impliedBy` closure adds, moves the effort up one step |
| `routing.models` | map from a runtime (`claude-code`, `codex`, or any other runtime name) to `{simple, standard, complex}`, each a model the runtime takes: a [family alias](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) or any other model identifier, which for a runtime with a list of families must have its tier declared in `routing.model_tiers` (or its older spelling `routing.family_tiers`) unless the list already names it (a family alias or a cataloged release ID such as `gpt-6.1-terra`) | `claude-code: {simple: sonnet, standard: sonnet, complex: opus}`, `codex: {simple: terra, standard: terra, complex: sol}` | do-item, drive-pr, dispatch | Where a complexity tier becomes a model: a route names a tier, never a model, and `drive.pass_model` set to a tier resolves here too (that field may also name a model directly). The dispatcher reads the row of the agent a session runs in, which the account's vendor picks: a repository names a model per runtime here, never an agent. A cell a row leaves out keeps its runtime's default; a runtime with no defaults names every tier, and a runtime with no row gets no model, its routes recorded and not applied. A compatible subscription Claude Code client receives the catalog ID for Jig's own defaults; an alias-only launcher keeps the selected alias. A pinned ID passes as written, and a provider account's pin or custom endpoint keeps its spelling. Its Agent tool and subagent roles take family aliases for open model fields. Codex receives the model the family names today (`terra` runs as `gpt-6.1-terra`), from the plugin's list of families (`plugin/shared/model-families.ts`). An explicit model ID is passed as written. A Codex pass of a drive with no model of its own runs on the `codex` row's `standard` model. The legacy keys `execution` and `strategic` read as `standard` and `complex`, and an `execution` model is also `simple`'s unless the row names `simple`; a row naming a legacy key and its new key with different models is refused. This row is the all-stages one; [`routing.stages`](#the-open-model-vocabulary) replaces a cell for one stage |
| `routing.model_tiers` | map from a runtime to a map from a model identifier or family alias to `{tier, reason}`, the tier one of M0's `scout`, `execution`, `strategic`, `judgment` | Each listed family's tier from the plugin's list | do-item, drive-pr, dispatch, review, work-batch | The M0 tier of a model the list does not name, which a route needs before it may use the model on a runtime that has a list of families (a runtime with none accepts any name), or of a listed family whose tier differs in this repository. Refused without a `reason`. The audit reports each surviving configured entry, not a list of live consumers: an all-stages entry may be inherited by a stage, and a stage entry is reported even before a launch reads it. Where `routing.family_tiers` declares the same model with the same tier, the `model_tiers` entry's reason is the one reported. [The open model vocabulary](#the-open-model-vocabulary) says how the layers combine |
| `routing.family_tiers` | the same shape as `routing.model_tiers` | none | do-item, drive-pr, dispatch | The older spelling of `routing.model_tiers`; its entries are read as that key's, and a configuration that sets only this one keeps its tier classification, but each selected model must now meet the [operand rule](#the-open-model-vocabulary), so a selection that starts with a dash or holds a control character is refused. One model declared under both keys with different tiers is refused |
| `routing.stages` | map from a stage (`pickup`, `rearm`, `followup`, `steward`, `work_batch`) to `{models: {<runtime>: {simple, standard, complex}}}`, each cell a model as in `routing.models` | none: the `pickup` stage runs on the `routing.models` row, and the `followup` and `steward` passes on its `standard` cell; a Claude Code drive pass (`rearm`) with no `--pass-model`, no `--model` on its pass command and no `drive.pass_model` reads only its own stage's standard cell and otherwise keeps `sonnet`, never `routing.models`. Work-batch keeps its current model selection until a `work_batch` row is set | do-item, drive-pr, dispatch, review, work-batch | One launch stage's model for a tier, in place of the all-stages cell. A cell a stage leaves out falls through to `routing.models` for a tier a route or setting names, except that a Claude Code drive pass with no `drive.pass_model` reads only its own stage's cell and otherwise keeps `sonnet`. The checks of `routing.models` apply to a stage's cells beside the row they replace. A `drive` row is the `rearm` stage's under a configuration-only name, read and stored as `rearm`; a mapping that names both `drive` and `rearm`, in one file or once the layers merge, is refused, naming `routing.stages`. [Where each stage reads its row](#the-open-model-vocabulary) says which pass reads which cell |
| `routing.subagents` | map from a role (`scout`, `review_standard`, `review_high_risk`, `ci_repair`) to a map from runtime to a complexity tier (`simple`, `standard`, `complex`) or model identifier | Each role preserves the caller's existing model selection when it has no entry for the runtime | do-item, drive-pr, review, work-batch | Selects a model for a field the delegated agent leaves open. A tier uses the current stage's cell, then `routing.models`, then the runtime default. A model identifier uses the same vocabulary and classification rules as the stage table. The `scout` role may also select a Scout family for read-only work. A drive pass on a provider account keeps the model its own pass command names when the harness cannot name a model on that provider (Claude Code, Codex): the `ci_repair` role never replaces it there, so CI repair runs on that model rather than a subscription-oriented alias. A Claude Code pass with an explicit command model also keeps that model when a custom endpoint or provider switch is set in the environment or in the account's or the checkout's Claude Code settings. A harness that names a model on a provider (OpenCode) refuses a role naming another provider and replaces the model with its own |
| `routing.efforts` | map from a runtime to a map from an effort to the runtime's name for it | Each effort as written | do-item, dispatch | Where a runtime spells an effort differently. A headless Codex launch takes its effort as `codex exec --effort <effort>` when its Codex is known to be 0.180.0 or later, the release that added the flag and deprecated the override; a headless pass whose caller names no Codex version reads the executable's `--version` (except on Windows). On an older or unidentified release, and in an interactive session (whose `codex` refuses `--effort`), it takes `-c model_reasoning_effort="<effort>"`. An isolated launch sends `max` as `xhigh` |

The families each runtime knows, with the tier
[M0's mappings](https://github.com/jig-harness/jig/blob/main/modules/M0-instruction-architecture/mappings.md)
give them:

| M0 tier | `claude-code` | `codex` |
|---------|---------------|---------|
| Scout | `haiku` | `luna` (`gpt-6-luna`) |
| Execution | `sonnet` | `terra` (`gpt-6.1-terra`) |
| Strategic | `opus` | `sol` (`gpt-6.2-sol`) |
| Judgment | `fable` (`claude-fable-5-2`) | `astra` (`gpt-6.3-astra`) |

### The open model vocabulary

The list of families above is the **default**, not an allowlist: configuration
maps any model identifier to an M0 tier, for the host and for a repository
(`routing.model_tiers`, one table per runtime, the same for every stage), and
names the model a tier runs on for the host, a repository and a stage
(`routing.models`, `routing.stages`). A subagent role can name a tier or a model
for each runtime (`routing.subagents`).

- **Naming a model.** `routing.models.<runtime>.<tier>` and
  `routing.stages.<stage>.models.<runtime>.<tier>` take any model the selected
  launch can pass to its runtime. Model values in
  `routing.subagents.<role>.<runtime>` follow the same operand rules. Use one
  word with no control, bidirectional-control or lone-surrogate characters, no whitespace, comma,
  semicolon or equals sign, and not beginning with a dash. Every declaration
  key must also be nonempty and hold no whitespace, comma, semicolon or equals
  sign. Beyond that, a `routing.family_tiers` key keeps the older grammar: it
  may begin with a dash or hold NUL or a lone surrogate. A
  `routing.model_tiers` key may also begin with a dash, but may not contain
  NUL or a lone surrogate. Selected values use the stricter operand rule, so a
  dormant legacy key can stay while a selection of the same string is refused.
  A
  declaration key, unlike a model value, may not be `__proto__`:
  the shared loader rejects that mapping key before routing
  reads it. For a runtime with a list (`claude-code`, `codex`) a name
  outside the list is **refused** until `routing.model_tiers.<runtime>.<model>` (the recommended spelling; the older
  `routing.family_tiers` supplies the same declaration) says which M0 tier it
  is, so a typo never routes silently; the message names
  that key. A runtime with no list accepts every name that meets the operand rule
  as written, and the checks below apply to a name once its tier is declared. A cataloged release ID
  (the pinned spelling of a known family) is accepted for a compatible CLI
  launch on either runtime without `model_tiers`: Claude Code and Codex both
  accept the release ID the family names. A delegated Agent-tool invocation
  is stricter on Claude Code: its open `model` field accepts only a family
  alias, so an exact identifier is refused before delegation rather than
  silently falling back. The same holds in both tables. A run's environment variable segment allows only letters,
  digits and single underscores, and is lowercased, so a model ID with a dot,
  a slash, a capital letter or a double underscore, or the runtime
  `claude-code`, cannot be a leaf override; set the parent key to a
  flow-style mapping instead. The model must also be declared when its
  runtime has a list of families, for example
  `JIG__ROUTING__STAGES='{steward: {models: {codex: {standard: my/model-1.2}}}}'`
  with
  `JIG__ROUTING__MODEL_TIERS='{codex: {my/model-1.2: {tier: strategic, reason: "pinned for this host"}}}'`.
- **Layers.** A host sets any of these keys in its [user file](#configuration-layers)
  and a repository in `.config/jig.yaml`; the layers merge cell by cell before
  the loader reads them, so the repository's value for a cell replaces the
  host's, and a cell only the host sets serves every repository. The merge is
  by the literal key: a host's declaration of `sol` and a repository's of
  `gpt-6.2-sol` both survive, and are refused if their tiers differ, so
  re-tiering an inherited declaration means using its exact key, spelling
  included. Two spellings of one family that survive in different layers
  (`routing.family_tiers.codex.sol` in one, `routing.model_tiers.codex.sol` or
  `gpt-6.2-sol` in another) must agree on the tier, so an override matches the
  full declaration path and every surviving spelling of the family. A
  `routing: null` in a higher layer resets the whole section to its defaults,
  protected declarations included; to keep inherited cells, omit the key. A run's
  `JIG__ROUTING__…` variable wins for the paths it sets. Layers combine by
  mapping: when both values at a path are mappings their cells merge, and
  otherwise the higher value replaces the lower whole, descendants included. So
  a leaf variable leaves the file layers' other cells in place, but a variable
  that sets a parent key to a non-mapping (`JIG__ROUTING__MODELS=null`) replaces
  everything below it, and the loader refuses a `null` only when it is the value
  that survives the merge. The paths `routing.model_tiers`, `routing.stages`
  and a stage's `models` map have dedicated null messages
  (`routing.models` accepts a null and restores the default rows); a null
  deeper down, such as a stage, a runtime's row or a tier's cell, fails the
  mapping or model-token check that field requires. A higher layer can replace
  any of these nulls with a value valid for the field (a mapping for a
  mapping-valued path, a model string for a model cell). The audit's
  `null_refused` check names exact paths and covers only `routing.model_tiers`
  and `routing.stages` of those discussed here; a stage's `models: null` is
  reported by the separate routing validation, which parses the repository file
  on its own, so it can flag that file's `null` where a higher runtime layer
  masks it and the loader accepts the merged result. A `null` only in the host
  file is outside both checks. A segment that ends in an underscore immediately before a `__`
  separator cannot be addressed by a variable, whether it is a model or a runtime
  name. An underscore inside a segment (`my_model`) works in either position. For a
  model, `JIG__ROUTING__MODEL_TIERS__CODEX__MODEL_`
  addresses the key `model_` and can take the whole `{tier, reason}` mapping,
  while appending `__TIER` addresses `model._tier` instead; set an affected model's
  whole entry as a mapping. For a runtime named `custom_` holding the model `model`,
  the variable `JIG__ROUTING__MODEL_TIERS__CUSTOM___MODEL` splits into `custom` and `_model`
  (a literal key `custom___model` in a file is a different, valid key), so set
  `JIG__ROUTING__MODEL_TIERS__CUSTOM_` to the whole runtime mapping, with the model
  entries inside it. Likewise set such a runtime's
  whole row under `routing.models` or a stage's `models` table as one mapping.
- **Precedence.** For a stage, a runtime and a tier, the first of: the stage's
  cell (highest layer that sets it), the all-stages `routing.models` cell
  (highest layer that sets it), the runtime's default. A stage's cell is
  more specific than the all-stages one whichever layer set each, so a host
  that sets the steward's model in its user file has it in every repository
  unless a higher layer overrides that cell or resets a section that contains it.
- **`routing.family_tiers`** is kept: its entries are read as
  `routing.model_tiers` entries, and a configuration that sets only it keeps its
  tier classification and precedence; selecting a model follows the
  selected-model rules above, which refuse some strings (one starting with a
  dash, for example) that were accepted before. The two keys are one table; a model declared under both
  with different tiers is refused.
- **Where each stage reads its row.**
  - `pickup`: do-item's route (`do-item determine_route`), interactive or
    dispatched, selects the model for the item's tier from the `pickup` row, else
    `routing.models`; the route's reasons name the configured key that
    supplied the model, as written (`routing.stages.pickup.models.codex.complex`
    or `routing.models.codex.strategic`), or the runtime default it fell back
    to (`the default for codex`).
  - `rearm`: a drive the dispatcher starts (a re-arm, a takeover, a
    re-drive) runs as this stage. Each tier its passes resolve (the
    `drive.pass_model` or `--pass-model` tier, a Codex pass's standard tier)
    goes through the `rearm` row first, and with no `drive.pass_model` a
    Claude Code pass runs on the row's `claude-code.standard` cell where it
    sets one, before the `sonnet` default. The driver log's `pass model:`
    line names the field. The stage comes from the `DRIVE_PR_ROUTING_STAGE` variable, which the driver reads when it is set to a stage's name, so a drive started with it inherited selects that row too; with it unset a drive runs as no stage.
  - `followup`: a follow-up's pass runs on the standard tier for the
    admitted account's runtime: the row's `standard` cell, else
    `routing.models`' `standard` cell, else the runtime's default (`sonnet`
    on Claude Code, `gpt-6.1-terra` on Codex). A runtime with none of these
    (a harness whose runtime has no default row and no configured cell)
    keeps the agent's own model. The model is chosen when the follow-up
    record is created and stored in it, so a retry replays the stored model.
  - `steward`: the steward runs on the standard tier, chosen as a
    follow-up's is, and likewise keeps the agent's own model where no cell
    names one. A repository or host that wants another model for it sets
    `routing.stages.steward.models.<runtime>.standard`; the steward reads no
    other tier's cell.
  - `work_batch`: when the row is declared, a dispatched batch uses the
    admitted runtime's standard tier. The row can be empty to use
    `routing.models` or the runtime default. An interactive batch can resolve
    the same model for a new session.
  - For `followup`, `steward` and `work_batch` the dispatcher reads `routing`
    from the repository's `.config/jig.yaml` on its default branch, laid over the
    dispatching host's [user file](#configuration-layers) and under the
    dispatcher's own `JIG__ROUTING__…` variables, so a host sets these
    stages' models for every repository it dispatches and a repository's
    cell overrides the host's. No other field is read from the host's
    layers, and no `JIG__` variable outside `routing`. A routing section
    that does not read, the host's user file included, leaves a follow-up
    on the agent's own model, with the reason on its launch, and holds
    steward and batch launches with the reason. A fault in the host's
    routing affects every repository the host dispatches.

For example, set a tier for ordinary review lenses and name a model for
read-only scouts. Each model choice applies to the runtime named in its entry.

```yaml
routing:
  stages:
    work_batch: {}
  subagents:
    review_standard:
      codex: simple
    scout:
      claude-code: haiku
```

Loading `routing.subagents` refuses unknown roles and unclassified model
identifiers on runtimes with a catalog. Scout families are limited to the
`scout` role. A configured role cell takes precedence over stage and global
cells when it names a model directly.

Loading `routing.models` and `routing.stages` refuses, for a runtime with a
list, a model outside it whose tier neither `routing.model_tiers` nor `routing.family_tiers` declares. It
also refuses: any tier mapped to a Scout model (`haiku`, `luna`), by default or by
configuration, where the runtime has a catalog that identifies it (a runtime without one can use the name `luna` undeclared, while routing a model an explicit declaration classifies as `scout` is refused on any runtime), which no `routing.model_tiers` or `routing.family_tiers` entry
waives, since M0 keeps that tier read-only (an implementer may still hand it
simple sub-steps); and a row in which a stricter complexity tier runs on a
model of a lower M0 tier than a lighter one (a stage's cells are checked
beside the row they replace; the check skips a pair when either model has no classification). A Judgment model (`fable`, `astra`) is no
tier's default and is accepted where a repository configures it; the audit
reports each such mapping.

Refused besides: an unknown field in `routing`, `routing.raise` or a
`routing.models` row, a name that is more than one word (it would not read
back from the route record), and, where the repository has a
[label taxonomy](#issue_tracker) its label lint accepts, a declared raise
list naming a label the taxonomy does not declare. A default list is never
refused: a default label no item carries raises nothing. A refused
`routing` section stops do-item and says why; it is never read as absent.

### The complexity table

| The item | Tier |
|----------|------|
| a `spike`, or any item carrying one of `routing.complex_flags` | `complex`, at any size |
| a `bug`, an `improvement` or a `feature` | `standard` up to M, `complex` from L |
| a `task`, the mechanical type | `simple` up to L, `standard` at XL |
| an `unknown` type | `complex` |

The type and the size are the issue's
[facets](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md). A size
reads as its step whatever its spelling (`xs`, `s` or `small`, `m` or
`medium`, `l` or `large`, `xl`), a `size:` prefix included; an item with no
size, or one the table does not know, reads as M.

### The effort table

| Field | `bug` | `feature` | `improvement` | `task` | `spike` |
|-------|-------|-----------|---------------|--------|---------|
| `effort` | `medium` | `high` | `medium` | `low` | `high` |

An item whose type is `unknown`, or whose type has no row while `routing`
is undeclared, takes the `complex` tier and the highest effort any row
names, each default type's default row included, so an override that
lowers one type cannot lower it.

The raises, each class moving the effort up one step at most once however
many labels of the class the item carries, in this order: a flag label, a
mandatory review, a size label, and the human-in-the-loop label
(`issue_tracker.labels.hitl`) or one of its facets, counted once even where
the catalog also lists it as a flag. A catalog that is declared and cannot
be read is taken to flag the item where `routing.raise.flags` is `catalog`,
and to hold a mandatory review where `routing.raise.reviews` is on. The
effort stops at `max`, and a raise never moves the tier: a type that keeps
needing `max` is a row a person moves to a stricter tier, or a flag a
person adds to `routing.complex_flags`, with the route records showing it.

## `fleet_health`

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `fleet_health.config` | path, relative to the root or absolute | `.config/fleet-health.yaml` | drive-pr | The fleet-health settings file, described [below](#the-fleet-health-file) |
| `fleet_health.snapshot_dir` | folder; `~` is expanded, relative paths resolve against the root | `~/.local/state/jig/dashboard` | drive-pr | Where the fleet-health snapshot is read from. `DEV_DASHBOARD_DIR` overrides it |

### The fleet-health file

The fleet-health sensor (`drive-pr`'s `fleet-health.ts`, and the
`fractal-metrics.ts` ledger and baselines) compares a window's *ceremony*
(review rounds, follow-ups, delivery-process issues) with its *progress*
(merged product work, closed acceptance criteria, accepted epics) and raises
suspicions when one outweighs the other. Its definitions and thresholds are
the repository's, in their own file, because a built-in threshold nobody
chose would be a confident answer to an unasked question. So this file is
stricter than the overlay: it must exist for the sensor to run, every key
below marked required must be present, and an unknown key is an error.

| Field | Type | Required | What it does |
|-------|------|----------|--------------|
| `version` | `1` | yes | Schema version |
| `window.days` | whole number, 1–366 | yes | Default window length in days (`--days` overrides it) |
| `progress.product_areas` | non-empty list of distinct change-area keys | yes | Change areas whose merged work counts as product progress |
| `progress.weights.merged_product_pr` | number ≥ 0 | yes | Progress units per merged pull request in a product area |
| `progress.weights.criterion_closed` | number ≥ 0 | yes | Progress units per closed acceptance criterion |
| `progress.weights.epic_accepted` | number ≥ 0 | yes | Progress units per accepted epic |
| `ceremony.free_rounds` | whole number ≥ 0 | yes | Review rounds per pull request that count as normal, not ceremony |
| `ceremony.weights.rounds_beyond_free` | number ≥ 0 | yes | Ceremony units per review round beyond the free ones |
| `ceremony.weights.followups_minted` | number ≥ 0 | yes | Ceremony units per review follow-up issue filed |
| `ceremony.weights.sdlc_issues_opened` | number ≥ 0 | yes | Ceremony units per issue opened against the delivery process itself |
| `ceremony.weights.drive_rearms` | number ≥ 0 | no; default `1` | Ceremony units per re-arm event in the pull request's drive ledger, inside the report window |
| `ceremony.unmeasured` | map from unit name to reason | yes (may be `{}`) | Ceremony the sensor cannot measure, each with the reason stated |
| `signals.stuck_epic.days` | whole number, 1–366 | yes | Days without activity before a started epic counts as stuck |
| `signals.tail_blocked.done_share` | number 0–1 | no; default `0.8` | Share of an epic's children (abandoned ones left out) that must be delivered for it to count as tail-blocked |
| `signals.tail_blocked.max_open` | whole number ≥ 1 | no; default `2` | Most children that may still be open on a tail-blocked epic |
| `signals.ceremony_ratio.suspect_at` | number ≥ 0 | yes | Ceremony-to-progress ratio at which an epic is suspected |
| `signals.ceremony_ratio.high_at` | number ≥ `suspect_at` | yes | Ratio at which the suspicion is high. An epic with ceremony and no progress is raised at maximum severity |
| `signals.ceremony_ratio.min_ceremony` | whole number ≥ 1 | yes | Least weighted ceremony before an epic can be raised at all |
| `signals.followup_depth.suspect_at` | whole number ≥ 1 | yes | Follow-up chain depth (a follow-up of a follow-up …) at which a pull request is suspected |
| `signals.followup_depth.max_walk` | whole number, 1–20 | yes | Deepest chain walked |
| `signals.delivery_system_share.suspect_at` | number 0–1, or `null` | yes | Share of merged change in delivery-system areas at which to raise; `null` reports it without raising |
| `signals.review_carousel.min_rounds` | whole number, above `ceremony.free_rounds` | yes | Reviewed heads at which a pull request can be a review carousel |
| `signals.review_carousel.high_rounds` | whole number ≥ `min_rounds` | yes | Reviewed heads at which the suspicion is high |
| `signals.review_carousel.min_post_review_share` | number 0–1 | yes | Share of the change made after review began that marks a carousel |
| `lifecycle.cooldown_days` | whole number ≥ 0 | yes | Days a suspicion that a diagnosis comment closed stays closed before it can be raised again |
| `labels.epic` | label, or `null` | no; default the overlay's epic label (`issue_tracker.labels.epic` or `review.taxonomy.epic_label`), else `epic` | Label marking an epic |
| `labels.followup` | label, or `null` | no; default the overlay's explicitly declared follow-up label (`issue_tracker.labels.followup` or `review.taxonomy.provenance_label`); explicit `null`, or no label declared in either file, means follow-ups are not measured | Label marking a review follow-up |
| `labels.delivery_system` | label, or `null` | no; unset means not measured | Label a delivery-system change area and its issues carry |
| `labels.repositories` | list of labels | no; default the overlay's `review.taxonomy.repos`; none declared means orphan-risk is not measured | Labels that name a repository; an epic carrying none of them, with no children, project or owner, is an orphan risk |
| `ledger.label` | label, or `null` | no; default `labels.followup` | Label of the debt ledger `fractal-metrics.ts` reports |
| `ledger.project` | tracker project, or `null` | no | A project whose issues also belong to the ledger |
| `ledger.closed_state_types` | non-empty list of state types | no; default `[completed, canceled, duplicate]` | Tracker state types that close a ledger issue |
| `merge_conflicts.coverage_floor` | number 0–1 | no; default `0.9` | Minimum observed share of the scoreboard’s forge-listed merged PR cohort before `drive-pr` judges `merge_conflict_share`; unknown PRs must also leave both whole-cohort bounds at the same verdict |
| `baselines.<metric>.value` | number | per baseline | A recorded baseline for one scoreboard metric |
| `baselines.<metric>.source` | `{file, needle}` | no | The document recording that number and a substring that must still appear in it, so a stale baseline is caught |

Re-arms are read from the trusted forge ledger even on pull requests with no
review rounds. An unreadable ledger or one written before event history was
recorded leaves a report gap. The obsolete `drive_rearms` entry in
`ceremony.unmeasured` is ignored. Handoff narratives do not record a dated
history, so handoffs remain unmeasured. A ratio is called a lower bound only
when `ceremony.unmeasured` contains other units.

`baselines.merge_conflict_share.value` records the share of observed merged pull requests that met a conflict, using the scoreboard’s PR window. Replay of the PR’s own merge ancestry and this clone’s live events establish conflicts. A clean observation additionally needs complete replay coverage and a forge timeline without force-pushes; silence in the live record does not establish it. The report states the unknown share and whole-cohort bounds, and withholds a verdict when their endpoints disagree. The default coverage floor keeps older fleet-health files readable.

Beside `stuck-epic` the sensor reports an **epic census** of the started epics,
read-only and never commented on an epic: `finished-but-open` (every child
closed, the epic open; it replaces `stuck-epic` for that epic),
`tail-blocked` (at least `signals.tail_blocked.done_share` delivered with at
most `signals.tail_blocked.max_open` children open; canceled and duplicate
children are left out of the share) and `orphan-risk` (no children, no
project, no assignee and none of `labels.repositories`). Each states that
closing an epic requires an accepting acceptance verdict or a recorded waiver.

The team key comes from `issue_tracker.team` and the change-area catalog from
`drive.change_areas_catalog`. The signal lifecycle and what a diagnosis
comment looks like are described in the header of
`harness:skills/drive-pr/fleet-health.ts`.

## `verify`

The [evidence record](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
(`shared/evidence.ts`): a check run through it is recorded against the exact
tree it ran on, with its exit, the test counts from its JUnit report and the
start and end of its output, so a claim that the check passed points at a run.
`bun <plugin>/shared/evidence.ts run -- <command>` records a run and
`bun <plugin>/shared/evidence.ts list` prints the records for the tree as it is
now; the script's header lists every flag. The `verify` skill, once built,
reads the same fields. Records and their output never leave the machine, and
only their owner can read them; the short block the script prints names the
command by a display name, never by its arguments, and gives the report's
counts, never its suite or case names. An unknown field in `verify` is
refused.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `verify.store` | folder; `~` is expanded, relative paths resolve against the root | `~/.local/state/jig/evidence` | evidence (`shared/evidence.ts`; the `verify` skill when built) | Where the records are kept: `<store>/<repository>/<tree hash>/<command hash>/<run id>.json`, with the full output beside each; `<repository>` is the clone's folder name and a hash of its Git directory, so two clones of one name keep apart. A machine-local store: deleting it costs a re-run, never a decision, so it usually belongs in the user file. A folder inside the repository must be one Git ignores, or each run would change the tree it records |
| `verify.output_lines` | whole number ≥ 1 | `60` | evidence (`shared/evidence.ts`; the `verify` skill when built) | How many lines from the start and from the end of the output the record keeps |
| `verify.timeout_minutes` | whole number from 1 to 35791 (the longest a timer holds) | `30` | evidence (`shared/evidence.ts`; the `verify` skill when built) | The deadline of a run that `--timeout` does not set; a run that reaches it is ended with its whole process tree and recorded as timed out, never as a pass or a failure |
| `verify.retention_days` | whole number ≥ 1 | `30` | evidence (`shared/evidence.ts`; the `verify` skill when built) | How long records are kept. Checked when a record is written; removing older records is to be a kind of the resource collection runner ([`gc`](#gc)), which does not collect them yet, so until then nothing is removed |

## `reflection`

Session reflection ([reflect](skills/reflect/README.md) and
[review-reflections](skills/review-reflections/README.md)). The section's
presence in any layer turns reflection on; without it, the journal takes no
notes and no skill asks for a reflection. Since every repository writes to the
same store, it normally lives in the user layer (`~/.jig/jig.yaml`), which
turns reflection on for every repository on the machine; a repository's own
file can turn it on for everyone working in it, override the store, or turn it
off with `enabled: false`. The [dispatcher](README.md#the-dispatcher) reads the
section for each repository it ticks, the repository's layer from its default
branch as it reads its `dispatch` section, and records each
[reflection class](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#reflection-class) that recurs on the
repository.

```yaml
reflection:
  path: ~/.jig/reflections
```

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `reflection` | mapping | Reflection is off | reflect, review-reflections, drive-pr, resolve-review-comments, do-item, dispatch | Its presence turns reflection on |
| `reflection.enabled` | `true`, `false` | `true` when the section exists | reflect, review-reflections, drive-pr, resolve-review-comments, dispatch | `false` turns reflection off: in a repository's file for that repository, or `JIG__REFLECTION__ENABLED=false` for one run |
| `reflection.store` | `filesystem`, `notion`, `github`, `command` | `filesystem` | reflect, review-reflections, dispatch | Which store answers: the [filesystem store](skills/reflect/README.md#filesystem-store), the [Notion store](skills/reflect/README.md#notion-store), the [GitHub store](skills/reflect/README.md#github-store), or `reflection.command` |
| `reflection.path` | folder; `~` is the home directory, a relative path is the repository's | `~/.jig/reflections` (under `JIG_HOME`) | reflect, review-reflections, dispatch | The filesystem store's folder |
| `reflection.command` | a command line, or a list of words | **Required** with `store: command` | reflect, review-reflections, dispatch | The reflection store, where `reflection.store` is `command`: it keeps the findings sessions record with the reflect skill. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. See [the store contract](skills/reflect/README.md#the-store-contract) for the operations and their guarantees. |
| `reflection.notion.database` | a Notion database id, or a link to it | **Required** with `store: notion` | reflect, review-reflections, dispatch | The database `notion-store.ts init` created. The integration's secret is read from the `NOTION_TOKEN` environment variable, never from a file |
| `reflection.github.repository` | `owner/name` | **Required** with `store: github` | reflect, review-reflections, dispatch | The repository whose issues hold the reflections, often a private one kept for them. Requests go through `gh`, signed in as it is; the account needs write access, and the repository a `jig-reflection` label (`check` names the command that creates it) |
| `reflection.journal` | file path | `<git-dir>/jig/reflection-journal.jsonl` | reflect, resolve-review-comments | The worktree's journal; a path git would track, or a file it already tracks, is refused. Parking still uses it when the section says `enabled: false` |
| `reflection.classes` | list of class entries | empty | reflect | Class names to reuse, each with a `slug`, a `shape` and an optional non-empty text `source` |
| `reflection.classes_from` | local YAML or JSON file path | unset | reflect | A top-level list of class entries, at most 500 and in a file of at most 256 KiB. A `.json` file is parsed as JSON, any other as YAML. Paths expand `~` to the home directory and resolve relative to the repository root; a URL, a network share path (`\\host\share`, `//host/share`), a path with a NUL character and a path whose last component is a link are refused |
| `reflection.escalate_after` | whole number, at least 1 | `3` | reflect, review-reflections | The recurrence count at which a class is escalated to one tracker issue |
| `reflection.timeout_sec` | whole number of seconds, at most 86400 | `120` | reflect, review-reflections, dispatch | The deadline for one store operation; `list` and `diagnose` get five times as long |
| `reflection.mode` | `quick`, `comprehensive` | `quick` | reflect | The reflection's default depth: what went wrong only, or also what worked and what could improve |

Use the [class vocabulary](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#class-vocabulary) to share class names
across repositories or to reuse a class before the first finding is stored.
Each entry's `slug` uses lowercase letters and digits in hyphen-separated
groups. Its `shape` is a non-empty description on one line and `source` can
name the reference it came from.

```yaml
reflection:
  classes_from: ~/.jig/reflection-classes.yaml
  classes:
    - slug: missing-guard
      shape: A required check is absent from a reusable workflow.
      source: Team reflection register
```

`reflect gather` combines vocabularies from the user, repository and
environment layers. For duplicate slugs, the higher layer supplies the whole
entry. Within a layer, an inline entry takes precedence over the file.
Missing or unreadable files produce a warning and gathering continues.
Malformed entries, a slug repeated within one list and invalid YAML or JSON are configuration errors; so is a list over the entry limit, while a file over the size limit is a warning and is not read. Only `reflect gather` validates and reads the vocabularies, so a mistake in a vocabulary entry or file never stops the journal or the review of stored findings. The configuration check validates the merged setting and does not read the vocabulary files. Every command's settings reader still loads and parses all configuration layers, so a configuration layer that cannot be parsed at all stops every command, vocabularies aside.
A seed's shape supplies the example, and the store still supplies the
finding count. When a store read fails, `store_error` reports the failure
and any available seeds appear with zero findings. Escalation and review
count actual findings.

Escalation reads `issue_tracker.labels.pattern_prefix` (a class's issue is
labelled `<prefix><class>` and carries an owner marker, a
`Jig owner: <owner>` line with the owner percent-encoded, in its
description, which the lookup requires) and `issue_tracker.file_command`.

## `changelog`

Change notes and the changelog ([changelog](skills/changelog/README.md)). The
skill is on in a repository whose **own** `.config/jig.yaml` sets
`changelog.file`; without it every command says `not configured` and writes
nothing, and no skill asks for a note. Every field is repository-only, and the
skill reads the whole section from the repository's file alone: a value from the
user file or from a `JIG__CHANGELOG__*` variable is refused, never merged, so
neither can turn the skill on, or change what it enforces, in a repository that
did not adopt it. The branch check reads the section from the branch it compares
with (`git show <base>:.config/jig.yaml`), not from the branch's own tree, and
checks a branch that edits it against the section it proposes as well.

```yaml
changelog:
  file: CHANGELOG.md
  release_paths: [src/]
  version:
    files:
      - { path: package.json, key: version }
```

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `changelog.file` | path of a file, relative to the root | **Required** for one product (absent with no `changelog.products`, the skill is off) | changelog | The changelog for a single-product repository. Setting it (or `changelog.products`) turns the skill on. Cannot be set beside `changelog.products`. It must exist; the root itself, a folder path (`docs/`) and a path with a `..` segment are refused |
| `changelog.format` | `keep-a-changelog`, `common-changelog` | Detected from the file: an `## [Unreleased]` heading or a link to keepachangelog.com is Keep a Changelog, a link to common-changelog.org is Common Changelog; anything else, an empty file included, is refused with a request to set the field. A Common Changelog file holds only its title and its releases, so it cannot name its format: set the field for it | changelog | The changelog's format: which change types a note lists, whether it has an Unreleased section, how an entry ends, and which format's rules `lint.ts` holds the whole file to |
| `changelog.notes_dir` | folder, relative to the root | `changes` | changelog | The folder of change notes: the Markdown files directly in it, other than its `README.md`. The root itself (`.`, `./`) is refused |
| `changelog.version` | `{ files: [{ path, key }] }` or `{ tags: true }` | Derived: `package.json` `version`, `pyproject.toml` `project.version` (else `tool.poetry.version`) and `Cargo.toml` `package.version`, each only where it sits at the root and holds a written version; none left is an error asking for the field | changelog | Where the released version lives. `files`: JSON, TOML or YAML files each with the dotted `key` that holds the version (a plain `VERSION` file takes no key); all must agree. `tags`: the version is the changelog's newest release heading, before the first release the highest `<tag_prefix>x.y.z` tag, else `0.0.0` |
| `changelog.products` | mapping of `<name>` to product configuration (`file`, `tag_prefix`, optional `format`, `version`, `first_version`, `held`, `release_paths`, `exclude_paths`, `note_paths`, `placeholders`, `unreleased`, `authors`, `consumer_actions`, `consumer_actions_record`) | Unset (single-product mode via `changelog.file`) | changelog | Releases several products independently from one repository, each with its own changelog, tag prefix, version source (defaults to `{ tags: true }`), `first_version`, `held` flag (when `true`, the product gets no release number or tag and its notes wait; a note naming both a held and an unheld product is released for the unheld one and rewritten in place to keep the held one), `release_paths`, `exclude_paths` (globs such as tests and documents excluded from `release_paths`), `placeholders` and `consumer_actions_record`. Cannot be set beside top-level `file`, `version`, `release_paths`, `note_paths`, `placeholders`, `tag_prefix` or `consumer_actions_record`. File paths, tag prefixes, version files and consumer-actions records must be distinct across products |
| `changelog.release_paths` | list of paths | `[]` | changelog | A change under one of these ships only in a release: its branch must carry a note that asks for one. A path ending in `/` is a folder; one without is that file or folder and what is under it, never another name that starts the same (`plugin` holds `plugin/x`, not `plugin-docs/x`). A file moved out of a path counts as a change to it |
| `changelog.note_paths` | list of paths | `[]` | changelog | A change under one of these must carry a note, with or without a release. Matched as `release_paths` are |
| `changelog.placeholders` | list of `{ files, from, to }` | `[]` | changelog | Text a file holds until the release knows its version: the release replaces `from` (one line) with `to`, with `{version}` filled in, in the files the `files` globs match. A glob that could match a file under `.github/workflows/` is refused |
| `changelog.after_version` | shell command | No command | changelog | Updates the files that repeat the version, such as a lock file, for the release commit. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. |
| `changelog.unreleased` | `write`, `wait` | `write`; `wait` with `release.push: pull-request` | changelog | Keep a Changelog only: whether a note without `release` is written under Unreleased after its own merge (`write`) or waits for the next release (`wait`), which saves a commit and a CI run per merge. `release.push: pull-request` refuses `write` |
| `changelog.authors` | `true`, `false` | `true` | changelog | Common Changelog only: `false` leaves the authors out of each entry |
| `changelog.tag_prefix` | text | `v` | changelog | What a version's tag puts before it |
| `changelog.release.push` | `direct`, `pull-request` | `direct` | changelog | How the release reaches the integration branch: the workflow template's `push` job pushes the release commit onto it (`direct`) or force-pushes it to `release.branch` and opens or updates the release pull request (`pull-request`, which refuses `unreleased: write`). The branch check reads it from the base to recognise a release pull request; `release-access.ts` checks what the mode needs of the branch rules; `release.ts --json` prints it for the workflow |
| `changelog.release.branch` | branch name | `changelog-release` | changelog | `pull-request` mode: the branch the release pull request comes from, regenerated from scratch on every push to the integration branch. A pull request from it is checked as a release pull request (the base's value counts); `release-access.ts` checks that the App can create and force-push it |
| `changelog.release.rerun_failed_gates` | nonnegative integer | `1` | changelog, dispatch | How many times `tag.ts --rerun` may re-run failed required checks on each releasing commit, using the workflow run attempt as its budget. `0` disables failed-check retries, and also makes the dispatcher's release decision offer no re-run and recommend **Tag it by hand**. Cancelled checks retain their single retry. Read from the integration branch's repository configuration |
| `changelog.release.tagged_by` | `workflow`, `person` | `workflow` | changelog, dispatch | Who creates a release's tag under the repository's release procedure: the workflow template's tag job (`workflow`), or a person (`person`). The dispatcher's release decision reads it: under `person` it offers no re-run of the failed gates and recommends **Tag it by hand**, whatever the releasing commit's checks say. Unset, the dispatcher recommends the re-run only for a version whose follow-up recorded it `failed` in the tag plan (or recorded no state), and `changelog.release.rerun_failed_gates: 0` offers no re-run either. The tag plan (`tag.ts`) lists the versions owed a tag either way, and `person` does not stop the workflow's tag job from tagging `ready` versions. Read from the repository's own configuration |
| `changelog.consumer_actions` | `true`, `false` | `false` | changelog | `true`: the branch check requires every breaking entry of a note the branch adds (one marked `**Breaking:**`, `**Breaking**` or `**Breaking.**`, in any case) to declare a [consumer action](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) with `**Consumer action:**`, `none` included ([the form](skills/changelog/README.md#consumer-actions)). It also refuses a near-miss marker (`**Consumer Action:**`, `**Consumer action**:`) and a `**Detect:**` with no declaration, which a repository with the field off reads as text. A declaration's form is checked wherever a note carries one, whatever this field says |
| `changelog.consumer_actions_record` | path of a file, relative to the root | No record | changelog | Where the consumer-actions record is derived: the JSON list of every consumer action the changelog's released sections declare, with its id. The release step rewrites it in the release commit, and the skill's `scripts/consumer-actions-record.ts --check` fails when the committed file is not what the changelog derives (`--write` regenerates it). Keep a Changelog only: Common Changelog appends a reference and authors to each entry, so the field is refused there. It may not be the changelog, a version file or a workflow, and a placeholder's globs may not reach it |

The integration branch is not a field of this section: it is
`repository.base_branch`, else the hosting service's default branch (in a CI
job from the event that started it; elsewhere from `origin/HEAD`, then
`gh repo view`). The branch check's comparison base is never
`repository.base_branch`; see
[the skill's scripts reference](skills/changelog/references/scripts.md#the-branch-check).

## `code_stats`

How the [code-stats](skills/code-stats/README.md) skill classifies the
repository's files. Every field is optional: without the section the skill
uses its built-in detection, the test files its test runners' configuration
names ([read before this section](skills/code-stats/README.md#test-runner-configuration):
jest, vitest, pytest, Gradle and Maven), and the default areas, and the
fields fix what those get wrong. Every field is repository-only. A value the skill
cannot use (an unknown kind, a malformed glob, an empty or repeated area
name, a value of the wrong type, an unknown key) is refused with a message
naming the field.

```yaml
code_stats:
  areas:
    - name: product
      description: The shipped applications and their packages
      paths: ["apps/**", "packages/**"]
    - name: content
      paths: ["content/**"]
      content: true
  default_area: production
  kinds:
    test: ["scripts/smoke-*.sh"]
  modules: ["apps/*", "packages/*"]
```

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `code_stats.areas` | list of `{name, description?, paths: [globs], content?: true or false}`; globs are relative to the root (`**`, `*`, `?`, `{a,b}`, `[...]`) | The default areas below | code-stats | What each file is for, in order: the first rule whose glob matches names a file's area. The list replaces the default areas whole. `content: true` makes YAML, JSON and other configuration files in that area count as data. A name holds no `/` |
| `code_stats.default_area` | area name | `production` | code-stats | The area of a file no rule matches; such a file counts as unclassified |
| `code_stats.kinds` | map of kind (`code`, `test`, `docs`, `config`, `data`, `generated`, `fixture`, `asset`, `vendored`, `other`) to a list of globs | none: built-in detection and the test runners' configuration | code-stats | Kinds checked before built-in detection and the test runners' configuration, in the order written; the first glob that matches decides |
| `code_stats.modules` | list of globs naming module folders | Detected from the [workspace manifests](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (pnpm, npm, Yarn or Bun workspaces, `go.work`, Cargo, Gradle, uv), else the top folders | code-stats | The module folders; a file belongs to the deepest one that holds it |
| `code_stats.classify_command` | shell command | none | code-stats | The last layer of code-stats' classification of the repository's files. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. See [the classify command](skills/code-stats/README.md#the-classify-command) for examples. |

The default areas, in order:

| Area | What it holds |
|------|---------------|
| `scaffolding` | AI agent scaffolding: agent instructions, skills, rules and agent tool settings |
| `ci` | CI pipelines: workflow and pipeline definitions |
| `build` | Build definitions and build tooling: the files of a dedicated build tool (see the build tool table) |
| `database` | Database schema and migrations, by the tool or convention that writes them (see the database table) |
| `ops` | Deployment and infrastructure: Terraform, Helm, Kubernetes, Ansible, containers and compose files |
| `tools` | Internal developer tooling that does not ship: tools/, scripts/, bin/, hack/ |
| `docs` | Documentation: docs/, doc/, root-level documents and licence files |
| `repo-config` | Repository configuration: root-level files that are not code (manifests, lockfiles, linter and editor settings) and the .github/ files no other area takes (CODEOWNERS, issue templates, dependency-update settings) |
| `production` | Everything no other area takes (the default area) |

The [skill's README](skills/code-stats/README.md#default-areas) lists each
area's paths, the build tools and the database conventions.

## `followup`

How the [followup](skills/followup/README.md) skill settles what a merge
still owes. Without the section the skill runs every core arm that applies
and the fixed authority table. The skill fetches the integration branch and
reads the section from its committed `.config/jig.yaml`, so a pull
request's own change to it does not decide that pull request's follow-up
or preview. An integration branch no active rule requires a pull request
on keeps the default branch's settings
([the rule](protocol/repo-commands.md)). When the branch cannot be fetched
or read, the follow-up stops and changes nothing; neither the working
tree's file nor one `JIG_OVERLAY` names answers for it. An unknown key, arm, act or
level is refused with a message naming the field, and so is a level that
would loosen the fixed table.

```yaml
followup:
  off: [workspace-board]
  authority:
    file-items: ask
  arms:
    - id: docs-site
      title: The documentation site
      when: [docs]                                 # change areas; absent: every merge
      instructions: .config/followup/docs-site.md  # read from the integration branch
    - id: ops-ledger
      check_command: bun scripts/ledger-check.ts   # read-only; prints a verdict JSON
    - id: verify
      skill: /team:verify                          # a skill from any source
```

**Repository arms** (`followup.arms`) are the obligations this repository
has after a merge and no other does. Each entry has:

| Key | What it holds |
|-----|---------------|
| `id` | The arm's name in the report and in `record`: lowercase words joined by hyphens, not the id of a core arm |
| `title` | What the report calls it; the id when absent |
| `when` | The change areas it applies to; absent, it applies to every merge. A merge that touches none of them reports the arm skipped with that reason, and change areas that could not be read skip no arm |
| `instructions` | A path from the repository root to an instructions (prompt) file the agent carries out. It is read from the integration branch alone, never the pull request's tree, so a pull request cannot rewrite the arm that follows it up; a path the integration branch does not hold is refused |
| `check_command` | A read-only command that reads the merge facts as JSON on standard input and prints one verdict, `{"verdict": "owed"\|"not-owed"\|"pending"\|"unread", "items": [...], "evidence": "..."}`. It runs as the integration branch's configuration names it (no environment variable replaces the arms), from a copy of that branch's tracked files, so a pull request's edit of the program it names never runs, with the copy added to `MISE_TRUSTED_CONFIG_PATHS` for the command when the existing paths can be read and the list can represent all the paths; never when that branch cannot be read or `followup.authority.read-only-checks` is not `own`, without the tracker and forge tokens, within 60 seconds (`JIG_FOLLOWUP_CHECK_TIMEOUT_SEC`) and 64 KiB of output; a run past either, any other exit, or output that is not a verdict is recorded `unread` with the reason, never `not-owed` ([contract](protocol/repo-commands.md)) |
| `skill` | A skill's slash command (`/team:verify`), from the repository, the user's home or an installed plugin, which the agent runs after the merge; a preview runs none |

An arm has an `instructions` file, a `check_command`, both (the check reads
the verdict, the instructions say what to carry out), or a `skill` alone.
An unknown key (a form the skill does not know), an arm with nothing to
run, an id used twice and an id of a core arm are refused. A repository arm
acts only within the fixed authority table: what it carries out is an act of
that table, and no arm widens it.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `followup.off` | list of core arm ids: `tracker`, `deferred-findings`, `out-of-tree`, `release`, `scaffolding`, `live-verification`, `next-step`, `workspace-board` | Every core arm that applies runs | followup | The core arms this repository does not run; each is reported as skipped, with this field as the reason. Repository-only |
| `followup.arms` | list of repository arms, each `{id, title?, when?, instructions?, check_command?, skill?}` | No repository arms: the core arms alone | followup | The repository's own arms, settled under the same record-and-settle rules as the core arms and placed before the next step; see the table above. Repository-only |
| `followup.authority` | map of act id (`tracker-status`, `file-items`, `read-only-checks`, `board-card`, `release-workflow`, `deploy-rerun`, `post-deploy-action`, `stop-driver`, `other-repository`, `origin-boundary`, `merge`) to a level (`own`, `ask`, `person`, `never`) | The fixed table ([the skill's README](skills/followup/README.md#authority)) | followup | Moves an act to a stricter level: `file-items: ask` makes the follow-up ask before it files. A looser level than the fixed table's is refused, so no value lets a follow-up merge, act in another repository or cross the origin-reference boundary |
| `followup.release_item_labels` | list of label names | No labels | dispatch | The labels the dispatcher files a release tracker item with, the item a release that still owes its tag gets. Name one of each group and category your label taxonomy requires, or the tracker refuses the item and the tick reports it unplaced |

## Procedure skills

The procedure skills (`review`, `fix-ci`, `github-actions`, `adr`, `descar`,
`docs`, `promote-memory`, `programmatic-execution`, `design-brief-builder`, `decide`,
`explain`, `red-team`, `resolve-conflicts`, `audit`, `jig`, `orchestrate`, `priorities`) detect
what they need from the repository; set a field only when detection picks
the wrong thing. `programmatic-execution`, `red-team`, `audit` and `jig`
read no field of their own; `audit` checks all the others, and `jig`'s bug-report
draft reads `repository.remote` and `issue_tracker.team` to know which of
the repository's names to replace. `red-team` reads a
document's kind from its frontmatter `type:` or its headings (`--kind`
overrides) and takes the agent command for its fresh runs on the command
line.

`orchestrate` adds no configuration fields. It uses the repository and host's
existing plan review surface, with chat review as the fallback, and keeps
each topic's record in an orchestration notebook, the host-local folder
`$JIG_HOME/orchestrate/<topic>/` (`~/.jig/orchestrate/<topic>/` by default).
The folder is named after the topic in lowercase Latin letters and digits
joined by hyphens, accents dropped (a topic with none of these is refused), and holds `state.md`, the current state rewritten whole, and
`journal/YYYY-MM-DD.md`, one append-only file a day (UTC). It is never
written inside a Git working tree: when the notebook's resolved destination
lies in one (`JIG_HOME` there, or a symbolic link into one), the skill
refuses the notebook and falls back to a plain file outside the repository.
Nothing in it depends on the agent tool that writes it. Fresh filing sessions
use the existing `file_issue` and `issue_tracker` settings; starting work on a
dispatcher host uses [`dispatch.identity`](#dispatch) and the host's configured
start procedure. Missing start configuration is a question for the person,
not an identity or command the session invents. Its
[procedure](skills/orchestrate/SKILL.md) names the runtime fallbacks.

`priorities` reads no field of `.config/jig.yaml`. It reads the
repository's `.config/priorities.yaml`, the host's individual priorities
file and weights file, and the dispatcher's newest ranking ([Priorities](#priorities)), and asks
`work-batch`'s eligibility mode, under that skill's own settings, which
issues may be batched.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `adr.directory` | folder, relative to the root | Detected: the first existing of `docs/adr`, `docs/adrs`, `doc/adr`, `docs/decisions`, `docs/architecture/decisions`, `doc/architecture/decisions`, `adr`, `decisions`; none means no records yet, and `decide` and `explain` then use `docs/adr` | adr, review, decide, explain, docs | Where the decision records live. `decide` searches them for precedent, and `decide` and `explain` resolve a bare `ADR-NNNN` citation there when they check a sheet's freshness; `docs` counts the folder as the project's decision records when it plans missing documents. `adr`, `review` and `docs` require a configured folder to exist; `decide` and `explain` do not check, and find no records in a missing one |
| `adr.rules_file` | path, relative to the root | Detected: the one tracked `adr-rules.yaml`, `adr-rules.yml`, `.adr-rules.yaml` or `adr-rules/rules.yaml` (or `.yml`), outside test fixtures and templates; several matches are an error | adr, review | The machine-readable decision-rules catalog. A configured file must exist |
| `descar.lint_command` | shell command taking document paths | Detected: the repository's copy of M4's scar lint; else the scar lint the `docs` skill holds | descar | Finds review scars in documents. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. |
| `docs.root` | folder, relative to the root | Detected: the first existing of `docs`, `doc`, `documentation`; none means the repository has no docs tree, and the checks that need one are skipped | docs | The governed docs tree. A configured path must name an existing folder, not a file. Configured or detected, it must lie inside the repository once symbolic links are followed. Repository-only |
| `docs.schema` | path, relative to the repository root | Detected: the shallowest `frontmatter-schema.yaml` or `.frontmatter-schema.yaml` (or `.yml`) under the docs tree; none skips the frontmatter check | docs | The frontmatter schema the documents are checked against. A configured path must name an existing file, not a folder. Configured or detected, it must lie inside the repository once symbolic links are followed. Repository-only |
| `docs.stale_after_days` | whole number, 1 or more | `180` | docs | A `status: draft` document whose `last_updated` is more than this many days old is reported as a stale draft (a warning) |
| `docs.promoted_statuses` | nonempty list of distinct one-word `status` values | `[approved]` | docs | The statuses whose documents the scar lint holds to no review scars. A repository whose lifecycle ends in another status (a legal corpus that ends in `active`, say) lists it, with `approved` when both are in use; a document with any other status is reported as not scanned when it is named explicitly. The lint also reads the `PROMOTED_STATUSES` environment variable (space-separated), which wins over this field |
| `docs.index.preamble` | path, relative to the root, to a file | none | docs | A file kept verbatim above the generated `INDEX.md`'s listing, after its title: a "start here" section. A configured path must name an existing file inside the repository. Repository-only |
| `docs.index.descriptions` | mapping of category name to one line of text | none | docs | A line under a category's heading in the generated index, by the category's folder name (`(root)` for loose files). Wins over `docs.index.descriptions_from_readme` |
| `docs.index.descriptions_from_readme` | `true` or `false` | `false` | docs | A category with no configured description takes the `description` in the frontmatter of its folder's `README.md` |
| `docs.index.order` | `name`, `count`, or a list of distinct category names | `name` | docs | The order of the index's categories: byte order of the name, most documents first, or the listed categories first in that order and the rest by name |
| `docs.index.frontmatter` | mapping of field to one line of text (or a list of words) | none, the index has no frontmatter | docs | Frontmatter written at the top of the generated index, so the index passes the frontmatter check like any page. `last_updated` is stamped with the sticky date and cannot be set here. With none of the `docs.index.*` fields the index is the bare listing |
| `promote_memory.lint_command` | shell command; `{dir}` and `{file}` stand for the memory folder and file | none: the check is done by hand | promote-memory | Checks one agent memory against the repository. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. |
| `promote_memory.target_dir` | folder, relative to the root | `docs/retrospection` | promote-memory | Where promoted pages go, in `YYYY/MM/` below it |
| `fix_ci.regenerate_commands` | list of shell commands | none: the agent finds the command | fix-ci | Each regenerates committed generated files a CI check compares; a list of commands. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. |
| `resolve_conflicts.generated` | list of `{paths: [globs relative to the root], command: shell command}`; globs match as the change-area catalog's do (`**`, `*`, `?`, `{a,b}`, `[...]`) | none: the change-area catalog's `generated[].outputs` (when `drive.change_areas_catalog` is set), then the built-in lockfile table apply | resolve-conflicts | Rebuilds files that are regenerated, never merged by hand, when they conflict. The repository's `.config/jig.yaml` and catalog are read from the git index, so staged changes take effect; an in-repository `JIG_OVERLAY` is read the same way, while user and environment layers and configured paths outside the repository are read as they are. An index link leaving the repository is refused. Paths belonging to a migration sequence use its rule first. Other paths use the first matching entry here, then the catalog, then the built-in lockfile table. Unknown keys are refused. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. |
| `resolve_conflicts.sequenced_migrations` | list of `{directory, journal, snapshots?, command}` with repository-relative paths and a shell command | empty list. A tracked legacy Drizzle `meta/_journal.json` identifies its directory and default snapshot template, with no regeneration command | resolve-conflicts | Protects direct-child SQL migration files with a leading decimal sequence and an optional suffix starting with `_`, `-` or `.`. Use `.` for the root directory. The journal is an ordered JSON list of SQL filenames or legacy Drizzle's `entries` with `tag`, `idx` and `when`. The integration journal's entries stay at its start as committed, in their own order, and the staged migrations the integration side does not commit follow in sequence order; in a Drizzle journal, appended timestamps increase strictly and exceed every integration entry's. Omit `snapshots` when the tool writes none. Each snapshot path contains `{sequence}` (including leading zeros) or `{tag}` (the filename stem). The command runs from the repository root after the migration sources are in place and receives the plan JSON on standard input. It rebuilds the required journal and snapshots while preserving integration snapshots. Explicit configuration overrides detection for that directory. Read from the same configuration layers as `generated`. The [repository commands chapter](protocol/repo-commands.md) describes the command contract. |
| `resolve_conflicts.hotspot_min_merges` | whole number, 1 or more | `3` | resolve-conflicts | The history report (`history.ts`) names a path a conflict hotspot when it conflicted in at least this many of the merges it replayed in its range |
| `resolve_conflicts.obligations` | list of `{check: nonempty text, command?: nonempty shell command}` | none | resolve-conflicts | Checks the agent applies to the entire resolved staged diff, including auto-merged hunks. Optional commands run from the repository root during validation, only while every tracked file matches the staged tree; failure, or a command changing the staged tree or a tracked file (which also stops the commands after it), blocks completion and is included in the report. Text still requires agent inspection when a command passes. Unknown keys are refused. Each command has a 120-second deadline, overridden by the positive whole-second `RESOLVE_CONFLICTS_COMMAND_TIMEOUT` environment variable |
| `github_actions.conventions_doc` | path, relative to the root | Searched for in the instructions and docs; else generic guidance | github-actions | The document describing the repository's workflows and their conventions |
| `design_brief.kit` | folder, relative to the root | Detected: a tracked folder ending in `design-kit` or `design_kit` | design-brief-builder | The design kit: voice, colours and type, rubric, component previews, logo |
| `design_brief.design_language` | path, relative to the root | Detected: the first tracked `*design-language*.md` or `*design-system*.md` | design-brief-builder | The written design canon |
| `design_brief.prototypes` | folder, relative to the root | none: the agent asks | design-brief-builder | Where finished design bundles land, one folder per flow |
| `design_brief.handback.forbidden_terms` | list of literal strings | `[]` | design-brief-builder | Forbidden or retired text; the bundle README may extend it. Matching is case-insensitive |
| `design_brief.handback.widths` | nonempty list of distinct positive integer widths in pixels | required for handback | design-brief-builder | Viewport widths at which every bundle scenario is rendered and checked for horizontal overflow |
| `design_brief.handback.rubric` | path, relative to the root | required for handback | design-brief-builder | The consumer's scoring rubric; must exist |
| `design_brief.handback.scorecard` | path, relative to the root | required for handback | design-brief-builder | The review scorecard; must exist, state one bar outcome and name the export base it reviewed |
| `design_brief.handback.browser_executable` | executable path, relative to the root or absolute | required for handback | design-brief-builder | Installed Chrome or Chromium used for headless rendering; a missing browser fails the checklist |
| `sheets.repositories` | map of repository name to folder, relative to the root or absolute; names are lowercase letters, digits, `-` and `_`, starting with a letter | none: a citation qualified with a repository name (`beta:ADR-0002`) is refused | decide, explain | The clones of the other repositories a sheet cites. A sheet qualifies such a citation with the name (`beta:apps/api/auth.ts`, `beta:ADR-0002`) and records the commit its facts were checked at in `verifiedAt.repositories`; the freshness guard compares the cited file at that commit with the clone's working tree, finds that repository's ADRs in the clone as it finds this repository's when `adr.directory` is not set (the first candidate folder that exists, else `docs/adr`), and refuses a name with no entry here, no recorded commit, or a folder that is not the top of a git clone. A bare `ADR-NNNN` always means this repository. Where the clones sit differently on each machine, leave the name out of the repository file and set it in the user layer (`~/.jig/jig.yaml`, absolute paths): a name the repository file sets overrides the user layer's |
| `decide.policy_files` | list of paths, relative to the root | `[AGENTS.md]` | decide | Instruction files whose `##` sections are standing policy |
| `decide.rules_directory` | folder, relative to the root | `.claude/rules` | decide | Conditional rules, one rule per `.md` file |
| `decide.glossary_file` | path, relative to the root | `CONTEXT.md` | decide, explain | The canonical vocabulary, as `**Term**:` lines each followed by an `_Avoid_:` line |
| `decide.architect_agent` | agent name | A briefed general-purpose subagent | decide | The subagent that rules on a dilemma; a name the agent tool does not know falls back to the default |
| `decide.escalation_labels` | list of labels | none | decide | Labels added beside `issue_tracker.labels.hitl` and its facets when a call is escalated |
| `explain.figure_build_command` | shell command; the figure's stem is appended | none: explainers have no figures | explain | Builds one explainer figure. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline. |
| `plan_epic.ops_check_command` | command line, or a list of words | none: the planner never closes a child waiting on an operator step, and a merged issue's own evidence decides (its `issue_tracker.labels.manual_ops` label and operator checklist) | plan-epic, do-item, work-batch, followup, dispatch | Says whether the operator step a child is waiting on (its state is `ops_pending`) is complete, and whether a merged issue that owes a step may close. It runs without a shell, with the issue's key as its one argument, for at most 60 seconds, and prints one JSON line, `{"complete": true, "evidence": "<text>"}`. Only `complete: true` with evidence lets the planner propose the child's closure, as a row that needs approval; `false`, an empty or malformed line, a non-zero exit or a timeout keeps the child open and is reported. For a proposed post-merge close, the Hub's follow-up, its pre-handover check, and `do-item tracker transition <KEY> done --post-merge` (used by `do-item`, `followup` and `work-batch`) ask it only when the issue's own evidence shows a step is owed: the `issue_tracker.labels.manual_ops` label, an unticked `Operator Checklist` or `Manual Steps` box, or labels or a description the tracker did not show. An issue that owes no such step closes without asking the check. Where a step is owed, a complete answer with evidence permits the close, whatever the label and checklist say; `false`, an empty or malformed answer, a non-zero exit or a timeout keeps the issue open and it waits in `ops_pending`. Follow-up can park an issue directly when the agent already found an owed step. The Hub's host runs the command in an isolated checkout of the managed base branch, without a network or a token, and publishes only the check's status. The [repository commands chapter](protocol/repo-commands.md) gives its invocation, input, answer, exits and deadline |
| `plan_epic.max_plan_age_days` | number of days, 0 or more | `30` | plan-epic | The age after which `lint` and `sweep` call a plan whose structure still matches the tracker old (`plan-aged`), so its comments and scope get another look; the command's `--maxPlanAgeDays` overrides it for one run |
| `plan_epic.scope.candidates` | `propose`, `report` | `propose` | plan-epic | What the planner does with a not-started child its epic's designed scope may not need ([ADR-0031](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)): `propose` accepts a `moves` entry in `plan.json` for it, as an approval row; `report` only lists it, for a team whose epics do not yet state a goal. No setting turns off a person's approval of a move |
| `plan_epic.scope.destination` | `follow_up_epic`, `backlog` | `follow_up_epic` | plan-epic | Where a moved child goes: a follow-up epic (a new one, or an open one), linked to the original with the tracker's `related` relation and never its child, or the backlog with no parent |
| `plan_epic.scope.signs` | `both`, `priority_rule`, `outside_work`, `none` | `both` | plan-epic | Which mechanical signs make a child a candidate beside the planning session's judgment: its live priority is set (not none) and below the rule's baseline for the epic's children (the epic's priority one step down, never below Low), and the priority the rule derives for it after overrides and blocker promotion is also below that baseline (promotion removes the sign when it brings the derived priority to the baseline or higher); or a live `blocks` relation reaches it from an issue outside the epic that is not finished. `lint` and `propose` list the candidates the setting counts, and a move naming a sign it leaves out is refused; the judgment that the epic's goal is met without the child is always allowed |
| `plan_epic.scope.follow_up_type` | `chosen`, or a mapping of the original epic's type to the follow-up epic's type | `chosen` | plan-epic | The type of a new follow-up epic: `chosen` leaves it to the plan's `newEpic.type`; a mapping fixes it from the original's type and refuses a `newEpic.type` that contradicts it |

Each skill's `SKILL.md` explains how its fields are used.

## Environment variables

These are set per machine or per run, not committed:

| Variable | What it does |
|----------|--------------|
| `JIG_OVERLAY` | Path of the configuration file to read instead of the repository's own. For the settings a drive reads from the base branch, a file inside the checkout is read as [the base has it](#configuration-a-drive-reads-from-the-base-branch) |
| `JIG_CONSUMER_ROOT` | The repository root, instead of the nearest folder holding `.git` |
| `JIG_HOME` | The folder holding the user layer's `jig.yaml` and the host-local files beside it (the dispatcher's `dispatch.yaml`, orchestration notebooks under `orchestrate/`, the [standalone harness](README.md#the-standalone-harness) under `harness/`), instead of `~/.jig` |
| `JIG_USER_LAYER` | `off` leaves the user layer out (see [configuration layers](#configuration-layers)) |
| `JIG_FORGE_BUDGET` | `off` leaves the forge's calls out of the machine's budget record (see [`outbound_share`](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#the-machines-dispatch-file)), the `gh` client's runs and the GraphQL requests sent over HTTPS to `JIG_GITHUB_GRAPHQL_URL` alike: nothing is admitted against it, nothing it answers is recorded, and `gh api` runs without `--include`; a fresh paged read, or a whole read that falls back, is then left to `gh`: one process under the whole-read bound (four times `GH_CALL_TIMEOUT` for a check-runs listing) and no page bound, while a listing read through the cache still goes a page at a time with the page bound. Unset, every call is governed |
| `JIG_GITHUB_INSTALLATION_ID` | The GitHub App installation the `gh` client's installation token (`ghs_`) belongs to, a positive integer, set by whatever issues the token. GitHub counts an installation's primary limits across all its tokens, and a token cannot name its own installation, so this declaration is what lets two tokens of one installation, a replacement after expiry included, share one record in the machine's budget record (see [`outbound_share`](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#the-machines-dispatch-file)) and its hold. Unset or unreadable, the token shares the record every credential on the host whose owner is unknown shares. Read only for an installation token. A machine that works for several GitHub accounts needs no setting: a token or a client configuration directory per repository is its own credential, and a stored login whose client picks the account per repository has its owner asked per repository a call addresses (`-R`, a positional repository URL, a `repos/<owner>/<repo>` route, `GH_REPO`, else the working directory's `gh repo set-default` remote or `origin` remote), with `GH_REPO` set for the question |
| `JIG_AFTER_VERSION_IN_CI` | `1` lets `changelog.after_version` run inside a CI job (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `CIRCLECI`, `TF_BUILD` or `JENKINS_URL` set); set it only in a job that holds no secret |
| `JIG_CODE_STATS_COMMAND_TIMEOUT_SEC` | Seconds `code_stats.classify_command` may run before it is stopped and the report fails; 300 by default |
| `JIG_FIX_CI_LOG_COMMAND_TIMEOUT_SEC` | Seconds `ci.log_command` may run for one commit status before it is stopped and the log read fails; 300 by default |
| `JIG_DO_ITEM_PREFLIGHT_TIMEOUT_SEC` | Seconds `do_item.preflight_command` may run before it is stopped and the claim is refused; 60 by default |
| `JIG_FOLLOWUP_CHECK_TIMEOUT_SEC` | Seconds the check command of a `followup.arms` entry may run before it is stopped and its arm recorded unread; 60 by default |
| `JIG_AFTER_VERSION_TIMEOUT_SEC` | Seconds `changelog.after_version` may run before it is stopped and the release fails; 1800 by default |
| `JIG__<SECTION>__<FIELD>` | Sets one field for this run, over every file (see [configuration layers](#configuration-layers)) |
| `LINEAR_API_KEY`, `LINEAR_API_TOKEN` | Credentials for the Linear adapter |
| `JIRA_EMAIL`, `JIRA_API_TOKEN` | Credentials for the Jira adapter, sent as HTTP Basic authentication: an Atlassian account's email address and an API token made for it. A token with scopes is used the same way, with `issue_tracker.jira.api_base` set, since Atlassian accepts it only through its API gateway. Used when neither of the two below is set |
| `JIRA_BEARER_TOKEN` | A token for the Jira adapter, sent as `Authorization: Bearer`: an OAuth 2.0 access token, or an API token with scopes, which Atlassian's API gateway accepts this way as well as in the `JIRA_EMAIL` pair. Set `issue_tracker.jira.api_base` with it, since Atlassian accepts both only through its API gateway; on an Atlassian Cloud site without it the adapter refuses the token before any request. The adapter verifies the authenticated account through Jira's `myself` endpoint before reading issues or searches, so the token needs the classic `read:jira-user` scope, or all of the granular `read:application-role:jira`, `read:group:jira`, `read:user:jira` and `read:avatar:jira` scopes, as well as the scopes its issue operations need. Add the applicable set before upgrading a token that previously only read issues. Wins over `JIRA_TOKEN_COMMAND` and the `JIRA_EMAIL` pair |
| `JIRA_TOKEN_COMMAND` | A command that prints such a token, and nothing else, on its standard output, as `gh auth token` does, so a company's credential broker or vault holds the token and the environment holds only the command. It is split into words at spaces, with quotes keeping a word whole, and run without a shell (name one, `sh -c "..."`, if it needs one), from the home directory rather than the repository, so a program found by name is never the repository's. The adapter verifies the authenticated account through Jira's `myself` endpoint before reading issues or searches, so the token needs the classic `read:jira-user` scope, or all of the granular `read:application-role:jira`, `read:group:jira`, `read:user:jira` and `read:avatar:jira` scopes, as well as the scopes its issue operations need. The adapter runs it once per process, within 30 seconds, and keeps the token in memory; when Jira answers 401 it runs it once more and sends the request again once with the new token. If Jira refuses that replacement too, the process stops renewing the command and subsequent requests fail with credential guidance; restart the process after fixing the credential. A command that overruns either its own deadline or the request deadline is reported as unavailable and names `JIRA_TOKEN_COMMAND`; a caller cancellation remains a cancellation. A run that fails, prints nothing or more than a token, or overruns fails the request with an error naming the variable; the error shows the last line of the command's error output, never what it printed on standard output, so keep a broker's secrets off its error output. Wins over the `JIRA_EMAIL` pair |
| `JIRA_APP_IDENTITY` | With `JIRA_TOKEN_COMMAND`, the identity the adapter's Jira global-app quota pool is shared by across sites: independent token-command credentials whose commands print tokens for one Atlassian account name the same value here, and one whose command words change keeps its pool. It changes neither the command nor the token; with no value, the command's own words are the identity. Ignored without `JIRA_TOKEN_COMMAND` |
| `DRIVE_PR_BASE_BRANCH`, `DRIVE_PR_REVIEWER_APP`, `DRIVE_PR_REVIEWER_CHECK`, `DRIVE_PR_REVIEWER_EVIDENCE`, `DRIVE_PR_STICKY_MARKER`, `DRIVE_PR_SHA_MARKER` | Override the matching field for one run |
| `DRIVE_PR_CHURN_ROUNDS` | Overrides `drive.churn_rounds` for one run: `0`, or a whole number from 2 to 12; any other value stops the round as `INDETERMINATE` |
| `DRIVE_PR_ATTACH` | `off` makes `drive.ts` drive the working tree as it stands, without attaching the pull request to it first (for a harness that prepares its own trees), and `attach-pr.ts --place` choose the tree without attaching; `on` or unset attaches ([which tree drives a PR](skills/drive-pr/README.md#which-working-tree-drives-it)) |
| `DRIVE_PR_HANDOFF_TELLS_REFUSED` | Set by the driver, never by a person: `1` makes `drive-state.ts handoff` exit `76` (`LEDGER_REFUSED_EXIT`) when its guards refused the ledger write (a lost acquisition, a newer takeover claim, a ledger that is not the stopped driver's) instead of `0`, so the drive labels its pull request's state only after a ledger write of its own; unset, a refused write exits `0` as a landed one does. A write that was attempted and did not land exits `75` (`LEDGER_NOT_WRITTEN_EXIT`) either way |
| `DRIVE_PR_LEDGER` | `off` makes `drive.ts` drive without the drive ledger on the pull request: no seeding from it, no check for another clone's driver, no writes; `on` or unset uses it ([where its state lives](skills/drive-pr/README.md#where-its-state-lives)) |
| `DRIVE_PR_POLICY_BASE` | Set by the driver, never by a person: the commit of the pull request's base branch whose `.config/jig.yaml` the driver and its passes read `autonomy.max_level` and `autonomy.park_classes` from ([`autonomy`](#autonomy)); empty when the base cannot be resolved, which fails closed. The driver overwrites any inherited value. See also [configuration a drive reads from the base branch](#configuration-a-drive-reads-from-the-base-branch). |
| `DRIVE_PR_POLICY_INTEGRATION_BRANCH` | Set by the driver to the integration branch it verified when resolving the policy base. When checks are derived from branch protection, this bounds the walk down the stack. |
| `DRIVE_PR_POLICY_BOUND` | Set by the driver, never by a person, only when the pull request's base is not the integration branch (a stacked layer): the integration branch's commit whose policy bounds the base's. Empty otherwise; the driver replaces any inherited value |
| `DRIVE_PR_STATE_DIR` | State root: rounds, locks and leases live in its database, `state.sqlite`, keyed by clone, and each clone's log and kept files in its `<clone-key>/` subdirectory. An inherited resolved clone directory is also accepted. A root holding a drive's files directly refuses until they are relocated. |
| `JIG_VERIFICATION_FIT_LOG` | Where verification-fit verdicts are logged |
| `DEV_DASHBOARD_DIR` | Overrides `fleet_health.snapshot_dir` |
| `JIG_REVIEW_TRIAGE_CONFIG` | The [review-triage file](#the-review-triage-file) to read instead of `.config/review-triage.yaml` |
| `JIG_GH_CACHE_DIR` | Where cached GitHub answers are kept, which conditional requests revalidate; default `~/.cache/jig/gh-cache`. `drive-pr`'s polls keep up to 256 entries there and stop reusing them after 7 days; a later cache read or write deletes expired entries. The comment pages a dispatch tick lists keep up to 1,024 in its `comment-pages/` directory. The pages `fleet-health` reads from GitHub (a pull request's reviews, comments, changed files and body) keep up to 2,048 in its `fleet-health/` directory. Each prunes the entries least recently written or reused first (a repository-view answer reused within its time to live counts as used, as does a page or answer revalidated by a `304`) |
| `JIG_GH_CACHE` | `off` disables that cache: those reads are then sent whole every time |
| <a id="gh-call-timeout"></a>`GH_CALL_TIMEOUT` | Seconds one `gh` call may take; default 30. A drive reads a head's check-runs listing a page at a time: each page has this long, and the whole listing four times this (with `JIG_FORGE_BUDGET=off` a fresh listing is paged by `gh` itself, under the whole-read bound only). Must be a positive whole number no greater than 2147483 |
| `JIG_MARKETPLACE` | The marketplace `tools/plugin/setup.ts` installs the plugin from in an agent tool that lacks it, instead of Jig's repository; a tool registered from another source is then refused |
| `JIG_SETUP_TIMEOUT_SECONDS` | Seconds one agent-tool command run by `tools/plugin/setup.ts` or the standalone harness's `jig doctor` may take before it is stopped; default 300 |
| `JIG_LOG` | How much the scripts' diagnostics say on standard error: `error`, `warn` (the default), `info` or `debug`. At `debug` a failing script also prints the stack of the failure and its causes, with the last 4,096 bytes of a failed command's error output where the failure carries it (`resolve-review-comments`' `gh` calls), and an error dropped on purpose is printed with the reason |
| `JIG_LOG_FORMAT` | `text` (the default) writes `<script>: <message>`; `json` writes one JSON object per line with the time, level, script, message and fields |
| `JIG_TRACE` | `1` enables [trace spans](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) for drive passes, waits and commands; files are written under `~/.local/state/jig/traces/<date>/` and `reap-state.ts` reaps trace days older than 14 days |
| `JIG_TRACE_FILE` | Enables tracing to this JSON lines file instead of the default trace directory; child processes inherit the same destination |
| `TRACEPARENT` | Carries the active trace and parent span to child processes; set by the runtime when tracing is enabled |
| `AWAIT_ROUND_CHECKS_MAX_AGE` | Seconds a still-waiting read of a pull request's checks may be reused while nothing on GitHub changed; default 300, `0` always reads |
| `JIG_TURN_BUDGET`, `JIG_TURN_BUDGET_MARGIN`, `JIG_TURN_BUDGET_REFIRE` | Turn budget (default 1000, `0` disables counting), margin for the first notice (default 50), and repeat interval (unset or `0` gives one reminder halfway through the margin). Claude Code gets a wrap-up warning. Codex gets the count for information. |
| `JIG_TURN_BUDGET_STATE_DIR` | Where the turn-budget hook keeps its per-session state; default `jig-turn-budget` under the temporary directory |
| `JIG_LAUNCH` | Set by the line, never by a person: the launch record a dispatched session runs under (the dispatcher's wrapper sets it), or the driver a drive's pass belongs to |
| `JIG_DISPATCHED_FROM` | Set by the line, never by a person: the launch record of the dispatched session that armed a drive, which a drive armed in a terminal tab does not run under. The driver hands it to every pass; what a pass reports as its launch stays `JIG_LAUNCH` |
| `JIG_TARGETED_CHECKS` | Opt-in for the [targeted local checks](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#targeted-local-checks). The driver sets it to `1` in every pass of a drive that opted in (`arm-drive.ts --targeted-checks`, recorded with the drive so a re-arm, a restart and a takeover keep it), and removes it from every pass of a drive that did not. It is the drive's own choice and no launch record: `JIG_LAUNCH` and `JIG_DISPATCHED_FROM` are never set for it. A gate command that honours `gates.dispatch_fast` reads it beside a launch id, counts only the exact value `1` and takes that value from the process environment, so a person can set it in their own shell and get the targeted form: the command cannot tell it from the driver's |
| `JIG_SESSION_ID` | Set by the line, never by a person: the session a dispatched stage runs in, which the dispatcher sets from the launch record's minted session id for a harness that takes one, since a harness does not reliably export its own session id into the subprocesses it starts. |
| `JIG_REFOCUS` | `1` or `0` puts `do-item`'s intent-chain snapshot in the Refocus calibration's on or off arm; unset, odd issue numbers are on |
| `BASH_MAX_TIMEOUT_MS` | Claude Code's own variable, not Jig's: the longest `timeout` an agent may give a background command in an unattended session, 2 hours unless raised. Set it to `28800000` so a drive can outlast 2 hours (see [the background time limit](skills/drive-pr/README.md#the-background-time-limit)) |
| `DRIVE_PR_*` (others) | Round limits, timeouts and repair budgets; listed in the [drive-pr README](skills/drive-pr/README.md) |
| Others | A few knobs of a single skill, such as `REFLECT_THRESHOLD` of `resolve-review-comments`, are described where that skill's `SKILL.md` uses them |

## `clones` (user file only)

Where this machine keeps a clone of another repository, so a session in one
repository can arm the drive of a pull request in another
(`/jig:drive-pr owner/name#N`, or the pull request's URL). Only the user file
(`~/.jig/jig.yaml`) or an environment variable may set it: a repository's own
file, shared by everyone who clones it, cannot know where this machine keeps
anything, and refuses the field with an error naming it.

```yaml
clones:
  example/api: ~/work/api
  example/web: /srv/checkouts/web
```

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `clones` | map of `owner/name` to a local clone path, absolute or starting with `~/` | No clone is known: arming another repository's pull request prints the command to run in a checkout of it | drive-pr | The drive is armed in that clone's primary checkout, as for a pull request with no working tree: in the tree that holds the pull request, else in a new one under that repository's `gc.worktree_roots`. The clone must be a checkout of the repository its key names. Keys compare without regard to case |

## `upgrade` (user file only)

The standalone harness uses signed successor releases. Remove the legacy
`upgrade:` setting from the user file when installing the standalone harness.
See [The Jig command](README.md#the-jig-command) for the upgrade procedure.

## `gc`

The resource collector reads repository declarations separately from machine
policy. The audit uses the same declaration validator as `jig gc`.

| Field | Type | Default / meaning | Read by |
|-------|------|-------------------|---------|
| `gc.kinds` | distinct string list | Empty; supported repository kinds: `tool-state`, `scratch`, `worktrees` | audit, gc |
| `gc.worktree_roots` | distinct path list | Empty; roots containing the tool's worktrees, relative to the repository or absolute. `drive-pr` creates the working tree for a pull request that has none under the first root. A root that does not exist on the machine that runs the audit is not reported: a repository names the roots of every machine it is worked on. The agent tool's directory in the primary checkout (`.claude/worktrees`) is inspected whatever this lists, and needs no entry. The process opener's clone-specific root under `$JIG_HOME/worktrees` is also derived and inspected whenever present, even after switching runtimes | audit, gc, drive-pr |
| `gc.inactive_worktree_roots` | distinct path list | Empty. A subset of `gc.worktree_roots` whose unsupported openers can no longer start sessions there. The collector can remove eligible worktrees beneath those physical roots after the machine confirms them. `drive-pr` refuses to create a checkout at or beneath an inactive root, or to drive one it finds there. A worktree there gets no one-time archive of undeclared ignored content | audit, gc, drive-pr |
| `gc.scratch_prefixes` | distinct path list | Empty; path prefixes of scratch directory names, relative to the repository or absolute; a filesystem root is refused | audit, gc |
| `gc.regenerable_paths` | distinct literal relative path list | `[.fallow]`; ignored paths that can be rebuilt, relative to each worktree. A path covers itself and its descendants only, never a similarly named sibling or a symbolic link. Trailing `/` is optional. No absolute paths, traversal, glob characters or `.context/` content outside `.context/scratch/`; Git metadata is refused. An explicit list replaces the default; `[]` disables it. The receipt names each path with rule `regenerable-path`. A worktree the collector keeps can lose these paths once idle (`prune_idle_days` in the machine's collection policy) | audit, gc |
| `gc.verified_files` | map from literal relative file paths to absolute executable paths | Empty. Each entry names an ignored file whose content must be checked, by an executable the machine trusts, before worktree collection. A covered file keeps the worktree: verified content is preserved rather than removed until a removal can exclude writers. File paths follow the literal-path restrictions above, with no trailing `/` or overlapping entries. See the verifier contract. | audit, gc |

A collecting run fetches `.config/jig.yaml` from the remote URL and base branch
recorded at install. It intersects that declaration with the confirmed kinds,
roots, inactive roots, prefixes, and regenerable paths.
Changes in a checkout, environment overrides, a changed
remote URL, and newly widened base declarations cannot grant deletion authority.
A report reads the checkout and names that source. When an installed
repository declares verified files, the report also fetches the installed
base before running any verifier. An uninstalled repository can be reported
but cannot be collected. After adding regenerable paths, refresh
the installed collector to confirm the widened bounds. Existing installations
must also refresh after upgrading to a version that adds the default, even when
their declaration does not change: older installed bounds deliberately exclude
new deletion authority. The default `.fallow`
covers the unused-code tool cache Jig's gates create; an output such as `dist`
needs an explicit declaration when it is safe to rebuild.

`--kind scratch` does not discover undeclared temporary directories. To
inventory Jig's test scopes, include `scratch` in `gc.kinds` and declare the
system temporary directory plus the `jig-test-tmp.` name prefix in
`gc.scratch_prefixes` (for example, `/tmp/jig-test-tmp.` on a host using
`/tmp`). Refresh the installed collector after changing its bounds. Persistent
test registrations permit collection only where they prove the scope's
holders gone. Unresolved child launches and legacy scratch remain retained.
See test scratch for the ownership checks.

The machine's test fixture registry admits at most 100,000 registrations by
default. Set `JIG_TEST_FIXTURE_REGISTRY_LIMIT` to a positive safe integer to
override the limit. Other values use the default. Installing the scheduled
collector and dispatcher records the value from the installing shell, so set
it there as well as for test runners and `jig doctor`, and every participant
uses the same limit. An installed job keeps the value it already
recorded, so after changing the limit run `jig gc install --yes` again from the shell
that sets it. Every fixture
writer on that host must
use the admission check for the limit to apply across test runs.

`jig doctor gc` reports the registry count, the free inode share of the
filesystem containing Jig's state directory and any admission token that
blocks collection and that gc cannot prove its holder gone. An
[inode](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is a
filesystem record needed for each file or directory. A registry at or over
its limit, less than 10% free inodes or an unprovable admission token fails its
check and raises a host need in the dispatch dashboard of the `v0.442.5`
release. The inode check is skipped when the filesystem does not report an
inode count. A scheduled collector that can only report a registry at or over
its limit exits with a failure receipt.

The `worktrees` kind bounds each pull request lookup with
[`GH_CALL_TIMEOUT`](#gh-call-timeout), including lookups by branch, recorded
pull request number and detached commit. A lookup that exceeds its deadline is
reported as unavailable, so the tree is retained without verified pull request
evidence.

### The machine's collection policy

These settings live only in the user file (`$JIG_HOME/jig.yaml`, default
`~/.jig/jig.yaml`); they cannot be set by a repository or environment override.
Run `jig gc install` to review the proposed entry, then repeat with `--yes`
to confirm it and install the scheduler. The installed standalone harness
runs it and schedules its own program; it refuses when the installation does
not verify. `jig gc install --uninstall` needs no installation check.

| Setting in the user file's `gc` section | Default / meaning |
|----------------------------------------|-------------------|
| `repositories` | Empty; installer-written entries containing `path`, `remote`, `remote_url`, `base_branch`, and `bounds` (the confirmed declaration) |
| `disabled` | Empty; kinds the machine will skip, the machine kinds `receipts` and `orca-terminals` included (a retired `dispatch-state` entry is ignored); cannot enable undeclared repository kinds |
| `idle_days` | Mapping of repository kind to idle guard, default 7 days; allowed range 7–365, so machine policy can only tighten the default |
| `receipts` | `false`; enable collection of old receipts |
| `receipts_days` | 30; positive days to retain receipts; each kind's latest receipt is always kept |
| `hour` | 4; local hour (0–23) for the daily scheduled run |
| `collect_day` | 0; local weekday (Sunday 0 through Saturday 6) on which the daily run collects |
| `min_free_bytes` | 429496729600 (400 GiB); collect on other days when available space in the home filesystem falls below this threshold. Set to 0 for weekday-only collection |
| `archive_max_bytes` | 67108864 (64 MiB); the most the one-time archive of one worktree's ignored content may hold, for a worktree made before marking began (the collector's README); 0 archives nothing, so that content keeps vetoing |
| `prune_idle_days` | Unset, so the `worktrees` idle guard applies; days (7–365) a kept worktree must be idle before the collector prunes content rules prove rebuildable (dependency directories, `gc.regenerable_paths`, cache-tagged directories outside `.context/`), keeping its checkout and every other path (the collector's README). 0 turns pruning off |
| `verifier_roots` | Empty; normalized absolute installation directories writable only by the machine, beneath which a `gc.verified_files` verifier must resolve; the verifier file itself must be owned by the collector's account or root, writable by neither group nor others, carry no other hard link, and sit beneath directories of the same protection down from the trusted root, with every directory above that root the machine's own and either writable by no group or other or sticky, since a checkout can hard-link a file it may write and change it through the alias; a verifier with a Git checkout marker in an ancestor is refused too, of this repository or any other; Jig checks the authorized file on an opened descriptor and runs a private copy of it, so a later replacement cannot change what executes, and mode-bit protection is trusted on Linux only, so on other platforms (including macOS, where access-control lists supplement mode bits, and Windows) a verifier is unavailable rather than trusted unchecked (the verifier contract). Empty trusts no verifier, which keeps every worktree the declaration covers |
| `orca.command` | Unset; the absolute path of Orca's command (`orca`, or `orca-ide` on Linux). When set, the worktrees kind tells worktrees Orca manages from plain ones and collects them through Orca (the collector's README), and the machine kind `orca-terminals` closes idle run tabs |
| `orca.terminal_idle_hours` | 24; hours since a run tab's last output (or its opening, when Orca reports no output time) before the `orca-terminals` kind may close it, and only while no command is running in it at collection time; a command that finished moments ago earns no further grace. Allowed range 24–8760, so machine policy can only lengthen the guard |

The job records the installed harness program, `HOME`,
`PATH`, `JIG_HOME`, and any explicit `TMPDIR`, `LOCK_ROOT` or `LOCK_NAME`.
Installing a new harness release moves the job to the new program and keeps
what the job records; `jig gc install --yes` records them afresh.
Collection uses the same machine-wide heavy-run lock as gate runs. The scheduled run is the installed harness program itself, which loads no
checkout environment files or preloads.
Report-only runs also write receipts, under
`~/.local/state/jig/gc/<date>/<run-id>.json`. `jig gc receipts` lists them;
`jig gc receipts <date>` lists a day and `jig gc receipts <run-id>` prints a
run. Use `jig gc --json` for the receipt schema on standard output.

The available collectors and remaining rollout work are in
the standalone harness's resource collection README.

## `dispatch`

The standalone dispatcher (`jig dispatch`) belonged to the released plugin,
last in release `v0.442.6`, and left `main` when the hosted Hub merged; its
behaviour, commands, installation and state are documented in
[the `v0.442.6` copy of this page](https://github.com/jig-harness/jig/blob/v0.442.6/plugin/CONFIGURATION.md#dispatch).
The keys below stay in `.config/jig.yaml`: the hosted Hub and the host
dispatcher read the ones they act on from the repository's default branch,
and the audit's configuration check and the local skills (`do-item`,
`drive-pr`, `work-batch`) read some of them. Each row says only what the key
is.

| Field | Type | What it is |
|-------|------|------------|
| `dispatch.identity` | tracker login, email, display name or account id | The account whose assigned items are pickups. `do-item tracker start --to factory` assigns items to it, and the audit reads it; a claim does not |
| `dispatch.person` | forge login | Who a parked question routes to when no change-area owner is a person |
| `dispatch.states` | list of [canonical states](#issue_tracker) | The states an assigned item may be in to be a pickup (default `[todo]`) |
| `dispatch.followup_command` | string | The command a follow-up runs (default `/jig:followup`) |
| `dispatch.stalled_after` | duration | How long a claimed item with no running session waits before it counts as stalled (default `30m`) |
| `dispatch.stalled_scope` | `claimed`, `assigned` | Which claimed items the stall watch reads (default `claimed`) |
| `dispatch.stalled_relaunch` | `finish-once`, `never` | Whether a stalled pickup that left work in its tree is relaunched once (default `finish-once`) |
| `dispatch.red_base_failures` | integer of at least 2 | How many items' failed pickups on one check and base commit pause pickups (default `3`) |
| `dispatch.red_base_window` | duration | The longest span between the first and last of those failures (default `1h`) |
| `dispatch.red_base_resume_at` | commit hash | The commit at which a person acknowledged a red base |
| `dispatch.missing_priority` | `hold`, `start` | Whether an item with no priority starts (default `hold`) |
| `dispatch.blocked_after` | duration | How long a session waiting on a question or prompt is reported after (default `30m`) |
| `dispatch.drive_rounds_flat` | positive integer | How many rounds without fewer unresolved threads make a drive drift (default `3`) |
| `dispatch.pickup_within` | duration | How long a pickup may take to open a pull request (default `2h`) |
| `dispatch.pickup_deadline` | duration | The deadline of a pickup's headless `do-item` pass (default `3h`) |
| `dispatch.allowed_providers` | list of provider names | The model providers the repository's code and tracker text may go to. The hosted Hub reads it from the managed base branch when it offers work, when a host claims it and before it admits the launch, and the host dispatcher applies it when it chooses a runner: an omitted or null list leaves routing unrestricted and an empty list permits no runner ([several agents at once](https://github.com/jig-harness/jig/blob/main/packages/hub/README.md#several-agents-at-once)). A procedure replay admits, without a list, only Claude and OpenAI subscription accounts (a provider account needs the list to name its provider). The audit reads it |
| `dispatch.review_size` | map with positive integers `max_lines` and `max_files` | Review and repair work has no tier | Hosted dispatchers apply runner `tiers` to review responses and repairs when this setting is present on the repository's base branch. See [review and repair size](#review-and-repair-size) |
| `dispatch.test_postgres.major` | PostgreSQL major version | A hosted Hub pickup needs a host that provides this major. Omit `dispatch.test_postgres` when pickups need no database. Set both fields to request a database |
| `dispatch.test_postgres.url_env` | list of environment variable names | A hosted Hub pickup sets each variable to the same URL for its private PostgreSQL database. Give up to eight distinct names, each up to 64 characters, using `DATABASE_URL`, `DB_URL` or either with an uppercase prefix such as `TEST_DATABASE_URL` |
| `dispatch.epic_width` | retired | Accepted and ignored |
| `dispatch.overlap.max_per_file` | integer, `0` or more | The most work in flight that may change one file before a pickup waits (default `4`) |
| `dispatch.overlap.patience` | priority to duration | How long overlapping pickups of each priority wait |
| `dispatch.overlap.file_rate` | number, 0 to 1 | A file's assumed chance of a conflict (default `0.5`) |
| `dispatch.overlap.area_rate` | number, 0 to 1 | The chance counted for directory or area matches (default `0.2`) |
| `dispatch.overlap.unknown_cost` | number, 0 to 100 | The overlap cost of a pickup with an unknown footprint (default `0.5`) |
| `dispatch.overlap.ignore` | list of path globs | Paths that count toward neither the overlap cost nor the bound |
| `dispatch.overlap.quiet_after` | duration | The age after which an idle pull request stops counting toward the bound (default `336h`) |
| `dispatch.overlap.bound_patience` | duration | How long a pickup waits in the bound's tier before it is promoted (default `24h`) |
| `dispatch.overlap.expedite` | list of priorities | The priorities whose pickups overlap never delays (default `[urgent]`) |
| `dispatch.followup_within` | duration | How long a follow-up may run before it drifts (default `1h`) |
| `dispatch.followup_stale_after` | duration | The age after which an unfinished follow-up claim is released (default `24h`) |
| `dispatch.followup_routine` | list of `local-leftover`, `person-owed`, `drafted-items` | The routine question classes a follow-up may settle unattended (default every class) |
| `dispatch.notices_linger` | duration | How long a read notices workspace stays (default `1h`) |
| `dispatch.notices_branch` | branch name | The branch whose workspace gets every notification |
| `dispatch.renotify_after` | duration | How long before a standing cause is notified again (default `24h`) |
| `dispatch.reviewer_failures_before_escalation` | positive integer | How many incomplete reviews on one head escalate (default `3`) |
| `dispatch.redrive.stalled` | integer, `0` or more | Re-drives allowed after a stall at one head (default `1`) |
| `dispatch.redrive.conflict` | integer, `0` or more | Re-drives allowed after a conflict at one head and base (default `1`) |
| `dispatch.redrive.ci` | integer, `0` or more | Re-drives allowed after spent CI repairs at one head (default `1`) |
| `dispatch.labels.enabled` | boolean | Whether the pull request state labels are used (default `false`); the [labels chapter](protocol/pr-labels.md) defines them |
| `dispatch.labels.prefix` | string, at most 35 characters | The prefix of every state label (default `jig:`) |
| `dispatch.labels.only_labeled` | boolean | Whether only labelled pull requests are read for a drive (default `false`) |
| `dispatch.adopt.enabled` | boolean | Whether a pull request with no drive ledger is adopted by its author (default `false`) |
| `dispatch.adopt.authors` | list of forge logins | The authors whose pull requests the rule adopts |
| `dispatch.adopt.within` | duration | How recently an adopted pull request must have been updated (default `168h`) |
| `dispatch.adopt.trusted_automation` | boolean | Whether bots in `pull_requests.trusted_automation` can be adopted (default `true`) |
| `dispatch.pool.states` | list of canonical states | The states in which unassigned items form a ready pool |
| `dispatch.pool.types` | list of type values | The types a pool item may have |
| `dispatch.pool.include_labels` | list of labels | Labels of which a pool item carries at least one |
| `dispatch.pool.exclude_labels` | list of labels | Labels a pool item carries none of |
| `dispatch.pool.allow_implicit_todo` | boolean | Whether a GitHub issue with no state label may enter the pool (default `false`) |

The `dispatch.labels` keys also choose the labels the drives and follow-ups
write; see the [pull-request labels chapter](protocol/pr-labels.md).

### The machine's dispatch file

What a machine dispatches, and on whose accounts, lives in
`$JIG_HOME/dispatch.yaml` (default `~/.jig/dispatch.yaml`). The retired
standalone dispatcher (`v0.442.5`) also applied host-local overrides from
`dispatch.local.yaml` beside it; on `main`, nothing applies that file, and
the audit only reports one that sets worker roles as unchecked. A repository
cannot set it.
On `main`, the harness reads the accounts and credential settings it uses
and the people the host serves, and the machine-file reader validates the
worker roles; `jig budget` reads the
provider accounts, and the audit checks the keys below. The retired
dispatcher's behaviour and full key list are in
[the `v0.442.5` copy of this page](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/CONFIGURATION.md#the-machines-dispatch-file).

The audit reports a value the machine-file reader refuses; a command that
needs the file, such as `do-item tracker start` for a served person, stops on
it, except `jig budget`, which then leaves the provider accounts out without
saying so (the audit shows why). A "Read by" of "validated only" means no
skill or command reads the value for anything else.

| Key | Type | Default | Read by | What it is |
|-----|------|---------|---------|------------|
| `repositories[]` | list of mappings | empty | validated only | A repository's `path`, the `stages` the host runs for it, `followup_since`, `owner` and `owner_release_proof` |
| `runtime` | `orca`, `process` | `process` on Linux and macOS, `orca` elsewhere | the credential command's `PATH` (with `process.path`) | Where the retired dispatcher ran sessions (release `v0.442.6`); on `main` it only decides whether `process.path` reaches the credential command: omit to inherit the platform default, or set `runtime: process` (also supported on x64 Windows) or `runtime: orca` explicitly |
| `process.path` | absolute directories, joined as a `PATH` value | the caller's `PATH` | the credential command, under `runtime: process` | The `PATH` that sessions on the process runtime start with. The section's other keys are the dispatcher's, except that a name may not be in both `process.env_keep` and `credential_env` |
| `credential_command` | list of words, the first a program name or an absolute path | none; required with a provider account | the Linear application's credentials (`issue_tracker.linear.app`) | The command that prints the credential for a reference, which is appended as its last word. It runs without a shell |
| `credential_timeout` | duration | `10s` | same | How long that command may take |
| `credential_env` | list of variable names | empty | same | The variables that command needs beyond its base environment |
| `provider_hosts` | map from provider to a list of host names | empty | validation of `base_url` | Hosts a `base_url` may name beyond the provider's own API |
| `provider_profiles` | map from a new provider name to `{protocol, credential_env, allowed_hosts}` | none | validation of `base_url` | A provider that speaks another vendor's protocol: `protocol` is `anthropic-messages` or `openai-responses` |
| `serve[]` | list of `{name, forge, tracker}` | empty | `do-item tracker start --to <identity>` | The people the host serves: `forge` is a list of logins, `tracker` a map from `github`, `linear` or `jira` to an identity |
| `serve_defaults` | map from `linear:<team>` or `jira:<site>:<project>` (the site with its scheme, as in `jira:https://example.atlassian.net:ABC`) to a checkout path | empty | validated only | The repository that starts a served item no repository label places. The path must be listed under `repositories` |
| `workers` | mapping, below | none | the machine-file reader, which validates it, and the audit, for the brief profiles in the base file | The one-shot worker roles. No command on `main` starts a worker; the `jig worker` command of the `v0.442.5` release does |
| other keys | any | none | nothing on `main` | The retired dispatcher's own settings (`interval`, `notify`, `steward`, `load`, `priorities` and the rest), which the machine-file reader neither checks nor refuses. [`v0.442.5`](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/CONFIGURATION.md#the-machines-dispatch-file) lists them |

<a id="provider-accounts"></a>Each entry of `accounts[]` is a subscription account or, with
`kind: provider`, a provider account. A key its kind does not take is refused.

| Key of `accounts[]` | Kind | Type | Default | Read by | What it is |
|---------------------|------|------|---------|---------|------------|
| `name` | both | letters, digits, dot, dash or underscore | required | `jig budget` | The account's name on this host |
| `kind` | both | `subscription`, `provider` | `subscription` | `jig budget`, which lists provider accounts | What the account bills |
| `vendor` | subscription | lowercase name | required | validated only | The agent tool the plan belongs to, such as `claude` or `codex` |
| `harness` | both | `claude-code`, `codex`, `opencode` | the vendor's own program; required on a provider account | validated only | The program its sessions run in |
| `config_dir` | both | absolute path | required; `~/.local/state/jig/harness/<name>` on a provider account | validated only | The account's configuration directory |
| `identity` | subscription | text | required; derived on a provider account | `jig budget`, for provider accounts | The email address or account id the directory is signed in as |
| `provider` | provider | lowercase name | required | `jig budget` | The model provider it bills |
| `base_url` | provider | `https` URL; `http` for a loopback host `provider_hosts` lists | the harness's own endpoint, where the provider is that harness's own; else required | `jig budget`, through the derived identity | Where its requests go |
| `credential` | provider | a reference such as `op://vault/item/field` | required | `jig budget`, through the derived identity | The name of the key in a store, never the key |
| `billing` | provider | `pay-per-token`, `flat-rate` | `pay-per-token` | `jig budget` | How the provider charges |
| `spend_cap.daily` | provider | quoted US dollars above 0, such as `"20.00"` | required with `pay-per-token`; a flat-rate account takes no `spend_cap` | `jig budget` | What the account may spend in a day |
| `spend_cap.per_run` | provider | quoted US dollars above 0 | none | `jig budget`, which counts the passes over it | The ceiling of one pass |
| `spend_cap.timezone` | provider | time zone name | `UTC` | `jig budget` | The zone the cap's day is counted in |
| `model` | provider | model name; `<provider>/<model>`, with an optional `#<variant>`, on OpenCode | none | validated only | The account's default model |
| `context_window` | provider | positive whole number of tokens | none | validated only | The default model's context window. It needs `model`, and only Claude Code takes it |
| `models[]` | provider | list of `{id, price}` | none: any model the harness accepts | a worker role's `model`, when the file is checked | The models the account may run |
| `models[].price` | provider | `{input, output}`, quoted US dollars per million tokens | none | validated only | What the model costs where the provider reports no cost |
| `max_per_account` | both | whole number, `0` or more | `2` | the bounds of `stage_caps` and `reserve_for_workers`, while above `0` | The sessions the account may hold at once; `0` holds the account |
| `reserve_for_workers` | both | whole number; up to `max_per_account` when that is above `0` | `0` | validated only | The slots kept free for workers |
| `stages` | both | list of `pickup`, `rearm`, `followup`, `steward` | every stage | validated only | The stages whose sessions it takes |
| `stage_caps` | both | map from a stage to a whole number | none | validated only | The [stage cap](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#stage-cap) limited a stage's slots on the standalone dispatcher in `v0.442.5` |
| `tiers` | both | list of `simple`, `standard`, `complex` | every tier | validated only | The pickup complexity tiers it takes |
| `pass_timeout` | both | duration | none: the drive's own pass deadline | validated only | The deadline of the passes the dispatcher starts on it |
| `escalate_repairs` | both | boolean | `true` on a provider account, `false` on a subscription | validated only | Whether it hands repair drives to another account |
| `outside_consumers` | subscription | list of distinct names | none | validated only | Other [outside consumers](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#outside-consumer) that share the login |
| `reserve` | subscription | map from `short`, `weekly`, `rolling` or `monthly` to a percentage above 0, up to 100 | none | validated only | The [shared-account reserve](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#shared-account-reserve): the share of each usage window kept free |

The `workers` section is validated whole. Only the audit acts on it, by
checking that each role's brief profile can be read:

| Key of `workers` | Type | Default | What it is |
|------------------|------|---------|------------|
| `max_concurrency` | positive whole number | `4` | Workers at once on the host |
| `default_timeout` | duration | `240s` | The deadline of one brief |
| `default_max_turns` | positive whole number | none | The turn budget of one brief |
| `ttl` | duration | `24h` | How long a finished run's directory is kept |
| `roles.<role>` | mapping | none | `account` or `accounts` (one is required, each listed under `accounts[]`), and the optional `profile`, `model`, `effort`, `timeout`, `max_concurrency` and `max_turns` |
| `model_families.<family>` | `{models, profile}` | none | The brief profile for each model listed |

### Review and repair size

Set both limits in the repository's managed base branch.

```yaml
dispatch:
  review_size:
    max_lines: 100
    max_files: 5
```

The hosted dispatcher compares the offered PR head with its merge base
against the offered base commit. It counts lines added plus lines removed and
counts changed paths. Git compares raw file contents as newline-delimited
text with the Myers algorithm. Binary files also count toward the path
limit. A rename counts as a removal and an addition. A change at or below
both limits uses the `simple` tier. Once the dispatcher has read the bounds,
larger changes and comparisons it cannot measure use `standard`. It waits
for a readable base policy before routing. Review responses, CI repairs and
conflict repairs of the PR use the same measure.

A runner limited to `tiers: [simple]` can take a small change. It shares
work with the other eligible runners in list order or by weight, subject to
the dispatcher's reserve and weekly reset preferences. If that runner is
full or unavailable, the dispatcher considers the other eligible runners
in the same pass.

## `workspace`

How the hosted Hub's dispatcher prepares the worktree of an agent, which has no
network. Without this section it installs what a `bun.lock` or `bun.lockb` at
the top of the repository names, without any script, and prepares nothing for
another package manager. An unknown field in `workspace` is refused.

| Field | Type | When absent | Read by | What it does |
|-------|------|-------------|---------|--------------|
| `workspace.setup` | list of shell commands | The install is derived from a Bun lockfile | dispatch | The commands that prepare the worktree, in order, from its top. The list replaces the derived install, and an empty list prepares nothing. The first command that fails ends the attempt before its agent starts |
| `workspace.setup_timeout_minutes` | whole number from 1 to 60 | `5` | dispatch | How long all the commands may take together |

```yaml
workspace:
  setup:
    - pnpm install --frozen-lockfile --ignore-scripts
    - pnpm run generate
  setup_timeout_minutes: 10
```

- **The base commit decides.** Both fields are read from the base commit that
  the work order names. An issue, an agent's work or a pull request's own branch
  cannot change them, so a change counts once it is merged. The scripts and
  manifests that a command reads are those of the worktree.
- **The commands are isolated.** They find the system's programs, the worktree
  and an empty home directory, which they share and which is gone afterwards.
  They have no file, variable or sign-in of the host's user and no Git
  repository. Like the agent, they can read the system's list of accounts.
- **The network is the package registries.** The commands reach the public
  registries of the package managers whose lockfiles the base commit holds, at
  any depth: npm, pnpm, Yarn, Bun, uv, Poetry, Cargo and Go. The host's owner
  allows any other one.
- **A script runs when a command runs it.** `npm ci` runs the install scripts
  of packages, and `npm ci --ignore-scripts` does not. `pnpm run generate` runs
  what the worktree's own files say, which in a pull request's worktree an agent
  may have written. Whatever runs can read the worktree and send it to a
  registry that the commands reach.
- **Leave tracked files as they are**, and write only into directories that Git
  ignores and that the host accepts. The agent's harness refuses a worktree with
  anything else in it.

What the host must provide, and how it allows a registry, is in
[the Hub's README](https://github.com/jig-harness/jig/blob/main/packages/hub/README.md#the-workspace-of-an-attempt).

## Priorities

Files declaring priorities sit outside `.config/jig.yaml`: a
repository's [priorities record](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
the host's [individual priorities file](#the-individual-priorities-file),
which overrides a repository's record on that host, and the host's
[weights file](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md).
The dispatcher reads them on every tick and reports the shortlist they give
beside what it started. They change what it starts only on a host whose
machine file sets [`priorities.enforce: true`](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#the-machines-dispatch-file):
there its pickups start in the ranking's order. The
[`priorities`](skills/priorities/README.md) skill validates and prepares a
change to either; the design, with the ranking rules, is
[design/priorities-and-overview.md](https://github.com/jig-harness/jig/blob/main/design/priorities-and-overview.md).

### The priorities record

`.config/priorities.yaml`, format `priorities/v1`, read from the
repository's default branch by the owner host's dispatcher. A repository
needs no other level's record: the site level is the optional hub's and a
host never requires it.

```yaml
format: priorities/v1      # optional; when present it must say priorities/v1
level: repository          # site, repository or individual
scope: acme/widgets        # what the level covers: the repository's owner/name here
revision: 3                # a whole number from 1; raise it with every change
objectives:
  - id: checkout-flow
    class: core            # core, tactical or peripheral: the lane its work falls in
    purpose: Customers can pay without leaving the page
    endState: The new checkout is the only checkout in production
    owner: payments maintainers
    epics:                 # tracker scope plus epic keys or labels
      - scope: acme/widgets
        keys: ["#120", "#131"]
    share: 0.6             # optional: a fraction of the core lane's starts
  - id: docs-refresh
    class: peripheral
    purpose: The guides match the product
    endState: Every guide was checked against the current release
    owner: docs maintainers
    epics:
      - scope: acme/widgets
        labels: [docs]
```

| Field | Value | Meaning |
| --- | --- | --- |
| `level`, `scope`, `revision`, `objectives` | required | The envelope. Any field other than these and the optional `format` is refused |
| `objectives[].id` | a string, unique in the record | The objective's stable name; a claim's charge records it |
| `objectives[].class` | `core`, `tactical` or `peripheral` | The lane its work falls in |
| `objectives[].purpose`, `endState`, `owner` | non-empty strings | Why it matters, how anyone can tell it is done, and the role that answers for it (a person only in a host's own record) |
| `objectives[].epics` | a non-empty list of `{scope, keys, labels}`, each with at least one key or label | The tracker work it covers: those epics and their children, or the issues carrying those labels |
| `objectives[].refs` | a non-empty list of `{level, scope, id}` | Instead of `epics`: objectives of another level it follows. Exactly one of `epics` and `refs` |
| `objectives[].share` | a number from 0 to 1 | Optional: its fraction of its lane's starts. Without one it takes an equal part of what the explicit shares leave. A lane's shares above one are refused |

An item's allocation owner is the first objective, in record order, that
covers it; its other memberships are shown, never counted. A record that
does not validate blocks objective allocation, and the report shows the
problem with the last valid revision and its age. There is no slot count:
`capacityLimit`, `limits` and `peripheralFloor` are refused as unknown
fields.

### The individual priorities file

`$JIG_HOME/priorities.local.yaml` (`~/.jig/priorities.local.yaml` by
default) holds one person's priorities on a host: a `priorities/v1` record
with `level: individual`, in the format above. It is the host's own, beside
the machine file and the weights file. It is never committed to a
repository, never placed in the machine file, and no host sends it to a hub
([ADR-0028](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md)).
The retired standalone dispatcher (`v0.442.5`) read it again on every tick,
so a change took effect on the next tick with no pull request. On `main`,
the owner of a Hub can hand it such a record with the Hub's
[`priorities` command](https://github.com/jig-harness/jig/blob/main/packages/hub/README.md#start-work-by-declared-priorities).

```yaml
level: individual
scope: me                  # the person the record speaks for
revision: 1
objectives:
  - id: this-week
    class: core
    share: 1
    purpose: Finish the checkout flow before the release
    endState: The checkout epics are closed
    owner: Ada
    refs:                  # a repository objective, by its record's scope and id
      - level: repository
        scope: acme/widgets
        id: checkout-flow
  - id: quick-fixes
    class: tactical
    purpose: Clear the small regressions
    endState: No open regression is older than a week
    owner: Ada
    epics:
      - scope: acme/widgets
        labels: [regression]
```

**Precedence.** The file overrides a repository's `.config/priorities.yaml`
on this host when it names that repository: an objective selects epics or
labels in the repository's tracker scope, directly or through a reference,
or references the repository's record (a `refs` entry with
`level: repository` and the repository's `owner/name` or its record's
`scope`). Its objectives, classes, record order and shares then govern
that repository's allocation, report-only and under
[`priorities.enforce`](#the-machines-dispatch-file) alike. The repository's
record is read only to resolve the file's references: a reference takes the
referenced objective's selectors, under the file's own class and share. A
reference resolves by the record's `scope`, so one written with the
repository's `owner/name` resolves only where the record's scope is that
name. A reference to another repository or to the site level is left to
where that record is read, and selects nothing in this repository. A
repository the file names nothing of keeps its own record. A missing, blank
or comment-only file overrides nothing. A repository's allocation counters
are kept per objective, so the week's shares start counting afresh under the
file's own objectives the first tick it governs.

**Failing closed.** The file is read only when it is safe to read. The path
is resolved to its real file, and the reader refuses:

- a dangling symbolic link, which is never read as a missing file;
- a path through a symbolic link Git tracks, another user owns, or that lies
  in a directory someone else may write, whether the file is there or not;
- anything that is not a regular file;
- a file Git tracks in any working tree it lies in, a nested or an outer one;
- a file beneath a `.git` entry Git cannot open, such as a nested repository
  whose link to its Git directory is broken: its index might track the file,
  so the refusal names that entry;
- a file, or a directory above it up to the filesystem root, that someone
  other than the reader's user or `root` owns, or that its group or everyone
  may write (a sticky directory such as `/tmp` included).

Create it owner-only (`chmod 600`, in a directory only you can write, as
`~/.jig` is by default): a file an editor writes under a `002` umask can be
writable by its group, and is refused.

It also refuses a file that is not YAML, has an unknown field, is a record
of another level, has a lane whose shares total more than one, or has a
reference of its own that does not resolve: a reference to an objective of
its own record that does not exist, or a cycle. For a repository it names,
a reference to an objective that repository's record lacks is refused
too. A refused
file blocks objective allocation on the host (on every repository for a
file that does not read, on the one repository for an unresolved reference
to it), and the tick report shows why. It never falls back to the
repository's record, and the machine file and the weights file read as
they would without it. Urgent issues, assigned bugs and unallocated work
still rank. On Windows a present file is refused, since its owner and
permissions are not checked there yet.

The tick report's `priorities.local` names the file (`source`), its
`revision`, whether it governed the repository's allocation (`governs`) and
why it blocks allocation (`blocked`); it is absent when there is no file.
`priorities.ts validate --local` checks the file as the tick reads it
([the `priorities` skill](skills/priorities/README.md)). Run in a
repository's checkout, it also fails a reference to an objective that the
repository's `.config/priorities.yaml` lacks. In `v0.442.5`,
`jig dispatch check` makes the same checks.

A host serving several people does not read a per-person file yet: the one
file at `$JIG_HOME/priorities.local.yaml` applies to every repository the
host ranks.

### The weights file

`$JIG_HOME/weights.local.yaml` (`~/.jig/weights.local.yaml` by default), the
host's own and never committed. The dispatcher reads it again on every tick,
so a change takes effect on the next tick with no pull request or restart.

```yaml
lanes:
  bug-other: 15
  core: 50
  tactical: 25
  peripheral: 10
```

| Field | Value | Default | Meaning |
| --- | --- | --- | --- |
| `lanes.core`, `lanes.tactical`, `lanes.peripheral`, `lanes.bug-other` | a number from 0 to 100 | 50, 25, 10, 15 | The lane's weight; its share of the weighted starts is its weight over the sum of the weights in rotation. 0 takes the lane out of rotation. The peripheral weight is also a floor owed across the week |
| `accounts` | | | Each account's weight for its share of new launches (issue #1402). Accepted and not yet read |

`urgent` (Urgent issues) and `bug-high` (assigned High bugs) have no
weight: they come first and next and count toward no share. A report ranks the
pickups the tick read (an Urgent issue outside that pool is not in it) and lists
the first 10 positions of the shortlist; under `priorities.enforce` the ranking
places every pickup the tick read, and the report lists the order they start in.
A missing file or entry means the default. A blank or comment-only file means
the defaults with no sections; an explicit `null` or `~`, or another
non-mapping value, fails closed. `priorities.ts weights`
([the `priorities` skill](skills/priorities/README.md)) refuses a dangling
symbolic link, at the file or at a directory above it, as unreadable rather
than reading it as a missing file.
The file fails closed: an entry outside 0 to 100 takes that lane out of
rotation, and an unknown lane or section, or a file that is not YAML, takes
every weighted lane out. The tick report names each problem. Under
`priorities.enforce` a lane out of rotation starts nothing: a broken file
leaves only Urgent issues, High bugs, unallocated work and the pickups the
ranking did not place to start until it reads again.

## Complete example

The example shows custom reviewer marker overrides; the
[hidden comment markers chapter](protocol/comment-markers.md#the-kinds-that-carry-markers)
gives the built-in values. Set the corresponding fields only for an override.

Every section, with values a typical repository might set. Copy only what
differs from the defaults. The fields only a host sets are not here, since a
repository's file refuses them: [`clones`](#clones-user-file-only) and
[a host's opt-in to bypass](#a-hosts-opt-in-to-bypass).

```yaml
gc:
  kinds: [tool-state, worktrees]
  worktree_roots: [../worktrees, ../retired-worktrees]
  inactive_worktree_roots: [../retired-worktrees]
  scratch_prefixes: [/tmp/example-test.]
  regenerable_paths: [.fallow, dist]
  verified_files:                        # a covered file keeps its worktree
    build/generated.bin: /opt/build-tools/verify-generated
priorities:
  start_policy:
    unallocated: {types: [bug], priority: high}
    hold_bug_other: true
    objective_bugs: true
workspace:
  setup:                                 # replaces the install derived from a Bun lockfile
    - pnpm install --frozen-lockfile --ignore-scripts
    - pnpm run generate
  setup_timeout_minutes: 10              # for all commands together
dispatch:
  identity: example-factory
  person: example-maintainer
  states: [todo]
  followup_command: /post-merge
  stalled_after: 30m
  stalled_scope: claimed
  stalled_relaunch: finish-once
  red_base_failures: 3
  red_base_window: 1h
  red_base_resume_at: a0b8d7e6f5c4b3a29876543210f1e2d3c4b5a698
  missing_priority: hold
  blocked_after: 30m
  drive_rounds_flat: 3
  pickup_within: 2h
  pickup_deadline: 3h
  allowed_providers: [anthropic, openai]
  review_size: { max_lines: 100, max_files: 5 }
  test_postgres:                         # only when hosted pickups need a database
    major: 16
    url_env: [TEST_DATABASE_URL]
  overlap:
    max_per_file: 4
    patience: { urgent: 0s, high: 30m, medium: 2h, low: 6h, none: 6h }
    file_rate: 0.5
    area_rate: 0.2
    unknown_cost: 0.5
    ignore: [CHANGELOG.md]
    quiet_after: 336h
    bound_patience: 24h
    expedite: [urgent]
  followup_within: 1h
  followup_stale_after: 24h
  followup_routine: [local-leftover, person-owed, drafted-items]
  notices_linger: 1h
  notices_branch: jig-dispatch-notices
  renotify_after: 24h
  reviewer_failures_before_escalation: 3
  redrive:
    stalled: 1
    conflict: 1
    ci: 1
  labels:
    enabled: true
    prefix: "jig:"
    only_labeled: false
  adopt:
    enabled: true
    authors: [example-factory]
    within: 168h
    trusted_automation: false            # request each listed bot's drive or rearm by hand
  pool:
    states: [todo]                       # needs do_item.claim_marker: true
    types: [bug, improvement]
    include_labels: [ready-for-factory]
    exclude_labels: [human-ops]
    allow_implicit_todo: false            # effective only for GitHub Issues in labels mode
gates:
  command: make check                    # required by resolve-review-comments
  dispatch_fast: false                   # true: fast checks in dispatched passes and in drives armed with --targeted-checks
  single_file_test_cap: fail             # `warn` on an integration branch
review:
  bots:
    - example-review[bot]
    - login: example-confirmation[bot]
      confirmation_marker: "<!-- example-confirmation -->"
      chat_marker: "<!-- example-chat -->"
  deferral_team: ENG
  repo_label: web
  repo_slug: example/web
  job_pattern: "^AI review"
  required_checks: ["AI review"]
  scanner_apps: [sonarqubecloud]
  taxonomy:
    types: [bug, feature, chore, docs]
    repos: [web, api]
    sizes: [xs, small]
    categories: [correctness, security, tests, docs, style]
    context_prefixes: ["area:"]
    ownership_prefixes: ["team:"]
    provenance_label: pr-followup
    epic_label: epic
  reviewer_app: example-review
  reviewer_silent_pulls: 3
  reviewer_check_pattern: "^ai[ _-]?review(\\s*\\(.+\\))?$"
  reviewer_evidence: sticky             # sticky | review_object
  reviewer_poll_max_seconds: 300
  draft_skipping_reviewers: [coderabbitai]
  sticky_marker: "<!-- example-review-summary -->"
  reviewed_sha_marker: ai-reviewed-sha
  skip_notice_marker: ai-review-skip-notice
  skip_excluded_paths: [package-lock.json] # match the reviewer's exact exclusions
  severity_formats:
    - login: example-linter[bot]
      shape: badge                       # bold-token | badge | html-badge | pipe-fields | icon-fields
      severities: { Sev1: blocker, Sev2: high, Sev3: medium, Sev4: low }
  code_scanning_severities: { critical: blocker, high: high, medium: medium, low: low, error: high, warning: medium, note: low }
  lenses:
    dir: .config/review-lenses           # the repository's own lens files
    off: [LENS-004]                      # lenses not to run
    triggers:                            # appended to a lens's own trigger
      jig.swallowed-failure:
        added_lines: ['\bunwrap_or_default\(']
        exclude: ["spec/**"]
repository:
  base_branch: develop                   # default: the repository's default branch
  remote: upstream                       # default: origin
  icon: assets/icon.svg                  # default: auto-detected from favicon.svg / apple-touch-icon.png / ...
pull_requests:
  stacking: branch                       # none | native | branch
  max_stack_depth: 4
  open_as: draft                         # draft | ready
  mark_ready: 1                          # after round N | converged | never
  branch_name: "feature/{key_lower}-{slug}"
  issue_link: closes                     # closes | refs | none
  size_budget: 600
  labels: [agent-authored]
  labels_from_issue: { "kind:db-migration": needs-dba-review }
  reviewers_from_issue: { "kind:db-migration": ["@org/dba"] }
  title_format: pattern                  # conventional | free | pattern
  title_pattern: "{key}: {summary}"      # with title_format: pattern
  base_rules:                            # first match names the base; else the integration branch
    - when: { labels: ["fixversion:2.4"] }
      base: release/2.4
  commit_prefix: "{key}: "               # every commit message starts with the key
  instructions: docs/pr-instructions.md  # repository-specific pull-request writing instructions
  trusted_automation:                    # bots whose converged pull requests count as the repository's own
    - login: renovate[bot]
      update_types: [patch, minor, pin, lockfile]
    - dependabot[bot]
  publish:                               # optional extra paths that wait for publish approval
    protected_paths: ["scripts/ci/**"]
  merge:                                 # dashboard merge keys, read from the base branch
    mode: merge                          # delegated-merge policy only: nothing reads it now
    check: always                        # require a Jig check before a dashboard send
    method: squash                       # or merge: method sent for dashboard merges when allowed by GitHub
    identity:                            # delegated-merge policy only: nothing reads it now
      app_id: 12345
      installation_id: 67890
    protected_paths: ["review/**"]
    when_ready: true                     # allows the dashboard's Merge when ready switch; never offered when protected paths are touched
    classes:                             # delegated-merge policy only: nothing reads it now
      - name: small-fixes
        commits: [fix]
        authors: [own]
        paths: ["src/**"]
        max_size: small
        max_changed_lines: 200
        refuse_labels: [security, manual-ops, hitl]
        refuse_paths: ["src/migrations/**"]
        required_checks: [gates]
        reviewer_check: AI review
        method: squash
drive:
  validation_plan_command: "<your plan command>"   # changed files on stdin, JSON plan on stdout
  load_guard_command: "<your load-guard command>"  # returns once the machine can take heavy checks
  dependency_install: { "bun.lock": "bun install --frozen-lockfile" }
  change_areas_catalog: docs/change-areas.yaml
  change_areas_fields:
    area:
      reviewRisk: [high]
    validation:
      separateSuite: boolean
  reviews_drafts: true
  status_poll:
    waiting_share: 0.25                  # waiting polls slow below this fraction of either REST core or GraphQL
    max_interval_seconds: 300
  max_rounds: 10                         # default round budget of a drive; --max-rounds overrides
  max_total_rounds: 8                    # round ceiling per pull request, across re-arms; at most 50
  max_wall_clock_hours: 12               # optional: hours a pull request may be driven from its first launch
  growth_rounds: 2                        # counting rounds after Ready before the growth advisory may raise
  growth_ratio: 0.5                       # grown non-test lines / current non-test lines
  growth_floor_lines: 100                 # least grown non-test lines the advisory may raise on
  churn_rounds: 4                        # rounds of non-blocking findings on one file before the drive parks; 0 off
  pass_deadline_retries: 2               # passes a drive restarts (deadline or background task)
  pass_transport_retries: 2              # passes a drive restarts after a provider transport reset
  ci_repair_rounds: 2                    # CI-repair passes per head and failing check; 0 stops on red
  pass_model: sonnet                     # a model id, an alias or a routing tier; --pass-model overrides
  escape_baseline_doc: docs/review-loop-baseline.md
autonomy:
  level: attended                        # attended | unattended | wide
  max_level: unattended                  # the ceiling a person's layer may choose up to
  off_hours:
    level: unattended                    # inside a window; capped by max_level
    schedule: ["Mon-Fri 20:00-07:00", "Sat-Sun", "Mon 00:00-07:00"]   # machine local time
  park_classes: [ready, merge, release, scope, human-thread, reviewer-posture, next-item, reopen-or-waive, dark-dial, rules, destructive, legal, copy]
ci:
  required_checks: [build, test]
  hold_label: ci:hold
  hold_sentinels: []
  advisory_checks: []
  rerun_failed_once: true
  log_command: bun scripts/ci-log.ts       # input and exits: see the Protocol's repo-commands chapter
  repair_skill: ci-support                 # the skill a CI-repair pass loads
issue_tracker:
  adapter: linear                        # or jira, or github, the default
  team: ENG                              # required by the Linear and Jira adapters
  person_checks: ENG-123                  # standing open issue for person-only checks
  by_hand_labels: []          # labels only a person sets
  file_command: /jig:file-issue
  taxonomy: docs/label-taxonomy.yaml
  states:
    triage: Triage
    backlog: Backlog
    todo: Todo
    in_progress: In Progress
    pr_open: Awaiting Review             # optional; unset, no item moves there
    blocked: Blocked                     # optional; unset, no item moves there
    in_review: In Review
    ops_pending: Ops Pending
    done: Done
    canceled: Canceled
    duplicate: Duplicate
  labels:                                # label role -> the tracker's label
    epic: epic
    hitl: hitl                           # facets: hitl:<stakeholder>
    manual_ops: manual-ops
    followup: pr-followup
    bug: [bug, type:bug]
    pattern_prefix: "pattern:"
    batch_sizes: [xs, small, medium]
    extractable_tails: [hitl, hitl:legal, hitl:tactical, manual-ops, pr-followup]
    epic_types: [Epic]                   # Jira, GitHub: issue types that are epics
  facets:                                # where type, priority and size are kept
    priority: { store: native }          # Linear's priority field, the default
    size: { store: label, prefix: "size:" }
  types:                                 # work type -> the labels that mark it
    bug: [bug, type:bug]                 # default: labels.bug
    feature: [feature, type:feature]
    improvement: [improvement, type:improvement]
    task: [task, type:task, chore]
    spike: [spike, type:spike]
  github:                                # read by the github adapter only
    repository: acme/app                 # default: the git remote's
    states_from: project                 # default: labels
    project: https://github.com/orgs/acme/projects/1
    status_field: Status
    priority_labels:
      urgent: "priority: urgent"
      high: "priority: high"
      medium: "priority: medium"
      low: "priority: low"
  jira:                                  # read by the jira adapter only
    site: https://example.atlassian.net  # required by the jira adapter
    api_base: https://api.atlassian.com/ex/jira/11223344-a1b2-c3d4-e5f6-001122334455  # default: requests go to site
    issue_type: Task
    states_by_type: { Epic: { in_progress: In Delivery, in_review: null } } # default: the repository state map
    subtask_type: Sub-task               # default: the project's one sub-task type
    priorities: { urgent: [Highest, Blocker], high: High, medium: Medium, low: [Low, Lowest] }   # a list: each read, the first written
    resolutions: { done: Done, canceled: ["Won't Do", "Won't Fix"], duplicate: Duplicate }
    link_types: { blocks: [Blocks, { name: Depends, inverted: true }], related: Relates, duplicate: Duplicate }
    field_labels: { Size: "size:" } # a field's values read as labels
    pool_issue_types: [Task, Bug]        # default: every issue type
    blocked_fields: { reason: Blocked Reason, since: Blocked Since }   # default: no field is written
do_item:
  agents:
    default: general-purpose
    integrator: integrator
    catalog: { api: backend-dev }
    codearea_areas: { "area:billing": billing }
    labels: { frontend: frontend-dev }
    title_keywords: { migration: backend-dev }
  scouts:
    backend-dev: [schema-scout, api-scout]
  gates:
    - { labels: [db-migration], paths: ["migrations/**"], skill: db-migration-review }
  guidance:
    - { labels: [db-migration], paths: ["migrations/**"], skills: [jig:review], notes: "Add a rollback beside every forward migration." }
  execution_plan_block: execution-plan-v1
  arm_drive: auto                        # auto | tab | background | print
  preflight_command: "<your start-rules command>"   # input and exits: see the Protocol's repo-commands chapter
  claim_from: [todo]                     # canonical states a claim may start from
  claim_marker: true                     # a claim marker, the claim's token across hosts (dispatch.pool needs it)
  override_label: started-early          # example label, replace with an existing tracker label
  post_merge_state: done                 # done | ops_pending | in_review; short of done needs issue_link: refs
  post_merge_closer: the release lead    # who closes an item left short of done
  work_types:                            # fields of the depth table to override
    task: { review_skip_lines: 80 }
orca:
  board: { in_review: review, completed: shipped }   # custom board columns
work_batch:
  point_budget: 16
  size_points: { xs: 1, small: 2, medium: 6 }   # keys: exactly issue_tracker.labels.batch_sizes
  max_items: 6
  solo_flags: [privacy-review]           # added to the derived solo-only flags
  sizes: [xs, small, medium, large, xl]
  ranking:
    sizes: { xs: 2, small: 1, medium: 0 }
    provenance: 3
    shared_area_label: 1
file_issue:
  sweep:
    move: false                          # comment on an incomplete issue, never move it
routing:                                 # absent: routes derived and printed, none applied
  complex_flags: [has-migration, api-change, dpa-relevant]
  pickup_tiers_by_size: { xs: simple, s: simple }
  types:
    feature: { effort: max }
  raise:
    flags: catalog
    sizes: [large, xl]
    reviews: true
  models:
    claude-code: { simple: sonnet, standard: sonnet, complex: opus }
    codex: { complex: sol }
  model_tiers:
    codex: { gpt-house: { tier: strategic, reason: "our gateway's flagship" } }
  family_tiers:                          # the older spelling, read as model_tiers entries
    codex: { terra: { tier: execution, reason: "the provider serves Terra as listed" } }
  stages:
    steward: { models: { codex: { standard: gpt-house } } }
    work_batch: {}
  subagents:
    scout: { claude-code: haiku }
    review_standard: { codex: simple }
  efforts:
    codex: { max: xhigh }
fleet_health:
  config: .config/fleet-health.yaml
  snapshot_dir: ~/.local/state/jig/dashboard
verify:
  store: ~/.local/state/jig/evidence     # usually set in the user file
  output_lines: 60
  timeout_minutes: 30
  retention_days: 30
adr:
  directory: docs/adr
  rules_file: docs/adr/rules.yaml
sheets:
  repositories:
    beta: ../beta
descar:
  lint_command: "bun scripts/check-descarring-scars.ts"
docs:
  root: docs
  schema: docs/.frontmatter-schema.yaml
  stale_after_days: 180
  promoted_statuses: [approved, active]
  index:
    preamble: docs/.index-preamble.md
    descriptions:
      guides: How-to pages for contributors
    descriptions_from_readme: true
    order: [guides, architecture]
    frontmatter:
      title: Documentation index
      type: reference
      tags: [navigation]
promote_memory:
  lint_command: "<your memory lint> --dir {dir} --file {file}"
  target_dir: docs/retrospection
fix_ci:
  regenerate_commands:
    - bun run generate:api
resolve_conflicts:
  generated:
    - paths: ["src/generated/**"]
      command: bun run generate
  sequenced_migrations:
    - directory: db/migrations
      journal: db/migrations/journal.json
      snapshots: ["db/migrations/meta/{sequence}.json"]
      command: bun run rebuild:migrations
  hotspot_min_merges: 3                 # default: 3
  obligations:
    - check: Preserve the repository's validation guards in every resolved hunk.
    - check: The complete resolved result passes its configured checks.
      command: bun run gates
github_actions:
  conventions_doc: docs/ci.md
design_brief:
  kit: docs/design-kit
  design_language: docs/design.md
  prototypes: design/prototypes
  handback:
    forbidden_terms: [Retired Example]
    widths: [390, 768, 1440]
    rubric: docs/design-kit/rubric.md
    scorecard: design/prototypes/review-scorecard.md
    browser_executable: /usr/bin/chromium
decide:
  policy_files: [AGENTS.md]
  rules_directory: .claude/rules
  glossary_file: CONTEXT.md
  architect_agent: architect
  escalation_labels: [agent:architect]
explain:
  figure_build_command: "<your figure build command>"
plan_epic:
  ops_check_command: "<your ops check command>"   # prints {"complete": true|false, "evidence": "..."}; see the Protocol's repo-commands chapter
  max_plan_age_days: 30
  scope:
    candidates: propose          # or report
    destination: follow_up_epic  # or backlog
    signs: both                  # or priority_rule, outside_work, none
    follow_up_type: chosen       # or a mapping, such as { Feature: Chore }
reflection:
  enabled: true
  store: filesystem
  path: ~/.jig/reflections
  command: "<your store command>"
  notion:
    database: 0123456789abcdef0123456789abcdef   # the id init printed, or a link
  github:
    repository: example/reflections      # owner/name
  journal: .scratch/reflection-journal.jsonl
  classes:
    - slug: missing-guard
      shape: A required check is absent from a reusable workflow.
  classes_from: ~/.jig/reflection-classes.yaml
  escalate_after: 3
  timeout_sec: 120
  mode: quick
changelog:
  file: CHANGELOG.md                     # setting it turns the changelog skill on
  format: keep-a-changelog               # default: detected from the file
  notes_dir: changes
  version:                               # default: derived from package.json, pyproject.toml, Cargo.toml
    files:
      - { path: package.json, key: version }
  products: null                         # map of products instead of top-level file/version/tag_prefix/release_paths for multi-product repos
  release_paths: [src/]                  # a change here needs a note that asks for a release
  note_paths: [docs/]                    # a change here needs a note
  placeholders:
    - files: ["docs/*.md"]
      from: "since: next"
      to: "since: {version}"
  after_version: npm install --package-lock-only
  unreleased: write                      # Keep a Changelog only: write | wait
  authors: true                          # Common Changelog only
  tag_prefix: v
  release:
    push: direct                         # direct | pull-request
    branch: changelog-release
    rerun_failed_gates: 1                 # 0 disables failed-check retries
    tagged_by: workflow                  # workflow | person: who creates the tags
  consumer_actions: true                 # a breaking entry declares a consumer action
  consumer_actions_record: consumer-actions.json  # Keep a Changelog only
code_stats:
  areas:                                 # ordered, first match wins; replaces the default areas
    - name: product
      description: The shipped applications
      paths: ["apps/**", "packages/**"]
    - name: content
      paths: ["content/**"]
      content: true                      # YAML and JSON here are data
  default_area: production
  kinds:
    test: ["scripts/smoke-*.sh"]
  modules: ["apps/*", "packages/*"]      # default: from the workspace manifests
  classify_command: "<your classify command>"   # paths on stdin, JSON lines on stdout
followup:
  off: [workspace-board]                 # core arms this repository does not run
  release_item_labels: ["area:release"]  # the labels of a release tracker item
  authority:
    file-items: ask                      # tighten an act; a looser level is refused
  arms:                                  # the repository's own arms
    - id: docs-site
      when: [docs]
      instructions: .config/followup/docs-site.md
    - id: verify
      skill: /team:verify
specs:
  adapters: [body]                       # default: every layout present, then body
  body_section: Spec
  verification_section: Verification
```

## Outbound cost reports

The [cost ledger](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) needs no configuration. It shares
`~/.local/state/jig/tracker/budget.sqlite` with the budget record, preserving
the existing table and adding hourly totals in `outbound_cost`. Each row names
the system, a hashed credential key, operation, caller and unit, and totals
requests, cost, duration, estimates, unknown costs and failure classes. A
GitHub row also names, in `outbound_cost_quota` beside it, the hashed key of
the quota owner whose record it spent and the window it spent: `requests`
(core), `complexity` (GraphQL), `search`, `none` (the `rate_limit` endpoint)
or `unknown`. The window comes from the answer's `x-ratelimit-resource`
header where the answer shows headers, else from the `gh api` route, else
from a table of the subcommands Jig runs (`gh pr view` spends GraphQL
points, `gh run list` core requests); a subcommand the table does not know
is `unknown`, never guessed. A row written before owners were kept names
neither, and the reports infer its window from its unit and operation.
A row whose requests include conditional reads GitHub answered
`304 Not Modified` counts those answers in `outbound_cost_not_modified`
beside it, so a route's unchanged re-reads show apart from its other
requests. Where the call's repository is known (the `gh` path reads it
from the command line: `-R`/`--repo`, a `repos/<owner>/<repo>` route, a
GraphQL request's `owner` and `name` variables, else `GH_REPO`), the part
of the row that repository took is kept in `outbound_cost_repository`
beside it. The ledger holds 7 days; an unavailable database never stops an outbound call.

`jig budget [--hours <1..168>] [--json]` reads the last 24 hours by default,
with per-operation, per-caller and per-repository totals (requests, how
many of them were answered `304 Not Modified`, cost) and the latest known
balances. Spending on no known repository, which includes every row
written before repositories were kept, is grouped as `(no repository)`;
`--json` lists the groups under `repositories`. A call that had no credential (no Linear key, and a `linear` client that is not
logged in or not installed) spent nothing: it is kept under no credential
with no requests, and listed apart, under its system's reason (`no Linear
key configured`), with how many calls and which callers had no key
(`noCredential` in the JSON). A logged-in `linear` client's calls are its
own login's, labelled as such (`credentialLabel`), never shown as a hashed
key.
Each provider account the machine file lists gets a line for its day in
its cap's time zone: what the day counts against the daily cap (known
costs, running reservations and the reservations kept for unknown costs),
its passes, how many were priced from configuration or have an unknown
cost, how many passed the per-run ceiling, and its costliest stages; a
flat-rate account's passes are counted, not priced (`providerAccounts` in
the JSON).
Waiting drive status probes record `drive-status poll wait` and
`drive-status poll skipped` in the `polls` unit. Budget delays append
`(REST core)` or `(GraphQL)` to the operation and name the limiting
window. The driver's optional final-CI and takeover polls have their own
operation names. The wait rows record time and the skipped rows estimate
how many polls the base cadence would have made. Both report zero requests
and spend zero quota. A wait held on the hub's change feed records
`drive-status hub poll wait` and `drive-status hub poll skipped` the same
way, and each of its `changes` calls is one `hub` request. A waiting
evaluation that reads the hub's copy of its pull request makes one more
`hub` request (`read`) and records, under the hub's credential with no
requests, `drive-status hub evaluation served` or
`drive-status hub evaluation direct (<why>)` in the `evaluations` unit,
`why` being `resting`, `budget`, `unanswered`, `refused`, `absent`, `stale`,
`incomplete`, `oversized`, `malformed` or `header`; a served evaluation
whose verdict was gathered again from the forge is counted apart as
`drive-status hub evaluation ends-wait`. A served one and an ends-wait one
also record each family the served attempt read (`pull`, `checks`,
`statuses`, `reviews`, `comments`) as `drive-status hub read served
<family>` or `drive-status hub read direct <family> (<why>)` in the `reads`
unit.

The dispatch receipt's outbound section shows the tick's own spending and
costliest operations per system. Linear reports measured complexity points;
GitHub reports points when the query includes its cost, with unknown or
estimated costs marked separately, and each window's spending (`by window`),
estimates and an unknown window shown as such. The ledger contains no request payloads
or raw credentials. A caller identifies one tick, one pass and its stage,
or a skill a person ran.

A `calls-failing` need appears once per caller and system when a caller
outside the tick and its passes has at least 20 calls to the system, in the
ledger's last hours, that were all refused as `unauthorized` or `invalid`
under credentials that never succeeded;
it is withdrawn once the ledger holds no such calls.

A `low-quota` need appears once per quota when the prior hour's spending would
empty the balance before refill and is withdrawn when that projection clears.
Forecasting weights partial hourly buckets assuming uniform spending, credits
continuous refill and honours fixed-window resets. Unknown complexity costs
cannot drive a points forecast. Other applications' spending is visible in
the balance but cannot be attributed to Jig's operations. These reports add
no GitHub admission window and no dashboard quota view.

### Repository start policy

> **Historical (`main` release `v0.442.5`):** The `priorities.start_policy`
> fields below belonged to the retired standalone dispatcher
> (`plugin/dispatch/`). The hosted Hub on `main` does not read
> `priorities.start_policy.*`; the audit schema validates them for
> compatibility with repositories configured for that release only.

On the retired dispatcher (`v0.442.5`), when priorities enforcement was active, a
restrictive repository start policy held fresh pickups whenever ranking
could not be evaluated. An unreadable weights file therefore held every
fresh pickup, including Urgent and High-bug work; an invalid `lanes` entry
instead took only its affected weighted lane out of rotation.

With the host's `priorities.enforce: true` in `v0.442.5`, a repository
could constrain its pickup starts in `.config/jig.yaml`:

```yaml
priorities:
  start_policy:
    unallocated: hold            # start (default), hold, or a filter below
    hold_bug_other: true         # default: false
    objective_bugs: true         # default: false
```

| Field | Type | Default and behavior (`v0.442.5`) | Read by |
| --- | --- | --- | --- |
| `priorities.start_policy.unallocated` | `start`, `hold`, or a filter | `start`: admit unallocated pickups | dispatch (last read by release v0.442.6's dispatcher; validated only by audit) |
| `priorities.start_policy.hold_bug_other` | boolean | `false`: use the host's weighting for the repository's `bug-other` lane | dispatch (last read by release v0.442.6's dispatcher; validated only by audit) |
| `priorities.start_policy.objective_bugs` | boolean | `false`: keep assigned Medium, Low and unprioritized bugs in `bug-other` | dispatch (last read by release v0.442.6's dispatcher; validated only by audit) |

A filter was a mapping such as `unallocated: {types: [bug], labels: [security],
priority: high}`. A matching type or label admitted an item only when it also
met the priority floor, if supplied. The floor was `urgent`, `high`,
`medium`, or `low`; missing priority fell below every floor. Either list
could be omitted, and omitting both selected all types and labels. `hold`
held every unallocated pickup; `start` kept the default behavior. Held
pickups and their reasons appeared as quiet in the tick report. The policy
applied only while priorities enforcement was enabled.

`hold_bug_other: true` paused the `bug-other` lane for that repository.
The default, `false`, left it under the host's lane weights. With
`objective_bugs: true`, assigned Medium, Low and unprioritized bugs that
belonged to an objective entered its lane. Urgent items and High bugs
retained their higher tiers. This option defaulted to false to preserve the
existing ranking.

A host in `v0.442.5` could override each key independently in
`$JIG_HOME/weights.local.yaml`:

```yaml
repositories:
  example-org/example-repo:
    unallocated: {types: [bug], priority: high}
    hold_bug_other: true
    objective_bugs: true
```

The host entry wins over the repository setting, which wins over the default.
In `v0.442.5`, the tick report and `jig dispatch line --json`
name the values and their sources. A conflicting pull request that stopped for a person's
decision stays parked on the same head when its linked work lies outside the
objectives and the repository policy holds it. An answer, explicit re-arm,
new pull request head, or objective match allows the usual re-drive. An invalid policy prevents
pickup starts under enforcement until corrected. An unreadable weights file
holds unallocated starts and takes weighted lanes out of rotation.
