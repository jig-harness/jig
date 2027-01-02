---
title: "ADR-0033: The hosted hub replaces code in place on a program branch"
type: adr
status: amended
description: "The hosted hub program lands on its own long-lived branch, hub-1.0, while main stays frozen and hosts keep running main's last release; code with no place in the target architecture is deleted there first, replacements are built reading main, parity is measured against the captured release, and local work keeps a thin local scheduler"
lifecycle: permanent
version: "1.2"
last_updated: 2027-01-02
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

**Status:** Amended · **Date:** 2026-12-18 · **Deciders:** Jig's maintainers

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

- **A merge to `main` is released.** A merge that changes the plugin
  becomes a gated release, which installations that follow `latest` take on
  their own, installations on `stable` take after promotion and pinned
  installations never take unasked
  ([ADR-0002](ADR-0002-the-plugin-is-its-directory.md)). Program changes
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
- **Most old code has no consumer on the branch.** Nothing runs `hub-1.0`
  but its gates, tests and CI. The dispatcher, hub service, send, ask, worker
  and runtime code and the dashboard account for about 46% of CI test minutes
  (one full run, 2026-12-18), and `main` keeps them for reference.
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
  work to `hub-1.0` and the branch-aware follow-up release (see the
  prerequisites below).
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
  review thread resolved. A person merges program pull requests: the
  dispatcher's delegated merge
  ([ADR-0030](ADR-0030-delegate-merges-at-the-certified-head.md)) applies
  only to the forge's default branch and requires green AI review, and
  widening it to `hub-1.0` needs a separately approved policy and branch
  protection.
- **The light rules are prerequisites, not declarations.** Each needs its
  own change before it holds, and the first program pull request waits for
  them:
  - *Routing.* The branch exists on the remote and `main`'s
    `.config/jig.yaml` carries the `base_rules` entry before `AGENTS.md`,
    `CONTRIBUTING.md` and the plan send anyone to `hub-1.0`, so automated
    pickups do not target `main` while maintainers target the branch.
  - *Retargeting.* A retargeted pull request needs a fresh real `gates` run
    whose comparison base is `hub-1.0`. The gates workflow does not start on
    an edited base, and its label mirror reuses a run by pull request number
    and head commit, so an unchanged head would keep a green result computed
    against `main`.
  - *Full suite in CI.* The branch's gates workflow runs the whole test
    suite for every program pull request, not the selection resolved against
    the previous commit.
  - *Test time cap.* The warning-only mode is a change to the test runner
    for this branch, because an unbaselined slow file otherwise still fails
    the required check.
  - *Advisory review.* Program drives arm with the reviewer no longer
    required: the branch's configuration drops the review evidence the drive
    and the pre-merge procedure wait for, so a drive does not wait on a
    reviewer the branch does not require.
  - *Follow-up.* The follow-up skill plans the release arm whenever a
    changelog is configured, and Jig's website arm has no branch condition, so
    both would be filed against `main` for a program merge, and a record of
    owed arms does not stop the follow-up from running once the branch's
    `base_rules` entry lets it accept the base. The follow-up runs from the
    installed plugin, so a fix merged only on `hub-1.0` never reaches it.
    The fix therefore lands on `main` as a plugin release, the named
    exception to the freeze, and the
    prerequisite holds only when each host that runs follow-ups reports
    that release or a later one installed. Until then no program pull
    request merges, because the installed follow-up would plan the release
    arm and file the website arm against `main`.
  - *Round budget.* Program drives are armed with the per-invocation
    round override (`--max-rounds 4`) or the branch's configuration, since
    the existing drive-wide setting is longer.
- **Rules tighten only by a ratchet.** Each rule added to `hub-1.0` later
  must show that it costs little, so the branch's strictness grows with the
  code's maturity.

### Delete first, replace in place

