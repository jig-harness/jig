---
title: "ADR-0040: A hub works with machines up to 8 weeks older"
type: adr
status: approved
description: "The plugin, jig and the dispatcher on one machine match a signed release exactly; between machines the protocol decides: a hub works with every machine whose release is at most 8 weeks older, upgrades first, accepts released builds by their signature, and is published only after CI has proven this with a real older release"
lifecycle: permanent
version: "1.0"
last_updated: 2027-01-02
owner: maintainers
decision_date: 2027-01-02
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0002-the-plugin-is-its-directory.md
  - docs/adr/ADR-0004-change-notes-released-after-the-merge.md
  - docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md
  - docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md
  - docs/adr/ADR-0034-rolling-upgrades-after-hub-activation.md
tags: [adr, hub, protocol, release, compatibility, upgrade]
---

# ADR-0040: A hub works with machines up to 8 weeks older

**Status:** Approved · **Date:** 2027-01-02 · **Deciders:** Jig's owner

## Context

A [hub](../../GLOSSARY.md#hub) gives work to a
[dispatcher](../../GLOSSARY.md) on each of a team's machines. The two talk over
the network through a [versioned protocol](../../design/hub-protocol/README.md).
On each machine the dispatcher starts the `jig` program (the
[standalone harness](../../GLOSSARY.md#standalone-harness)), and the plugin in
Claude Code or Codex uses that program too.

[ADR-0016](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-16--hosted-application-and-managed-mode-v111)
supports one tested set of packages across the whole installation and says that
supporting mixed releases would require a separate decision. This is that
decision.

- **The parts of one installation cannot change at one moment.** Laptops
  sleep, a long job should not be cut off, and the hub and the machines may
  have different owners. Between the first and the last machine every team runs
  mixed releases. One exact set makes each upgrade an outage of all machines
  that have not followed.
- **The hub compares builds, and a person keeps the list.** A dispatcher whose
  build the hub's configuration does not name is refused at its next sign-in.
  With a release every day that list is out of date every day.
- **The protocol was made to be versioned,** and ADR-0016 already counts a
  protocol that stays compatible across versions among its costs, with a hub
  that upgrades before its hosts. What is missing is a stated time and a proof.
- **On one machine the reasons are others.** The harness checks the plugin and
  starts agents with a person's credentials. An exact match there is part of
  what protects them, and one installer can keep it.

## Decision

**On one machine, the plugin, `jig` and the dispatcher match one signed release
exactly.** They are installed, checked and switched together. A mismatch stops
managed work and names the repair. An agent tool's marketplace can change the
plugin by itself, so the match is checked each time and never assumed.

**Between a hub and its machines, the protocol decides.** A hub works with every
machine whose release is at most 8 weeks older than the hub's own release.

- **The hub upgrades first.** No machine has to match it.
- **The time is counted between the two release dates,** not by the calendar.
- **A released build is accepted by its signature.** The hub checks that Jig's
  key signed the machine's release, that the release is not withdrawn and that
  it is recent enough. No person keeps a list of released builds.
- **A machine that is too old gets no new work** and is told which release to
  install. Its finished work is kept until it has upgraded.
- **The protocol stays compatible in both directions** for as long as a release
  is inside the 8 weeks: a hub may accept more and may not demand more, and it
  does not send an older machine anything that machine would refuse.
- **CI proves it.** No hub is published until CI has run a real older release
  against it. The plugin and `jig` may be published before that.
- **The owner may promise a longer time later.** A shorter one needs an
  amendment of this record.

A release that has to be withdrawn, for a security hole for example, is refused
whatever its age.

## Alternatives considered

- **One exact set everywhere,** as ADR-0016 had it. Rejected: it is the
  simplest to test and the hardest to run. Every hub upgrade would stop every
  machine until the last one followed, and a laptop that was switched off would
  miss its work. Nothing could guarantee the match either, since no program can
  replace files on a machine that is offline.
- **One version number for all parts.** Rejected: a shared number says that the
  parts were released together, not that they are installed together, so it
  solves nothing between machines. It would also give the plugin a new version
  for every change to the hub. Three numbers cost the person who reads them one
  more line, and the signed release names which parts belong together.
- **A signed file for each pair of releases,** as
  [ADR-0034](ADR-0034-rolling-upgrades-after-hub-activation.md) proposes.
  Rejected for ordinary upgrades: with a release every day the pairs grow
  faster than anybody can test them, and each installation would have to follow
  an exact path. It stays for a change that this promise cannot cover.
- **No stated time, compatible as far as it goes.** Rejected: a machine would
  find out by failing. A stated time also tells authors when old fields may go.
- **Compatible forever.** Rejected: every message ever released would have to be
  tested and kept.

## Consequences

### Benefits

- A team upgrades its hub in the morning and its machines over the following
  weeks.
- A change to the dashboard reaches people without touching a machine.
- The protocol has a rule its authors can follow and a check that holds it.

### Costs

- Every hub carries the protocol of 8 weeks. Removing a field takes two steps
  that far apart.
- CI keeps older releases and runs them against each new hub.
- A machine reports its own build, so the sign-in check prevents accidents and
  does not stop a dishonest machine. Enrollment, keys and grants do that, as
  before.
- A hub that returns to its previous release refuses machines that are already
  newer. They have to go back as well.

## Implementation

[design/releases.md](../../design/releases.md) gives the order of the checks,
their answers, the way a machine catches up, what CI compares and runs, and
what is still open. Until it is built, the hub goes on accepting the builds its
configuration names.

## Extraction (decisions-become-checks)

Mostly checkable: one CI check compares the contract with that of each release
inside the 8 weeks, and another runs real older releases against the new hub.
Whether a field that kept its form changed its meaning is for the second check
and for review.
