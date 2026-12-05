---
title: "ADR-0030: Delegate merges at the certified head"
type: adr
status: approved
description: "A narrow opt-in exception to the human-merge default: the dispatcher may merge an eligible certified head through a dedicated repository-scoped GitHub App"
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-05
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

**Status:** Approved · **Date:** 2026-12-05 · **Deciders:** Jig's maintainers

## Context

A person merging by default protects the code that ships to Jig's consumers.
For routine changes the review and the checks already establish the facts a
person would use to merge. Repositories need a way to delegate that narrow
decision while retaining separate approval for sensitive work and changes to
the policy itself. This is a narrow exception to
[ADR-0003](ADR-0003-a-person-merges.md), which remains the default for every
pull request outside the eligible class rather than being superseded in full.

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
The dispatcher rechecks the base, policy, tracker, review and hold facts
before sending the request. GitHub branch protection also applies at
merge time. The merge identity is a dedicated,
repository-scoped GitHub App with Contents and Pull requests write and
Checks read. It must have no ruleset bypass. Without an eligible configured
App, the dispatcher refuses to merge. Every merge remains subject to branch
protection. Only the dispatcher issues delegated merge requests.
The [pass trust boundary](../../design/plan.md#40-the-pass-trust-boundary-as-mechanisms)
covers enforcement against a pass using the host’s credentials directly.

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
  `plugin/shared/*config*.ts`, `plugin/shared/agent-harness/**`, and
  `tools/launcher/**` for merge authority, credentials and provider resolution
- `plugin/hub/**` for the hub trust boundary

A person merges this decision and any later pull request enabling or
widening delegated merge. A repository administrator provisions the App
and its credentials before enabling merging.

## Consequences

Eligible changes can land when their review and checks finish.
Administrators must provision and maintain a separate App. Person review
remains necessary when the policy refuses a pull request or when the
dispatcher cannot verify eligibility.

## Implementation

[Delegated merge configuration](../../plugin/CONFIGURATION.md#delegated-merge)
defines the selectors, exclusions and stops. A repository may stop an
individual pull request with a label. A host-local stop file takes effect
on the next tick. The dispatcher records the class, head and evidence for
a successful merge and uses ordinary post-merge follow-up.

## Extraction (decisions-become-checks)

Policy and dispatcher tests exercise the certified-head requirement, the
configuration and path protections, and the stops. The merge transport must
authenticate as the configured App and pin the head in its mutation.
Review verifies those properties when the merge transport changes.
