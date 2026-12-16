---
title: "ADR-0032: The host controls what a procedure can read, send and spend"
type: adr
status: draft
description: "Local and pinned procedures use the same isolated inputs. Only the host can approve new connectors or destinations."
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-16
owner: maintainers
decision_date: 2026-12-16
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0021-outbound-calls-are-governed.md
  - docs/adr/ADR-0026-the-agent-harness-is-an-interface.md
tags: [adr, procedures, isolation]
---

# ADR-0032: The host controls what a procedure can read, send and spend

**Status:** Draft · **Date:** 2026-12-16 · **Deciders:** Jig's maintainers through pull-request review

## Context

A team needs to change its maintenance checks and prompts without waiting
for a Jig release. A [procedure](../../GLOSSARY.md#jig-procedure) can come
from the team or a shared catalog. Either can contain executable code.
Even a carefully reviewed check can read instructions planted in the
historical change it examines.

## Decision

Let repositories supply checks and prompts over isolated evidence through
the same versioned interface for both sources. Decide the following independently.

1. **Which bytes to use.** Read an explicitly trusted study independent
   of the history under test. Resolve a shared name only against the
   approved repository and full immutable commit. Verify the tree and
   tracked files, confine paths to the package and refuse missing pins,
   links, escapes and nested sources. Record the definition and every
   consumed asset by digest, including inline programs and prompts.
   Execute and prompt only from the exact recorded bytes: verify each
   asset against its digest where it is used.
   Accept only declared typed parameters as data and declared leaf
   overrides. Revalidate the result. Neither mechanism may replace code,
   identity, pin or grants, or relax host limits.
2. **What may run.** The publisher grants no access. Intersect the request
   with repository policy, current host grants and demonstrated runner
   capabilities. Each new connector and each new destination needs
   explicit host approval. Check again at launch and before every send,
   even for cached inputs. Block on a revoked or missing required grant.
   [Exchange](../../design/exchange.md) preview only reads verified local
   data. Check current authorization before reading or showing a package,
   including a cached one. Descriptive text has no role in execution or permission checks.
3. **What may leave.** Give the check a disposable environment with
   read-only case inputs, fixed dependencies and bounded private scratch.
   Deny network, host files, history, credentials, sockets and surviving
   processes. Refuse execution if confinement cannot be verified. Treat
   evidence and responses as untrusted data. The judge runs in a fresh
   session without inherited credentials, hooks, live connectors, shell
   access or tools that reach outside the case. Only the host may send
   sanitized case material to the approved judge through the
   [governed transport](ADR-0021-outbound-calls-are-governed.md).
   Refuse before sending if the worst possible charge cannot be bounded
   and reserved. Keep reports private and outside checkouts.

Missing required evidence makes a comparison incomplete. No fallback to a
live lookup, broader profile or weaker isolation is allowed. A finding
authorizes no action.

## Alternatives considered

- Shipping each check with Jig would couple repository experiments to releases.
- Trusting a pinned publisher with the caller's account would let a
  reproducible check reach unrelated data or spend outside the study.

## Consequences

Teams can share a check while keeping their own access decisions. Hosts
must supply isolation, resource accounting and evidence readers. A host
without those capabilities can still preview a local package.

## Implementation

Use the [frozen pilot protocol](../procedure-pilot.md) for the manual
comparison. Its examples define the boundary for the resolver, runner and
local reports. This decision grants no permission to operate a directory
or schedule runs.

## Extraction (decisions-become-checks)

Effective access is not mechanically checkable by text search. Test the
real runner against a later revision, an outside marker and a synthetic
credential. Verify zero execution during preview and zero sends after
revocation or failed budget admission.
