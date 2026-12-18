---
title: "ADR-0033: The hosted hub replaces code in place on a program branch"
type: adr
status: approved
description: "The hosted hub program lands on its own long-lived branch, hub-1.0, while main stays frozen and hosts keep running main's last release; each change there replaces the old code it supersedes and parity is measured against that captured release"
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-18
owner: maintainers
decision_date: 2026-12-18
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0002-the-plugin-is-its-directory.md
  - docs/adr/ADR-0004-change-notes-released-after-the-merge.md
  - docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md
  - docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md
  - docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md
tags: [adr, hub, branches, migration, parity, release, gates]
---

# ADR-0033: The hosted hub replaces code in place on a program branch

**Status:** Approved · **Date:** 2026-12-18 · **Deciders:** Jig's maintainers

## Context

The [hosted hub](../../design/hosted-hub.md) replaces most of what the
plugin runs today: the dispatcher's tick, the plugin's hub service, the
dashboard and the launchers. It is delivered as a program of several epics
in waves, and each wave changes many of the same files.

Until now the design planned to build the replacements beside the old code.
The released plugin would stay authoritative, the old runtime would change
only through a small adapter, both systems would run the same histories, and
one final change would delete the old implementations once parity was
proven. That plan assumed every change lands on `main`, the
[integration branch](../../GLOSSARY.md) that each merge releases from
([ADR-0002](ADR-0002-the-plugin-is-its-directory.md),
[ADR-0004](ADR-0004-change-notes-released-after-the-merge.md)).

The forces:

- **A merge to `main` reaches every installation.** A merge that changes
  the plugin is released, and hosts update to it on their own. Program changes
  merged bit by bit would release half-built behaviour, and the program's
  churn would disturb the hosts that do the work of building it.
- **`main` gains nothing until the program is done.** The new packages are
  useful only once they cover the workflows the plugin supports. Landing them
  piecemeal adds friction to every merge without giving any installation
  something it can use.
- **Two copies of the code cost more than they protect.** Keeping old and
  new code side by side doubles the tests, keeps fixes flowing into both
  copies and makes every wave conflict with the old code it is about to
  replace. It also defers all deletion to one large change at the end, the
  hardest change to review.
