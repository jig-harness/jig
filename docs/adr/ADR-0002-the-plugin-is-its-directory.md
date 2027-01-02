---
title: "ADR-0002: The plugin is the plugin/ directory, and every change to it ships as a version"
type: adr
status: amended
description: "Agent tools install plugin/ from tagged releases. The latest and stable channels carry the smaller plugin once jig can be downloaded, with one early release a day and a weekly promotion by a person."
lifecycle: permanent
version: "1.9"
last_updated: 2027-01-02
owner: maintainers
decision_date: 2026-10-09
supersedes: ~
superseded_by: ~
tags: [adr, plugin, release]
---

# ADR-0002: The plugin is the plugin/ directory, and every change to it ships as a version

**Status:** Amended · **Date:** 2026-10-09 · **Deciders:** Jig's maintainers

## Context

Jig's skills reach other repositories as a [plugin](../../GLOSSARY.md) that
Claude Code and Codex install once per machine from this repository's
marketplace files. The rest of the repository (modules, seeds, tests, the
development dependencies) is large and is not needed at run time. A machine
that installed a skill should be able to tell which version it runs, and a
consumer should be able to read what changed before it updates.

## Decision

The marketplace files (`.claude-plugin/marketplace.json`,
`.agents/plugins/marketplace.json`) point at `plugin/`, and the tools install
that directory from `main`. Everything a skill reads at run time lives under
`plugin/`, including the audit's maturity criteria. Every pull request that
changes `plugin/` bumps `version` in both plugin manifests, adds that
version's section to [CHANGELOG.md](../../CHANGELOG.md), and its merge commit
is tagged `v<version>` ([plugin/AGENTS.md](../../plugin/AGENTS.md)).

## Alternatives considered

- **Install the whole repository**: rejected; it copies modules, seeds and
  tests to every machine and makes it unclear which files a skill may rely
  on.
- **A separate repository for the plugin**: rejected; a change to a module
  and to the criteria that score it would need two pull requests in two
  repositories.
- **Release only now and then, batching changes**: rejected; a machine
  receives a change only through a new version, so a change merged without
  one waits for a later release and arrives mixed in with others.

## Consequences

### Benefits

- A skill runs from the plugin cache with the same files it was tested
  with; `tools/plugin/plugin.test.ts` checks the skills from a copy.
- Every change a machine receives has a version and a changelog section.

### Costs

- Material a skill reads, such as the maturity criteria, lives under
  `plugin/` even where it belongs to a module, and the module links to it.
- A documentation-only change under `plugin/` is a release too.

## Extraction (decisions-become-checks)

Partly checked: `tools/plugin/plugin.test.ts` fails when the two manifests
disagree, and the changelog gate (`scripts/check-changelog.ts`) fails when
the current version has no section. Nothing yet fails a change under
`plugin/` that leaves the version unchanged.

## Amendments

### 2026-10-15 — The release is written after the merge (v1.1)

Touches the Decision's second half. A pull request that changes `plugin/` no
longer bumps the manifests or adds the version's section itself: it adds a
change note that asks for a release, and after the merge the release step
moves both manifests, writes the section and tags `v<version>` on its own
commit ([ADR-0004](ADR-0004-change-notes-released-after-the-merge.md)). Every
change to `plugin/` still ships as its own version. The changelog gate now
also fails a change under `plugin/` without such a note, which closes the gap
the Extraction section named.

### 2026-10-16 — Merges that wait together ship as one release (v1.2)

Touches the 2026-10-15 amendment's "every change to `plugin/` still ships as
its own version". A machine installs `plugin/` from `main`'s newest commit, and
the release step releases the tree it runs on. When several merges landed
before the step ran, that tree already holds all of their code, so a version
numbered and described for the first merge alone would carry the others'
changes: a breaking change could ship under a patch number, and the next
version would differ from it only in its metadata. Releasing each merge from
its own earlier tree is not available either, since the tag must sit on a
commit of `main` and `main` has no commit with only that merge's code under a
new version.

So the merges waiting when the step runs are one release: the largest bump any
of their notes asks for, with all of their notes in merge order. A merge that
lands while a run is in progress is released by the run queued behind it,
which keeps one version per run and still sends a change to machines within
one release run of its merge. Rejected: releasing each merge from its own tree
(a tag off `main`, or a branch machines never install), and a release pull
request a person merges (a second merge before every change, against ADR-0004).

### 2026-10-17 — One version for each release run, by construction (v1.3)

Settles the 2026-10-16 amendment as the rule for every release run, not a
case it handles. A run releases the newest commit of `main` it checks out,
and a version exists once the run's one atomic push puts its release commit
and its tag on `main`. By then every waiting merge has landed, so the commit
the version goes on top of holds all of their code. The earlier commits of
`main` that hold only some of those merges stay in its history, but a version
cannot be added to one of them: its release commit and tag have to land on
`main`'s newest commit, not on an older one. A run that wrote one version for
each waiting merge would push a chain of release commits, each numbered and
described for one merge while sitting on a tree that holds the later ones
too, and none of them would get a run of the gates of its own. A run therefore writes at most one version, and the release step has no
per-merge mode. It writes one when at least one waiting note asks for a
release, at the largest bump any asks for; notes that ask for none go under
Unreleased without moving the version, and a run with no notes waiting
writes nothing.

