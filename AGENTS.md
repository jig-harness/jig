# Jig Agent Instructions

Context for AI coding agents working **on the Jig repo itself** (Claude Code,
Codex, Cursor, and others). Keep this file to what every session needs—practice
detail belongs in the document of its kind ([docs/](docs/README.md)).

## What this repo is

Jig distills the delivery practices of an AI-native codebase into a
vendor-agnostic, modular template: greenfield/brownfield adoption, a **runnable
auditor**, and **shared runnable tooling** shipped as the `jig` plugin for
Claude Code and Codex ([plugin/README.md](plugin/README.md)).

Placement rule: generic mechanisms live here; organization values (teams,
labels, bots, gate commands, host names) stay in consumer repositories as
configuration; product-bound code never comes here.

Read in order when starting a session:

1. [design/plan.md](design/plan.md) — open work in priority order, and
   [design/](design/README.md) for items with designs. Finished work is in [CHANGELOG.md](CHANGELOG.md).
2. [CONTRIBUTING.md](CONTRIBUTING.md) before your first change: pull
   requests, gates, hooks, derived files, keeping the auditor current.
3. [docs/LIFECYCLE.md](docs/LIFECYCLE.md) when deciding what happens next to a
   piece of work: each delivery stage, its skill, and what it hands on.
4. Closest nested instructions: [plugin/AGENTS.md](plugin/AGENTS.md) for skills
   and the plugin, [modules/AGENTS.md](modules/AGENTS.md) for practice modules
   (they extend this file and never repeat or contradict it).
5. The module(s) or skill(s) you are changing.

## Writing conventions (MANDATORY)

- **Plain language first.** Expand jargon on first use per document and link it
  to [GLOSSARY.md](GLOSSARY.md); add new terms of art to the glossary in the
  same commit. Every module README opens with a plain-language problem
  statement before mechanism detail.
- **Invariant before tools.** State each practice tool-independently, then map
  implementations in `mappings.md`. Derive-don't-declare: detect the stack over
  asking for config. Tool-bound runnable tooling sits behind an interface a
  second implementation can plug into without touching callers.
