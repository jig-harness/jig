# Agent instructions: the `jig` plugin

These add to the [repository's AGENTS.md](../AGENTS.md) for anything under
`plugin/`. Claude Code and Codex install this directory onto every machine
that uses Jig, from the release channels built out of each version's tag
([README.md § Release channels](README.md#release-channels)), so a mistake
here reaches every repository at once.

## Rules

- **It runs from a copy.** Everything here must work from the plugin cache, a
  copy outside this repository with no `node_modules`: skill-relative paths
  (`${CLAUDE_SKILL_DIR}/…` in `SKILL.md`, `<skill-dir>/…` in reference files),
  the consumer repository as the working directory, Bun's built-ins (its own
  APIs and the `node:` modules it provides) or vendored code only, such as a
  library's own single-file build or a bundle Jig builds from the pinned
  package. The details are in
  [CONTRIBUTING.md § Adding or changing a plugin skill](../CONTRIBUTING.md#adding-or-changing-a-plugin-skill);
  `tools/plugin/plugin.test.ts` checks the whole plugin from a copy built the
  way the channels ship it. That copy leaves out `__tests__/`, `AGENTS.md`
  and `CLAUDE.md` (`tools/plugin/artifact.ts`), so nothing that runs may read
  them.
- **The name never changes.** The plugin and both marketplaces are named
  `jig`, and `jig@jig` is what every machine and every repository's
  `enabledPlugins` know it by; `bun run gates` (`scripts/check-plugin.ts`)
  fails another name. Should a rename ever be unavoidable, the Claude Code
  marketplace's `renames` map carries the old name to the new one.
- **Consumer values are configuration.** A repository's values (bots, teams,
  labels, branch names, commands) are read at run time from its
  `.config/jig.yaml` and the other configuration layers, always through the
  shared reader in `shared/consumer.ts`,
  never by parsing the file directly. Every field is documented in
  [CONFIGURATION.md](CONFIGURATION.md) in the same pull request that adds or
  changes it, with its default and the skills that read it.
- **Every change ships as a version.** A pull request that changes `plugin/`
  adds a [change note](../changes/README.md) with `release: patch|minor|major`
  (say what a consumer must change first when it is breaking) and leaves both
  manifests' `version` and [CHANGELOG.md](../CHANGELOG.md) alone: after the
  merge, the release step moves the version and writes the section, and the
  release commit is tagged `v<version>` once its gates pass ([CONTRIBUTING.md § Releasing the plugin](../CONTRIBUTING.md#releasing-the-plugin)).
  A `since:` it adds names `next`.
- **A new skill** gets a row in the skills table in [README.md](README.md),
  a place in [Jig's lifecycle map](../docs/LIFECYCLE.md) (the gates fail a
  skill no stage names), its name in both manifests' descriptions, its configuration in
  [CONFIGURATION.md](CONFIGURATION.md), and its tests in
  `skills/<name>/__tests__/`. A suite that needs POSIX is listed in
  `POSIX_ONLY_SUITES` in [scripts/gates.ts](../scripts/gates.ts) with the
  reason; one that runs long is marked `validation.separateSuite: true` on its
  area in [.config/change-areas.yaml](../.config/change-areas.yaml).
- **Code more than one skill uses lives in `shared/`**, beside `skills/`:
  skills import it by relative path, and nothing in `shared/` imports from a
  skill. A module moves
  there, with its tests in `shared/__tests__/`, when a second skill needs it.
  A skill's own logic that another skill reads stays in the skill.
- **A skill holds the templates and gates it uses.** The plugin installs only
  this directory, so a template or a gate a skill uses moves in from its module
  (`templates/`, `scripts/` with `__tests__/`), never copied, and the module
  links to it ([modules/AGENTS.md](../modules/AGENTS.md#the-module-contract)). A
  template in a skill is licensed MIT No Attribution and listed in the root
  NOTICE (copied here as [NOTICE](NOTICE): `cp NOTICE plugin/`).
- **The `jig` command's components** (`gc/`, `dispatch/`, `hub/`) each implement
  `runtime/component.ts` and are registered in `jig.ts`, beside the
  commands with no job to install (`ask/`, `send/`, `budget/`, each a
  `CommandComponent`); the lifecycle
  verbs (`runtime/verbs.ts`) reach them only through that interface, and
  the scheduler and launcher code the components share lives in
  `runtime/`. Installed jobs and the `jig` command run copies of
  `runtime/launcher.ts` that earlier releases wrote (and of `released-copy.ts`
  beside it, which imports only `node:` modules, listed with the launcher in
  `LAUNCHER_FILES`), so `jig.ts`,
  `gc/bunfig.toml` and the jobs' command lines (`gc --scheduled`,
  `dispatch --apply`) keep their place and meaning. `jig upgrade` of one
  release runs the next release's `jig upgrade --jobs-only --json` and
  reads the `jobs` list it prints, so that command line and that report
  keep their meaning too, and a job is rewritten only from what
  `runtime/installed-job.ts` reads back from the form `jobFiles` writes:
  change one, change the other. Before `gc --scheduled` and
  `dispatch --apply`, each launcher copy runs the installed copy's
  `jig upgrade --scheduled [--claude-program=<path>] [--codex-program=<path>]`
  and passes the last line it prints, one JSON object with `outcome`,
  `detail` and `at` (`runtime/upgrade-record.ts`) of at most 8 KiB, to the
  job in `JIG_SCHEDULED_UPGRADE`, replacing a longer or malformed one with a
  short `failed` line (a failed upgrade never stops the job by itself, but a
  copy that is not a released one does: the launcher checks it before the
  upgrade and again before the job); it skips the upgrade when `JIG_LAUNCHER_ROLE` is
  set, which the `jig` command's script and a woken tick set, and
  `jig upgrade --jobs-only` reads `JIG_UPGRADE_SCHEDULED=1` as a timer's
  refresh. A `dispatch` job is told what started it in `JIG_STARTED_BY`
  (`timer`, or the launcher's role, unless a caller set it already: the
  wake waiter sets the requesters of the requests it takes, `wake` for one
  that names none), which the tick records on its receipt (`timer` as
  `sweep`) and on each launch record it writes. The local loop's request
  names `local`. Those
  command lines, that line and those variables keep their meaning across
  releases as well.
- **Failures are values; a throw is a defect**
  ([ADR-0012](../docs/adr/ADR-0012-failures-as-values.md)). Domain code
  returns an `Outcome` (`shared/outcome.ts`) for a failure its caller
  handles, with a stable `code` and a `reason` for a person, and never
  throws. An I/O edge catches what the platform throws into one
  (`attempt`). A bug is a `Defect` (`shared/outcome.ts`), caught once at
  the boundary around the work it stops; a refused command line is
  `ExitError(USAGE_EXIT, …)`; a failure that still has to travel as a
  throw, to a catch in a skill script, is a class built on `JigError`. In
  `dispatch/`, `gc/` and `hub/`,
  `bun run gates` fails any other throw (`scripts/check-throws.ts`); the
  skill scripts keep their own error handling.
- **The hub's core is portable** ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
  `hub/core/` reaches its platform only through its ports
  (`hub/core/ports.ts`), and every port call takes the calling unit's
  context, one `AbortSignal` and one deadline, from `hub/core/unit.ts`'s
  `runUnit`, the unit's defect boundary. Nothing it imports, directly or
  through a shared module, may use a `bun:` or `node:` module, a package
  or a runtime global such as `Bun` or `process`: `bun run gates` fails it
  (`scripts/check-portability.ts`), and a shared module declared portable
  there is held to the same rules. The `jig hub` command lives outside
  `core/`.
- **Time is Temporal** ([ADR-0018](../docs/adr/ADR-0018-time-is-temporal.md)).
  Read the clock, parse and write moments through `shared/time.ts`
  (`currentMs`, `currentIso`, `isoFromMs`, `parseMs`) and hold a moment as a
  `Temporal.Instant`; a stored string is UTC to the millisecond, never a bare
  `Instant.toString()`. A `Date` appears only where a library hands one over,
  and `bun run quality`'s `legacy-time` counter fails a new one. A test pins
  the time with `setSystemTime` or the injected `Clock`, not `spyOn(Date, "now")`.
- **A call to an outside system goes through that system's transport**
  ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)): the
  tracker adapters for a tracker, the `ghCall` wrappers for the forge, the
  store clients for a reflection store. Every such call has a deadline,
  every list a query selects has a page size, and a read that runs every
  tick reuses what it already holds before it sends. A new call says what
  it costs the system (requests, and the system's own cost unit) in its
  pull request, measured on one request.
  [design/outbound-calls.md](../design/outbound-calls.md) has each system's
  limits and the shared library the transports are being built from.
- **Skills call each other by sibling path** (`../<skill>/scripts/…`), never
  through a path in the consumer repository.
- **A runtime-specific capability names its fallback**
  ([M0](../modules/M0-instruction-architecture/README.md#invariant)). A skill
  that asks the user says how to ask everywhere: Claude Code's
  `AskUserQuestion` where the session can use it, a plain-text numbered
  question in any interactive runtime where it cannot (another runtime, or a
  Claude Code permission mode that denies the tool), and, with nobody there
  to answer, stop and state the question rather than pick. A tool the host
  injects (a workspace app's MCP server) is optional, never a dependency of
  a step. A slash command for a sibling skill (`/jig:<name>`) needs none
  beside it: [README.md](README.md) says how each runtime runs an installed
  skill, and reading the sibling's `SKILL.md` (`../<name>/SKILL.md`) works in
  any of them. Any other capability names its fallback beside it. These
  forms are held by `scripts/check-skill-runtime-forms.ts`, which
  `bun run gates` runs over the body of each `SKILL.md` and reference page
  (not READMEs, templates, fixtures or test directories, nor frontmatter),
  for these forms only: the skill directory, the structured question and the
  review arbiter:
  - **The skill's directory.** `SKILL.md` writes it as `${CLAUDE_SKILL_DIR}`
    (a page that names `CLAUDE_PLUGIN_ROOT` explains how to substitute the installed plugin's absolute root directory, not the skill's)
    and, in a paragraph before its commands, says that Claude Code
    fills it in and that in any other harness the agent replaces it with the
    absolute path of the directory containing that `SKILL.md`; a reference
    page is never substituted, so it writes `<skill-dir>` and says which
    directory that is. The condition is whether the loader expanded the
    variable: a session that reads `SKILL.md` directly (Claude Code
    included) substitutes it too. Every path written under it exists once it
    is filled in by hand.
  - **The structured question.** A paragraph that names `AskUserQuestion`
    also names its fallback: a plain-text numbered question, one numbered
    line per option, the recommended one first and marked as the default
    where there is one (the reply `default` takes it), the turn ending until
    the person answers.
  - **The review arbiter.** A page that hands a contested finding to
    `jig:review-arbiter` says that where the harness has no subagents the
    calling session rules with the same rubric, following
    `agents/review-arbiter.md`.
- **A hook** lives in `hooks/<name>.ts`, is registered in `hooks/hooks.json`
  through `${CLAUDE_PLUGIN_ROOT}` (the file Claude Code reads; the Codex plugin
  ships an empty `hooks/codex-hooks.json`, and a hook Codex needs is
  registered in the Codex home by `jig upgrade`, as `runtime/codex-hook.ts`
  does for the turn-budget guard), holds to
  the rules of M1's rung
  ([core piece 8](../modules/M1-gates-enforcement-ladder/README.md#core-pieces)),
  and has its tests in `hooks/__tests__/`; `tools/plugin/plugin.test.ts`
  runs it from a copy.
- **`SKILL.md` is the agent's contract; `README.md` (where a skill has one) is
  the human's page.** Change both when behaviour changes; keep each to its
  reader.
- **No third-party lineage in procedures.** Jig may be published. Do
  not bring in a skill, or its procedure text, that came from a public skill
  collection; recommend it in [RECOMMENDED-SKILLS.md](RECOMMENDED-SKILLS.md)
  with credit instead. A permissively licensed library a skill depends on is a
  different case: vendor it with its licence notice beside it, list that
  licence file in the repository's `NOTICE` (copied here as
  [NOTICE](NOTICE)), and name it in the skill's documentation, as `decide`'s
  `ste-lint` port does.

## Authoring a skill

A skill's description is read in every session, its `SKILL.md` when it
runs, and each reference when `SKILL.md` sends the agent there. Write each
part for that moment; the rules and their reasons are
[M0 § Skills](../modules/M0-instruction-architecture/README.md#skills).

- **The description leads with the trigger** that tells the skill apart from
  its neighbours, and carries its negative triggers ("not for X; use Y
  instead"): nothing else is read before the choice. Its length is held by
  `scripts/check-context-budget.ts`.
- **Every reference is named in `SKILL.md`**, with when to read it; a
  reference over 100 lines opens with a contents section linking to its
  headings.
- **No incident history and no time-sensitive phrasing** in `SKILL.md` or a
  reference: keep the rule, state the condition or the version.
- **Discovery controls for what they do**: `paths:` for a skill tied to a
  file area; `disable-model-invocation: true` only for a skill the user must
  start (check first that no workflow calls it); `user-invocable: false`
  hides a menu entry, saves no budget and makes Claude Code refuse a
  `/<name>` prompt, `claude -p` included, so never set it on a skill a
  dispatched pass or a script starts by slash command.

`bun run quality` counts what a script can see of these rules for every
skill file (M0's skill-authoring check, as a counter of the ratchet) and
fails a change that adds to any file's count for any rule. Bring a count
down when you edit the file; a renamed or split file carries its debt as new
findings, so fix the debt in that change. See every finding with
`bun modules/M0-instruction-architecture/reference/skill-authoring/check-skill-authoring.ts plugin/skills`.

## Verifying a change

```sh
JIG_GATES_SKIP_SEPARATE_SUITES=1 bun run gates
bun test --timeout 60000 plugin/skills/<skill>/__tests__/<file>.test.ts
```

The drive-pr suite takes a few minutes even with its files in parallel; run
the test files for what you changed and let CI's shards run the whole suite.
Inside a running drive, clear the inherited `DRIVE_PR_*` variables first
(`env $(env | grep -o '^DRIVE_PR_[A-Z_]*' | sed 's/^/-u /') bun test …`), or
the drive-status tests read the drive's own state.

## Changing `drive-pr`

Read [skills/drive-pr/references/consistency.md](skills/drive-pr/references/consistency.md)
first. The suite runs from this repository's root (`bun test
plugin/skills/drive-pr`; the root `bunfig.toml` supplies the preloads), never
from the plugin cache, and
`bun tools/protocol/generate.ts --check` holds the
[drive exit chapter](protocol/drive-exits.md), its held operational
restatement and the emitters and dispatcher reads together. The
`skills/drive-pr/__tests__/terminal-states*.test.ts` mutation suites exercise
that chapter gate. When a script's
behaviour changes, search `SKILL.md` and `references/` for sentences that
state the old behaviour, in the same edit.

- **A drive's outbound calls get their deadline from `skills/drive-pr/scripts/lib/proc.ts`**
  (`ghCall`, or `run` with a `timeoutSec`): an unbounded call is a silent
  stall, not an error, and nothing upstream can end it.
- **A once-per-pass step is skipped only under a predicate that makes the
  skip safe.** "The next pass will run it" holds only when there is a next
  pass, and every terminal verdict, `CONVERGED` included, ends the drive. A
  skip gated only on the pass's own flags is therefore a permanent drop: an
  unreadable liveness probe that skips the replied-thread sweep, followed by
  a verdict that does not re-arm, lets one failed `gh` call leave threads
  unresolved. Where no narrower proof of safety exists, end the pass as
  `INDETERMINATE` (exit `1`) so the caller runs it again. `CONVERGED`'s
  `--no-count` re-read is a skip this permits: `sweepRanAndFailed` tells a
  sweep that was never attempted (certifies) from one that was attempted and
  failed (withholds `CONVERGED`).
