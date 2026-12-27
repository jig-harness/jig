---
title: "ADR-0030: Delegate merges at the certified head"
type: adr
status: amended
description: "A narrow opt-in exception to the human-merge default: the dispatcher may merge an eligible certified head through a dedicated repository-scoped GitHub App"
lifecycle: permanent
version: "1.2"
last_updated: 2026-12-24
owner: maintainers
decision_date: 2026-12-05
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0003-a-person-merges.md
  - docs/adr/ADR-0021-outbound-calls-are-governed.md
  - docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md
tags: [adr, dispatcher, merge, security]
---

# ADR-0030: Delegate merges at the certified head

**Status:** Amended · **Date:** 2026-12-05 · **Deciders:** Jig's maintainers

## Context

A person merging by default protects the code that ships to Jig's consumers.
For routine changes the review and the checks already establish the facts a
person would use to merge. Repositories need a way to delegate that narrow
decision while retaining separate approval for sensitive work and changes to
the policy itself. This is a narrow exception to the default that a person
merges. In Jig's own repository
[ADR-0003](ADR-0003-a-person-merges.md#decision) governs an agent carrying
out a merge, including after approval of a reserved change at the checked
head. This authority does not admit a head for delegated merge.

## Decision

A person merges by default. A repository may delegate a class of pull
requests to its dispatcher. A person approves the policy on the default
branch. The dispatcher reads it fresh and admits a pull request only
when every required check and the reviewer have passed on the drive's
certified head and all review threads are resolved. It checks the class's
size, label and path exclusions, including labels on the linked tracker
item. Missing evidence leaves the pull request for a person.

The dispatcher merges with the certified commit as the expected head in
the forge's merge request. GitHub enforces that head atomically.
The dispatcher uses a pinned head, a 60-second race boundary, and a
post-merge re-read. At send time every other admission fact, including
the destination and base tip, pull request labels, linked tracker labels
and workflow state, review and hold facts, and the merge policy, must
come from a read started within the preceding 60 seconds. If the
evidence expires, the dispatcher reads it again and repeats admission.
Changed facts refuse the attempt. The destination and the other facts
can still change between their reads and GitHub applying the merge. GitHub branch protection also applies at
merge time. The merge identity is a dedicated,
repository-scoped GitHub App with Contents and Pull requests write and
Checks read. It must have no ruleset bypass. Each owner of repositories has
its own installation of the App and its own token, which reaches only that
owner's repositories. Without an eligible configured
App, the dispatcher refuses to merge. Every merge remains subject to branch
protection. Only the dispatcher issues delegated merge requests.
The [pass trust boundary](../../GLOSSARY.md#pass-trust-boundary)
([MECHANISMS.md](../../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions))
enforces direct push and merge refusal through the pre-tool hook and POSIX
[pass-guard shim directories](../../GLOSSARY.md#pass-guard-shim-directory),
recording same-user, shared-credential and native-Windows escapes as
accepted risks.

Jig may delegate converged fixes with green `gates` and `AI review (majordomo)`
checks and every review thread resolved. Security-labelled work stays with a
person. Exclude these paths when enabling delegation for Jig.

- `.github/**` for workflows, release definitions and other repository controls
- `plugin/hooks/**`, `hooks/**`, `plugin/shared/orca-workspace/hooks.ts`, and
  `tools/orca/hooks.ts` for agent and repository hooks
- `plugin/dispatch/**/*credential*.ts`, `plugin/dispatch/**/*provider*.ts`,
  `plugin/dispatch/**/*account*.ts`, `plugin/dispatch/lib/machine-local.ts`,
  `plugin/dispatch/**/merge-*.ts`, `plugin/dispatch/lib/tick-merge.ts`,
  `plugin/shared/**/*credential*.ts`, `plugin/shared/outbound/github-app-jwt.ts`,
  `plugin/shared/*config*.ts`, and `plugin/shared/agent-harness/**`
  for merge authority, credentials and provider resolution
- `plugin/hub/**` for the hub trust boundary

A person merges this decision and any later pull request enabling or
widening delegated merge. A repository administrator provisions the App
and its credentials before enabling merging.

People with permission to change labels, including those with triage
permission, and people with permission to change tracker state are trusted.
The merge does not fence their authority or compare their changes after
the merge.

## Alternatives considered

- **Native auto-merge with admission as a required check** and **a merge
  queue** add cost and still leave the label and tracker races open.
- **A ruleset bypass or restricted updates for the App** conflict with
  the decision that the merge App has no protection bypass.

With strict required status checks off, the usual person-merge path also
allows the base branch to advance between the final check and the merge.
The pinned head and bounded reads preserve that race boundary for delegated
merges and add verification after the merge.

## Consequences

Eligible changes can land when their review and checks finish.
Administrators must provision and maintain a separate App. Person review
remains necessary when the policy refuses a pull request or when the
dispatcher cannot verify eligibility. A mismatched merge may already
have been released by the time the dispatcher detects it. A person decides
whether to revert it.

## Implementation

[Delegated merge configuration](../../plugin/CONFIGURATION.md#delegated-merge)
defines the selectors, exclusions and stops. A repository may stop an
individual pull request with a label. A host-local stop file takes effect
on the next tick. The dispatcher records the class, head and evidence for
a successful merge and uses ordinary post-merge follow-up.

The dispatcher verifies that the mutation reports the admitted destination
and a merge commit. It then reads the pull request once to verify that it
merged into that destination at the pinned head. A mismatch or missing
answer writes `$JIG_HOME/merge.pause` and raises a need for a person with
the admitted and observed facts. The merge record and outcome log carry
the mismatch. The dispatcher records the unfinished write before sending.
A restart that cannot recover verified answers applies the same stop. If
the host cannot write the stop file, the unfinished record blocks further
delegated merges until the file can be written. Jig performs no automatic revert. The re-read uses the governed
forge transport under [ADR-0021](ADR-0021-outbound-calls-are-governed.md).

A policy in shadow mode (`pull_requests.merge.mode: shadow`) runs the same
admission against live pull requests and stops where the merge would be
sent, so it skips what the merge transport checks before its write (the
request, the limit on check contexts, the re-read of tracker facts, the convergence certificate, the review summary
and Ready timeline, the final pull request read, and the host stop check
before the attempt is recorded). It records each candidate's refusal, or
the merge it would send, as a shadow's record, and a failed read as a
failed read, exactly as the merging stage does; the dispatch dashboard and
`jig ask` show them as a shadow's. It needs no App; with one configured, it
checks the App's installation and the protection against it, recording a
refusal as a refusal and a check that did not read as a failed read. It
itself sends no merge, writes no merge journal entry, label or stop file,
and raises no need, so an eligible pull request stays a candidate on later
ticks, under the stage's usual rotation. Recovery and audits owed by earlier
real merges still run, and write, in either mode. Switching it to `merge` is a policy change a person merges on
the default branch.

## Extraction (decisions-become-checks)

Policy and dispatcher tests exercise the certified-head requirement, the
configuration and path protections, and the stops. The merge transport must
authenticate as the configured App and pin the head in its mutation.
Review verifies those properties when the merge transport changes.

## Amendments

**2026-12-05** — Adopted the pinned-head transport with a 60-second admission
window and a post-merge verification stop.

**2026-12-24** — Touches the Context section only.
[ADR-0003 v1.5](ADR-0003-a-person-merges.md#decision) governs when an
agent may merge a pull request to Jig, including an approved reserved
change. Delegated merge, its admission and its exclusions are unchanged.
