---
title: "ADR-0034: Roll out tested package combinations after Hub activation"
type: adr
status: draft
description: "For a change that ADR-0040's 8-week promise cannot cover, permit only signed, tested transitions between release sets, or a coordinated pause."
lifecycle: permanent
version: "1.1"
last_updated: 2027-01-02
owner: maintainers
decision_date: 2026-12-20
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0004-change-notes-released-after-the-merge.md
  - docs/adr/ADR-0040-a-hub-works-with-older-machines.md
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

## Amendments

### 2027-01-02 · Only for what the 8-week promise cannot cover (v1.1)

Touches the Decision's "allow a time-limited rolling update only when the
release authority signs the exact intermediate combinations and order that
passed together".

[ADR-0040](ADR-0040-a-hub-works-with-older-machines.md) lets a hub
work with machines up to 8 weeks older. Once that is built, an upgrade inside
that time needs no signed transition: the protocol stays compatible, CI runs
older releases against the new hub, and the hub accepts a released build by its
signature.

What remains of this record is the case the promise cannot cover: a change that
breaks releases still inside the 8 weeks. Such a change goes out with a
coordinated pause, or with a signed transition where an installation cannot
afford the pause. One hub still writes at a time, and every return to earlier
code is still checked as a step of its own. The code for signed transitions
stays off unless an operator configures it, and nothing more is built for it
until a change needs it.

This record stays a draft.
