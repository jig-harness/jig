# Jig Agent Instructions

Context for AI coding agents working **on the Jig repo itself**.
Compatible with Claude Code, Codex, Cursor, and others.

This file holds what every session needs: what Jig is, where to read next,
the rules no change may break, and pointers. Keep it that way: practice
detail belongs in the document of its kind ([docs/](docs/README.md) says
which), and this file links to it only when every session needs to know it
exists.

## What this repo is

Jig distills the delivery practices of a mature AI-native codebase into
a vendor-agnostic, tech-stack-flexible, modular template. Its uses:
greenfield template, brownfield upgrade path, **runnable auditor** that scores
a repository and produces actionable recommendations, and **shared runnable
tooling** — the agent skills and development tools (PR review loops, issue
pickup, conflict resolution, gates) that repositories use instead of
copying. Skills ship as the `jig` plugin for Claude Code and Codex,
installed once per machine ([plugin/README.md](plugin/README.md)).

The placement rule for that tooling: a generic mechanism lives here; an
organization's values (tracker team and labels, review bots, gate commands,
host names) stay in that organization's own repositories and reach the tooling
as configuration; product-bound code never comes here.

Read in this order when starting a session here:

1. [design/plan.md](design/plan.md) — what is open and in which order, in
   the detail the work needs (the continuation anchor), and
   [design/](design/README.md) for the items that have a design. Finished work is in [CHANGELOG.md](CHANGELOG.md).
2. [CONTRIBUTING.md](CONTRIBUTING.md) before your first change: pull
   requests, the gates, hooks, derived files, keeping the auditor current.
3. [docs/LIFECYCLE.md](docs/LIFECYCLE.md) when deciding what happens next
   to a piece of work: each stage of the delivery loop, the skill that owns
   it and what it hands on.
4. The instructions closest to what you change: [plugin/AGENTS.md](plugin/AGENTS.md)
   for skills and the plugin, [modules/AGENTS.md](modules/AGENTS.md) for the
   practice modules. They add to this file; they do not repeat it.
5. The module(s) or skill(s) you are working on.

## Writing conventions (MANDATORY)

- **Plain language first.** Jig must be accessible to readers unfamiliar
  with any of these techniques. Expand jargon on first use per document and
  link it to [GLOSSARY.md](GLOSSARY.md). When you introduce a new term of art,
  add it to the glossary in the same commit. Every module README opens with a
  plain-language "what problem this solves / what it looks like without it"
  paragraph before any mechanism detail.
- **Invariant before tools.** State each practice as a tool-independent
  invariant, then map concrete implementations per ecosystem in the module's
  `mappings.md`. Derive-don't-declare: prefer detecting a repository's stack
  over asking for configuration. Runnable tooling may be bound to a named
  tool (Linear, GitHub, Herdr) behind an interface a second implementation
  can be added to without touching callers.
