---
title: "ADR-0034: Roll out tested package combinations after Hub activation"
type: adr
status: draft
description: "After Hub 1.0, permit only signed, tested transitions between release sets. Pause incompatible changes."
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-20
owner: maintainers
decision_date: 2026-12-20
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0004-change-notes-released-after-the-merge.md
tags: [adr, release, hub]
---

# ADR-0034: Roll out tested package combinations after Hub activation

**Status:** Draft · **Date:** 2026-12-20 · **Deciders:** Jig's maintainers

## Context

A host can finish a long job while another installs a new dispatcher.
A browser can outlive a Hub restart. Testing only the two complete
releases leaves the exchanges in between unproven.

## Decision

Keep [ADR-0004](ADR-0004-change-notes-released-after-the-merge.md) for
publication, version lines, enrollment and first activation, and
[ADR-0016](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
with the [hosted hub cutover](../../design/hosted-hub.md#changing-mode-and-recovering-authority)
for fresh registration, authority transfer and installing one tested
set. Each release still names one tested set, and an installation
activates it only after its local launcher verifies the selected harness
and plugin. After Hub 1.0, allow a time-limited rolling update only when
the release authority signs the exact intermediate combinations and order
that passed together, and the installation authorizes their use. Retain one
Hub writer. Treat every return to earlier code as another verified transition.

Coordinate a pause for incompatible changes. If compatibility is unknown,
hold the update until a rolling or drained path passes. Neither path can
bypass enrollment, revocation or proof of exclusive authority.

## Alternatives considered

- Draining every host for each change interrupts unrelated jobs.
- Trusting adjacent version numbers misses changes to stored work,
  permissions and retry behavior.

## Consequences

Operators can update selected hosts while others serve work. Release
owners must retain artifacts, exercise recovery and limit how long old
clients may participate. Some changes still need an outage.

## Implementation

Follow the [rolling upgrade design](../../design/hub-rolling-upgrades.md).
Enable this only after both ends can enforce the transition.

## Extraction

Compatibility and safe handover are not mechanically checkable from
source patterns. Require signed test evidence and live admission checks.
