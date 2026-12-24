---
title: "ADR-0003: Agents merge routine changes, the maintainer approves the rest"
type: adr
status: amended
description: "An agent merges a routine pull request to Jig after an independent check, under the maintainer's grant; security, sign-in, releases, workflows, licence, governance and the merge rules need the maintainer's own approval"
lifecycle: permanent
version: "1.5"
last_updated: 2026-12-24
owner: maintainers
decision_date: 2026-10-11
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md
tags: [adr, pull-requests, hitl]
---

# ADR-0003: Agents merge routine changes, the maintainer approves the rest

**Status:** Amended · **Date:** 2026-10-11 · **Deciders:** Jig's maintainers

This record says who merges pull requests to Jig's own repository. In a
repository that uses Jig a person merges by default, and nothing here changes
that. [ADR-0030](ADR-0030-delegate-merges-at-the-certified-head.md) describes
a separate path, the dispatcher's delegated merge, and keeps its own limits.
The records use `related` links rather than supersession links because both
decisions remain active.

## Context

Agents write most of Jig's changes, and `/jig:drive-pr` drives their review
until no thread is left open. Merging to `main` starts the publishing process.
A plugin change reaches a release channel only after its release commit passes
the gates, receives a tag and moves that channel. The merge therefore controls
what enters the publishing process, not what every machine installs
immediately.

## Decision

Agents open pull requests to Jig, review them, resolve their threads and
drive them to convergence. Who merges depends on what the change touches.

- **Routine changes: an agent, after an independent check.** The agent that
  merges works under the maintainer's grant. The check is made by a session
  that did not write the change. The session that wrote a change never merges
  it. The maintainer can withdraw the grant at any time.
- **Changes to security, sign-in or authorization, releases, workflows
  (`.github/`), the licence, governance or the merge rules themselves: only
  after the maintainer's own approval** of that pull request. What makes a
  pull request ready to merge is part of the merge rules. An agent checks such
  a change, says what it found and leaves the pull request open. Neither its
  verdict nor green checks stand in for the approval, which is a
  [HITL](../../GLOSSARY.md) (human-in-the-loop) decision in the sense of
  [AGENTS.md](../../AGENTS.md).

A change that may belong to the second group is treated as if it does.

The grant is for a session the maintainer has set to check and merge. It does
not reach `/jig:drive-pr`, a pickup or any other pass Jig starts: those never
merge. The dispatcher merges only what
[ADR-0030](ADR-0030-delegate-merges-at-the-certified-head.md)'s protected
policy admits, through the identity defined there.

