# Contributing to Jig

How a change to Jig is made, checked and merged, for people and agents
alike. [AGENTS.md](AGENTS.md) holds the rules every session needs and points
here for the detail; [docs/](docs/README.md) says how Jig's own documents are
governed; [plugin/AGENTS.md](plugin/AGENTS.md) adds the rules for anything
under `plugin/`.

**Contributing from outside the maintainers?** Read
[Outside contributions](#outside-contributions) first: it says what is
welcome and where to raise it. Work is tracked on
[GitHub Issues](https://github.com/jig-harness/jig/issues), which anyone can
read and file into; the steps below marked "maintainers" need write access to
the repository, and a contributor can skip them.

## Commits and pull requests

- Conventional Commits (`feat:`, `docs:`, `chore:`, …), on feature branches
  with pull requests against `main`. The hosted hub's
  [program branch](GLOSSARY.md#program-branch), `hub-1.0`, is merged and takes
  no more work. As it was there, code with no place in the target architecture is
  deleted once kept code no longer imports it, and the delivery tooling keeps
  working at every step
  ([ADR-0033](docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md)).
- **One cohesive pull request per piece of work.** Related changes, such as
  the accepted recommendations of one audit or a round of documentation
  fixes, go in one pull request. Split only where a part needs its own
  decision by a person or the change grows past what one review can hold,
  and then by area, not by item. Small pull requests that touch the same
  files (this file, AGENTS.md, CHANGELOG.md, the configuration) conflict with
  each other at every merge.
- A pull request whose change a team using Jig would notice (always one that
  changes `plugin/`) records it as a [change note](changes/README.md) under
  `changes/`
  ([which changes get one](changes/README.md#when-a-pull-request-needs-one)),
  never as an addition to [CHANGELOG.md](CHANGELOG.md)'s Unreleased or
  release sections or a change to the plugin version. A pull request that changes `plugin/` gives its note
  `release: patch|minor|major`; after the merge, the release step writes the
  note into the changelog and moves the version, and the release commit is
  tagged once its gates pass
  ([ADR-0004](docs/adr/ADR-0004-change-notes-released-after-the-merge.md)).
  A file that must name the version a change ships in (a `since:`) names
  `next`, which the release replaces.

### Repair origins

When you merge a fix into `main`, keep its `fix:` subject and the pull request
number, for example `fix: restore the summary (#124)`. Copy the
[repair origin](GLOSSARY.md#repair-origin) into the final squash message. Put
a blank line before it and use one line in one of these forms.

- `Repair-Origin: #123 (reproduced on the earlier base)` when you established
  which change introduced the defect. You can also use an unambiguous lowercase
  hexadecimal commit ID of 7 to 40 characters.
- `Repair-Origin: none` when no change introduced the defect.
- `Repair-Origin: unknown` when you could not establish which change did.

Fetch with `git fetch origin` and run the [landed repair report](tools/post-merge-outcomes/README.md#checking-landed-repairs)
during the post-merge pass. It lists fixes that
need attention and exits successfully. To supply a forgotten statement, open
a follow-up pull request with a `chore:` title. When you choose **Squash and
merge**, put the [two correction lines](tools/post-merge-outcomes/README.md#checking-landed-repairs)
in the final commit message before confirming the squash. Fetch again
with `git fetch origin` before rerunning the report.

When reverting a change, state the reverted change as its repair origin, as
the [revert instructions](plugin/skills/resolve-conflicts/references/repair-origin.md)
describe.

## Parallel workspaces

Jig is worked in many [worktrees](GLOSSARY.md) of one clone at once, each
with its own agent ([M12](modules/M12-parallel-agent-ergonomics/README.md)),
so moves that are harmless alone collide here.

- **Reuse a branch before creating one**: `git fetch origin`, then
  `git branch -a` and the open pull requests; stop if the fetch fails.
  Otherwise two agents on one item open two diverging branches. When another
  worktree already has that branch checked out, its agent owns the item:
  work there only after that agent has stopped and handed it over, and never
  force a second checkout.
- **Never move work with `git stash`**: every worktree shares its stack, so a
  stash pushed in one can be popped in another. Commit work in progress
  instead.
- **Install only with `bun install`**: another package manager writes its own
  lockfile beside `bun.lock` and installs versions the gates and CI do not
  test.
- **Never edit an installed dependency**: on Linux `bun install` hardlinks
  every installed file from Bun's global cache (each worktree's file is the
  same file on disk as the cache's, not a copy), so one in-place edit under
  `node_modules` changes that dependency in every worktree on the machine.
  Both install roots (the repository's and the website's) run
  `scripts/protect-installed-dependencies.ts` as their `postinstall` step (a
  script the package manager runs after each install, when the install's
  lifecycle scripts are enabled), which therefore makes each shared file
  read-only in either install. The script skips Windows, where a
  read-only file cannot be deleted and the next install would fail.
  `scripts/vendored-sources.ts` holds the vendored copies to the published
  bytes (`.config/vendored-sources.yaml`). Run every step in this bullet
  from the affected install root: the repository's, or `website/` for the
  website's own `package.json`, `bun.lock` and `node_modules`. Change a
  dependency's behaviour by bumping it in `package.json` and `bun.lock`, or
  with a patch committed to the repository: `bun patch <package>` makes a
  private copy, which may keep a read-only mode; only after `bun patch`
  (never before it: until then the
  files are still shared with the cache), `chmod -R u+w node_modules/<package>`
  lets you edit that copy, and `bun patch --commit <package>` records the patch. A
  check that reports a modified installed dependency (one that does not match
  its published bytes) is answered by reinstalling it from a clean cache
  (remove this worktree's `node_modules` and reinstall with Bun from a clean
  source), never by
  refreshing a vendored copy from it; other worktrees holding the same
  modified file report it the same way and reinstall too. A vendored copy
  that is stale against an installed dependency that verifies, or that was
  just reinstalled, is refreshed with its regenerate command as usual. CI
  installs pass `--ignore-scripts`, which skips the read-only step. A local
  install with that flag also skips the step but can still inherit read-only
  files from an earlier install that shares its cache.
- **Suite runs admitted by the machine's load**: `bun run test`, including
  suites selected by manual gates, runs under the machine-wide resource lock
  ([M12](modules/M12-parallel-agent-ergonomics/README.md)'s
  `with-resource-lock.ts`), because the suite spawns process trees by the
  hundred and more runs than the machine can carry make each slower than
  the runs in sequence. A run starts while the machine has room for one more
  (its [load admission](GLOSSARY.md), with one run's cost the suite's worker
  count) and otherwise waits, saying what it waits on and who holds the
  lock, up to an hour by default (`LOCK_TIMEOUT`). `LOCK_SLOTS=1` makes it
  one run per machine; `jig gc --collect` waits for every run and holds back
  new ones while it collects. Native Windows uses one worker because
  concurrent process startups and process-table queries exceed the tests'
  budgets; other platforms use four. CI and `RESOURCE_LOCK_BYPASS=1` skip
  the lock. A single file run with `bun test <file>` takes no lock; targeted
  tests in a [dispatched pass](#local-validation-in-dispatched-passes) take a
  lock share sized to their worker count. After the last test,
  a test process kills every descendant a test left running whose identity
  it can read, and reports on stderr what it killed and what it had to leave
  (`lib/test-reap-children-bun-preload.ts`): a reported leak is a fixture
  that did not clean up, not noise.

Test scratch also has persistent fixture registrations outside the temporary
directory. A child qualifies for recursive registration when it uses the
current Bun executable with `--no-env-file` and an explicit empty `--config`.
This path accepts direct file or evaluation programs without additional
application arguments.
The launcher copies that configuration before starting the child, so another
fixture cannot change its startup behavior between inspection and execution.
Use those arguments for fixtures that need no runtime configuration. Preserve
native launch behavior where it is what a regression tests: shell commands,
workers and nested test runners remain explicitly unverified, and their
scratch is retained. A process exiting does not prove its children exited.

The `fixtureStartup` option on `scopeTestTmpdir` is for a runner's initial
preload, before fixture code can launch work. The caller must ensure that
it runs before user or global startup hooks and environment changes. It
asserts a startup order the caller owns. A helper first called later cannot
claim that coverage. See [test scratch](packages/harness/src/gc/README.md#test-scratch)
for collection setup and the checks before removal.

## Pull-request lifecycle

Jig's own form of [M7's loop](modules/M7-pr-lifecycle-review/templates/PR-LIFECYCLE.md):

1. Before opening, read your whole diff against the pull request's base
   (`main`) as a reviewer would and run
   `bun run gates`.
2. Open the pull request as a draft. Jig's AI reviewer reviews drafts
   (`drive.reviews_drafts: true`), so the reviewers that skip drafts spend
   their pass on a head it has already cleaned.
3. Drive the review with `/jig:drive-pr`, which marks the pull request Ready
   after the first round (`pull_requests.mark_ready`), or one pass at a time
   with `/jig:resolve-review-comments`, marking it Ready yourself once that
   first round has settled. Every thread ends with a declared outcome and is
   resolved. Between rounds the drive holds CI with the `ci:hold` label
   (`ci.hold_label`, [M13's hold](modules/M13-pipeline-economy/README.md#7-hold)):
   while it is on, the `gates` check fails without running the jobs, and
   removing it runs them in full. Any other label's event starts a mirror
   run: it skips the heavy jobs, cancels no run, and its `gates` waits for the
   newest real run on the head and repeats its result, holding a runner while
   it waits. The label only saves CI: a drive adopts one it did not add, and
   a person stops a running drive with `drives.ts --stop`. A drive that
   stopped for good can leave the label behind; remove it by hand
   (`gh pr edit <PR> --remove-label ci:hold`), never by rerunning the held
   run.
4. The pull request may merge once a round after Ready has settled: every
   reviewer has reported on the current head, no thread or summary finding is
   left unanswered, and the required checks are green. Read
   [ADR-0003](docs/adr/ADR-0003-a-person-merges.md#decision) from `main` to
   determine who merges. It requires an independent check of the current
   head and allows the checker to merge after repairs limited to tests or
   wording. A change that is or may be reserved waits for the maintainer's
   own approval at that head before an agent may merge it. A maintainer
   merges a pull request from outside the maintainers.
   `/jig:drive-pr`, a pickup and the other passes
   Jig starts never merge. `jig:hold` keeps the dispatcher off a pull
   request and does not say who may merge it; one the maintainer wants left
   open says so in words, and no agent merges it. The dispatcher on `main`'s
   release merges only a head admitted under
   [ADR-0030](docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md).
5. Maintainers: after the merge, run `/jig:followup <PR>`
   ([followup](plugin/skills/followup/README.md)), or let a scheduler
   start it: the plugin's core arms (the tracker item and deferred findings,
   the out-of-tree steps, the release tag, active scaffolding, live
   verification, the next step) and Jig's own repository arms, declared in
   [`.config/jig.yaml`](.config/jig.yaml) (`followup.arms`) with their
   instructions in [`.config/followup/`](.config/followup/): what the merge
   did to the website, the status pages and the documents that cite them,
   the glossary and the auditor, and the consumer repositories. Routine
   local branch, workspace and scratch-note cleanup is left to periodic
   maintenance. What it finds to fix is filed as one item, which a follow-up
   pull request takes up. A contributor's pull request owes nothing here;
   the maintainer who merges it runs this step. A program pull request
   merged into `hub-1.0` owes the arms that do not need `main`: the
   tracker item and deferred findings, the out-of-tree steps and live
   verification. The release tag and the website arm wait for the merge of
   the program to `main`, since the release and website workflows run from
   there. The follow-up being branch-aware, so it files neither against
   `main`, is a prerequisite of the first program merge in
   [ADR-0033](docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md).

**A host that drives Jig opts in.** Jig's pull requests edit its own skills
under `.claude/skills/**`, and a pass started without a terminal is denied every
write there unless its permission prompts are off. So a host that drives Jig
sets `drive: { pass_args: [--permission-mode, bypassPermissions] }` in its own
user file once it has checked what its account can reach, and `codex_bypass: true`
beside it for a Codex account
([a host's opt-in](plugin/CONFIGURATION.md#a-hosts-opt-in-to-bypass)). This
repository's own file sets neither, since every Jig script refuses a
repository's file that does. To drive one pull request on a host that has not
opted in, arm it with `--pass-args "--permission-mode bypassPermissions"`.

## Jig's own skills

Procedures for maintaining this repository, as opposed to the ones Jig ships
to other repositories, are skills in `.claude/skills/`, the canonical skill
directory [M0](modules/M0-instruction-architecture/mappings.md#cross-runtime-skill-discovery-the-symlink-mirror)
recommends. They are not part of the plugin, so changing one ships no
version. One that opens pull requests or files issues sets
`disable-model-invocation: true`, so it runs only when a person or a schedule
starts it; the context budget gate still measures its description. Their
scripts and tests live in `scripts/`, where the gates run them. Codex reads
skills from another directory; link it once per worktree with M0's mirror
script (the links are gitignored):

```sh
bun modules/M0-instruction-architecture/reference/sync-skills-mirror.ts
```

- [`proof-review`](.claude/skills/proof-review/SKILL.md) checks changes to
  proof obligations and the evidence for retiring tests.
- [`website-update`](.claude/skills/website-update/SKILL.md): brings the
  site up to date with the commits since its last check, recorded in
  `website/content-sync.yaml`.

### Filing issues from this repository (maintainers)

Jig's work is the repository's own
[GitHub Issues](https://github.com/jig-harness/jig/issues), named in
[`.config/jig.yaml`](.config/jig.yaml) (`issue_tracker.adapter: github`): an
issue's open state is a `state:` label, its type is GitHub's native issue
type, and its priority and size use GitHub's Priority and Effort fields
(the configuration names each store). The [label taxonomy](label-taxonomy.yaml)
at the root defines the type and size values and every other label. A roadmap item
has an `epic` issue labelled `roadmap`; the item's steps are its
sub-issues, and a pull request that builds one says `Part of #<epic>` or
`Closes #<sub-issue>`.

A maintainer files with `/jig:file-issue`, which checks the labels against
the taxonomy before it writes, or from a script with
`bun --no-env-file --config="$plugin_dir/runtime/bunfig.toml" "$plugin_dir/runtime/standalone-harness.ts" skill do-item tracker create` (`plugin_dir`
as below), the issue as JSON on standard input with its `type`, `priority`
and `size`. Both write through the tracker interface, which refuses an
issue without a type, a priority or a size (an epic needs no size), naming
what it lacks. An issue filed with `gh issue create` by hand skips that
check: the `issue-opened` workflow reads it again for two minutes once its
run has started, and moves one still lacking a facet or a required label to
triage with a comment naming what it lacks, unless it is started, closed or
already in triage.

When a hub manages a target, as it does for this repository, Jig refuses
the write with `authority-unverified` and a reason identifying the hub's
involvement. The agent stops and gives the person filing the remaining
drafts, already-filed issue keys, outstanding relations and the checks
printed by `tracker create`.

From the same checkout, the person filing runs the read-only commands below.
Use `jig skill` or replace `jig` with the installed plugin launcher invocation
shown below, through its `--` separator.

- Run `jig skill file-issue validate-labels --check-tracker --input "<draft.json>"`
  for each draft, with the parent context from the [validation step](plugin/skills/file-issue/SKILL.md#8-validate-every-label-set).
- Run `jig skill do-item tracker search -- "<text>"` to find duplicate
  candidates. Try alternative phrasings and review plausible hits. Add
  `--include-closed` before `--` when the work may have been closed.
- Run `jig skill do-item tracker facet-stores` to find where to set each
  applicable facet.

The person files with `gh issue create --repo "<configured-issue-repository>"`
using the GitHub repository named in the handoff. Attach the validated labels
at creation with `--label` and set each applicable facet in its store. File
the parent before any remaining children, then record the outstanding relations.
Run `jig skill file-issue check-fields check --issue "<key>"` to report
missing fields or labels without writing.

The weekly `issue-fields` workflow (`/jig:file-issue`'s sweep) catches one
that loses a facet later. That workflow reads the stores with its own token, which a maintainer's local run does not stand for: after a
change of where Jig keeps a facet, run it from main
(`gh workflow run issue-fields.yml --ref main`) and read its log. A maintainer picks
work up with `/jig:do-item #<n>`. A contributor opens an issue with the bug
or "Proposed change" template, which sets its issue type beside its label,
or a [discussion](https://github.com/jig-harness/jig/discussions) for a
question or an idea ([Outside contributions](#outside-contributions)); a
maintainer who accepts it gives it a priority and a size, labels it from
the taxonomy and, when it is a step of a roadmap item, makes it a sub-issue
of that item's epic.

From a checkout, with `plugin_dir` the installed Jig plugin's absolute path,
check the taxonomy and a set of proposed labels:

```sh
plugin_dir=/absolute/path/to/installed/jig/plugin
bun --no-env-file --config="$plugin_dir/runtime/bunfig.toml" "$plugin_dir/runtime/standalone-harness.ts" -- skill file-issue check-label-taxonomy
bun --no-env-file --config="$plugin_dir/runtime/bunfig.toml" "$plugin_dir/runtime/standalone-harness.ts" -- skill file-issue validate-labels --check-tracker "<label>" "<another-label>"
```

Replace the label placeholders with the intended labels. The first checks
the taxonomy alone; the second also reads the repository's labels through
the signed-in `gh` command-line client.

## Where models write Jig's code

At run time no model executes or changes Jig's implementation: `jig gc`, the launcher and the drive's loop control are scripts,
and the sessions they start write the consuming repository's code. Models do
read Jig's skill instructions (a skill's description every session, the rest
when the skill runs), and a running session does not modify the installed
plugin
([the mechanism map](plugin/MECHANISMS.md#when-a-model-reads-or-writes-jigs-own-code)).
While Jig is being developed, models write its code all the time, since
Jig is built with its own tools:

- an implementer building a step of a plan, picked up by `/jig:do-item`;
- a drive pass fixing what a reviewer flagged, in whatever file the reviewer
  flagged;
- a follow-up session (`followup`) checking what a merge owes the status
  pages and the site's copy, and a site-update session (`website-update`)
  editing them in a pull request of its own.

What a part is held to follows from who writes it and who runs it:

| Kind of code | Written by | Read or run at run time by | Held to |
|--------------|------------|----------------------------|---------|
| Loop control and machine tools: `packages/harness/src/gc/`, `packages/harness/src/skills/drive-pr/` and the gates | models, during development | scripts only | the test rules in [AGENTS.md](AGENTS.md) (a test seen to fail before its pass is trusted); for `drive-pr`, a deadline on every outbound call ([plugin/AGENTS.md](plugin/AGENTS.md#changing-drive-pr)); and the safety contracts the [mechanism map](plugin/MECHANISMS.md) states for each subsystem, such as keeping a resource whose identity cannot be read |
| Skill instructions: `SKILL.md`, references, lens files, the arbiter's definition | models and people, during development | models: a skill's description every session, its `SKILL.md` when the skill runs, a reference when `SKILL.md` sends the agent there | the context budget; for skill files, the skill-authoring counts [the ratchet](#the-ratchet) keeps from growing (the arbiter's definition, `plugin/agents/review-arbiter.md`, is not a skill file and is outside them); and, for `drive-pr` alone, tests that its scripts' exit codes and its prose agree (`tools/drive-pr/__tests__/terminal-states*.test.ts`) |
| A consuming repository's own code and records | models, at run time | that repository's gates and reviewers | that repository's gates, review rounds, and a person's merge |

## Toolchain

Runnable tooling and gates are written in Bun + TypeScript
([ADR-0001](docs/adr/ADR-0001-bun-typescript-toolchain.md)): Bun runs
natively on macOS, Linux and Windows, where Bash runs only through a
compatibility layer and its standard utilities behave differently on macOS
and Linux. Bun is this repository's toolchain, not a requirement on consumer
repositories: tooling a non-JavaScript repository runs ships as a standalone
executable or is pinned through mise. The repository and module gates run
natively under the pinned Bun runtime. That version has one source,
`mise.toml`, which the workflows install through mise; `package.json`'s
`packageManager` field and its Bun types package repeat it,
`.config/toolchain-pins.yaml` declares them as its pin sites, and
`bun run pins` (in the gates) fails when one differs
([M2](modules/M2-generated-artifact-freshness/README.md#one-version-source)).

The [Orca workspace tool](tools/orca/README.md) runs only on POSIX hosts: the tool drives the host it works on, this
machine or a paired Orca server's, with `sh`, `test` and `mkdir`. A hook on
this machine runs under the supervisor it shares with the Herdr tool, which
reads `/proc` or `ps`; one on a server's host runs as one SSH command under
the call's deadline, with nothing from Jig there to supervise it, so a hook
that outlives the deadline, or a child it leaves behind, is left to the
host. Its suites are POSIX-only in CI (`POSIX_ONLY_SUITES` in
[scripts/gates.ts](scripts/gates.ts); § Adding or changing a plugin skill
says how a suite gets there), and Windows support is deferred, as is the
supervision of a hook on a server's host: the plan's "Orca: what is left"
item in [design/plan.md](design/plan.md) lists both.

The standalone dispatcher in `v0.442.5` applied `process.tasks_max` and
`process.memory_max` as systemd service properties. Its Task Scheduler
tasks on Windows, launchd jobs and detached cron runs had neither limit.
See [running work on a Hub host](packages/hub/README.md#run-work-on-a-host)
for the current service setup.

## Quality gates

Dogfooded [M1](modules/M1-gates-enforcement-ladder/README.md), tiny by
design. Run `bun run gates` to validate the change or `bun run gates --full`
for the whole set. The stages below are listed cheapest first.

1. the [always-loaded context](GLOSSARY.md) budget
   (`scripts/check-context-budget.ts`: M0's instruction-chain and
   skill-description budgets, which CI also runs before installing
   dependencies);
2. format, lint (Biome, with the GritQL rules its `plugins` list in
   `biome.json` registers: Jig's own in `tools/quality/grit/`, the contract and
   error rules in `modules/M15-contracts-errors/reference/lint-rules/` and the
   hosted hub's convention rules in `tools/quality/hub-grit/`), types
   (`bun check`);
3. the repository checks (`CHECKS` in `scripts/gates.ts`): the supply-chain
   policy lockstep (`scripts/check-supply-chain-lockstep.ts`: `bunfig.toml`,
   `package.json`, `website/bunfig.toml`, `website/package.json` and
   `renovate.json5` state `.config/supply-chain-policy.yaml`, which CI also
   runs before installing dependencies); Markdown links
   and the paths the `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` files
   name resolve; each slash command for one of Jig's own skills in those
   files and in the skills naming its fallback
   (`scripts/check-skill-fallbacks.ts`, M0's skill-invocation-fallback
   check); a blank line before every table; terms of art defined in the
   glossary (acronym proxy; escape hatch: `scripts/glossary-allowlist.txt`,
   each entry under a reason and removed once nothing uses it);
   no origin references; plugin code reaching Linear only through the
   tracker interface (`scripts/check-tracker-boundary.ts`, with the files
   that still bypass it, each under its reason, in
   `scripts/tracker-boundary-allow.txt`); every hidden marker, drive state
   family and table the plugin's code names held by the
   [records registry](GLOSSARY.md), and every registry entry still named
   (`scripts/check-records-registry.ts`); no throw in
   resource collection but a defect, the usage exit or a rethrow
   (`scripts/check-throws.ts`,
   [ADR-0012](docs/adr/ADR-0012-failures-as-values.md)); nothing one runtime
   alone gives (a `bun:` or `node:` module, a package, the `Bun`, `process`
   or `Deno` global) in the hub's portable core or in any module it
   imports (`scripts/check-portability.ts`, the
   [portability gate](GLOSSARY.md)); the licence files and NOTICE complete
   (`scripts/check-licences.ts`); no workflow that runs a fork's code with
   secrets (M7's PR-target safety lint); the workflows meeting M13's pipeline
   conventions (the workflow-convention lint, with its heavy suites in
   `.config/workflow-conventions.yaml` and its reasoned exceptions in
   `.config/workflow-conventions-exceptions.txt`); every scheduled workflow
   declared with its cadence in `.config/scheduled-jobs.yaml` (M11's
   heartbeat coverage check); the delivery lifecycle map
   (`scripts/check-lifecycle-map.ts`, M6's lifecycle map gate over
   `docs/LIFECYCLE.md`: every owner it names exists, every plugin skill is on
   it, `AGENTS.md` links it, and no document names a `/jig:` skill that does
   not exist); a changelog section for
   the current plugin version, change notes the release step can read, and a
   branch that leaves the changelog's open sections and the version to that
   step (with a note asking for a release when it changes `plugin/`); Jig's
   own audit record and configuration fitting the audit skill; every file
   belonging to an area of the change-area catalog
   (`.config/change-areas.yaml`); every derived file the catalog declares
   fresh, through M2's runner (`scripts/check-generated-files.ts`, see
   § Derived files); the AI reviewer's high-risk paths
   matching the catalog's `reviewRisk: high` areas
   (`bun scripts/review-risk.ts --write` regenerates them); every
   ROADMAP.md item in `design/plan.md` in the same group and order
   (`scripts/check-roadmap.ts`);
4. unused code, and the changed files' complexity and duplication (fallow);
5. the ratchet (below);
6. gate self-tests, the plugin hook's tests among them, then build;
7. the package-boundary check (`bun run packages`, `tools/packages/`): from
   the base and the working tree it selects the workspace packages under
   `packages/` the change reaches (everything when the scope is uncertain),
   builds and proves them with a pinned Turborepo, and fails when required
   evidence is missing, stale, skipped or failed, or when a proof mapping was
   dropped or left pointing at a moved handler, weakened its evidence task,
   observed a file outside its package and declared dependencies (or one git
   ignores, which the cache key and digest do not hold; a build or typecheck
   checks every file it reads, while a replay checks only the files its tests
   import, not the paths they read at run time), left a handler without an
   obligation or broke the release-line map. When the base cannot be read it
   still runs everything
   and exits 2 under `CI`; when HEAD is the merge base, `CI` runs everything. It runs with
   `bun install`'s one root lockfile; `bunfig.toml` keeps the flat
   `node_modules` layout the workspace would otherwise change. In CI the
   gate-set job skips this stage (`JIG_GATES_SKIP_PACKAGES=1`) and the
   dedicated `packages` job runs it; locally and in the nightly run it stays a
   gate stage.

Steps 1 to 3 take seconds and run before the minutes the tests and build
take, so a broken link is reported at the start of a run, not after the
suite. The stages are independent, so a failing one does not end the run:
every stage reports, the run closes with the list of what failed, each line
the command that reruns that stage alone, and it exits 1 when a stage found
violations and 2 when the only failures are stages that could not check.
Two unrelated failures surface in one run rather than two; fix every stage
the list names, not only the first.

The repository test command uses one file worker on Windows and four on
other platforms. Many suites spawn
their own subprocesses; bounding file workers keeps those fixtures within
their deadlines when several workspaces run checks on one machine.

CI selects its own scope on Linux for every pull request
(`.github/workflows/gates.yml`): the gate set's parallel legs cover every
stage but the tests and the workspace packages, and several legs split the
test files between them (`JIG_GATES_PART` and `JIG_GATES_TEST_SHARD`,
scripts/gates.ts); the workspace packages run in their own dedicated
`packages` job with a Turborepo cache (step 7 names the gate-set job's CI
skip), so a format or lint failure reports in minutes, not after the suite.
The catalog decides which of its jobs and steps a pull request needs. macOS
and Windows run once a day against `main`
(`.github/workflows/nightly.yml`), and on demand from the Actions tab for a
branch likely to break on one of them; their known failures are recorded as
described in [Known failures on the nightly run](#known-failures-on-the-nightly-run).
A new top-level file or directory gets an area in the catalog
in the same pull request.

Scope differs per gate, and each check script's header comment states exactly
what it skips and why: the Markdown gates leave vendored material (`seeds/`),
`templates/` and test `fixtures/` out, while the origin-reference gate covers
everything, vendored material and templates included, except test `fixtures/`
and its own pattern file.

`main`'s ruleset requires a pull request with the `gates` check green, the AI
review finished and
every review thread resolved, and forbids force-pushes and deleting the
branch. It requires nothing more: no approving review and
no up-to-date branch, which would cost a pull, a push and a full CI run on
every open pull request at each merge. Only the `jig-release` GitHub App may
bypass it, to push the release commit after a merge
([ADR-0004](docs/adr/ADR-0004-change-notes-released-after-the-merge.md)).
Repository administrators may not: every required check has to be green for
them too. The ruleset itself says who may bypass it; the policy below does not
name administrators.
The intended policy lives in `.config/external-preconditions.yaml`.
`.github/workflows/external-preconditions.yml` checks it daily under the
release App identity with a token limited to Contents read and Administration
read, minted in a job that runs nothing from the repository and hands what it
read to a keyless job that judges it. This scope can inspect classic protection; GitHub withholds ruleset
bypass actors unless the caller has write access to the ruleset. A complete
bot-bypass observation therefore needs an explicitly approved Administration-
write observer token, still used only for read requests. Until then the
read-scoped observation reports bypass as unknown. A separate workflow token
maintains one GitHub issue while the registry
is unresolved and closes it after recovery; only an issue that token's
identity opened is ever adopted. The App installation must grant
Administration read before the observation can inspect protection; unavailable
credentials and withheld bypass lists fail closed. The registry also checks
that the App can push release commits while history remains protected for it.
`bun scripts/check-branch-protection.ts` remains a manual compatibility report
of the branch controls, using the same registry policy; it requires a `gh`
login permitted to inspect protection. This repository's ruleset also requires
the AI reviewer's check, beyond that policy.

After the observer workflow merges, dispatch its current main version with
`gh workflow run external-preconditions.yml --ref main` and inspect the run
under the release App identity. A local administrator's green result does not
establish the App's access. The workflow never repairs host settings.

### Local validation in manual sessions

By default `bun run gates` includes commits since the merge base with
origin’s `main` branch, staged and unstaged changes, and untracked files that Git
does not ignore. This also applies to a drive armed by hand. The command
prints the selected areas and test paths or the reason for a full run.

- Changes that select only the `docs` profile run the fast checks. Changed test files still run
  even outside an area's test directories.
- For areas with their own suites, run the fast checks, dead code checks,
  audit, quality, build and the directly affected areas' tests. Overlapping
  directories run once. The normal resource lock applies.
- Deep changes, unmatched paths, changes to shared test startup code,
  an empty diff or an unavailable base or catalog select the full set. When
  `JIG_GATES_SKIP_SEPARATE_SUITES=1` prevents the catalog from loading, the
  test stage reports that it could not check while the other stages still run.
  Invalid configuration still fails the catalog check.

Use `bun run gates --fast` during iteration and `bun run gates --full` to
bypass automatic selection. Explicit CI parts, test paths and shards keep
their existing scope.

The fast checks (`--fast`, a docs-only run and a dispatched run) lint only
the changed paths, chosen as above, and name each one Biome did not lint
(removed, not a regular file, or excluded by `biome.json`); the rest of the
tree is left to CI, whose checks leg lints the whole tree on every pull
request and every push. A changed Biome setting, `.grit` plugin, ignore file,
`tsconfig*.json`, `package.json`, lockfile or `mise.toml`, or a base that
cannot be read, lints the whole tree instead (`scripts/gates-lint.ts`). Biome
lints on at most two threads, and a local whole-tree lint holds a share of the
shared `heavy` lock: on a busy machine it waits up to `LOCK_TIMEOUT` (60
seconds by default), then exits 3 and the lint stage fails.

Locally, `JIG_GATES_SKIP_SEPARATE_SUITES=1 bun run gates` leaves out the long
drive-pr suite and the website's tests, which CI runs in the drive-pr job and
in the gate-set job's website steps (its checks leg); run
the test files for what you changed, and let CI run the rest. The website's
tests need `bun install` inside `website/` first.

What a change runs is derived from the areas it touches. Each area of
`.config/change-areas.yaml` names its [validation profile](GLOSSARY.md)
(`docs`, `area` or `deep`) and its [own tests](GLOSSARY.md)
(`validation.ownTests`, `bun run test` and the directories its suites live
in; a directory with no test file fails `bun run gates`), and
`printf '%s\n' <files> | bun scripts/validation-plan.ts` prints the plan
drive-pr, review and fix-ci read: the quick gates (`bun run gates --fast`),
the touched areas' own tests and the generators the change touches, or the
whole `bun run gates` when a changed file belongs to no area, or only to areas
above the `docs` profile that have no own tests.

CI's test legs (the gate set's parallel jobs that run tests) start from the
same resolution (`scripts/area-validation.ts`) and add the
[dependent tests](GLOSSARY.md): `scripts/test-reach.ts` walks back from the
changed files through what imports them and through test code that names them
(a script, or a YAML, JSON or TOML file), wherever that test lives. It does not
follow Markdown files or paths built at run time, which the full runs below
cover. A change the walk and the catalog tie to no test runs no test leg. Any
other runs its areas' own tests,
the own tests of the areas that list one of them under `impliedBy` (the
catalog's way of saying a change to that area also affects this one, for what
the walk cannot see) and the dependent tests outside those directories, split
into [test shards](GLOSSARY.md). Every shard of the whole suite runs for the
deepest profile and for a change to what every test run loads
(`bunfig.toml`'s preloads and their imports). A
[separate suite](GLOSSARY.md)'s job runs when its area is affected, when a
dependent test lies in it, and whenever the whole suite runs. Manual runs use the same
fallback for changes that affect every test. CI adds dependent tests
and suites reached through `impliedBy` beyond the local plan. A push
to main and the nightly run still run every suite; after the full run,
[`scripts/selection-audit/`](scripts/selection-audit/audit.ts) compares any
observed test or package task failure against what the merged pull request's
narrowed selection ran (and weekly replays recent merged pull requests against
their full runs on `main`), reporting misses in the run summary and opening or
updating a high-priority tracking issue (its type and Priority field are set
natively, a failed update is reported, and the next miss sets a field the
issue still lacks without touching one a person set). Evidence that cannot be read never
reads as clean: a failed job that never started or wrote no record, a test
file that failed to load, an abnormal test exit, a package failure whose
task could not be named, a required package task with neither a record nor a
result in turbo's run summary (unless turbo skipped it for a failed
dependency), a job status or a failed job's step outcome GitHub does not
report, a recording job that has not finished, and a failed job the run's own
workflow definition cannot identify each leave the daily audit unverified and
its step unsuccessful. A failed lookup of a replayed run is separate: the weekly
section says the replay proved nothing (the headline too, when the replay
found no miss and the daily comparison has no miss or incomplete evidence),
while the daily comparison keeps its own verdict and the step its exit
status. A new area,
or a new directory of tests, declares its profile and own tests in the same change, or
its code runs the whole gate set.

Every shard takes its files by count. A run on `main` whose gate-set and
drive-pr legs all pass also tries to blend the times those legs kept of their
files into one map ([`scripts/test-timings.ts`](scripts/test-timings.ts)), which
lives in GitHub's cache, never in the repository. Neither step fails the run: the
files of a leg whose times are missing keep what the map already says of them,
and a failed refresh leaves the map as it was. No CI shard is cut by it: Bun cuts
by time in the order of the file paths, so a shard gets neighbouring files, and
those that start many processes can slow each other past their time limits. A
split by time has to keep such files apart. To see what the map would give a
shard, set `JIG_TEST_TIMINGS` to a map and run `bun run test --shard=<k>/<n>`.

A slow hosted runner can turn a whole test shard red. When a red `gates` run
on `main` or a pull request ends its first attempt,
[`scripts/slow-runner/`](scripts/slow-runner/classify.ts) puts a red test job
down to its runner only when tests ran into time limits in three or more files
(or five or more tests did in two files), nothing else failed in it, and it
took at least 1.8 times the median of the green runs on `main` just before. The run's page then carries a "Slow runner" note, and the
verdict stays 90 days as the artifact `slow-runner-verdict`, also when nothing
is re-run; compare their number with that of the `gates` runs of the same days
to see a rate. When that explains every red job,
`.github/workflows/rerun-slow-runner.yml` re-runs the failed jobs once. These
stay red for a person to settle: a release commit's run, a pull request's run
that a newer one replaced, a fork's run (GitHub links it to no pull request), a
mirror run, and the test shards of a narrowed pull request, which have no
counterpart on `main` and so no median.

### Local validation in dispatched passes

Jig's `gates.dispatch_fast` setting selects the
[targeted local checks](GLOSSARY.md#targeted-local-checks) — the fast checks,
the protocol's generate step, the change-scoped audit, the changed-file ratchet
(`bun run quality --changed-only`, covering the local per-file counters such as
source size and suppressions on changed files only), the package gate
(`bun run packages`) whenever files under `packages/` or the package toolchain
changed, and targeted tests for the sessions the dispatcher starts: pickups,
drives it launched and its other passes, and the drives a dispatched session
arms, in a terminal tab or in the background. A tab's login shell does not
inherit the session's `JIG_LAUNCH`, so the arm hands the tab the launch as
`JIG_DISPATCHED_FROM`, which the driver passes on. A drive nobody dispatched
takes the same form when its arm opts in (`arm-drive.ts --targeted-checks`):
the driver records the choice with the drive, so a re-arm, a restart and a
takeover keep it (`--no-targeted-checks` withdraws it), and hands every pass
`JIG_TARGETED_CHECKS=1`, a variable of its own that is never a launch id. The
setting still has to be true, CI keeps its existing required checks and
selection policy, and the run's output says it ran the targeted local checks
because the drive opted in and counts the test files it left to CI.
The targeted run selects changed test files, then nearby tests named for
changed files, then tests reached through the same transitive test reach CI
uses (`scripts/test-reach.ts`), up to 40 files; the rest are left to CI and
reported. The website's tests join only where `website/` has its dependencies
installed. These tests run through the suite's runner with bounded parallelism
(up to four workers on POSIX, one on Windows, never more than the selected
files), holding a share of the shared `heavy` lock sized to those workers
(`LOCK_RUN_COST`), and without the variables a drive or pass carries
(`withoutPassEnv` in `lib/test-env.ts`). The pass's command shims stay on
`PATH`. When full suites hold the lock, the targeted run waits for a share
and names the holder. A wait that outlasts `LOCK_TIMEOUT` (an hour by
default) exits 3, and the gates report
the stage as not passed (exit 2) rather than a failure of the change. The
gates runner also bounds every command stage at `JIG_COMMAND_TIMEOUT_SEC`
(30 minutes by default), so with default settings that shorter deadline stops
the wait first and reports the stage as could not check (exit 2).
Required CI jobs still run the full checks and suites.

Turn the setting off to return dispatched passes to the full local gates, and
an opted-in drive's passes to the manual selection.

### Integration branches start light

A long programme can run on an integration branch cut from main (the hosted
hub's is `hub-1.0`), with its configuration on that branch. Its first-wave
rules are lighter than main's and each later tightening has to show it costs
little:

- `gates` is the only required check; the AI review stays advisory and is not
  in the branch's ruleset. `gates.yml` lists the branch under `push`, so each
  pushed tip that lands on it runs the checks (a push of several commits at
  once is checked at its tip). Pull requests into the branch are reviewed by
  the same reviewer as any other, and the instructions, reviewer
  configuration, workflows and audit scoring that
  [`.config/ai-review.yaml`](.config/ai-review.yaml) protects get their
  independent review on the merge into main, whose ruleset keeps the AI-review
  check.
- `drive.max_total_rounds` is 12, the pull request's round ceiling across
  every launch, re-arm and takeover (the default is 8). Each drive keeps
  main's budget of 12 rounds (`drive.max_rounds`), its structural-churn brake
  (`drive.churn_rounds`, default 4) and its divergence and stall stops; there
  is no lighter per-drive round cap.
- The decline ladder in `.config/review-triage.yaml` fixes every finding the
  triage rubric accepts in rounds 1 and 2. From round 3 it keeps only `high`
  and `blocker` findings, regressions the pull request's own fixes caused,
  and security and data-integrity findings; every other finding is declined,
  `deferred` to a follow-up issue when the work is owed
  ([ADR-0025](docs/adr/ADR-0025-deferred-findings-stay-outside-epic-scope.md))
  and `wont-fix` otherwise.
- `gates.single_file_test_cap: warn` makes a test file over the 90 s
  single-file cap a warning (`scripts/test-durations.ts`); main leaves the
  field unset, which fails the run. The slow-tests baseline's own rules
  (`scripts/check-slow-tests-baseline.ts`) are unchanged.
- The branch's ruleset should require `gates` and resolved review threads, and
  block deletion and force-push. It is a repository setting a person applies,
  from the JSON the setup issue records; until it is applied and checked, these
  are the setup's requirements, not enforced settings.

Merging a branch does not restore main's values, so the merge-back pull request
has to: it removes `drive.max_total_rounds` and
`gates.single_file_test_cap` from `.config/jig.yaml`, keeps main's
`drive.max_rounds: 12` there, restores main's bands in
`.config/review-triage.yaml` with their test
(`scripts/review-triage-config.test.ts`), and it drops the branch
from the `push` list of `gates.yml` and from `PR_TRIGGERS` in
`scripts/gates-workflow-contract.ts` (the contract tests follow that
constant). Retiring the branch also removes the `pull_requests.base_rules`
route that sends the programme's items to it. The hosted hub's merge kept
`gates.single_file_test_cap: warn` on main, because ten of its test files take
longer than the cap; it goes with their split
([#4427](https://github.com/jig-harness/jig/issues/4427)).

### Known failures on the nightly run

The nightly run holds its tests against a *known-failure baseline*
([GLOSSARY.md](GLOSSARY.md)), `.config/nightly-baseline.yaml`: the tests that
fail on macOS or Windows today, grouped by platform, each group with the
reason and the issue that owns the fix. The nightly's gate-set, drive-pr
suite, procedures suite and website test steps name the file in
`JIG_NIGHTLY_BASELINE` (the PowerShell smoke step and the report job's own
reporter tests run without it), and `bun run test`
([`scripts/test.ts`](scripts/test.ts), with
[`scripts/nightly/`](scripts/nightly/)) then:

- passes a step whose failing tests are all recorded for its platform, and
  fails one with any failure the baseline does not record, naming it;
- keeps a step red when its failures cannot all be tied to named tests in
  the test report, such as a test file that failed to load;
- reports stale baseline entries for the step's platform, and unconfirmed
  ones to verify, in a warning and in the job summary, without failing the
  step.

The run's last job reads how every job ended and keeps one tracking issue:
a failing run on `main` opens it, or comments on it, with the run link, each
job that failed and how, the new failures, and the stale and unconfirmed
entries; the next passing run comments with its link and closes it. A run
dispatched on another branch leaves the issue alone.

The baseline only shrinks. Remove an entry once its test passes, or when the
nightly reports it stale; add one only for a test that already fails on
`main`, with the issue that will fix it. A test that cannot pass on a
platform because the platform lacks what it needs is skipped through the
shared skip helpers (`lib/test-helpers/windows-skip.ts`) instead. A test's
name is bun's: its file from the repository root and its `describe` titles
and its own joined by ` > `; a hook failing outside a test is `(unnamed)`,
recorded with the text its failure message holds
(`{ name: "(unnamed)", failure: "EBUSY: resource busy or locked" }`), so it
excuses hook failures in that scope whose message contains the recorded text.
`bun run gates` fails on an entry whose test can no longer be found
(`scripts/check-nightly-baseline.ts`): the name must be a test's chain of
`describe`, `test` or `it` titles as the test file or a file it imports
declares them. The gate reads the source without running it, so a computed
title or a shared helper nothing calls can keep an entry.

With a readable report, a named test entry is stale if the test passed and
no result for it failed. A test absent from the report is stale if the report
is complete and includes results for the entry's file with no failed hook in
that file. A report is treated as complete if the step exited successfully,
or if it exited with Bun's test-failure status and the closing summary
agrees with the report on a nonzero failure count and shows no errors
outside tests.

A hook entry is judged only if the report is complete, a named test that
was not skipped ran in the entry's scope (in its block, read from the
report's suites rather than from the joined name, or in a block nested in
it; for a top-level hook, anywhere in its file), every failed hook in that
file is one the baseline records, and no failed hook in that exact scope
has a message containing the entry's recorded failure text. An entry whose
scope more than one chain of blocks in the report could spell, such as a
block titled `outer > inner` beside `inner` nested in `outer`, is not
judged. The entry is then stale if no hook in its exact scope failed. If
another hook there failed, it is unconfirmed: bun skips the later `afterAll`
hooks of a block once one throws, and its report does not name a skipped
hook, so the recorded hook may not have run. Do not remove an unconfirmed
entry until you have verified that its hook ran without failing.

### Where Jig's gates fall short

Measured against [M1](modules/M1-gates-enforcement-ladder/README.md)'s rules
for a gate, Jig's repository checks (`CHECKS` in [`scripts/gates.ts`](scripts/gates.ts))
and its ratchet (in CI; locally see the table below) exit 2 when they could
not check, state their scope on green
runs; the change-area and review-risk checks fail on a repeated key in the
YAML they read. The Markdown, glossary,
origin-reference and workflow-convention checks also write findings in the
shared format with GitHub annotations, and their exception lists
(`scripts/glossary-allowlist.txt`, the allow patterns in
`scripts/tracker-key-patterns.txt`, `.config/workflow-conventions-exceptions.txt`)
need a reason per group and fail on an entry that suppresses nothing. Where a gate does not yet
meet a rule:

| Gate | Rule not yet met | Why |
|------|------------------|-----|
| `check-licences`, `check-changelog`, `check-audit-fit`, `change-areas --check`, `review-risk --check`, `check-workflow-safety` | Findings name no rule and are not annotated in CI | Their messages already name the file and the fix in prose; moving them to the shared format is open work |
| `check-instruction-paths` | Findings name no rule or fix | It reports through M2's referenced-paths check, whose output format belongs to M2 |
| `check-schedules-declared` | Findings name no rule and no file or line, and are not annotated in CI | It reports through M11's heartbeat check (`UNDECLARED <id> …`), whose output format belongs to M11 |
| The ratchet (`bun run quality`) | A missing merge base passes locally, reported as skipped | So the pre-push hook works in a shallow clone; CI, the authority, exits 2 |
| Unused code (`bun run deadcode`, fallow) | Entry points are declared by folder pattern in `.fallowrc.jsonc` (the scripts, tools, skill scripts and reference gates folders) rather than file by file | Those folders hold the scripts a hook, CI, a skill or a reader runs by path; listing each from its invocation is open work |

### Jig's own supply chain

Jig states its policy in `.config/supply-chain-policy.yaml` (a cooldown of
3 days, no exemption, no package allowed to run install scripts) and holds
`renovate.json5` and the `bunfig.toml` and `package.json` of each install
root (the repository's and the website's) to it with
`scripts/check-supply-chain-lockstep.ts`, the first of the repository checks
in `bun run gates` and a step of CI's gates job before the install, so a
change to the allowlist is judged before any script could run. CI then
installs with scripts off (`bun install --ignore-scripts`) in every
install root, so no dependency's script runs there at all. A developer's
install goes by `trustedDependencies`, which each `package.json` sets to
the empty list: set, even empty, it replaces Bun's built-in list of trusted
packages, so no dependency's script runs there either. `bun pm untrusted`
shows whether an installed package has a script the list blocks, and a
dependency that needs its script run is added to the policy and to
`package.json` together. Jig has no secret scan of its
own yet (no pre-commit hook, no CI scan, and push protection is a host
setting): adding those layers to Jig is future work.

### The ratchet

`bun run quality` (M1's [ratchet gate](modules/M1-gates-enforcement-ladder/reference/ratchet/README.md))
fails a change that adds a finding to a rule at `warn` in `biome.json`, to a
flag in `tsconfig.ratchet.json`, a suppression comment, the total source
lines above the 1000-line limit per file, any plugin skill file's count of
a skill-authoring rule (M0's check, compared per file), or a visitor
document's count of findings under the [voice guide](docs/VOICE.md)'s caps
(`scripts/check-voice.ts`, which the gates also run to report each count),
measured against the merge base.
The size counter covers source and test code, including website
styles and templates; it excludes fixtures, seeds, vendored code and build
outputs. Split by responsibility at the source. Do not pad the exclusion
list or raise the limit to pass. Untracked source files enter the comparison
unless Git ignores them. Fix the finding; do not suppress it. It also fails a change
that loosens a rule, unless a commit carries
`Ratchet-Loosen: <name>: <reason>` in its last paragraph. Never add that
trailer on your own initiative: only when a person has asked for that
loosening, and say so in the pull request. When the gate reports a lint or compiler rule at
zero, promote it to `error` (or move the flag into `tsconfig.json`). Keep
the source-size counter active at zero so that any excess line fails.

### Local hooks

[`lefthook.yml`](lefthook.yml), with lefthook pinned in `mise.toml`: a commit
formats its staged files and re-stages them, regenerates the
[Jig Protocol](GLOSSARY.md)'s chapters and stages them when a staged file is
among their sources, and a push runs
`bun scripts/gates.ts --fast` (format, lint of the changed files, types and
the repository checks, in seconds). Install them once per clone with
`mise install && lefthook install`; every worktree of the clone shares them.
`--no-verify` skips them, for a work-in-progress commit or push or a broken
hook, never to get past a check you have not read: CI runs every gate again,
so skipping never changes what merges.

## Derived files

[Generated artifacts](GLOSSARY.md) (M2) are never edited by hand: regenerate
them. Each of Jig's is declared once, as a `generated:` entry of the area
that owns it in the change-area catalog (`.config/change-areas.yaml`, M3):
its outputs, its source, the command that regenerates it and the check that
fails when it is stale, with its limits in `notes`. That is M2's
[generated-file inventory](GLOSSARY.md), and `bun run gates` runs every
declared check through M2's generic runner
(`modules/M2-generated-artifact-freshness/reference/inventory/`, called by
`scripts/check-generated-files.ts`), so a derived file cannot be added without
its check, a failing check names the regenerate command, and every check runs
whatever the earlier ones found. To see them:

```sh
bun modules/M2-generated-artifact-freshness/reference/inventory/run-generated-checks.ts --list .config/change-areas.yaml
```

`bun run gates` runs every declared check except where it can show the change
leaves a check's inputs alone. That narrowing applies only to a pull request
into main whose base commit's own push run passed, and to a manual run
against its merge base with origin/main; `--full`, every push to main and the
nightly run run all of them, and so does any run whose base cannot be
resolved. A check's inputs are its entry's `source` and `outputs`, the files
its command names with every module they import and every file beside
those, the directories it names, and the toolchain pins, manifests and
lockfiles every check shares (`scripts/scope-inputs.ts`). The scope
planner is the base revision's (`scripts/gates-scope.ts`, run from the
base's own copy by `scripts/gates-scope-base.ts`), so a change cannot edit
how its own diff is read. The guarantee is that narrow: the gate runner of
the checkout under test still asks for the plan and applies it, so scoping
is not a second trust boundary beside the required check. A manual run
trusts that origin/main's own push runs checked its merge base in full; it
does not look for a record of that run. The planner runs every check
whenever it cannot follow the change: a symlink, a merge in progress, an
edit to the catalog, the routing or a global input, a tracked file at an
ignored path, or a change git's diff hides (an assume-unchanged or
skip-worktree flag, ignored file modes, bytes a line-ending conversion or
other filter normalizes away, which it finds by comparing each unchanged
tracked file's raw bytes with the base's blob). `ALWAYS_RUN` checks, whose
inputs files cannot bound (git's revision state, io_uring), run on every
change with their reason. In CI, the checks leg runs each other check it
runs under strace (`scripts/trace-reads.ts`), and fails one that reads a file
outside its inputs or whose inputs the model cannot bound: declare the file
in the entry's `source`; for files read at one pinned commit, declare the
full commit id and the paths in `GIT_READ_MODELS` and read each with
`git --no-replace-objects show <commit>:<path> --`; otherwise list the check in
`ALWAYS_RUN` with its reason. A `GIT_READ_MODELS` check runs on every change
in a checkout that cannot read one of its objects without fetching, such as a
shallow or partial clone.
Checks listed in `ALWAYS_RUN` are not audited.

The same planner, on the same base, decides which of the gate stages in
`STAGE_MODELS` (`scripts/gates-scope.ts`) a change owes. A stage is left out
only when every changed file matches at least one area's path pattern, all
matching areas use the catalog's `docs` profile, and none of the files is a
stage input under the same rules as generated-file checks. Generated-source
matches and implied areas still contribute to the area validation plan.
Full runs and edits the planner cannot follow keep every stage selected
by the run profile.
Today the listed stage is `bun run build`. Its input model covers the
source trees it walks, the imports it follows and the fixtures its smoke
tests read, including fixture Markdown.
The code scanners, the ratchet, format and lint read documents across the
repository, so a docs change still runs them. In CI the checks leg runs
each listed stage under the same read audit (`scripts/gates-stage-scope.ts`)
and fails one that reads a file outside its model: declare the file in the
stage's `source`, or take the stage out of `STAGE_MODELS`.

The example indexes open with a "generated" header naming their generator.
The lockfiles and the vendored js-yaml builds cannot carry one, since each
must stay byte for byte what its generator writes, so their entry is their
marker; the bundle `tools/plugin/vendor-optique.ts` builds opens with a line
naming that command. The dashboard's built page is minified, so its entry is
its marker too. A Protocol chapter is part derived: only its title, status
line and the sections between its `protocol:generated` markers come from
`tools/protocol/generate.ts`, and its data file carries no header, so the
`protocol` entry is that file's marker. The chapters' check also compares
each stable chapter with the integration branch's copy at the merge base
([the Protocol maintainer reference](tools/protocol/README.md#what-stable-promises-and-how-the-gate-holds-it)), so it needs that history.

A new derived file gets its entry in the pull request that adds it; the
runner refuses an entry without a check.

## Keeping the auditor current

Nearly every change to Jig moves what `/jig:audit` should see: a new or
changed skill, configuration field, module practice, criterion, gate or
template. Each pull request, and every feature without exception,
re-evaluates the audit skill ([plugin/skills/audit/](plugin/skills/audit/SKILL.md))
against the change: does `config-schema.yaml` list the field, its type and its
readers; do the criteria and their probes still describe the practice; does
`config-fit.ts` check what the change makes checkable; does Jig's own record
(`.config/jig-audit.yaml`) still hold. The pull request description says what
changed in the audit, or why nothing needed to.

The record scores the commit it audited, so a pull request leaves the scores
of existing criteria as they are: the next audit scores the change, and the
pull request names the criteria it targets. A pull request that adds, renames
or removes a criterion is the exception: it updates the record's entries for
those criteria in the same change, scoring a new or renamed one against the
commit the record already audited and dropping a removed one. The gates
enforce the mechanical half: such a change fails until the record matches the
criteria, the record's commit must be in the history (a squash merge
replaces a branch commit, so audit a commit of `main`), and Jig's
configuration must fit the schema; the rest is this review.

## Licences

Jig is under the Apache License 2.0 ([LICENSE](LICENSE)); the files under
`modules/*/templates/` and `plugin/skills/*/templates/` are under MIT No Attribution
([LICENSE-MIT-0](LICENSE-MIT-0)). [NOTICE](NOTICE) names the licensor, lists
those template files one by one, and lists the third-party code the plugin
vendors with the licence file beside each. A new template gets its line in
NOTICE, and vendored code arrives with its licence file and a NOTICE entry;
`scripts/check-licences.ts` in the gates fails until they do.

## Outside contributions

Jig has one maintainer, who decides what goes in
([GOVERNANCE.md](GOVERNANCE.md)), and the rules in [AGENTS.md](AGENTS.md)
decide most of it before anyone reads a diff: Jig states general patterns,
keeps an organization's values in that organization's configuration, and
brings in nothing a working repository has not validated. Within those
rules:

- **Welcome as a pull request, no issue first:** a row in a module's
  `mappings.md` for another ecosystem; an adapter behind an interface that
  already exists (an issue tracker, a reflection store, a launcher
  provider); a bug fix with a test that fails without it; a correction to
  text or a link; an audit criterion's probe made more precise.
- **Open a GitHub issue first** (the "Proposed change" template): a new
  module, criterion or skill; a change to an invariant a module states; a
  change under `plugin/` beyond a fix, since it ships to every machine; a new
  run-time dependency; a change to a gate's policy. Bugs use the "Bug"
  template; questions and ideas that are not yet work go to
  [Discussions](https://github.com/jig-harness/jig/discussions). Anything
  that must stay private, a vulnerability or a conduct report above all,
  never goes in a public issue: use the repository's private report form
  (Security, then "Report a vulnerability"), as [SECURITY.md](SECURITY.md)
  and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) describe. Outside
  contributors file no other kind of issue.
- **Not taken:** material that names or copies an organization's own
  repository, keys or values; a practice no repository has run; a rewrite
  of a document or a skill; and a large unsolicited pull request, which is
  closed with a pointer to this section.
- **Larger than a fix?** A tool that speaks one of Jig's command
  contracts, such as a reflection store, a validation-plan command or a
  classify command ([plugin/EXTENDING.md](plugin/EXTENDING.md)), lives in
  its own repository and Jig points to it; that is the normal way in. An
  adapter that runs inside the plugin, such as an issue tracker's, is a
  pull request to Jig.

A contribution is accepted under the project's licence: sign off each
commit (`git commit -s`), which adds a `Signed-off-by:` line certifying the
[Developer Certificate of Origin](https://developercertificate.org/), that
you wrote the change or otherwise have the right to submit it. This
applies to a contribution from outside the maintainers; a maintainer's
own commits are covered by their role. No automated check enforces it:
the maintainer who merges a pull request from outside checks that every
commit carries the line, and does not merge until it does. No
contributor licence agreement is asked for. Keep issue-tracker keys and
links to private systems out of commit messages: a pull request description
may link an issue; a commit message is history that anyone reads.

A pull request from a fork runs the gates once a maintainer approves the
workflow run. The AI reviewer reads only pull requests whose branch is in
this repository, and a branch pushed here runs its workflows with this
repository's own token. So a maintainer first reads the whole change, its
workflows and anything the gates run above all; then pushes the branch here,
with the contributor's commits and sign-off as they are, and opens the pull
request from it. That pull request carries the review and the merge, and the
fork's closes with a link to it. A maintainer's own pull requests get both
without a step. Pull requests open as drafts and are driven to convergence
the same way ([§ Pull-request lifecycle](#pull-request-lifecycle)); a
contributor without the plugin drives the review by hand, one round at a
time.

## Adding or changing a plugin skill

A skill moves into `plugin/skills/` under the rules in [AGENTS.md](AGENTS.md)
(move, never copy; the consumer's own values stay in the consumer). For it to
work as part of the plugin:

- **Location:** `plugin/skills/<name>/SKILL.md`, with `name: <name>` in its
  frontmatter. Supporting files sit beside it (`scripts/`, `references/`).
  The scripts of the delivery skills are in the standalone harness instead,
  `packages/harness/src/skills/<name>/` with their tests in
  `tools/packages/harness/<name>/`
  ([packages/README.md](packages/README.md#the-skills-scripts)): a new one
  gets its name in that directory's `scripts.ts`.
  Code more than one skill uses lives in `plugin/shared/` and is imported by
  relative path ([plugin/AGENTS.md](plugin/AGENTS.md)).
- **Assets from a module:** a template or a gate the skill uses moves in from
  its module, never copied: templates to `templates/`, gates to `scripts/`
  with their self-tests in `__tests__/` and no import of the repository's
  `lib/`. The module's README links them in the skill, and the skill's
  README links back ([modules/AGENTS.md](modules/AGENTS.md#the-module-contract)).
  A template gets its line in [NOTICE](NOTICE), and `cp NOTICE plugin/`.
- **Paths and runtime-specific fallbacks:** reach your own files as
  `${CLAUDE_SKILL_DIR}/…` in `SKILL.md` (and explain `CLAUDE_PLUGIN_ROOT` as
  the installed plugin's absolute root directory when named), stating in a
  paragraph before the commands that Claude Code fills it in and that in any
  other harness—or when `SKILL.md` is read directly—the agent replaces it with
  the absolute path of the directory containing that `SKILL.md`, as
  [resolve-review-comments](plugin/skills/resolve-review-comments/SKILL.md#paths-and-working-directory)
  does. Reference files are not substituted; write `<skill-dir>/…` there and
  say which directory it names. Every path written under the variable must
  exist once substituted, and never point into a consumer repository
  (`.claude/skills/<name>/…`). Any paragraph that names `AskUserQuestion` also
  names its fallback: a plain-text numbered question (one numbered line per
  option, recommended first and marked as the default where there is one,
  reply `default` takes it, turn ending until answered; with nobody there,
  stop and state the question). Any page that hands a contested finding to
  `jig:review-arbiter` says that where the harness has no subagents the
  calling session rules with the same rubric, following
  `plugin/agents/review-arbiter.md`. `scripts/check-skill-runtime-forms.ts` enforces
  these three forms across every `SKILL.md` and reference body (not READMEs,
  templates, fixtures, tests or frontmatter). A host-injected tool (such as a
  workspace app's MCP server) is always optional, never a dependency; slash
  commands for sibling skills (`/jig:<name>`) need no inline fallback beside
  them ([plugin/README.md](plugin/README.md) documents cross-harness
  invocation).
- **Working directory:** scripts run with the consumer repository as the
  working directory and must not depend on being run from the skill directory.
- **Commands:** skill instructions use single-line `bun` invocations with
  plain arguments, so the same command works in Bash and PowerShell. Move
  composition into the script and take generated input from a file. For a
  direct program call with file input or output, use
  `plugin/shared/command.ts`; it passes an argument array with a deadline.
  `scripts/check-skill-shell-neutrality.ts` checks executable examples and
  composed inline commands across skill instructions and reference pages.
- **Consumer values:** read them at run time through
  `plugin/shared/consumer.ts` (`readConfig`, or
  `readOverlay` where the skill requires an adopted repository), which merges
  every [configuration layer](plugin/CONFIGURATION.md#configuration-layers); never
  parse `.config/jig.yaml` directly, or the user file and the environment are
  silently skipped. A procedure whose agent reads a value itself tells it to
  run `jig skill resolve-review-comments jig-config <field>` through the
  plugin's `plugin/runtime/standalone-harness.ts`, not to open the file. Fail
  with a clear message when a required value is missing, and accept older
  files. Never bake a repository's values into
  `SKILL.md`.
- **Dependencies:** the plugin cache has no `node_modules`. Use Bun's
  built-ins (its own APIs and the `node:` modules it provides), or vendor a
  library beside the code that uses it, with its licence, its line in
  `NOTICE` and a test that keeps it identical to the pinned package
  ([ADR-0001](docs/adr/ADR-0001-bun-typescript-toolchain.md)). A library that
  ships a single-file build is vendored as that file
  (`plugin/shared/vendor/js-yaml.mjs`). One that ships none is vendored as an
  unminified bundle Jig builds from the pinned package, which the test
  rebuilds and compares byte for byte: `plugin/shared/vendor/optique.mjs` is
  Optique, the command-line parser, built by `bun tools/plugin/vendor-optique.ts`
  from the names `tools/plugin/optique-entry.ts` lists, so a script that
  needs another of its functions adds the name there and runs that command.
- **Windows cancellation:** follow the scope and reconsideration conditions
  in [ADR-0008](docs/adr/ADR-0008-windows-cancellation-uses-captured-process-identities.md)
  when changing process launch, cancellation or the evidence that a
  cancellation completed.
- **Description:** keep the frontmatter `description` (and an agent's) at 250
  characters or fewer (`1,024` is the specification's hard limit). Every
  repository that installs the plugin pays for it in every session and shares
  Claude Code's 8,000-character listing with its own skills, so (listed descriptions consume session context; the per-description cap applies to every skill, listed or not)
  [scripts/check-context-budget.ts](scripts/check-context-budget.ts) fails
  `bun run gates` and CI past 250 characters per description or 5,500
  characters for Jig's combined listing, plugin plus Jig-local `.claude/skills` but not consumer skills (reserving 2,500 characters for
  consumers; [M0](modules/M0-instruction-architecture/reference/context-budget/README.md)).
- **Authoring:** write the description, references and discovery controls as
  [plugin/AGENTS.md § Authoring a skill](plugin/AGENTS.md#authoring-a-skill)
  says; `bun run quality` fails a change that adds to any skill file's count
  of the rules a script can see.
- **Harness frontmatter:** fields only one tool reads (Claude Code's
  `allowed-tools`, `argument-hint`) are ignored by the other.
- **Tests:** keep the skill's tests in `plugin/skills/<name>/__tests__/`; extend
  `tools/plugin/plugin.test.ts` when the skill reads consumer files. A suite
  that can only run on a POSIX system is listed in `POSIX_ONLY_SUITES` in
  [scripts/gates.ts](scripts/gates.ts), with the reason, so Windows CI
  leaves it out (the Herdr and Orca tools' suites among them; § Toolchain
  says why the Orca tool's are); a suite too long for the
  gate job is marked `validation.separateSuite: true` on its area in
  `.config/change-areas.yaml` (`scripts/gates.ts` reads the separate suites
  from there) and gets its own sharded job in
  [the gates workflow](.github/workflows/gates.yml) and
  [the nightly workflow](.github/workflows/nightly.yml), which also runs it on
  Windows. A test that runs on Windows stands in for `gh`, `git` or `claude`
  with `writeFakeProgram` from
  [lib/test-helpers/fake-program.ts](lib/test-helpers/fake-program.ts), runs a
  script with `scriptArgv` from
  [lib/test-helpers/script-argv.ts](lib/test-helpers/script-argv.ts), and
  extends `PATH` with `path.delimiter`. A test that cannot pass on Windows yet
  skips with `skipsOnWindows` from
  [lib/test-helpers/windows-skip.ts](lib/test-helpers/windows-skip.ts), which
  names the piece of Windows work (listed in
  [design/plan.md](design/plan.md)) that lifts the skip. Any other branch on
  Windows in those suites goes through the same file and says why:
  `exceptOnWindows(reason, check)` for an assertion only a POSIX system can
  enforce, and `byPlatform(reason, { windows, posix })` for a value that
  differs. Both work only inside a running test, so neither can skip one, and
  a test that calls either must assert something on the platform it runs on:
  a test whose every check is POSIX-only, or that returns before asserting
  anything, fails. A test in
  [windows-skip.test.ts](lib/test-helpers/windows-skip.test.ts) refuses
  every other `===`, `!==` or `case` comparison with `"win32"` in those
  suites, comments and parentheses included; a platform check written
  another way, such as `["win32"].includes(process.platform)`, is for review
  to catch.
- **Agents:** put them in `plugin/agents/<name>.md` with `name: <name>` in
  the frontmatter. Claude Code loads that folder without a manifest entry;
  do not add an `agents` key to the manifest, which would replace the
  folder scan. Leave the model unpinned so the agent runs on the session's
  model.

[tools/plugin/plugin.test.ts](tools/plugin/plugin.test.ts) checks both
manifests and marketplaces, copies the whole `plugin/` directory outside this
repository the way a plugin cache holds it, checks that every import resolves
inside that copy, and runs the scripts from it against a scratch consumer
repository.

### Plugin runtime and launcher contract

The plugin ships no `jig` command and no `jig.ts`. The `jig` command, and with
it `install`, `uninstall`, `upgrade`, `doctor`, `status`, `receipts`, `gc` and
`budget`, belong to the standalone harness
(`packages/harness/src/`), including the scheduler code that installs
collection's timer (`packages/harness/src/gc/scheduler/`) and the Codex
turn-budget hook's registration. The plugin's launcher lives in `plugin/runtime/`:

- `plugin/runtime/standalone-harness.ts` starts the
  [standalone harness](GLOSSARY.md#standalone-harness), the separately
  installed `jig` program, and runs nothing from the plugin. It and its
  `standalone-harness-*.ts` parts import only `node:` modules and small
  `plugin/shared/` helpers, never anything from `packages/`; the harness
  carries their text (its `launcher` files) and writes it as the `jig`
  command's private launcher, and a test fails when that list differs from
  the launcher's import closure. Every uncertain case is a refusal with exit
  `4`. The harness's installer writes
  [the files it reads](plugin/RECORDS.md#the-standalone-harness-installation),
  so a change to their form changes both sides and that page together.
A host whose command and timer an earlier plugin wrote can replace both by
installing a published harness with `--bun <absolute path>`.

## Releasing the plugin

This repository is the `jig` plugin: both agent tools install `plugin/`,
from the [release channels](GLOSSARY.md) built out of each version's tag
([ADR-0002](docs/adr/ADR-0002-the-plugin-is-its-directory.md),
[plugin/README.md § Release channels](plugin/README.md#release-channels)). The
rules for changing anything under `plugin/` (running from a copy outside this
repository, the version bump, the release tag) are in
[plugin/AGENTS.md](plugin/AGENTS.md).

A release goes like this:

1. In the pull request that changes `plugin/`, add a
   [change note](changes/README.md) under `changes/`: what changed, and
   for a breaking change what a consumer must change first, with
   `release: patch`, `minor` or `major` as
   [semantic versioning](https://semver.org) names it. Before 1.0.0, a change
   that needs consumers to edit their configuration or instructions asks for
   `minor`; from 1.0.0, `major`. Leave the manifests' `version` and
   CHANGELOG.md alone (`bun run gates` fails otherwise, and fails a change to
   `plugin/` without a note that asks for a release). A `since:` the change
   adds names `next`.
2. Merge it with green gates.
3. Releases are paused: the workflow has no push trigger, so the note waits.
   The next release is the smaller plugin. It goes out on the channels once
   `jig` can be downloaded
   ([ADR-0004 § v1.8](docs/adr/ADR-0004-change-notes-released-after-the-merge.md#2027-01-02--one-early-release-a-day-in-three-lines-from-the-channels-v18)),
   and the `latest` job (step 5) moves the channel to any tagged version, so the
   trigger stays away until then. Releases resume once a day, as
   [design/releases.md](design/releases.md) describes, not after every merge.
   The release workflow (`.github/workflows/release.yml`) then runs the
   `changelog` skill's release step on main, through the skill's action from
   this checkout (`./plugin/skills/changelog`), so Jig releases with the
   version being changed: it moves `version` in both manifests to the next
   version, writes the note as that version's section of
   [CHANGELOG.md](CHANGELOG.md), replaces `since: next` and deletes the note,
   in a job that holds no key; a second job pushes that commit to main.
4. The release commit runs the gates like any push to main. Once `gates`
   passes on that commit, the workflow's `tag-plan` and `tag-push` jobs tag it
   `v<version>`. They run after every gates run on main and every six hours;
   a cancelled gates run is run again once, and failed gates are run again up
   to `changelog.release.rerun_failed_gates` times (default `1`, `0` disables
   failed-gates retries). A release whose retries are exhausted stays untagged
   and shows in the changelog skill's `status.ts` for a person to fix. Older
   untagged releases stay listed for manual tagging after a newer tag exists;
   only releases newer than the newest tag are automatically tagged (or only
   the newest release when no release tag exists).
5. The workflow's `latest` job then moves the `latest` channel to the newest
   tagged version (`.github/workflows/channels.yml`, running
   `tools/plugin/channel.ts`). Each run catches up, so a version a failed run
   left behind arrives with the next one.
6. A maintainer promotes a version to `stable` once it has proven itself on
   `latest`, and rolls `stable` back when a promoted version turns out bad.
   Before a promotion, read the site's pages Security, Safeguards, and Models
   and learning against that version, correct them, and add its tag to
   `READ_AT` in `website/src/lib/security.ts`. That change must be on `main`
   first: the site is built from there, and refuses to describe a version
   nobody has read the pages against. If a corrected sentence no longer holds
   for the version `stable` carries now, take that version's tag out of
   `READ_AT` in the same change, and raise `OLDEST` in
   `website/src/lib/repository.ts` if it names that version: the published
   site then stays as it is until the promotion. Then:

   ```sh
   bun tools/plugin/channel.ts status          # each channel, and what latest has that stable lacks
   bun tools/plugin/channel.ts check 0.62.0    # the promotion rule's verdict, read-only
   gh workflow run channels.yml --repo jig-harness/jig -f command=promote -f version=0.62.0
   gh workflow run channels.yml --repo jig-harness/jig -f command=rollback -f version=0.61.1
   ```

   The run refuses, naming each reason, unless the rule in
   [plugin/README.md § Release channels](plugin/README.md#release-channels)
   holds. `channel.ts` reads the tags and channels from the `origin` remote, so
   run it in a clone of this repository, not of a fork. A bug report that says a version broke something that worked
   before gets the `regression` label when it is triaged, with the version it
   was found in in its "Plugin version" field: while it is open, no promotion
   that would bring that version to `stable` runs. A rollback across a breaking release needs
   `-f across-breaking=true`, which applies to a rollback only. One `stable` request runs at a time; a second
   one made while another waits replaces it.

   Either run also publishes jig-harness.dev again, whose pages about
   installing and using Jig describe the version `stable` carries. When that
   version is older than the site supports (`OLDEST` in
   `website/src/lib/repository.ts`) or a check of the build fails, the website
   run fails and the site stays as it was, also for later pushes to `main`,
   until `stable` carries a version it can describe. To see it beforehand, run
   `JIG_SITE_VERSION=v0.442.6 bun run build`, with its number, in `website/`.

The workflows push, tag and move the channels as the `jig-release` GitHub
App, the one actor `main`'s ruleset lets past its pull-request and check
rules, and the one the channels' ruleset lets create or update `latest` and
`stable`; its client ID
(`RELEASE_APP_CLIENT_ID`) and private key (`RELEASE_APP_PRIVATE_KEY`) live in
the `release` environment, which only `main` may use. The jobs that push and
tag run nothing from the repository. The external-precondition observer also
uses that environment, loads its code from current main and mints a separate
read-only token of the same App; it changes no host settings. When the
workflow cannot push (the App was uninstalled, its key revoked, or the ruleset
no longer names it), the notes wait on `main` and nothing is lost: restore it,
and the next push to `main` writes every waiting note as one release. While
releases are paused (step 3), nothing does.
`bun scripts/release.ts --dry-run` shows locally what the next run writes. A release cannot go through a pull request instead: the gates refuse a
branch that moves the version or writes a release section, which only the
release step may.

Machines receive the release on their next update. Repositories need no change
unless the changelog says so.