- **Parity does not need the old code in the tree.** The
  [parity cases](../../design/hub-parity/README.md) compare against a
  [release baseline](../../GLOSSARY.md#release-baseline): a release
  installed outside the checkout and observed there. The comparison accepts
  the identifier of a captured release, so deleting code from the tree does
  not by itself break it.
- **Some old code is what every change is built with.** The gates, the test
  runner, change-area resolution and the design and protocol checks import
  plugin modules. Removing those before their replacements exist would stop
  every pull request from being checked.
- **People still run the skills by hand.** A person can run the local
  harness (`do-item`, `drive-pr` and the other skills) on unmanaged work
  without a hub
  ([ADR-0016](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
  The program must keep that path working.
- **Strict gates slow a young codebase.** The rules tuned for `main` (a full
  test suite on every run, review that blocks, a hard per-file test time cap,
  long drives) cost most when the code is changing fastest.

## Decision

### The program has its own branch

**The hosted hub program lands on a [program branch](../../GLOSSARY.md),
`hub-1.0`, cut from `main`.**

- **`main` stays the default branch and is frozen.** Nothing else lands on
  it until the program ends, except the configuration that routes program
  work to `hub-1.0`.
- **Program work is routed by label.** Items labelled `program:hub-1.0` get
  pull requests based on `hub-1.0` through `pull_requests.base_rules` in
  `.config/jig.yaml` on `main`, since the dispatcher reads its configuration
  from the default branch. Open program pull requests are retargeted to
  `hub-1.0`.
- **Hosts keep running `main`'s last release.** Plugin releases and their
  tags come only from `main`, so a merge to `hub-1.0` publishes nothing. A
  fix to a tool that runs from the installed plugin does not reach drives
  and pickups during the program; a fix under `scripts/` or `tools/` applies
  to `hub-1.0` pull requests from the checkout.
- **`hub-1.0` starts with light rules.** Its required check is `gates`;
  sessions run the fast checks and the targeted tests, and the full suite
  runs in CI. AI review is advisory. The per-file test time cap warns instead
  of failing. A drive stops after 4 rounds and a person finishes the rest.
  Merges otherwise follow `main`'s rules: CI green on the exact head and every
  review thread resolved.
- **Rules tighten only by a ratchet.** Each rule added to `hub-1.0` later
  must show that it costs little, so the branch's strictness grows with the
  code's maturity.

### Replace in place

**On `hub-1.0`, each change [replaces in place](../../GLOSSARY.md): it moves
or rewrites the old code directly and deletes what it supersedes, with its
tests, in the same change.**

- **Parity is measured against the captured release.** The reference is
  `main`'s frozen release, installed outside the checkout as a release
  baseline, not old code kept in the tree. That release is the last full
  release: preserve it for the drained switch and for recovery.
- **No final deletion change.** Since each replacement already removed what
  it superseded, there is no single cutover change that deletes the old
  implementations, comparison adapter and duplicate tests together.
- **Coverage moves with the code.** A change that deletes old code carries
  its verified coverage and path protections into their new homes
  ([which tests can go](../../design/hub-verification.md#which-tests-can-go)).
- **Delivery tooling stays until its replacement lands.** Keep working every
  module that the tooling each `hub-1.0` pull request runs on imports: the
  gates and their dispatch check, the test runner and its resource lock and
  guarded Git spawn, the test preload, change-area resolution, the validation
  plan, the hub design verifiers and the protocol chapter generators. A change
  that removes one of them lands its replacement first, or in the same change.
- **The local harness stays.** Replacing the plugin's runtime keeps a person
  able to run the skills directly on unmanaged work (ADR-0016).
- **Production authority is unchanged.** `main`'s frozen release stays the
  only production writer until activation. Code on `hub-1.0` runs with no
  production credentials, writable production paths or delivery routes, and
  there must never be two live writers.

## Alternatives considered

- **Build beside the old code on `main`, delete at the cutover.** Rejected:
  every program merge would release, the old and new copies would both need
  fixes and tests, and the deletion would wait for one large change at the
  end.
- **A program gate profile on `main`.** Rules relaxed for program changes
  while they still land on `main`. Rejected: it keeps the per-merge releases
  and the hosts' updates tied to the program's churn, and `main` gains nothing
  from the partial work.
- **Replace in place, but on `main`.** Rejected: hosts would install each
  half-replaced runtime, so replacing in place is safe only on a branch no
  installation follows.
- **Let hosts follow `hub-1.0`.** Rejected for now: the branch is not useful
  to run until much more of the program has landed, and the hosts that build
  the program need a stable tool to build it with.
- **Start `hub-1.0` with `main`'s full rules.** Rejected: the full suite on
  every run, blocking review and long drives cost most while the code changes
  fastest. The rules tighten as they prove cheap.

## Consequences

### Benefits

- Each wave changes the code it replaces and leaves no second copy, so there
  is less code to test, fewer conflicts and no large deletion at the end.
- Installations see no half-built behaviour, and the hosts building the
  program keep a stable release.
- Parity has one reference, a release captured outside the checkout, that
  no change on the branch can alter.
- `hub-1.0` pull requests get faster checks while the code is young.

### Costs

- `hub-1.0` may break behaviour that `main`'s release still provides. Until
  activation the only working full system is `main`'s frozen release.
- Fixes to the frozen release's own tools, such as the drive and pickup
  scripts that run from the installed plugin, do not reach hosts during the
  program.
- Tooling that assumes `main` (the base a pickup branches from, the test
  selection's comparison base, the workflow triggers and the branch rules)
  has to learn about `hub-1.0`.
- The program has to settle how `hub-1.0` returns to `main` and how its
  first release is published, before activation.
- A program branch that lives long collects conflicts with anything that
  must still land on `main`; freezing `main` keeps that to the routing
  configuration.

## Extraction (decisions-become-checks)

Partly checkable. The routing rule is configuration
(`pull_requests.base_rules`), and the branch's required checks are its branch
rules. The parity check already fails when the inventory and a captured
release disagree. The delivery-tooling rule is enforced by the gates
themselves: a change that removes a module they import fails its own run.
That each change deletes what it supersedes is a review judgment, not a text
pattern, and the repository has no decision-rules catalog, so no rule checks
it.
