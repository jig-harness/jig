---
title: "ADR-0003: A person merges by default"
type: adr
status: amended
description: "Agents open, review and drive Jig's pull requests; a person merges unless ADR-0030's narrow delegated-merge policy admits the pull request"
lifecycle: permanent
version: "1.3"
last_updated: 2026-12-05
owner: maintainers
decision_date: 2026-10-11
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md
tags: [adr, pull-requests, hitl]
---

# ADR-0003: A person merges by default

**Status:** Approved · **Date:** 2026-10-11 · **Deciders:** Jig's maintainers

[ADR-0030](ADR-0030-delegate-merges-at-the-certified-head.md) adds a narrow
exception for the class of pull requests Jig may delegate. It does not replace
this record's default: a person merges every pull request outside that class.
The records use `related` links rather than supersession links because this
decision remains active.

## Context

Agents write most of Jig's changes, and `/jig:drive-pr` drives their review
until no thread is left open. Merging to `main` starts the publishing process.
A plugin change reaches a release channel only after its release commit passes
the gates, receives a tag and moves that channel. The merge therefore controls
what enters the publishing process, not what every machine installs
immediately.

## Decision

A person merges every pull request to Jig unless
[ADR-0030](ADR-0030-delegate-merges-at-the-certified-head.md)'s protected
policy admits its exact certified head for delegated merge. Agents may open a
pull request, review it, resolve its threads and drive it to convergence, but
may not merge it through their own credentials. Only the dispatcher may merge
an eligible pull request through the dedicated identity ADR-0030 defines.
Every merge outside that narrow class is a [HITL](../../GLOSSARY.md)
(human-in-the-loop) decision in the sense of [AGENTS.md](../../AGENTS.md).

## Alternatives considered

- **Merge automatically once the review converges, without a class policy**:
  rejected; a converged review shows that no reviewer has anything left, not
  that the change belongs to a class Jig has approved for delegation. ADR-0030
  permits only the narrower, policy-admitted path.
- **Merge through a queue bot after an approval**: rejected for now; the
  person who would approve is the person who merges, so a queue adds a step
  without adding a check.

## Consequences

### Benefits

- Every change enters the publishing process either through a person's judgment
  or through the separately approved delegated-merge policy and its evidence.

### Costs

- A converged pull request outside the delegated class waits for a person.

## Extraction (decisions-become-checks)

The human default is not enforced by a required approval: branch protection on
`main` requires the `gates` check and every review thread resolved, and forbids
force-pushes and deleting the branch, but requires no approving review. A
person supplies the merge judgment on the manual path. The delegated path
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