A person may merge any pull request at the forge, with their own account, or
in the hosted Hub's dashboard, where a trusted host carries the decision out
([v1.4](#2026-12-20--a-person-may-decide-the-merge-in-the-dashboard-v14)).
For the second group the maintainer's approval comes first there too.

## Alternatives considered

- **Merge automatically once the review converges, without a class policy**:
  rejected; a converged review shows that no reviewer has anything left, not
  that the change belongs to a class Jig has approved for delegation. ADR-0030
  permits only the narrower, policy-admitted path, and an agent's merge needs
  a check by a session that did not write the change.
- **A person merges every pull request**: Jig's rule until v1.5. The person
  then repeats, for each routine change, a check that was already made, while
  the changes that need their judgment wait in the same queue.
- **Merge through a queue bot after an approval**: rejected for now; a
  queue adds a step without adding a check.

## Consequences

### Benefits

- Every change enters the publishing process through a check its author did
  not make, through the separately approved delegated-merge policy and its
  evidence, or through a person's own merge.
- The maintainer's attention goes to the changes that can weaken Jig's
  protections.

### Costs

- A converged pull request in one of the named groups waits for the
  maintainer.
- A routine change can reach consumers without a person having read it. The
  independent check, the required checks and the release channels are what
  stands before it.

## Extraction (decisions-become-checks)

GitHub does not enforce who merges: branch protection on `main` requires the
`gates` check and every review thread resolved, and forbids force-pushes and
deleting the branch, but requires no approving review. So the independent
check and the maintainer's approval rest on the instructions agents follow,
not on a rule GitHub applies. The delegated path
instead requires the policy, dedicated identity and exact-head evidence
ADR-0030 defines. `scripts/check-branch-protection.ts` checks the branch policy
by hand (reading the setting needs an administrator's login, which CI lacks).

## Amendments

### 2026-10-15 — main's rules live in a ruleset, with the release App beside administrators (v1.1)

Touches the Extraction section. The policy it describes is unchanged, but it
now lives in a repository ruleset on `main` instead of branch protection,
and the ruleset lets one more actor past it: the `jig-release` GitHub App,
which pushes the commit that writes a merge's change notes and moves the
version ([ADR-0004](ADR-0004-change-notes-released-after-the-merge.md)).
That commit is not a merge: it writes what a person's merge already
implies, so a person still merges every pull request.
`scripts/check-branch-protection.ts` reads the ruleset.

### 2026-10-18 — the rule is also the supply-chain control of a public repository (v1.2)

Touches the Context and Consequences sections. The repository is public and
both agent tools install the plugin from `main`, so a merge reaches every
machine on its next update, including machines outside the maintainers'
organization. A person merging is therefore the control that keeps a
change nobody vetted out of every consumer's shell, not only the quality
check it was while the repository was private; [SECURITY.md](../../SECURITY.md)
states it to consumers. The decision and its extraction are unchanged.

### 2026-12-05 — a narrow delegated exception, with releases through channels (v1.3)

Touches the title, description, Context, Decision, Alternatives, Consequences,
Extraction and relationship metadata. [ADR-0030](ADR-0030-delegate-merges-at-the-certified-head.md)
creates a narrow exception for a policy-admitted certified head. The records
link as related decisions rather than superseding one another because the human
default remains active for every other pull request. The Context and
Consequences also follow [ADR-0002](ADR-0002-the-plugin-is-its-directory.md) and
[ADR-0004](ADR-0004-change-notes-released-after-the-merge.md): a merge starts
the publishing process, while a release commit's gates, its tag and the release
channels determine when machines receive a version.

### 2026-12-20 — a person may decide the merge in the dashboard (v1.4)

Touches the description and the Decision section. Beside a person merging at
the forge and the dispatcher merging a delegated class there is a third way: a
person asks for the merge in the hosted Hub's dashboard
([design](../../design/merge-from-dashboard.md)).

- **Who decides:** the person, for one named pull request, from their own
  dashboard session and with a capability granted for merging. Never an agent,
  a service token or a command-line token. A wish to merge once the pull
  request is ready survives only Jig's own pushes; anyone else's push, a
  person's change request, a hold or a protected path ends it. An agent may
  check the commit first. Its verdict can prevent the merge, never order it.
- **Which identity carries it out:** the dedicated merge App of
  [ADR-0030](ADR-0030-delegate-merges-at-the-certified-head.md), with its
  pinned head, fresh evidence, single send and absence of any bypass. An
  installation with one host and one owner may choose its publisher's existing
  GitHub identity instead. That gives up a separate log and a separate off
  switch, and, where its account may bypass the branch rules, GitHub as a second
  guard. A second host, a second owner or a second person who may merge needs
  the dedicated App, with one installation and one token for each owner.
  The browser never holds or sends a credential for this.
- **What is recorded:** who asked, when, the commit they saw, the identity that
  merged and the result. The merge commit names the person's forge login and
  the request.

ADR-0030's classes and its exclusions from delegated merging are unchanged. A
pull request that touches an excluded path can be merged this way only by a
single press after the person has been shown those paths.
[ADR-0023](ADR-0023-browser-actions-use-a-local-unlock.md) is amended for the
write route this needs and for asking from a phone.

### 2026-12-24 — agents merge routine changes, the maintainer approves the rest (v1.5)

Touches the title, description, introduction, Decision, Alternatives,
Consequences and Extraction. A person no longer merges every pull request to
Jig. An agent merges a routine one after an independent check, under the
maintainer's grant. Changes to security, sign-in or authorization, releases,
workflows, the licence, governance and the merge rules themselves merge only
after the maintainer's own approval.

- **The supply-chain control of v1.2 changes with it.** For a routine change
  the control is the independent check. For the named groups it is the
  maintainer's approval. [SECURITY.md](../../SECURITY.md) tells consumers so.
- **What v1.1 and v1.4 say about a person merging every pull request** was the
  rule when they were written. What they decide still holds: the release
  commit is not a merge, and a person may decide a merge in the dashboard.
- **ADR-0030 is unchanged**: its classes, its exclusions, its dedicated
  identity and its rule that a person merges any change that enables or widens
  delegated merge.
- **A repository that uses Jig is unaffected.** A person merges there by
  default, and Jig's drives never merge.
