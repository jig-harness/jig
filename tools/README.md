# Runnable tools

Repositories need one maintained implementation of their development commands,
so fixes reach every consumer without copying scripts between projects.
Jig keeps those reusable command-line tools in one place.

## Layout

- `plugin/skills/<name>/SKILL.md` — agent procedures and their private
  supporting files, shipped as the `jig` plugin ([plugin/README.md](../plugin/README.md)).
- `tools/<area>/` — operated development commands grouped by responsibility.
  [recurring-rework/](recurring-rework/README.md) is an experimental,
  read-only replay of delivery evidence: whether the same work is being redone
  across runs that each stay inside their own limits.
- `lib/` — shared code used by multiple commands, with no consumer-specific values.
  `lib/test-helpers/` and the temp-dir scope (`lib/test-tmpdir*.ts`) are the shared
  test support; `plugin/shared/guarded-git-spawn.ts` is the only sanctioned route to a raw
  spawn in tests that build scratch git repositories.
- `modules/M*/reference/` — the practice gates and worked examples already shipped
  with the modules. They stay beside the doctrine they enforce.
- `scripts/` — Jig's own repository checks and build orchestration.

A command binds a named host behind an interface when it needs one. Host names,
tracker policies, gate commands and organization-specific values arrive from
consumer configuration, read at run time: from the consumer repository, or for
a machine-level command, from the user's home.
[plugin/](plugin/README.md) installs and checks the plugin on a machine and
tests its layout. The [herdr/](herdr/README.md) and [orca/](orca/README.md)
workspace tools open and remove worktree workspaces by hand. The workspace
launcher that once wired an issue tracker's "open in coding agent" button to
them left with the `hub-1.0` cutover and lives on `main`. `protocol/` generates the
[Jig Protocol](../GLOSSARY.md)'s chapters in `plugin/protocol/` from the
code's own tables and checks them
([Protocol maintainer reference](protocol/README.md)).
[packages/](packages/README.md) checks the package boundaries of the hosted
hub's stand-in packages (`bun run packages`): selection, evidence
reconciliation, the cache policy, and the install test that runs each built
artifact in an isolated directory outside the checkout.
[outcome-check/](outcome-check/README.md) is an experimental, read-only
study of one delivery goal's handoff to a later outcome check.
[post-merge-outcomes/](post-merge-outcomes/README.md) is an experimental,
read-only study of merged changes: how often a later change reverts or
repairs one in a declared follow-up window, with candidate rates, bounds,
coverage, a seeded audit sheet and local git history only.
[procedures/](procedures/README.md) is an experimental library for replaying
maintenance checks over past changes: it freezes the evidence of a change, runs
a check in a sandbox and asks a model for a second opinion within a fixed
budget. It has no replay command yet; `bun tools/procedures/verify-host.ts`
says whether this machine can confine a check.

[procedures/pilot/](procedures/pilot/README.md) holds the pilot's
procedures. One explains why a past change selects the tests it does, and the
other compares documented machine settings with what the code did.

[procedures/store/](procedures/store/README.md) is the private,
per-repository store for the manual Procedures pilot's findings,
interventions and measured outcomes. It lives under `$JIG_HOME/procedures/`,
never inside a working tree, and writes `report.json` and `report.md` from
one committed state.

[procedures/resolve/](procedures/resolve/README.md) resolves inline and
pinned local catalog procedures, validates typed parameters and explicitly
overridable leaves, keeps requested settings, effective capabilities and
provenance distinct, and builds offline
[Jig Exchange](../GLOSSARY.md#jig-exchange) previews without executing checks
or making network calls.

[review-capacity/](review-capacity/README.md) is an experimental, read-only
study of a dispatcher's outcome log: whether holding new pickups while a
person's review queue is deep would have helped.

[blind-reading/](blind-reading/README.md) is an experimental, read-only
study of pull request review: whether a blind reading of the diff catches
misleading pull request descriptions.

[pre-pr-simplification/](pre-pr-simplification/README.md) is an experimental,
advisory, read-only study of pre-pull-request self-review: whether challenging
redundant state or avoidable abstractions preserves guarantees and whether a
fresh reader can explain ownership, critical state transitions and failure
recovery from the artifact and its local explanation alone.

[review-finding-cost/](review-finding-cost/README.md) is an experimental,
read-only study of downstream review costs: joining review findings to
verification, disposition, repair, and extra rounds, and replaying whether
requiring supporting evidence for an actionable patch reduces avoidable work
without losing important defects.

## Runtime choice

Use the exact Bun version in [mise.toml](../mise.toml), including when the target
repository uses another language. Run `mise install`, `bun install
--frozen-lockfile` in the Jig checkout, then `mise exec -- bun <gate.ts>`
with that checkout's mise configuration active. The runtime belongs to the
Jig tooling; it does not change the consumer repository's application
language or package manager.

Jig ships bundled commands plus a runtime pin. That avoids a separate
binary matrix and keeps gates, fixtures and module references reviewable
together.
[Bun supports standalone executables](https://bun.sh/docs/bundler/executables),
but producing and distributing them is a later packaging decision. Moving
files into a consumer requires their relative imports too; prefer operating
from the complete pinned Jig checkout.