**On `hub-1.0`, code with no place in the target architecture is deleted as
soon as kept code no longer imports it, without waiting for its replacement.
Code that has a replacement is [replaced in place](../../GLOSSARY.md): the
change moves or rewrites it and deletes what it supersedes, with its tests.**

- **Untangle first.** Where kept code still imports a module slated for
  deletion, a separate untangling pull request comes first. It moves the
  shared modules into kept code or an internal package, cuts the gates'
  and tests' imports of telemetry and workflow-contract code, re-points the
  skills, tools, garbage collection and budget code, and points the parity
  inventory at the captured release.
- **Then one deletion pull request per area.** The areas are dispatch, the
  hub service, the send, ask, worker and runtime code, and the dashboard
  (after the pull request that moves its browser tests merges). Each
  deletion carries its tests and verified coverage
  ([which tests can go](../../design/hub-verification.md#which-tests-can-go)).
  These areas account for a substantial share of CI test minutes, and nothing runs `hub-1.0`
  but its own gates, tests and CI, so they cost time and protect nothing.
- **Replacements read `main` for reference.** A wave that rebuilds a
  deleted part builds it against the protocols and reads `main`, which keeps
  the old code, for how it behaved. It does not restore the old code.
- **Parity is measured against the captured release.** The reference is
  `main`'s frozen release, installed outside the checkout as a release
  baseline, not old code kept in the tree. That release is the last full
  release: preserve it for the drained switch and for recovery. Two
  prerequisites come before the checkout's own verification of the old
  behaviour is dropped or parity is claimed: an inventory read from the
  captured release (its entry points, help, parser refusals and
  registrations) instead of from the checkout, and a behavioural replay
  adapter that runs the scenarios against the pinned installed release
  instead of hand-written outcomes. Capture the final full release before the
  branch is cut, or generate its record from a separate checkout holding the
  final tag and bring the record onto `hub-1.0`, because the capture accepts
  only release tags merged into the checkout it runs from.
- **No final deletion change.** Deletion happens area by area as the
  branch goes, so there is no single cutover change that removes the old
  implementations, comparison adapter and duplicate tests together.
- **Coverage moves with the code.** A change that deletes old code carries
  the coverage and path protections it verified into their new homes.
- **Delivery tooling works at every step.** Keep working every module that
  the tooling each `hub-1.0` pull request runs on imports: the gates and
  their dispatch check, the test runner and its resource lock and guarded
  Git spawn, the test preload, change-area resolution, the validation plan,
  the hub design verifiers and the protocol chapter generators. A change that
  removes one of them lands its replacement first, or in the same change.
- **Local mode keeps what it needs.** A person can still run the skills
  (`do-item`, `drive-pr` and the others) on unmanaged work without a hub
  ([ADR-0016](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
  A deletion keeps the modules that path imports, or moves them first.
- **Production authority is unchanged.** `main`'s frozen release stays the
  only production writer until activation. Code on `hub-1.0` runs with no
  production credentials, writable production paths or delivery routes, and
  there must never be two live writers.

### Local work keeps a thin local scheduler

**Work with no dispatcher and no hub stays supported, as a small local loop
that runs the same round tasks the hub would dispatch: review comments, CI
repair and conflict repair.** The three ways to run work are the local loop
(no dispatcher, no hub, the local harness of ADR-0016), the dispatcher with a
private hub, and the hosted hub.

- **Local records stay.** The local loop keeps its mailbox, ledger and
  lease.
- **No dependency on the dispatch library.** The loop is rebuilt so that
  deleting the dispatcher does not break it.
- **One round implementation serves all three.** Only the scheduler that
  starts a round differs.

## Alternatives considered

- **Build beside the old code on `main`, delete at the cutover.** Rejected:
  every program merge would release, the old and new copies would both need
  fixes and tests, and the deletion would wait for one large change at the
  end.
- **A program gate profile on `main`.** Rules relaxed for program changes
  while they still land on `main`. Rejected: it keeps the per-merge releases
  and the hosts' updates tied to the program's churn, and `main` gains nothing
  from the partial work.
- **Replace each part only when its replacement lands.** Rejected: old code
  that nothing on the branch runs would keep costing CI minutes and
  conflicts until then, and `main` already keeps it for reference.
- **Drop the local loop with the dispatcher.** Rejected: a person must still
  run work by hand without a hub (ADR-0016), and one round implementation
  under three schedulers costs less than two.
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

- Dead areas leave the branch early, so CI runs less, waves conflict with
  less old code and there is no large deletion at the end.
- Installations see no half-built behaviour, and the hosts building the
  program keep a stable release.
- Parity has one reference, a release captured outside the checkout, that
  no change on the branch can alter.
- `hub-1.0` pull requests get faster checks while the code is young.

### Costs

- Untangling pull requests come before the deletions and touch many files
  that kept code imports.
- A rebuilt part is written from the protocols and `main`'s code, not
  edited from code still on the branch.
- `hub-1.0` may break behaviour that `main`'s release still provides. Until
  activation the only working full system is `main`'s frozen release.
- Fixes to the frozen release's own tools, such as the drive and pickup
  scripts that run from the installed plugin, do not reach hosts during the
  program. The branch-aware follow-up is the one such fix the program needs
  before its first merge, and it ships from `main`.
- Tooling that assumes `main` (the base a pickup branches from, the test
  selection's comparison base, the workflow triggers and the branch rules)
  has to learn about `hub-1.0`.
- The program has to settle how `hub-1.0` returns to `main` and how its
  first release is published. The plan is approved before the integration
  merge, not only before activation, because a push to `main` starts the
  release workflow: with version-requesting change notes queued on the
  branch, the merge itself could publish from the old installation's path.
  The plan drains the old installation and fences its credentials first
  ([ADR-0004](ADR-0004-change-notes-released-after-the-merge.md)).
- A program branch that lives long collects conflicts with anything that
  must still land on `main`; freezing `main` keeps that to the routing
  configuration.

## Extraction (decisions-become-checks)

Partly checkable. The routing rule is configuration
(`pull_requests.base_rules`), and the branch's required checks are its branch
rules. The parity check already fails when the inventory and a captured
release disagree. The delivery-tooling rule is enforced by the gates
themselves: a change that removes a module they import fails its own run.
That each change deletes code once kept code no longer imports it is a review judgment, not a text
pattern, and the repository has no decision-rules catalog, so no rule checks
it.

## Amendments

### 2027-01-02 · A merge to main is no longer a release (v1.2)

Touches the Context's "A merge to `main` is released" and the decision built on
it, that the program lands on a branch of its own while `main` is frozen. That
described `main` when the program began. `hub-1.0` was merged into `main` on
2026-12-22, and the hub's work lands on `main` since. Releases were paused the
day before. When they resume, a release is made once a day and not by each merge
([ADR-0004 § v1.8](ADR-0004-change-notes-released-after-the-merge.md#2027-01-02--one-early-release-a-day-in-three-lines-from-the-channels-v18)).
The rest of this record is the account of the program and stays as it was.

### 2026-12-22 · Two steps instead of three ways to run work (v1.1)

Touches [Local work keeps a thin local scheduler](#local-work-keeps-a-thin-local-scheduler),
which said: _"The three ways to run work are the local loop (no dispatcher, no
hub, the local harness of ADR-0016), the dispatcher with a private hub, and
the hosted hub."_ Jig comes in two steps instead
([ADR-0016 § v1.17](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-22--two-steps-in-your-session-and-with-a-hub-v117)):
the local loop, in a person's session without a hub for work outside managed
scope, and the dispatcher with a hub. Whether that hub is private or hosted
is a setting of the second step, as is whether each source reports changes
through webhooks or on a schedule. One round implementation serves both
steps, and only the scheduler that starts a round differs.
