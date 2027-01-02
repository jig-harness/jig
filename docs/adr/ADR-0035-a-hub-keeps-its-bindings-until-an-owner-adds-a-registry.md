---
title: "ADR-0035: A hub keeps its bindings until an owner adds a registry"
type: adr
status: amended
description: "A hub records in its own store which repositories and tracker teams it works, so an owner starts with one command; a protected registry outside the hub is an optional, later tightening that then decides alone"
lifecycle: permanent
version: "1.1"
last_updated: 2027-01-02
owner: maintainers
decision_date: 2026-12-21
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md
  - docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md
tags: [adr, hub, source-binding, registry, security, onboarding]
---

# ADR-0035: A hub keeps its bindings until an owner adds a registry

**Status:** Amended · **Date:** 2026-12-21 · **Deciders:** Jig's maintainers

## Context

Two hubs that work the same repository can start the same issue twice and
publish against each other. So each repository and each tracker team has a
[source binding](../../GLOSSARY.md#source-binding): a record of the one hub that
may work it.

Until now that record had to be in a
[registry](../../GLOSSARY.md#binding-registry), a protected Git repository of the
owner, and the [design](../../design/hosted-hub.md#who-may-publish) told a hub to
refuse without one. The registry is strong. It is outside every hub, so a second
hub and an old backup both read there that a source is not theirs. It is also
the largest part of the setup: another repository, a ruleset that nobody may
bypass, a person's attestation of that ruleset, a token that reads it, a token
that writes the records, and an App installation that reaches it. An owner with
one hub pays all that before the first issue, against a second hub that does
not exist.

## Decision

- **A hub keeps its bindings in its own store by default.** An operator binds a
  configured repository or tracker team with one command. An owner without a
  registry is the normal case.
- **A registry is an optional tightening.** An owner can add one at the start or
  later. Nothing forces it.
- **One place decides for each owner.** When the operator's configuration names a
  registry, only the registry counts. If it is missing, unreadable or silent, the
  hub does not work the source. It never falls back to its store.
- **Records are the same in both places:** the same fields, generations and
  links to the version before. One command moves an owner's records into a
  registry with their history. The hub's store then keeps a mark that a registry
  decides for this owner, so removing the configuration entry does not bring
  the store back. It keeps the same mark once a named registry says something of
  a source that the store does not know.
- **Loosening is explicit.** The way back needs a command of its own, which says
  what protection ends and is refused without the operator's acceptance.
- **A restore pauses each owner in the store** until the operator confirms that no
  other hub works for it. A confirmation counts for one
  [recovery epoch](../../GLOSSARY.md#recovery-epoch), so the next restore asks
  again.

- **A second hub is detected, not excluded.** Each pull request names the hub that
  opened it, in a hidden comment. A hub that keeps a source's binding itself and
  reads another hub's name there stops the source until the operator confirms. It
  costs no request, and nobody may take it for a guarantee.

## Alternatives considered

- **Keep the registry required.** Rejected: it makes the first use hard for
  everyone, and security can be tightened at any time.
- **Fall back to the store when a registry cannot be read.** Rejected: an outage,
  a lost token or a removed repository would then lift the protection that the
  owner had asked for, without a word.
- **Keep the bindings in the configuration file.** Rejected: the file has no
  history or generation, does not go through the recovery log, and a copied file
  binds a second hub.
- **Write to the registry first and switch after.** Rejected: a kill between the
  two leaves two places that both bind the source, and a second hub could take it
  over in the registry while this one still trusts its store.
- **Let the hub write to the registry.** Rejected: a hub that can write there can
  also bind itself, so the registry would no longer check it from outside.
- **Trust the store after a restore.** Rejected: a restored hub cannot know
  whether another one took over while it was down.

## Consequences

### Benefits

- A new owner needs no repository, ruleset, token, permission or environment
  beyond what the hub needs to read and publish.
- Hubs that have a registry keep it, with the same configuration and the same
  refusals.

### Costs

- Without a registry nothing outside the hub excludes a second one. Two hubs that
  are both bound to a repository notice each other only after one has opened a
  pull request, and a copy of a hub has the same name and is not noticed.
- After a restore a person has to look for other hubs and confirm each owner.
- A person's local run cannot see a binding in a hub's store, only an open pull
  request of that hub.

## Implementation

The hub's store holds the bindings as `source-binding` and `source-owner` events
of its directory. [`bind-source`](../../packages/hub/README.md#binding-a-source)
changes and moves them through the running hub. The rule for each reader is in
[who may publish](../../design/hosted-hub.md#who-may-publish) and in `OP-ID-11`
of the [protocol catalog](../../design/hub-protocol/catalog-identity-and-sources.md).

## Extraction (decisions-become-checks)

The rules are behaviour, so tests hold them, not a pattern check:
`tools/packages/hub-store-bindings.test.ts` and
`tools/packages/hub-store-bindings-program.test.ts` cover a kill at each write,
the pause after a restore, and a named registry that is never passed over.
`tools/packages/hub-registry-moves.test.ts` covers the moves in both directions.

## Amendments

### 2027-01-02 · A hub shows its binding at the source (v1.1)

Touches the Costs' "A person's local run cannot see a binding in a hub's store,
only an open pull request of that hub".

Each repository and tracker project that a hub works in will carry a visible sign,
the label `jig:managed`. The person who binds the source makes it, and the hub
offers no new work from a source without it. Where the owner has a registry, that
decides alone for a person's local run, as it does for the hub. Everywhere else
the run looks for the sign before each write and stops when it is there. This also makes up for a looser rule: a person without a hub
only says so, and [proves it no longer](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2027-01-02--without-a-hub-a-persons-answer-is-enough-v126).

The sign is a detection, like the mark on a pull request: anybody who can make a
label can make or remove it, so it may stop work and never start it. It does not
exclude a second hub. One place still decides for each owner, and a registry that
is named is never passed over, for an answer as little as for the hub's store.

None of this is built yet
([design](../../design/work-without-a-hub.md#how-a-hub-shows-itself)).
