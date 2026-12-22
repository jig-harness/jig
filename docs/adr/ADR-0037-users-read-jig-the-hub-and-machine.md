---
title: "ADR-0037: Users read Jig, the hub and machine"
type: adr
status: approved
description: "In texts for users, the product, its dashboard and its installed app are named Jig; the server a team runs is the hub, in lower case, only in texts for whoever installs, operates or evaluates deploying Jig, never in day-to-day dashboard UI or notifications; a computer where agents work is a machine. Harness, dispatcher, runner, front, station, line and Relay stay in code, designs and maintainers' documents, and names that stored state or a contract holds keep their values"
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-22
owner: maintainers
decision_date: 2026-12-22
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md
  - docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md
  - docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md
tags: [adr, names, hub, dashboard, docs]
---

# ADR-0037: Users read Jig, the hub and machine

**Status:** Approved · **Date:** 2026-12-22 · **Deciders:** Jig's owner

## Context

A person who uses Jig meets several names for one product. The installed
app and its icon say "Jig Relay" or "Relay", although Relay was only the
name of the dashboard's design. The dashboard, the command line and the
documents say "Hub" for the server and "host", "dispatcher" or "runner" for
the computer where agents work. A user reads a design's vocabulary and has
to learn four words where one would do.

Jig comes in two steps
([ADR-0016 § v1.17](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-22--two-steps-in-your-session-and-with-a-hub-v117)):
in your session, and with a hub. Each step needs words a user already has.

## Decision

In texts for users (the app, its notifications, the visitor pages and the
guides for installing and operating Jig), these names hold:

- **Jig** names the product, the dashboard, the installed app and its icon.
  A person who uses the dashboard reads "Can't reach Jig", never the name
  of a server.
- **the hub**, in lower case and as an ordinary word, names the server a
  team runs. Use it only in texts for whoever installs, operates or evaluates
  deploying Jig (including the two-step overview on visitor pages); never in
  dashboard UI or notifications for day-to-day users, who read "Jig".
- **machine** names a computer where agents work, in place of host,
  dispatcher and runner.

### What stays internal

Harness, dispatcher, runner, front, station, line and Relay stay in code,
designs and maintainers' documents. There they name parts a maintainer has
to tell apart. The dispatcher, for example, stays a separate process designed
to run under its own system user because it holds a machine's accounts and
credentials (a single-machine setup that runs both as user units of one
account shares that account's credential access).

### What keeps its old name

A name that stored state or a contract holds keeps its value, because
changing it would break what a browser, a machine or another party has
stored:

- the installed app's identity: its `id`, start address and scope
- the browser's storage keys, cache names, lock and channel names, and the
  key derivation label that unlocks a stored token (`jig-relay-…`)
- the passkey's relying party name, which a password manager keeps as it was
  recorded
- contract values: message and error codes, capabilities, stop scopes,
  stages and link sources, headers, routes and file paths such as
  `/relay.html`
- package and program names, service unit names, labels, hidden comment
  marks and the paths under `~/.jig`

The visible text around those values changes. The values do not.

## Alternatives considered

- **Relay for the app, Jig for the rest.** Rejected: a user would meet two
  product names for one product.
- **Hub as a proper name in every text.** Rejected: a person who only reads
  the dashboard never has to know that a server exists.

## Consequences

### Benefits

- A user learns one product name and two ordinary words.
- Maintainers keep the precise words they need.

### Costs

- Users' texts and maintainers' texts use different words for one part, and
  a writer has to know which kind of text they are writing.
- Depending on the browser and platform, an installed app may keep its old
  name on a home screen until it is installed again.

## Implementation

New user-facing copy and the updated sections of the visitor pages and
glossary follow this record. Existing visitor pages (`README.md`,
`FACTORY.md`, `FEATURES.md`, `ROADMAP.md`) and `website/src/` still keep the
factory story ("station", "line"), "harness", and `v0.442.6`'s "dispatcher"
(and site parsers read `FACTORY.md`'s station table) until later document
and site rewrites. The app's texts change in a later pull request under
`packages/`, which keeps every value listed under
[What keeps its old name](#what-keeps-its-old-name).
[docs/VOICE.md § Names](../VOICE.md#names) carries the rule for writers.

## Extraction (decisions-become-checks)

Not mechanically checkable as a whole: whether a text is for users, and
whether a word names a computer or a program, needs a reader. A later check
may refuse "Relay" in the app's visible strings once the app's texts have
changed.