- **Write for the people who use Jig.** The documents the site renders
  ([design/website.md § Page types](design/website.md#page-types)) are read
  by teams evaluating or adopting Jig. They say what Jig supports, targets
  and plans, and never present a tool its maintainers happen to work with
  as Jig's default or as what it is built for: name a tool where Jig's
  tooling is bound to it, as one implementation beside what else is
  supported or planned. How Jig itself is developed belongs in
  CONTRIBUTING.md, the `AGENTS.md` files, `design/` and code comments.
- **Voice.** The visitor pages (README.md, FACTORY.md, FEATURES.md,
  ROADMAP.md and the site's own copy) follow the
  [voice guide](docs/VOICE.md).
- **Values vs mechanisms.** Material taken from a working repository is split:
  the repo-agnostic mechanism goes into `reference/` (or a skill), that
  repository's values become placeholders, configuration or neutral
  examples. Where the source hasn't made that split, make it on the way in.
- **No origin references.** Jig names no organization it learned from: no
  organization or product names, no issue-tracker keys or links, no
  pull-request numbers or paths from another repository, in documents, code
  comments, test names and test data alike, and none of its domain content
  (when in doubt, leave it out and note the gap). Rationale must stand on its own, at the code or in the module
  documentation. Enforced by `scripts/check-no-tracker-refs.ts`, with its
  patterns and allowed places in `scripts/tracker-key-patterns.txt`. The
  licensor [NOTICE](NOTICE) names is the one organization the gate allows,
  in the places the pattern file lists.
- **De-scarring.** Final documents and code comments carry no review-finding
  traces, reviewer dialogue, or "addressed/fixed" annotations — that history
  lives in PRs and issues. State the rule as it is now, not the change that
  made it so.
- **Numbers in prose.** A number that constrains stays ("3 retries"); a
  number that tallies an adjacent list is dropped, or registered as a fact a
  check derives
  ([M2](modules/M2-generated-artifact-freshness/README.md#which-numbers-in-prose-may-stay)).
- **Status pages say what is open, not what happened.** The plan and the
  public [ROADMAP.md](ROADMAP.md), which says the plan's items for the site's
  readers except those only Jig's maintainers need, list open work only; a
  finished item leaves each page that lists it in the same pull request that
  finishes it, and what changed goes into [CHANGELOG.md](CHANGELOG.md).
- **Don't bring in the unproven; move, never copy.** Dark-by-default dials,
  unvalidated eval fixtures and aspirational hooks stay out until a working
  repository has validated them (note them as "future" in the module README).
  Bring a tool in by moving the operated source here, with its tests, and
  deleting the source repository's copy in the same rollout: a rewritten
  copy becomes a fork the moment the original takes its next fix.
- Markdown: blank line before every table (many renderers break otherwise).

## Learning from the repositories that use Jig

- A repository that uses Jig is a **consumer repository**
  ([GLOSSARY.md](GLOSSARY.md)): Jig states the general pattern, the consumer
  holds one concrete, battle-tested implementation.
- **Backflow**: when a consumer learns something (a new lens, gate, or
  corrected design), evaluate it for Jig and bring in the *corrected* design,
  not the first attempt.
- Jig must never *require* access to any particular consumer: everything a
  consumer needs is here, and its own values arrive as configuration.

## Rules for every change

How to apply each is in [CONTRIBUTING.md](CONTRIBUTING.md).

- **One cohesive pull request per piece of work**, against `main`, with
  Conventional Commits and, when a team using Jig would notice the change
  (always for `plugin/`), a [change note](changes/README.md), never an
  addition to CHANGELOG.md's open sections or a move of the plugin version:
  the release step writes those after the merge. Never split related work into small
  pull requests that touch the same files.
- **Run `bun run gates` before pushing.** In sessions the dispatcher starts,
  this command uses the fast checks and targeted tests when the repository
  enables them. Fix any failures before pushing. Never add a `Ratchet-Loosen` trailer unless a person asked
  for that loosening. Source file size follows
  [ADR-0007](docs/adr/ADR-0007-source-file-size-ratchet.md).
- **Parallel worktrees**: reuse a branch before creating one, never move work
  with `git stash`, install only with `bun install`.
- **Pull requests** open as drafts and are driven until every thread is
  resolved. A person merges unless the dispatcher admits the exact head
  under the default branch’s [delegated merge policy](docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md).
  Agent sessions always leave the merge to a person or the dispatcher. After the merge,
  [`/jig:followup`](plugin/skills/followup/SKILL.md) settles what the merge
  still owes, with Jig's own arms from `.config/jig.yaml` (`followup.arms`).
- **File issues through `/jig:file-issue`** (or the tracker scripts it
  uses, `tracker.ts create`), never `gh issue create`, which checks nothing.
  `tracker.ts create` checks the facets and required families only, so run
  `validate-labels.ts --check-tracker` first when calling it directly
  ([CONTRIBUTING.md § Filing issues](CONTRIBUTING.md#filing-issues-from-this-repository-maintainers)).
- **Never edit a derived file by hand**; regenerate it.
- **Tests** are type-checked, change the home directory, working directory
  or environment only in a subprocess they spawn, wait by polling with a
  deadline rather than a fixed sleep, assert a spawned child's exit code
  through `lib/test-helpers/expect-spawn-exit.ts` so a failure prints the
  child's output, and are seen to fail once before their pass is trusted
  ([M14](modules/M14-testing-strategy/README.md)).
- **Keep the auditor current**: re-evaluate the audit skill against the
  change, and say in the pull request what changed in the audit.
- **Anything under `plugin/`** follows [plugin/AGENTS.md](plugin/AGENTS.md):
  it ships as a new version.
- **A call to an outside system goes through its governed transport**
  ([ADR-0021](docs/adr/ADR-0021-outbound-calls-are-governed.md)). Look at
  any change to an integration (a forge, a tracker, a reflection store)
  through its obligations: reuse an answer before sending, ask the shared
  budget, bound the call's cost, record what it cost, fail as one of the
  closed classes, and say what the reader does with no answer.
  [design/outbound-calls.md](design/outbound-calls.md) says how.
- **Standing decisions** are in [docs/adr/](docs/adr/); read the record before
  deciding something it settles. When several approaches are viable and no
  rule decides, lean the way [docs/dispositions.md](docs/dispositions.md) says.
  Deferred findings and epic closure follow
  [ADR-0025](docs/adr/ADR-0025-deferred-findings-stay-outside-epic-scope.md);
  work found while an epic is under way stays in it only when its designed
  scope needs it ([ADR-0031](docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)). Ready epic children
  share the overlap admission rules of other pickups
  ([ADR-0024](docs/adr/ADR-0024-epic-children-are-admitted-in-parallel.md)).
- **HITL (human-in-the-loop) decisions**: publishing/visibility, license,
  deleting seed material, and anything touching the origin-reference
  boundary — flag, don't act.
