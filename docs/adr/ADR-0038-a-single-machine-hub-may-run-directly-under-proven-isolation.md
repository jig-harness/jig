---
title: "ADR-0038: A single-machine hub may run directly under proven isolation"
type: adr
status: approved
description: "A single-machine hub install may run the hub directly under its own OS account once a test proves agents cannot reach its secrets or its dashboard connection, including while the hub is stopped, starting or restarting; every install without that proof and every multi-machine install keeps ADR-0016's container rule, and a container image stays a required later distribution"
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-22
owner: maintainers
decision_date: 2026-12-22
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md
  - docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md
  - docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md
tags: [adr, hub, security, isolation, install, container]
---

# ADR-0038: A single-machine hub may run directly under proven isolation

**Status:** Approved · **Date:** 2026-12-22 · **Deciders:** Jig's owner

## Context

[ADR-0016 § Trust on a shared machine](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#trust-on-a-shared-machine)
requires the [hub](../../GLOSSARY.md#hub) to run in a container under an OS
user of its own on any machine that also runs agent sessions, with its secrets
readable by that user alone and only `/webhooks/` public.

The repository does not yet build, sign or publish a hub container image.
Meanwhile, one-command single-machine installation
([design/hub-install.md](../../design/hub-install.md)) needs a first version
that runs the hub and its [attached dispatcher](../../GLOSSARY.md#attached-dispatcher)
on one Linux machine. Running under separate OS accounts protects private
files, but a loopback port between the dashboard front and the hub
does not by itself protect the front's shared secret while the hub is stopped,
starting or restarting, because another local account could bind the port
during hub downtime. At the same time, organizations may require a container
distribution for later stages, so the container requirement cannot be dropped.

## Decision

This record creates a narrow exception to
[ADR-0016 § Trust on a shared machine](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#trust-on-a-shared-machine).

- **Direct host execution is allowed on one machine only.** A single-machine
  install (one hub and one attached dispatcher on the same Linux machine) may
  run the hub directly on the host without a container, under an OS account of
  its own separate from the agents' account, with its secrets readable only by
  its account and root and no listener published beyond the private dashboard
  front.
- **Shipping depends on an automated isolation proof.** Direct host execution
  ships only once an automated test proves that programs running under the
  agents' account (and inside agent sandboxes) cannot reach any of the hub's
  secrets or its connection to the dashboard front — including while the hub
  is stopped, starting or restarting.
- **The container rule stays for every other install.** Every installation
  without that proven boundary keeps ADR-0016's container requirement. This
  exception does not widen to installations spanning several machines.
- **A container image remains a required distribution.** Building, signing and
  publishing a hub container image is a required distribution mechanism for a
  later stage, not a dropped requirement, because organizations may require it.
  Only the first single-machine version ships without it. The first version
  keeps host paths, OS account names, service managers and Tailscale
  assumptions out of the hub program so container distribution needs no second
  design.

## Alternatives considered

- **Block the first single-machine install on a published container image.**
  Rejected: it delays single-machine onboarding behind container build,
  signing, publishing and runtime work that is not needed when an OS-account
  and endpoint boundary can be proven on one machine.
- **Drop ADR-0016's container requirement altogether.** Rejected: organizations
  may require containerized deployment, and a container image remains a
  required later distribution.
- **Widen the direct-host exception to multi-machine installs.** Rejected:
  shared hosts in multi-machine deployments carry broader exposure and keep
  the container rule.

## Consequences

### Benefits

- The first single-machine installer can ship from a source checkout without
  waiting for container image publishing, while holding the same secret and
  dashboard-connection boundary even across restarts.
- Keeping host assumptions in the installer rather than the hub program lets
  the later container distribution reuse the same configuration and runtime
  contract.

### Costs

- The direct-host installer must build and prove a protected hub-to-front
  boundary that survives hub stop, start and restart before shipping.
- Supporting both direct host installation and later container distribution
  adds a second packaging surface to test and maintain.

## Implementation

[design/hub-install.md § Pull requests, in order](../../design/hub-install.md#pull-requests-in-order)
specifies the installer build order. The hub-service pull request implements
the service setup and the automated isolation and restart-boundary proof
(`tools/packages/hub-install-hub.test.ts`). Recording this decision does not
assert that the installer or its proof already ships.

## Extraction (decisions-become-checks)

Not mechanically checkable as a text pattern. The repository has no
decision-rules catalog. Enforcement rests on the automated isolation and
restart-boundary test (`tools/packages/hub-install-hub.test.ts`), which gates
shipping direct host installs, and on code review keeping host-specific
assumptions out of `packages/hub/`.