### 2026-10-17 — A template or gate a skill uses lives in the skill (v1.4)

Touches the Costs section's "such as the maturity criteria": the rule that
material a skill reads lives under `plugin/` is now stated for every kind of
asset, not for the criteria alone. A template or a gate (a script with its
self-test) stays in its module until a skill reads or runs it, then moves into
that skill (`templates/`, `scripts/`, `__tests__/`), moved and not copied, and
the module's README links it there. Nothing moves ahead of a skill that uses
it. The module contract in [modules/AGENTS.md](../../modules/AGENTS.md)
no longer requires `templates/` and `reference/` in every module directory,
and the licence gate (`scripts/check-licences.ts`) lists templates in a skill
(`plugin/skills/*/templates/`) as it lists those in a module. Rejected:
moving the plugin to the repository root (its `package.json` would make each
agent tool install the development dependencies on every machine), and a
copy of the asset in the skill (it drifts from the module's).

### 2026-10-18 — A version's tag follows its release commit's gates (v1.5)

Touches the third amendment's "a version exists once the run's one atomic
push puts its release commit and its tag on `main`". The run's push carries
the release commit alone; the tag is made on that commit once its gates pass
([ADR-0004](ADR-0004-change-notes-released-after-the-merge.md)'s third
amendment). A version therefore exists on `main`, and reaches machines that
install from it, as soon as its release commit lands, and a machine pinned to
a tag receives it once the tag exists. The rest of that amendment holds: the
release commit still lands on `main`'s newest commit, so one run still writes
at most one version.

### 2026-10-19 — Machines install from release channels, built from the tags (v1.6)

Touches the Decision's "the tools install that directory from `main`" and
the fifth amendment's "reaches machines that install from it, as soon as its
release commit lands". Two channels now carry the plugin, each a branch of
this repository that the marketplace is added at
([plugin/README.md § Release channels](../../plugin/README.md#release-channels)):
`latest` takes every version once its tag exists, which is once its release
commit passed its gates; `stable` takes a version a person promotes after it
spent 72 hours on `latest` with no open regression, and goes back to an
earlier one by a rollback. A machine that wants fewer, settled updates
follows `stable` and still receives them, which pinning a tag could not
offer. `main` stays installable as the source, for working on Jig.

Each channel commit holds the plugin as installed, a derived artifact rather
than a second source: the two marketplace files and `plugin/` as the tag
holds them, less the files only development needs (`__tests__/`,
`AGENTS.md`, `CLAUDE.md`), built from the tag's objects by
`tools/plugin/artifact.ts` and never edited by hand. That names the files a
skill may rely on at run time, makes the install smaller, and lets the gates
check the plugin as a machine receives it (`scripts/check-plugin.ts`, which
runs Claude Code's validator over the same build). Every channel commit sits
on top of the channel's previous one, a rollback included, and its trailers
name the version and the tagged commit, so a channel's history is the record
of what it carried. The second alternative's "a separate repository for the
plugin" stays rejected: the artifact lives in this repository and is
generated from the same commit as the modules and criteria beside it.

Rejected: moving tags as channels (a clone that fetched a tag keeps the old
one unless forced, where both tools follow a moved branch); channels holding
the source tree (a rollback would rewind the branch, and the development
files would still reach every machine); and promoting on a schedule without
a person (no one has yet run the promotion rule long enough to trust it
unattended).

### 2026-12-16 — Only agent extensions ship through the marketplace (v1.7)

At the [hosted hub cutover](../../design/hosted-hub.md#what-each-installation-includes),
limit `plugin/` to skills, prompts, hooks, agent adapters and the minimum
code and assets the agent loads. The [marketplace](../../GLOSSARY.md)
lets the agent tool discover and update these extensions. Using it to
install a service would make a dashboard fix update every agent and tie
a running service to an agent's cache.

Build the new packages outside `plugin/` while the full plugin still
ships. Limit migration changes in the shipped plugin to a narrow adapter
for invoking individual operations. Release it under the existing rule.
Port the tests with the code. Confine any temporary copies to a non-shipping
workspace for [isolated comparisons](../../design/hosted-hub.md#proving-parity-before-the-cutover).
Replay the same inputs with private state and dry-run adapters or
isolated fixture processes. Deny the candidate all access to production.
After parity, delete the replaced code, duplicate tests and temporary
adapter in the cutover change. [Drain the old installation](ADR-0004-change-notes-released-after-the-merge.md)
before publishing the smaller plugin.

Move skill execution tools and worker launchers into the local harness.
Install it and any services separately. A skill invokes the harness
through a versioned request and response interface. Resolve the executable
only from a trusted absolute path or the installer's record in trusted
user state. Check the installed plugin and harness against the signed
release manifest locally. Verify digests, interface version and required
operations before invocation or claim. On a missing or mismatched tool,
refuse and show how to reinstall the tested pair. Installing the plugin
fetches no other product. Local skills outside managed work need no hub.

Package shared code from one source at build time. Each product carries
only the [generated contracts](ADR-0020-protocol-chapters-are-generated-and-gated.md)
it uses. No product imports another installation at runtime. Check the
contents, dependencies and installed size of the channel build against
an explicit file list and [size limit](../../design/hosted-hub.md#what-would-prove-it-works).
Test a missing harness and a marketplace update that changed only
the plugin to an incompatible version. Require no launch in either
case. Then reinstall the tested pair and run a local skill. Run these
tests without a checkout or hub.

The existing `latest` and `stable` channels remain full-plugin channels;
neither selects the smaller layout. An enrolled installation follows only the
immutable successor artifacts in its trusted release-manifest sequence, as
the release rule defines. That sequence verifies a compatible harness before
activation and keeps the current verified set when an update is interrupted.

### 2026-12-18 — The hosted hub replaces the plugin's code in place (v1.8)

Touches the 2026-12-16 amendment's second paragraph: "Build the new
packages outside `plugin/` while the full plugin still ships", "Limit
migration changes in the shipped plugin to a narrow adapter" and "After
parity, delete the replaced code, duplicate tests and temporary adapter in
the cutover change".

The program that builds the hosted hub lands on its own
[program branch](../../GLOSSARY.md), `hub-1.0`, while `main` stays frozen
and is still where every release comes from
([ADR-0033](ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md)).
The full plugin keeps shipping as `main`'s frozen release, and no
installation follows `hub-1.0`. So on `hub-1.0` the new packages replace
the code under `plugin/` rather than growing beside it. Code with no place
in the target architecture (dispatch, the hub service, send, ask, worker and
runtime code, and the dashboard) is deleted as soon as kept code no longer
imports it, one pull request per area after untangling pull requests, and
rebuilt parts read `main` for reference. Code with a replacement is moved or
rewritten in place with its tests, and verified coverage moves to the new homes. Parity is
measured against `main`'s frozen release, installed outside the checkout,
not against old code kept in the tree. There is no cutover change that
deletes the replaced code at the end. Keep every module the gates, the test
runner and the design and protocol checks import until its replacement
lands, and keep a thin local scheduler, so a person can still run the skills
on unmanaged work.

The rest of the 2026-12-16 amendment holds: the plugin is limited to agent
extensions at the cutover, the harness and services install separately,
the old installation is drained before the smaller plugin is published, and
`latest` and `stable` remain full-plugin channels until then.

### 2027-01-02 — The smaller plugin ships on the channels, once a day (v1.9)

Touches the rejected alternative "Release only now and then, batching
changes"; the 2026-10-16 and 2026-10-17 amendments, where a release follows a
merge; the 2026-12-16 amendment's "The existing `latest` and `stable` channels
remain full-plugin channels; neither selects the smaller layout" and "An
enrolled installation follows only the immutable successor artifacts"; and the
last paragraph of the 2026-12-18 amendment.

- **The channels carry the smaller plugin.** `latest` moves to it once `jig`
  can be downloaded and installed with one command. `stable` follows two weeks
  later, by a person's promotion. The plugin that goes out tells a machine
  without `jig` how to install it.
- **A machine that still runs the old dispatcher stops dispatching** when it
  takes that plugin, until somebody acts. Nobody can count those machines, and
  waiting for an inventory that cannot exist would keep fixes from everybody.
  Such a machine can stay on the last full release by pinning its tag.
- **No artifact of its own for an enrolled installation.** Every installation
  follows a channel. The
  [signed release](../../GLOSSARY.md#release-manifest) still names the exact
  plugin that `jig` was tested with. For work from a hub, `jig` downloads and
  keeps a copy of that plugin. The channel's copy serves a person's own
  sessions, where a different version works as long as `jig` offers the
  operations it asks for.
- **One early release a day, not one for each merge.** A change waits at most
  about a day, and a machine no longer receives several versions in a morning.
  Every change keeps its own entry in the changelog.
- **A person promotes once a week,** the same files that were on `latest`. The
  72 hours on `latest` and the other conditions of the 2026-10-19 amendment
  stay, and so does its refusal to promote without a person.

Installing the plugin still fetches no other product. The command that installs
`jig` is a person's own act. That `jig` fetches a plugin for its own use is new.
It touches the 2026-12-16 amendment's "On a missing or mismatched tool, refuse",
which now holds for work from a hub and for an operation that `jig` lacks. The
full design is [design/releases.md](../../design/releases.md).