- **Write for Jig's users.** Site-rendered documents
  ([design/website.md § Page types](design/website.md#page-types)) state what
  Jig supports, targets and plans, never presenting a maintainer's tool as
  Jig's default. Maintainer process belongs in CONTRIBUTING.md, `AGENTS.md`,
  `design/` and code comments.
- **Voice.** Visitor pages (`README.md`, `FACTORY.md`, `FEATURES.md`,
  `ROADMAP.md`, site copy) follow [docs/VOICE.md](docs/VOICE.md). The names
  users read (Jig, the hub, machine) are
  [ADR-0037](docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md)'s.
- **Values vs mechanisms.** Split material from working repos on entry:
  repo-agnostic mechanism in `reference/` or a skill; repo values as
  placeholders, config or neutral examples.
- **No origin references.** Never name an organization, product, tracker key,
  PR number or domain path from another repository in docs, comments, tests or
  fixtures, nor its domain content (anonymized rules, prose or fixture data);
  when unsure, leave it out and note the gap. Rationale must stand on its own. Enforced by
  `scripts/check-no-tracker-refs.ts` (`scripts/tracker-key-patterns.txt` allows
  only the licensor in [NOTICE](NOTICE) in listed places).
- **De-scarring.** Final docs and comments carry no review-finding traces or
  "addressed/fixed" notes; state the rule as it is now.
- **Numbers in prose.** Constraining numbers stay ("3 retries"); counts of
  adjacent lists are dropped or derived by a check
  ([M2](modules/M2-generated-artifact-freshness/README.md#which-numbers-in-prose-may-stay)).
- **Status pages show open work only.** [design/plan.md](design/plan.md) and
  [ROADMAP.md](ROADMAP.md) drop finished items in the PR that finishes them;
  shipped changes go into [CHANGELOG.md](CHANGELOG.md).
- **Don't bring in the unproven; move, never copy.** Keep unvalidated dials,
  evals and hooks out until validated (mark "future" in module README). Move
  operated tooling with its tests and delete the source copy in the same
  rollout.
- Markdown: blank line before every table.

## Learning from consumer repositories

- A repository using Jig is a **consumer repository**
  ([GLOSSARY.md](GLOSSARY.md)); Jig states the pattern, consumers hold concrete
  implementations. Backflow only *corrected* designs, and never require access
  to any particular consumer.

## Rules for every change

Details in [CONTRIBUTING.md](CONTRIBUTING.md).

- **One cohesive pull request per piece of work**, against `main`, with
  Conventional Commits and—when a Jig user would notice (always for
  `plugin/`)—a [change note](changes/README.md). Never edit `CHANGELOG.md`'s
  open sections or bump the plugin version by hand; the post-merge release
  step does both. Never split related work touching the same files.
- **Run `bun run gates` before a manual push**. It uses the changed areas by
  default (`--full` runs the whole set). In a Hub sandbox, run
  `bun run gates --fast`, `bun run quality --base <comparison-commit>` with
  the base named in the order's instructions, and `bun test <paths>` for the
  affected test files. Leave full gates to CI. Other dispatched sessions use
  fast checks and targeted tests when enabled. Fix failures before pushing.
  Never add `Ratchet-Loosen` without a person's request. Source file size follows
  [ADR-0007](docs/adr/ADR-0007-source-file-size-ratchet.md).
- **Parallel worktrees**: reuse a branch before creating one, never use
  `git stash`, install only with `bun install`.
- **Pull requests** open as drafts and drive until every thread resolves. Never
  merge a change you wrote; merge another's only if the maintainer set you to
  and it is routine: security, sign-in, authorization, releases,
  workflows, licence, governance and merge rules need the maintainer's approval
  ([ADR-0003](docs/adr/ADR-0003-a-person-merges.md)).
  After merge, [`/jig:followup`](plugin/skills/followup/SKILL.md) settles
  remaining arms (including Jig's `followup.arms` in `.config/jig.yaml`).
- **File issues through `/jig:file-issue`** (or `do-item tracker create` after
  `validate-labels.ts --check-tracker`). When a hub manages a target and
  `tracker create` refuses, stop and give the person filing the drafts and
  printed checks. Only the person files by hand
  ([CONTRIBUTING.md § Filing issues](CONTRIBUTING.md#filing-issues-from-this-repository-maintainers)).
- **Never edit a derived file by hand**; regenerate it.
- **Tests** are type-checked, mutate the home directory, working directory or
  environment only in spawned subprocesses, poll with deadlines instead of fixed
  sleeps, assert child exit codes via `lib/test-helpers/expect-spawn-exit.ts`,
  and must fail once before their pass is trusted
  ([M14](modules/M14-testing-strategy/README.md)).
- **Keep the auditor current**: re-evaluate the audit skill against the change
  and note what changed in the PR.
- **Anything under `plugin/`** follows [plugin/AGENTS.md](plugin/AGENTS.md) and
  ships as a new version. For the proposed hosted hub cutover see
  [builds](docs/adr/ADR-0001-bun-typescript-toolchain.md),
  [packaging](docs/adr/ADR-0002-the-plugin-is-its-directory.md),
  [releases](docs/adr/ADR-0004-change-notes-released-after-the-merge.md)
  and [contracts](docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md).
- **Outbound calls go through their governed transport**
  ([ADR-0021](docs/adr/ADR-0021-outbound-calls-are-governed.md),
  [design/outbound-calls.md](design/outbound-calls.md)): reuse answers before
  sending, ask the shared budget, bound and record cost, fail in closed
  classes, and define degraded reader behaviour.
- **Standing decisions** live in [docs/adr/](docs/adr/); lean with
  [docs/dispositions.md](docs/dispositions.md) when no rule decides. Follow
  [ADR-0025](docs/adr/ADR-0025-deferred-findings-stay-outside-epic-scope.md)
  (deferred findings stay outside epics),
  [ADR-0031](docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)
  (epic scope),
  [ADR-0024](docs/adr/ADR-0024-epic-children-are-admitted-in-parallel.md)
  (parallel epic children),
  [ADR-0011](docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md),
  [ADR-0013](docs/adr/ADR-0013-records-not-a-daemon.md),
  [ADR-0014](docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md)
  and [ADR-0016](docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
  (dispatch, requests and hub authority),
  [ADR-0035](docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)
  (a hub's source bindings), and
  [ADR-0032](docs/adr/ADR-0032-procedure-permissions.md) (procedure permissions).
- **HITL (human-in-the-loop) decisions**: publishing/visibility, licence,
  deleting seed material, and anything touching the origin-reference boundary —
  flag, don't act.
