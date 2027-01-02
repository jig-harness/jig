---
title: "ADR-0016: An optional hub serves hosts that keep authority"
type: adr
status: amended
description: "The local harness runs without a service. After the hosted hub cutover, automation requires a hub that owns workflow records and a dispatcher that controls execution."
lifecycle: permanent
version: "1.27"
last_updated: 2027-01-02
owner: maintainers
decision_date: 2026-11-17
supersedes: ~
superseded_by: ~
tags: [adr, records, dispatcher, hub, control-plane]
---

# ADR-0016: An optional hub serves hosts that keep authority

**Status:** Amended · **Date:** 2026-11-17 · **Deciders:** Jig's maintainers through pull-request review

## Context

Each host that runs the [dispatcher](../../GLOSSARY.md) reads the forge and
the tracker by itself, starts sessions and shares what it did through
records ([ADR-0013](ADR-0013-records-not-a-daemon.md)). No coordinator sits
between hosts, and no host accepts a connection from outside
([ADR-0011](ADR-0011-the-dispatcher-targets-orca-first.md)). For one host,
that is the whole design. Several hosts that dispatch for one team or one
person meet these forces:

- **Reads multiply.** Every host reads the same pull requests and the same
  queues on its own timer, against limits that belong to one credential or
  one organization. A single host has already spent a tracker's hourly
  limit for one person by itself; each further host spends it again.
- **Polling spends reads where nothing changed.** Even one reader asks
  about every target on every tick, and still learns of a change only at
  its next tick.
- **A dead host's work waits.** A launch claim on the forge has no expiry,
  and nothing outside the host notices that it died, so its work waits
  until a person does.
- **Pickups cannot be shared.** Nothing claims an item before a session
  opens, so one repository's pickups are dispatched from one host only.
- **Nobody outside a host learns that it stopped**, which is one of
  ADR-0013's conditions for reopening.
- **A person with several machines has no single view** of the work they
  run.
- **Drives poll while they wait.** A drive pass waiting for its checks asks
  the forge about its pull request every 30 seconds, whether or not
  anything moved: about 120 requests per pull request per active hour.
- **Teams run services in different places**: on a machine they keep, in
  a container, or on a serverless platform, where no process, subprocess
  or local file exists.

How much of a credential's spend is the dispatcher's reads, rather than
the sessions', and how many deployments dispatch one repository from more
than one host, is what the pre-wave measurement was taken to answer; the
decision below was taken with that measurement as the gate to building.

## Decision

The [hosted application amendment](#2026-12-16--hosted-application-and-managed-mode-v111)
sets the target for automation. At cutover it replaces the rules below on
independent dispatch, offline fallback, workflow ownership, dispatcher
lifetime, release with the plugin and compatibility across versions.
It also revises the storage design and adapter order below and in
v1.9 and v1.10, and changes how the hub serves readers, receives
observations and delivers notifications. The released installation
stays in use until the coordinated outage.

Jig adds an optional [shared control plane](../../GLOSSARY.md), the
[hub](../../GLOSSARY.md), released with the `jig` plugin. A host enrolls
in it with a device grant and then calls it; the hub keeps one world view
of the forge and the tracker for every enrolled host, puts claims with
leases in front of the forge and tracker claims, notices a host that
stopped calling, serves the source feed of every host's work, and may
offer work to a host with free slots. Its design is
[design/control-plane.md](../../design/control-plane.md).

### The measurement before the first wave

The hub's first wave waited on a week of the cost ledger, taken once the
drive's conditional reads
([#1432](https://github.com/jig-harness/jig/pull/1432)) and the tick's
cheaper re-reads ([#1436](https://github.com/jig-harness/jig/issues/1436))
had landed, splitting the dispatcher's reads from the sessions' per
credential and per repository, and a count of the real deployments that
dispatch the same repositories from more than one host; the gate was the
dispatcher's reads and drive passes' polling together being at least a
third of a shared credential's spend, and below it the hub waited and the
per-host fixes came first. The measurement
([#1459](https://github.com/jig-harness/jig/issues/1459)) has been taken
and the first wave is built and documented in
[plugin/hub/README.md](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md), with its live
acceptance week
([#1471](https://github.com/jig-harness/jig/issues/1471)) and its
correctness tails open
([design/control-plane.md § Build order](../../design/control-plane.md#build-order)).

### Sized for 50 hosts, partitioned

One hub is sized for about 50 hosts, 30 repositories, 500 open pull
requests and items and 10,000 webhook deliveries a day; the first wave
proves about 5 hosts in use, and the claims wave's load test proves 50.
Its state is partitioned per repository and per host, with one small
directory partition, so no one process or object serializes every host:
on the Cloudflare adapter each partition is one Durable Object, and the
process adapter keeps the partitions in one SQLite database with its long
units off the webhook listener's event loop.

### A portable core with adapters

- The hub's logic is a [portable core](../../GLOSSARY.md) that reaches
  storage, request serving, scheduling, outbound calls, human authentication
  and observability only through small [ports](../../GLOSSARY.md). The core
  runs no subprocess (no `gh`: its forge, tracker and identity-provider calls
  are `fetch` requests through the shared outbound library,
  [ADR-0021](ADR-0021-outbound-calls-are-governed.md)), imports no Bun- or
  Node-only module and touches no local file. A gate reads the core's
  imports, and those of every shared module it imports, and fails on any
  of these
  ([2026-12-15](#2026-12-15--hub-native-human-sign-in-self-enrollment-contributor-mode-and-host-owner-feed-scope-v110)).
- [Adapters](../../GLOSSARY.md#port-and-adapter) run the core. The first is the process
  adapter: `jig hub serve`, a Bun process with SQLite, also shipped as a
  container image. The second is a Cloudflare adapter: Workers, with one
  Durable Object per partition, and alarms and cron triggers, built after
  the claims and owner-leases wave while
  [`scripts/check-portability.ts`](../../scripts/check-portability.ts) and
  single-partition Drizzle SQLite discipline hold portability throughout
  ([2026-12-14](#2026-12-14--reorder-claims-and-owner-leases-ahead-of-the-cloudflare-adapter-v19)).
  A ranker that runs a program (`command`) is the process adapter's alone.
- Storage goes through [Drizzle](../../GLOSSARY.md): one schema in its
  SQLite dialect and one implementation of the storage port's operations
  serve `bun:sqlite` and Durable Object SQLite, with migrations
  `drizzle-kit` generates and the repository keeps. Queries are SQLite's
  SQL, written freely, JSON functions included. PostgreSQL
  runs the same operations through a connection of its own, with what it
  says differently in one place, held to SQLite by one contract suite
  ([2026-12-23](#2026-12-23--postgresql-runs-the-same-storage-operations-v120)). Drizzle reaches the plugin as a
  bundle Jig builds from the pinned package and vendors, as
  [ADR-0001](ADR-0001-bun-typescript-toolchain.md) requires of code that
  runs from the plugin; `drizzle-kit` is a development dependency that
  never ships.

### Events first, and the hub the shared reader

- The forge's and the tracker's [webhooks](../../GLOSSARY.md) are the
  hub's main feed: GitHub through a [GitHub App](../../GLOSSARY.md) of the
  hub's own, read-only and without Contents (though Pull requests read can
  expose changed code through diffs), whose one webhook covers every
  repository of its installation and whose reads count against the
  installation's own limits; Linear through an OAuth application of the
  hub's own that acts as the application, with its own identity and rate
  budget rather than a person's key, its webhooks filtered to the served
  teams and queues. Every delivery's signature is verified before anything
  else is read, a delivery is admitted once by its id, and GitHub
  deliveries that failed are redriven from its delivery log.
- A delivery's own facts are used when they suffice; otherwise the
  deliveries for one target within about 10 seconds collapse into one
  read, under a per-target cap a minute, and one read of a target runs at
  a time.
- Facts have stated freshness. A fact that gates a write (a claim, a
  launch's labels, merge-ready, a label change) is confirmed by the host
  on the forge at use with a conditional request; an open pull request
  with a drive is re-validated by the hub every 10 minutes the same way,
  its review threads' state included; everything else waits for the
  hourly [reconciliation sweep](../../GLOSSARY.md), at most 75 minutes
  stale after a lost delivery, except the review-thread state of a pull
  request no drive holds, which has no bound of its own. GraphQL and Linear have no conditional
  request, so the sweep reads review-thread state only for active targets
  (other pull requests' thread state rests on their webhooks and the
  sweep's conditional REST reads), and reads each served Linear queue's
  inventory, at a cost every hour. Each change the sweep finds that no delivery brought is
  counted as drift. A tracker whose deliveries the hub cannot verify is
  read by the change probe's question at the dispatcher's interval.
- A [change feed](../../GLOSSARY.md) keeps a growing version per target and
  the kinds of fact that moved. Dispatchers, and drive passes on an
  enrolled host, wait on it from a cursor, a long poll as the baseline
  with server-sent events and WebSocket connections as options. It passes
  signals, not data; without a hub they poll as they do today. A dispatcher
  reads through the hub. A drive pass reads its own pull request through
  the hub's `read`, under its host's watch credential, and from the forge
  with its host's credentials and conditional requests where the hub cannot
  serve a copy within the hub's active bound; a verdict that ends its wait,
  and every read that guards a write, stay forge reads
  ([2026-12-09](#2026-12-09--drive-passes-read-their-pull-request-through-the-hub-v18)).
  On the forge, the drive pass reads only for the kinds that moved when its
  waiting cache can reuse the report it held; otherwise it reads in full.
  Its value is mainly the dispatchers', which use it from the first wave. Drive passes join it in
  the first wave too, whatever drive polling's share of the busiest shared
  credential's spend: the measurement before the first wave recorded that
  share, and each host reports the polls its drive passes did not make
  ([Amendments](#amendments)).
- While its hub answers, an enrolled dispatcher reads the hub's world view
  and keeps the direct reads named in the amendments of
  [2026-12-07](#2026-12-07--reads-an-enrolled-dispatcher-keeps-v16),
  [2026-12-08](#2026-12-08--routes-of-the-reads-outside-the-world-view-v17),
  and
  [2026-12-16](#2026-12-16--remaining-app-covered-tick-reads-served-from-the-hub-v112).
- Only `/webhooks/` is published through the webhook tunnel. On the process
  adapter a [tunnel](../../GLOSSARY.md) the hub's machine opens outward
  (Cloudflare Tunnel or Tailscale Funnel, for two) publishes that path and
  nothing else; the host protocol stays on a private network or dedicated
  reverse proxy, and the dashboard, `/feed` and optional hub-native human
  sign-in (`/auth/`) stay on their own listener behind either a
  [private-network front](../../GLOSSARY.md) or a TLS-terminating reverse
  proxy, never published through the webhook tunnel
  ([2026-12-15](#2026-12-15--hub-native-human-sign-in-self-enrollment-contributor-mode-and-host-owner-feed-scope-v110)).
- The hub's acceptance is its spend: over 7 days, per repository per day,
  its GitHub spend (REST requests and GraphQL points apart) is at most 1.2
  times what one host spends reading those repositories alone, expected
  0.3 to 0.5 times, and the enrolled hosts' own dispatcher reads that spend
  a forge limit are about zero beyond the direct reads named in the amendment.

### Trust on a shared machine

- On a machine that also runs agent sessions, the hub runs in a container
  under an OS user of its own; its secrets (the App's key, the webhook
  secrets, the tracker application's secret, its identity key) are
  readable by that user alone, and only `/webhooks/` is public.
  For the single-machine exception and its mandatory isolation proof, see
  [ADR-0038](ADR-0038-a-single-machine-hub-may-run-directly-under-proven-isolation.md).
- A host pins the hub's identity at enrollment: the fingerprint of the
  hub's identity key, shown to both the host and the approving person,
  and every answer after is signed with that key over the host's request
  nonce. Since every fact that gates a write is confirmed on the forge at
  use, a hub that lies can make a host consider work but not act past a
  hold, a claim or an unqueued item.

### The rules it keeps

- **No level of use requires it.** The skills run without it; an enrolled
  drive may optionally use its watch credential's change-feed call while it
  waits and its read of its own pull request, and falls back to polling
  and to its own forge reads when either fails. The
  dispatcher runs without it, and a host whose hub does not answer reads
  and claims by itself, as it does without one. The one exception is an
  owner's duties (notices, labels, board writes, steward, reflection
  findings and `epic-accept`): they run only under a lease the hub grants,
  so while it does not answer a host does the duties that are safe to
  repeat and waits for the rest.
- **A host keeps authority over what it did.** The hub keeps copies of
  what hosts report and never edits one, keeps no phase of its own, and
  derives every column and thread when it is read.
- **A host keeps its own credentials.** The hub mints no forge or tracker
  token for a host; every write a host or its sessions make uses the
  host's own accounts. The hub writes nothing on the forge or the tracker
  but the chat bridge's named writes.
- **The forge and tracker claims stay the fences.** The hub's grant comes
  before them and stops most races early; when the forge says otherwise,
  the forge wins.
- **No server timer rewrites a host's work.** A lapsed lease releases its
  claim and nothing else; the hub never fails, cancels or steers a host's
  session.
- **Hosts call the hub; the hub calls no host.** The dispatcher keeps no
  resident process: its tick and its change probe make request and answer
  calls while they run. The hub is the only resident service the hub
  level adds.
- **A person's act is made with that person's credential**, from the
  person's own machine, never through the hub.
  The one exception is a request a person makes through the hub's
  [chat bridge](../../GLOSSARY.md), posted under the bridge's own identity
  and naming the person
  ([ADR-0022](ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md)).
- **It is observed as M11 says.** The core emits a closed set of typed
  events, metrics and spans through an observability port, each failure
  by its `Outcome` code; the process adapter exports them with the
  OpenTelemetry Protocol (OTLP), the Cloudflare adapter through the platform's own observability
  or OTLP. Every declared metric has a wired source, which M11's
  no-dark-instruments check holds, and an emission-coverage check on the
  hub fails a declared metric no run emits; each scheduled job and each host's
  report is stale, never green, past its cadence. For one person,
  `health`, structured logs, the metrics and the dashboard are the
  minimum; an OTLP collector and an external heartbeat monitor (a
  dead-man's switch for the hub itself) are optional settings, an
  exception to M11's external-monitor invariant that the hosts stand in
  for: a host that cannot reach the hub raises a need on its own receipt
  within 30 minutes. A setting that names one is checked to be wired, since M11 counts a
  claimed but unwired signal as a failure.

### Where it stands against earlier decisions

For enrolled hosts, this supersedes ADR-0013 where it declines a
coordinator: the hub's offers suggest which host takes which work. Every
host that is not enrolled, and every host while its hub is unreachable,
stays under ADR-0013 alone, except for the owner duties above.

ADR-0011's refusal of an inbound route holds for every host's dispatcher.
A machine that runs the hub's process adapter gains one route, to the
hub's webhook path only, through a tunnel it opens outward; its
dispatcher, its dashboard and the hub's host protocol stay unreachable
from outside.

### Concurrency and failures

[ADR-0012](ADR-0012-failures-as-values.md) reserves reconsidering Jig's
programming model for a resident process with real concurrency, and the
hub is one: it takes deliveries, answers hosts, sweeps and renews leases
at once. Outcome is kept for alignment across the plugin and the hub:
Effect's structured concurrency is not needed beyond one small helper for
the sweep and the alarms, and Effect stays declined.

- The hub's core and adapters return `Outcome`
  ([plugin/shared/outcome.ts](../../plugin/shared/outcome.ts), which
  imports nothing and so runs on every adapter). A port's implementation
  turns what its platform throws into one; anything else that throws is a
  `Defect`, caught once at a defect boundary.
- The defect boundaries are the units of work: each webhook delivery, each
  request, each run of the reconciliation sweep, each alarm or lease turn.
  Each unit carries one `AbortSignal` with its deadline into every port
  call, and a defect ends that unit alone.
- Units share nothing in memory; what a later unit needs is in storage.
- A change never spans an await: it is one conditional statement, or a
  batch prepared before the first statement is sent and committed
  atomically by the storage port (a synchronous transaction on
  `bun:sqlite` and Durable Object SQLite, a transaction on
  PostgreSQL). The decision lives in the statement's condition.
- Background work runs only as scheduled jobs through the scheduling
  port, each idempotent, resumable from stored progress and held by a job
  lease row, so two runs of one job never overlap.

## Alternatives considered

- **Hosts dispatching alone, as now.** Rejected: reads keep multiplying
  with each host, a dead host's work waits until a person notices,
  and pickups stay on one host.
- **A shared read cache that coordinates nothing.** Kept as the hub's first
  wave, which ADR-0013 already allows. Alone it leaves dead claims, shared
  pickups and the stopped host open.
- **A hub that polls, with webhooks as hints.** Rejected: it spends reads
  on every target whether or not it changed, and lags every change by an
  interval. Events with a slow sweep spend reads where something changed
  or where a fact's confirmation has expired, and the sweep's drift shows
  whether the events can be trusted.
- **A hub bound to one runtime**, a Bun process only. Rejected: a team on
  a serverless platform could not run it, and moving later would mean
  rewriting the logic rather than adding an adapter.
- **Short-lived tokens the hub issues to hosts.** Rejected: every host's
  writes would depend on the hub, so its outage would stop work instead of
  returning hosts to the level below, and the hub would hold write access
  it otherwise never needs.
- **Plain SQL with no mapper.** Not chosen: two SQLite drivers with
  different calling styles would each need their own glue, and Drizzle
  supplies one schema, its migrations and typed queries at the cost of one
  vendored bundle. It stays the fall-back if that bundle's upkeep outweighs
  what it saves.
- **Queries limited to what SQLite and PostgreSQL share.** Rejected: it
  forbids JSON functions and makes filtering happen in code, a cost paid
  now for an adapter no team has asked for. What PostgreSQL needs in other
  words is kept in one place instead
  ([2026-12-23](#2026-12-23--postgresql-runs-the-same-storage-operations-v120)).
- **Per-host fixes only.** Conditional reads on each host and each host's
  tick sending a heartbeat to an external monitor close part of the
  problem with no hub: the GitHub side of reads that did not change, and
  the stopped host. They came first, and the measurement that gated the
  first wave was taken after them; they leave the tracker's shared limit,
  the drives' polling, shared pickups, a dead host's work and one view
  across hosts.
- **A WebSocket-only change feed.** Rejected: a held connection does not
  pass every proxy and tunnel, and a long poll does; WebSocket and
  server-sent events stay options over the same cursor contract.
- **Effect for the hub alone.** Declined: two error models in one plugin
  for one component, for structured concurrency that one helper covers.
- **The forge's own job system**, each host registered as a self-hosted CI
  runner. Rejected: it binds the line to one forge's CI, a CI job fits
  poorly with a session that waits hours for a person, tracker events need
  a bridge into it, and the job's state lives in the CI system rather than
  in records Jig reads.
- **A control plane that owns each job's phase and directs its hosts.**
  Rejected: a stored copy of a pull request's state drifts from the pull
  request, a server timer that marks a host's work failed ends runs that
  were healthy, and a host could not work without it, so the levels below
  would lose their standing.
- **A message bus.** Rejected in ADR-0013; nothing here changes its
  reasons.
- **A hosted service that Jig's maintainers run.** Rejected: Jig is
  self-hosted tooling, and a team's code and tracker data stay on machines
  or platform accounts it chooses.

## Consequences

### Benefits

- Hosts dispatching the same repositories share the hub's copy and spend
  their own reads on the direct paths named in the amendment. The hub
  spends reads where an event or the sweep finds a
  change, and where a fact's confirmation has expired and no completeness
  watermark confirms it.
- A change reaches every host's next probe within seconds of its event,
  and dispatchers stop polling every repository and queue.
- A stopped host is noticed: a person is told, and its leases lapse, so
  the hub grants its work to another host, which takes a drive over by the
  forge's own path; a silent host's follow-up is named for a person.
- One repository's pickups can be dispatched from several hosts.
- One dashboard and one phone page show every enrolled host's work and the
  hub's health.
- A team runs the same hub on its own machine, in a container or on a
  serverless platform.

### Costs

- One more resident service where the hub runs, upgraded with the plugin.
- One public path, a tunnel or a platform route to keep, and webhook
  secrets to hold and rotate.
- One forge identity (a GitHub App, installed on each GitHub owner the hub
  serves) with read access to every enrolled repository, its contents
  included ([control-plane.md](../../design/control-plane.md)), and one
  tracker application, kept in one place under an OS user of the hub's own.
- A person runs the hub: its setup, upgrades before its hosts, daily
  backups of what cannot be rebuilt, yearly rotation of its secrets, and a
  stated recovery after a compromise, in which every host enrolls again.
- The core's portability is a constraint on every change to it, and the
  outbound library splits its portable parts from its machine stores.
- One vendored library, Drizzle, and a development dependency,
  `drizzle-kit`.
- One more records medium, the hub, which the registry and its gate must
  hold.
- A protocol between hosts and hub that must stay compatible across
  versions, through named capabilities.
- A host that is not enrolled keeps reading a stopped host's forge claim as
  live.

## When to reopen

- The first wave's live acceptance
  ([#1471](https://github.com/jig-harness/jig/issues/1471)) shows the
  hub's spend beyond its acceptance bar
  ([design/control-plane.md § Build order](../../design/control-plane.md#first-wave-built-with-live-acceptance-and-tails-open)).
- The sweep's drift stays high enough that events cannot be the main
  feed, or low enough that the sweep's cadence can be slowed further.
- The hub's grants and the forge's claims disagree often enough that the
  forge claim's writes are not worth keeping, or rarely enough that the
  hub could be the only fence.
- A team outgrows one hub, partitioned per repository and per host.
- A team requires SAML 2.0 single sign-on, SCIM directory provisioning, or
  hub-brokered human writes on the forge beyond
  [ADR-0022](ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md)
  (hub-native OAuth and OIDC sign-in was reopened in
  [v1.10](#2026-12-15--hub-native-human-sign-in-self-enrollment-contributor-mode-and-host-owner-feed-scope-v110)
  and designed in
  [design/hub-enterprise-auth.md](../../design/hub-enterprise-auth.md)).
- The job helper grows toward a concurrency library of its own, which
  reopens Effect.

## Extraction (decisions-become-checks)

When the hub is built: the portability gate reads the core's imports;
[`scripts/check-throws.ts`](../../scripts/check-throws.ts) covers
`plugin/hub/` as it covers the dispatcher; M11's no-dark-instruments check
holds the hub's metric registry and its event-schema lint the hub's
events; a test fails a delivery whose signature does not verify; the
dispatcher's tests run a tick against a hub that does not answer and find
it reads and claims by itself; the records registry's gate holds the hub
medium's kinds; a test fails when an exported log line or span carries a
token or comment text; the change feed's contract suite holds its cursor
and resync rules; and the storage contract suite holds every adapter's
implementation of the storage port. That no hub code path edits a host's record or ends a
host's session is review's to hold.

## Amendments

### 2027-01-02 · Without a registry, a local write needs a check and no proof (v1.27)

Touches the 2026-12-16 amendment (v1.11): "Require proof of no prior enrollment
or a drained, authorized removal at a higher generation before allowing local
publication. Uncertainty blocks action."

For a source without a registry that proof is no longer required. Hardly anybody
without a hub can give it, and it misses a hub that keeps its
[bindings in its own store](ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md).

- **Before every write** `jig` looks for a hub on each target of that write: a
  registry, the hub's visible sign, or its mark on a pull request. Found: refused.
  Could not check: refused. None found, and the check saw the target itself: sent.
- **No setup.** Nobody is asked anything.
- **A named registry is never passed over.** When the organization's property names
  one that the caller cannot read, the write is refused.
- **Filing an issue** beside a hub stays allowed as the amendment below (v1.26)
  says. A sign does not stop it. Managed work publishes as before.

The accepted limit: a hub that shows no sign cannot be detected. The likely harm is
duplicate work. So the sign goes on every source of a running hub before anybody
there uses the new `jig`, and later a hub starts nothing new without it.

None of this is built yet. The first public release waits for it. The design is
[design/work-without-a-hub.md](../../design/work-without-a-hub.md).

### 2027-01-02 · An agent may file issues where a hub manages the repository (v1.26)

Touches the 2026-12-16 amendment (v1.11), under which a local run publishes
nothing in a repository that a hub manages. Filing an issue is now allowed
there, with the person's own sign-in on their own machine. An issue that is
filed starts nothing: a person still gives it to the hub. Without this, agents
handed finished drafts to a person, who copied them by hand.

- **One act.** `do-item tracker create` sends the request that creates the issue,
  then the relations its draft names: the issues that block it and the ones it is
  related to. Each request is allowed once, one issue for each process, and the
  relations only on the new issue, as GitHub's own answers show it. Claiming, assigning, starting, closing, commenting, editing, a push and
  a pull request stay refused, and so does a relation in which the new issue
  blocks an existing one: it would hold up work that is already planned.
- **Nothing that starts work.** Labels come from the label taxonomy, those that a
  type, a priority or a size is written as included, and
  `issue_tracker.by_hand_labels` lists those that only a person sets. Such a
  label is refused, and every label while that list is missing or wrong. Where the
  issues are kept in another repository, its own list and taxonomy count too. So are
  an assignee, a project and an issue of another repository. The list is in the
  configuration and not in the taxonomy, because a release that does not know it
  goes on reading the configuration and would refuse the whole taxonomy.
- **Policy from the default branch.** The configuration and the taxonomy are read
  from GitHub's default branch, because whoever files can change the checkout.
- **Doubt refuses.** The exception needs a proof that a hub manages the
  repository. When that cannot be told, nothing is filed, as before. An agent
  working for the hub files nothing itself.

The guard keeps a program to its task. It is no boundary around the person's
own sign-in.

### 2027-01-02 · A hub may start an update on a machine that allowed it (v1.25)

Touches the Decision's "A person's act is made with that person's credential,
from the person's own machine, never through the hub", and adds a second
exception to it. An administrator of the hub may ask a machine to update to the
release the hub names. The person whose machine it is allowed this once, on that
machine, when it joined or later. Without an explicit yes it is off.

The hub sends only the number of a release. The machine fetches the request,
checks the signature, the number and the withdrawals itself, and waits until its
running agents have finished. A service on the machine makes the switch. So the
hub still calls no host, installs nothing and ends no session.

With a setting called evergreen the hub may start such updates by itself, and its
own too. It is off unless chosen, and for a machine it needs the same yes. A
service outside the hub replaces the hub's programs or its container. The hub
gets no right over the container service or the machine.

None of this is built yet. The design is in
[design/releases.md](../../design/releases.md#how-a-machine-catches-up).

### 2027-01-02 · A hub works with machines up to 8 weeks older (v1.24)

Touches the 2026-12-16 amendment (v1.11): "Support only the tested set",
"Supporting mixed releases would require a separate decision" and "One hub
version covers the server, app, dispatcher and private integration runtime".
[ADR-0040](ADR-0040-a-hub-works-with-older-machines.md)
is that decision. A hub accepts work from every machine whose release is at
most 8 weeks older than its own. The exact set holds on one machine, for the
parts that do the hub's work: `jig`, the plugin copy it keeps and the dispatcher.
It no longer holds across the network. The hub upgrades first, as this record's
Costs already say.

The dispatcher takes the version of `jig`, which it has to match, and no longer
the hub's
([ADR-0004 § v1.8](ADR-0004-change-notes-released-after-the-merge.md#2027-01-02--one-early-release-a-day-in-three-lines-from-the-channels-v18)).

Unchanged from that amendment: message versions and capabilities are checked
before work is accepted, a machine the hub cannot work with gets none, its work
stays pending, and the answer says what to install. Enrollment and grants are
unchanged too, except that a host is to replace its key after 30 days, so that it
outlives the 8 weeks. Today such a change ends the host's open work. Before keys
are replaced automatically, a change of the key alone must let it go on. The
promise starts with the first public hub release. Until it is built, the hub goes
on accepting the builds its configuration names. The first activation of a hub
still installs one tested set together.

### 2026-12-29 · Topic membership gives access, and the hub takes a topic's ordinary answers (v1.23)

Touches the sign-in and grant rules of
[v1.10](#2026-12-15--hub-native-human-sign-in-self-enrollment-contributor-mode-and-host-owner-feed-scope-v110)
and
[v1.21](#2026-12-24--company-sign-in-through-oidc-comes-first-on-the-private-network-v121),
and the rule of [v1.11](#2026-12-16--hosted-application-and-managed-mode-v111)
that people's decisions stay on their existing paths. Both changes are decided
in
[ADR-0039](ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md)
and not built yet.

- **A second source of access.** Membership of a [topic](../../GLOSSARY.md) will
  stand beside a person's repository rights and be enough to sign in. A person
  with no repository will reach their topics and nothing else. Membership adds
  no repository right. A person whom the administrator revoked stays refused at
  sign-in, as v1.21 says.
- **A new path for one kind of answer.** The hub will take a person's answer to
  a topic's ordinary question, beside the answer of
  [v1.16](#2026-12-22--the-hub-takes-the-answer-to-a-hosted-agents-question-v116).
  It is no authorization. An answer to a decision that a drive parked, merging
  and `jig send` keep their paths, and the hub writes nothing to the forge or the
  tracker as the person.

These rules of this record do not fit a shared topic yet. They are open, and
sharing is not built before they are settled. The recommendations are not
decisions:

- **Several people on one hub.**
  [v1.14](#2026-12-21--one-persons-several-github-owners-are-one-hubs-scope-v114)
  keeps a hub that serves several people out of scope, and sharing a topic brings
  a second person to one person's hub. Recommended: a person invited to a topic
  is a guest of its owner and no second tenant. A hub for unrelated organizations
  stays out of scope.
- **The list kept on a device.**
  [v1.15](#2026-12-21--the-dashboard-keeps-its-last-list-on-the-device-v115)
  clears it when the hub refuses or narrows the grant. The end of a membership
  does neither, so today's rule does not cover it. Recommended: a device keeps
  nothing of a topic that belongs to somebody else. The price: such a question
  appears only once the hub has answered.

### 2026-12-24 · A Jira site may sign in with a 3LO app, and that is built first (v1.22)

Widens the [entry of v1.19](#2026-12-23--a-jira-sites-service-account-carries-the-dispatchers-write-credential-v119).
A Jira site's two credentials may come from
[OAuth 2.0 (3LO) apps](../../GLOSSARY.md#3lo-app) of that site, consented to
once by an account made for the hub, instead of from a service account. This
way is built first; the service account stays as the second. Who holds what
does not change: the hub holds the credential that reads, only the dispatcher
holds the one that reads and writes, and the hub writes nothing on the
tracker. With 3LO each credential is an app of its own, because Atlassian
keeps one grant per app and account, so one app could not give the hub fewer
rights than the dispatcher. Consent by somebody on the team stays ruled out:
it would end when they leave, and their own assignments could not be told from
the hub's.

**Reverses if** Atlassian refuses an app per customer to a program that the
customer runs itself
([the open question](../../design/hub-jira.md#open-before-the-first-customer)).
The service account is then the way in.

### 2026-12-24 · Company sign-in through OIDC comes first, on the private network (v1.21)

Changes the order of the
[v1.10 amendment](#2026-12-15--hub-native-human-sign-in-self-enrollment-contributor-mode-and-host-owner-feed-scope-v110),
which put GitHub OAuth first and OIDC second. Its rules hold, except two
that this amendment changes for the hosted Hub (neither is built yet): a
person's access from provider groups will be worked out from the groups kept
with the session that verified them, not stored as a grant of its own, and
provider calls will use the Hub's governed outbound transport and address
checks, not a port of their own. On the hosted Hub, human sign-in through
[OIDC](../../GLOSSARY.md#oidc) is built first, proved first against Okta: one
company, one identity provider, the authorization code flow with PKCE, and
grants by the person's groups at the provider or per person. Two rulings go
with it:

- **It does not wait for PostgreSQL.** It is built beside the
  [v1.20](#2026-12-23--postgresql-runs-the-same-storage-operations-v120) work,
  on the storage the Hub runs today.
- **Its first delivery is reached only over the private network.** People
  open the page through the private-network front and sign in there with their
  company account. Serving sign-in on a public address is a later step with
  its own security review.

A session, a grant and a revocation stay decisions of the hub's directory,
written through the recovery log
([v1.13](#2026-12-20--the-recovery-log-is-a-sqlite-file-by-default-v113)), so
restoring the database cannot bring back a revoked session; a snapshot of the
whole disk could, and v1.13 rules that a Hub is never started from one. A
person the administrator revoked stays refused at sign-in whatever their
groups at the provider, until the administrator grants them again. GitHub OAuth, host
self-enrollment, contributor mode and teams follow the first delivery.
[design/hub-enterprise-auth.md](../../design/hub-enterprise-auth.md#the-hosted-hub-what-is-live-and-company-sign-in-first)
has the steps, the threats and what stays out.

### 2026-12-23 · PostgreSQL runs the same storage operations (v1.20)

Changes [the storage rule](#a-portable-core-with-adapters) and _Share storage
behavior across databases_ in the
[hosted application amendment](#2026-12-16--hosted-application-and-managed-mode-v111).
Both gave PostgreSQL its own implementation of every storage operation. That
was decided when storage was small. It now has about 50,000 lines that change
daily, all synchronous, and Bun's PostgreSQL driver is asynchronous.

**One implementation serves both engines.** The operations, their rules and
their order stay as they are. On PostgreSQL:

- **The connection runs in a worker thread.** The Hub hands it a statement and
  waits for the answer, so a decision still never spans an `await`.
- **One place holds the dialect**: the schema steps' differences and the
  statements that PostgreSQL needs in other words.
- **Locks follow the [storage design](../../design/hub-storage/README.md)**: a
  decision locks its partition head before it reads.

SQLite keeps its driver, its statements and its speed. A pull request that
changes a shared path measures the Hub's hot reads before and after.

**Every wait has a deadline, and a reached deadline leaves a known state.**

The Hub drops the connection and decides nothing more until it knows what
became of the decision. A dropped connection proves nothing by itself, because
the server can keep the session and its locks. So the Hub first ends the old
session from a second connection and sees that it is gone. Then it depends on
whether the decision may have reached the
[recovery log](../../design/hub-storage/README.md#restore-and-transfer):

- **It was never sent there.** The decision is rolled back, and the Hub goes on.
- **It may be there.** The Hub stays paused. It fences the log's old writer,
  compares the log with the stored position and applies a missing confirmed
  entry once, as after a restart. An entry that isn't in the log is final only
  after that fence.

Without a second connection the Hub stays paused. The caller never gets
"perhaps written" as a refusal it may retry.

Tests must show this with the connection cut at each step before anything else
is built on it.

**The database stands near the Hub**: on the same machine or in the same data
centre. While the Hub waits for the database it does nothing else, so each
round trip counts. The statements were counted on 2026-12-23, and
[a test](../../tools/packages/hub-statement-counts.test.ts) fails when they
grow. The added time is calculated for a round trip of 0.5 ms:

| Call                                   | Statements | Added time |
| -------------------------------------- | ---------: | ---------: |
| Claim                                  |         63 |      32 ms |
| First page, 1,000 open pull requests   |        197 |      0.1 s |
| A later page of the same list          |          7 |       4 ms |

**So PostgreSQL serves nobody until two limits hold:**

- The first page with 1,000 open pull requests takes less than 1 s with the
  database 0.5 ms away. The Hub reads two hundred items together, on
  both engines. Item by item, the same page took 57,509 statements, or 29 s.
  With its reads answered by PostgreSQL the page takes 0.5 to 0.6 s on a
  machine that also runs other tests. When every core of the machine has more
  work than it can do, both engines take two to four times as long.
- No single request keeps the Hub waiting for the database longer than the
  deadline, however many statements it sends.

**Alternatives.**

- **A second, asynchronous implementation.** Rejected: every later storage
  change would be written twice, and the two could decide differently.
- **All operations asynchronous on both engines.** Rejected: a change could
  span an `await`, and SQLite would pay for a need it doesn't have.

**Reverses if** a team needs its database in another region, or the measured
waits of one Hub delay its hosts' lease renewals.

### 2026-12-23 · A Jira site's service account carries the dispatcher's write credential (v1.19)

Touches [The rules it keeps](#the-rules-it-keeps) and replaces the Jira
queues entry of v1.6. When the hub serves a Jira Cloud site, the site's
administrator provisions one [service account](../../GLOSSARY.md#service-account),
an account that belongs to no person, with a role on the served projects
only. It carries two credentials. The hub holds the one that reads, and reads
the served projects with it. Only the dispatcher holds the one that reads and
writes, and writes the tracker claim, status changes, comments and follow-ups
with it. The hub still writes nothing on the tracker, and the tracker claim
stays the dispatcher's fence. Jira has no conditional write, so the hub's
lease decides who may claim, and the dispatcher proves its claim from the
issue's history. A Jira project the hub serves must be served by nothing
else; the hub cannot enforce that, so the operator confirms it at setup. Jira
Cloud's webhooks can be verified, so the hub may take them once it does, with
polling kept as the sweep; that needs no change to this record.
[design/hub-jira.md](../../design/hub-jira.md) has how it works.

### 2026-12-22 · Direct host install on one machine under proven isolation (v1.18)

Touches [Trust on a shared machine](#trust-on-a-shared-machine).
[ADR-0038](ADR-0038-a-single-machine-hub-may-run-directly-under-proven-isolation.md)
adds a narrow exception for a single-machine install: the hub may run directly
under an OS account of its own without a container once an automated test
proves that agents' programs cannot reach the hub's secrets or its connection
to the dashboard while the hub is running, stopped, starting or restarting.
Every installation without that proof, and every multi-machine installation,
keeps the container rule, and a container image remains a required distribution
for a later stage.

### 2026-12-22 · Two steps: in your session, and with a hub (v1.17)

States the rule of v1.11 that keeps the hub optional outside managed scope and
requires it for automation as two steps, replacing the three ways to run work
of [ADR-0033](ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md#amendments).

- **Jig in your session.** For work outside managed scope, a person starts
  the skills without a hub.
- **Jig with a hub.** The hub runs the work by itself, on one machine or many.

Where the hub runs (on a person's machine or on a team's server) and how it
hears of changes for each source (at once through webhooks, or by looking on
a schedule, with scheduled reconciliation for missed events) are two separate
settings of the second step, not levels. A private hub can take webhooks. The
integration runtime of v1.11 polls an assigned source scope on a schedule; it
is one way to poll a source, not the mark of a private hub or of a hub with
no webhooks. The dispatcher stays a separate process, designed to run under
its own system user because it holds a machine's accounts and credentials.
The names users read for these parts are
[ADR-0037](ADR-0037-users-read-jig-the-hub-and-machine.md)'s.

### 2026-12-22 · The hub takes the answer to a hosted agent's question (v1.16)

Touches the rules of v1.10 and v1.11 that keep people's decisions, and answering
parked decisions, on the person's own path. One answer goes to the hub instead:
the answer to a question that a hosted agent returned as the result of its
attempt ([ADR-0036](ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md)).
An answer to a decision that a drive parked, merging and `jig send` stay where
they were. The hub still writes nothing to the forge or the tracker as the
person.

### 2026-12-21 · The dashboard keeps its last list on the device (v1.15)

Touches the [one feed for the whole dashboard](../../design/hub-application.md#one-feed-for-the-whole-dashboard)
rules, which kept the committed view only in the page's memory. The
dashboard now also keeps its last confirmed view and that view's cursor in
the browser's own database
([IndexedDB](../../GLOSSARY.md#indexeddb)), so a page that starts again
shows it at once and asks the Hub only for what changed since.

- **What it holds.** The rows, questions and health summary the list shows,
  the feed cursor, and whose they are (instance, principal, grant revision,
  scope digest, grant expiry). No credential, synchronizer token, thread,
  receipt or comment body. The titles of private repositories are in it, so
  it is cleared at sign-out, when the Hub refuses or narrows the grant, when
  the person, Hub or scope differs at hello, on `version-incompatible`, and
  when the person chooses _Forget this device_, which also stops keeping.
- **What it allows.** Nothing. A kept row is shown as of the time the Hub
  last confirmed it, and its merge readiness counts as spent until the Hub
  has said what changed since; every act still waits for a live feed and
  the owning service's own checks. A cursor from the device is a position
  the Hub may refuse like any other: then, or when its answer cannot be
  read, the page reads a new snapshot and shows the kept rows as old until
  the new ones are whole.
- **How it is written.** Only confirmed views, at most every 10 seconds and
  when the page is hidden: a few changes in one transaction, a whole list in
  steps of 250 rows under a new generation that its head names last, so a
  page that ends in the middle leaves the previous list whole. Two pages
  never write into one generation. A list older than 7 days, past its
  grant's expiry, from a clock set back, in another format or in a row shape
  the contract refuses is removed unread.
- **Where it fails.** Private browsing keeps it for the window only; a full
  disk, an evicted database or a browser without IndexedDB or without
  [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)
  leaves the page as it was. A list the browser will not remove is never
  shown again: the device stops keeping, and keeps again only once the old
  list is gone. A removal that takes more than 10 seconds counts as
  refused. A connection the browser drops, as Safari does for a page in the
  background, is opened again. A sign-out in one tab stops every open tab
  writing. A page that cannot store the mark by which it learns of that keeps nothing. Safari removes script-written storage of a site not used for 7 days
  of browsing unless the page is installed on the home screen. The list
  belongs to the browser profile: two people sharing one profile behind the
  same gateway would see each other's last list until hello, so they use
  _Forget this device_.

**After the hub restarts** its change log is still there, but not its memory
of which Inbox a cursor stands for. A page that asks for it
(`X-Jig-Inbox-Replaced: 1`) then gets the changed rows and the whole Inbox,
at most 200 items, marked `inboxReplaced: true`, and drops the Inbox it had.
So an update of the hub alone costs no new snapshot, as long as the change
log still covers the cursor (see below), and a question that was settled or
withdrawn meanwhile does not stay on the device. An older page
does not ask and reads a new snapshot, as before; an older hub or front
ignores the header, and the page does the same.

The Hub keeps changes for a cursor as long as its last 20,000 decisions and
2,000 changed items reach. On a day of reading in repositories, 2,000 items
changed within about 8,000 decisions, about 4 hours, so a night away needs a
new snapshot; a longer window helps only where most rows did not change.

### 2026-12-21 · One person's several GitHub owners are one hub's scope (v1.14)

Touches _Costs_ above and the scope that
[design/hub-enterprise-auth.md](../../design/hub-enterprise-auth.md#left-out)
leaves out. A hub serves one person or one organization. A person whose
work spans several GitHub owners, such as an employer's organization and
their own, reached through different GitHub accounts, is still one person:
one hub with one runner pool serves all of those owners. That is not a
multi-tenant hub, which serves unrelated organizations or several people
and stays out of scope.

What keeps the owners apart is the credential, not the hub. Each owner has
its own: an installation of the hub's one GitHub App on that owner, or a
token of that owner. A read, a registry read or a publication for a
repository uses its owner's credential and no other, each credential is its
own budget and breaker, and a repository whose owner has no credential is
refused when the configuration is read. Agent runs hold no forge credential
of any owner. The hub admits only the owners its configuration lists.

### 2026-12-20 · The recovery log is a SQLite file by default (v1.13)

Touches _Share storage behavior across databases_ in the
[hosted application amendment](#2026-12-16--hosted-application-and-managed-mode-v111)
and the recovery service in
[design/hub-application.md](../../design/hub-application.md#deployment-and-recovery).
The Hub's database is one SQLite file. Its
[recovery log](../../design/hub-storage/README.md#restore-and-transfer)
has one built adapter, which needs a PostgreSQL primary and a synchronous
standby. The design allowed another append service. The installed Hub
currently needs both servers, which is too much for one person or a
small team.

The maintainer accepted these limits on 2026-12-20:

- One disk is enough until a copy on a second disk exists, and a Hub is
  never started from a snapshot of a whole disk or virtual machine.
- Agents run where they cannot open the log.
- Every installation is provisioned fresh. No tool moves a log.

**The default log will be a second SQLite file beside the Hub, with no
database server.** It will implement the existing
[port](../../packages/hub/src/recovery-log/port.ts) and pass the port's
contract tests. Tests that damage a closed log will expect its earlier
refusal as a replaced file, instead of the code for the damaged entry.
The PostgreSQL adapter stays, chosen by configuration. PostgreSQL will be
offered to teams for both stores together
([#3584](https://github.com/jig-harness/jig/issues/3584),
[#3808](https://github.com/jig-harness/jig/issues/3808)).

A throw-away implementation was tested on 2026-12-20, on one Linux
machine with ext4 on a solid-state disk:

| Question                                  | Result                                                                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Can an old Hub write after a newer fence? | No, in 120 races, 60 of them with a process that was frozen and then woken. A process frozen while it holds the write lock makes the next start refuse until it ends.                       |
| Does an acknowledged entry survive?       | Yes, through 300 forced kills and 2,094 simulated states of the disk after a power cut. The simulation keeps what was synced and any part of the rest. With weaker syncing it lost entries. |
| What does an append cost?                 | 0.9 ms at the 95th percentile, against 3.1 ms for PostgreSQL with its standby on the same disk.                                                                                             |
| Which tested rollbacks stop a start?      | An older database or an older log. Copying both back as files also stops a start when the file checks are enabled.                                                                          |

Not tested: a real power cut, a network file system, a second physical disk,
and the installed program on this log. The test ran the Hub's own storage and
recovery code.

**What the file must enforce, because no server does:**

- Check the fence inside each write transaction and hold the write lock
  while signing.
- Use write-ahead logging with full synchronization, and read both
  settings back at start. Sync the directory after creating the file.
- Never create a missing log at start. Only provisioning creates one.
- Record the file's identity (inode and creation time) in the log, and
  its last own change in a note beside it. Refuse a moved, copied or
  replaced file at start, and stop a serving Hub at its next append or
  signature. Without these checks two Hubs served at once, and a copy
  written over an open log destroyed it. Mark the note before moving the
  write-ahead log into the main file, or a crash there looks like a copy.
- Refuse a network file system, and a file that another account owns or
  can open.
- Overwrite purged evidence and empty the write-ahead log after a purge.
  Deleted text otherwise stays in the file.
- Stop on a full disk, an input or output error, or a missing file, and
  name the cause and the file.

**What it gives up compared with PostgreSQL and a standby:**

- **Loss of the disk loses the log.** A database backup needs the log to
  be opened, so it cannot bring the Hub back alone. The operator starts a
  new instance, enrolls the hosts again and settles open work by hand.
- **A snapshot of the whole disk or virtual machine rolls back both files
  unnoticed.** With file checks disabled, the rollback test started with
  3 of 7 decisions. A whole-disk or virtual-machine snapshot also rolls
  back the file identity and change records, so the checks cannot detect
  it. The Hub could start work twice or accept a revoked host. The operator
  must never start a Hub from such a snapshot. The
  [recovery model](../../formal/hub/index.json) assumes an independent log.
- **The Hub's own account can rewrite the log.** The PostgreSQL writer role
  cannot change an entry. The separation of writer and operator is already
  weak there, because one account reads both connection files at start. In
  SQLite the running Hub will hold a handle without the operation that
  moves the fence, triggers will refuse changed entries, and the file will
  be private to the service account. This prevents mistakes, not a hostile
  process under that account. Agents must run where they cannot open it.
- **A disk that hangs also hangs the Hub**, without the adapter's 5-second
  limit. The Hub's own database has the same weakness today.

**A second copy will be optional and synchronous.** It will sit on another
disk, be synced before the answer, and stop the Hub when it fails, as a lost
standby does. A start will refuse a log that is behind its copy, so the copy
covers both the lost disk and the rollback of both files. It must not be part
of the same snapshot. Syncing a second file on the same test disk raised
append latency at the 95th percentile to 1.4 ms. A copy streamed afterwards
can lack the last acknowledged entries, so it will not count as protection. Until the copy
exists, the documentation must promise only: safe against crashes, power cuts
and a damaged or restored database, on one disk.

**Start fresh instead of moving a log.** Both engines compute the same entry
digests, and a log copied row by row from PostgreSQL verified in SQLite. A
supported move still needs a stop, a new fence, verification and tests. The
only installation will be provisioned anew, so none will be built.

**Alternatives.**

- **Keep PostgreSQL required.** Right for a team that already runs it. It
  costs a small installation two servers.
- **PostgreSQL for both stores.** Rejected for now. The Hub's storage makes
  each decision in a synchronous SQLite transaction, so all of it would
  change, and a personal Hub would still need a server. That both stores must
  be separate is no argument against it: the default has two stores as well,
  and two databases on one server survive the restore of one of them just as
  two files do. For a team it is the better target, which is why PostgreSQL
  will cover both.
- **An append-only text file.** Rejected: evidence must be erasable, and
  locking, torn writes and checks for duplicates would have to be rebuilt.
- **No separate log.** Rejected: restoring a backup would silently forget
  decisions.

**Reverses if** a second person or a customer depends on an installation
without a second copy, agents must run under the Hub's own account, or the
Hub must run on two machines at once.

### 2026-12-16 · Remaining App-covered tick reads served from the hub (v1.12)

Completes the move of tick reads outside the world view settled in
[v1.7](#2026-12-08--routes-of-the-reads-outside-the-world-view-v17), under
the hub GitHub App's existing read-only permissions (still no Contents or
Organization Projects permission):

- **Park threads.** An active or thread-parked open pull request keeps its
  diff review comments (`reviewComment:<id>`, guarded by `reviewCommentsHeld`
  under the per-target fact cap) and each `thread:<id>` fact carries its first
  comment's REST database id (`rootCommentId`), read inside `HubWorldThreads`
  at 1 GraphQL point per page. `pull_request_review_comment` replies and edits
  apply directly when `reviewCommentsHeld` is true; new root comments and
  deletions apply and mark the pull request for reconciliation; and
  `pull_request_review_thread` deliveries preserve `rootCommentId`. An
  enrolled tick reads parked review threads from the hub's copy without
  calling `/pulls/{n}/comments` or `node(id:)`, while still verifying
  candidate answer authors' repository write permissions under the host's own
  credential. Any thread holding a non-bot comment whose author association
  in the hub's copy is not vouched (`OWNER`, `MEMBER`, `COLLABORATOR`) is
  omitted and read directly on the forge.
- **Reviewer-failure check runs and reviews.** In `review_object` mode,
  reviewer-failure recovery reads the head's check runs and submitted reviews
  from the hub's copy (already kept since
  [v1.8](#2026-12-09--drive-passes-read-their-pull-request-through-the-hub-v18))
  before falling back to `/commits/{sha}/check-runs` and `/pulls/{n}/reviews`.
- **Plan merge proofs.** The hub lists changed files (`files`) for merged
  pull requests as well as open ones, without re-reading the header after the
  listing (a merged pull request is immutable) and reusing a previously held
  complete listing on later reads of the same merge. During observe,
  execution-plan conflict edges read linked pull-request views and merge
  proofs (`mergedAt`, `baseRef`, complete `files`) from already-fetched copies
  or an on-demand `read` before falling back to `gh pr view` and
  `/pulls/{n}/files`, without persisting hub-served proofs into local
  `merge_facts`. Launch-time `freshParentHold` reads live on the forge and
  caches only directly verified proofs.
- **Pickup-condition liveness.** `pr-merged` pickup holds read pull-request
  liveness (`open`, `cleared`, `closed-unmerged`) from already-fetched copies
  or an on-demand `read` before falling back to
  `GET /repos/{owner}/{repo}/pulls/{n}`. On `--apply`, terminal states
  (`cleared`, `closed-unmerged`) are confirmed live on the forge at use before
  a hold is settled or removed.

Every read an enrolled dispatcher still keeps direct while the hub answers:

- **Checks at use and fence read-backs:** launch-time fresh reads (`drive`,
  `followup`, `pickup`), claim writes and read-backs, label-projection
  freshness re-reads, the board read (which grants or withdraws the readiness
  label beside reading `.config/jig.yaml`), release pre-write tag checks
  (hand-off before opening a tracker item, steward before re-running failed
  release jobs), and an explicit `jig:rearm` request's fresh thread-resolution
  check.
- **Clone Git reads (zero API quota, no App Contents permission):**
  `.config/jig.yaml`, the change-area catalog, base branch heads, and release
  tags read through the checkout's clone (`git fetch` and `git ls-remote`).
- **Host-credential identity and author permission checks:** the host's own
  forge login ([ADR-0028](ADR-0028-a-person-profile-stays-on-the-host.md))
  and repository collaborator write-permission verification for candidate
  coordination or park-answer authors under the host's credential.
- **Tracker queues outside the hub's scope:** GitHub Issues queues that name
  a project board (no Organization Projects permission) and Jira queues
  (until a service account is provisioned).
- **Historical pull-request body search:** execution-plan conflict edges'
  `gh pr list --state all --search` across full repository history beyond the
  hub's 7-day closed-work retention, and tracker issue-comment reads for
  linked-PR discovery.
- **Untrusted-association park threads and fallback:** any park thread
  holding a non-bot comment with an untrusted author association in the hub's
  copy, and any read the hub does not answer or cannot serve whole and
  current (within the host's fallback share).

### 2026-12-16 · Hosted application and managed mode (v1.11)

**Keep the hub optional outside managed scope. Require it for automation.**
A person can run the local harness (`do-item`, `drive-pr` and other skills)
directly on unmanaged work. In [managed mode](../../GLOSSARY.md#managed-mode) one hub
schedules work for at least one dispatcher. The default installation
[attaches one dispatcher](ADR-0011-the-dispatcher-targets-orca-first.md)
on the hub machine. A team can also use remote dispatchers. This gives
every automated task one history and one authority, at the cost of
pausing automation during outages.

**One [hub instance](../../GLOSSARY.md#hub-instance) per deployment at cutover.**
An instance belongs to a person or organization. Its stable identity
defines the [trust boundary](../../design/hub-data.md#instance-boundaries)
across teams, forge organizations and tracker workspaces. Bind operations
to the authenticated instance before selecting storage. Keep keys, grants,
queues, cursors, receipts and recovery state separate. Test two instances
with identical local identifiers. Neither may act on the other's work.
Each shared source repository or tracker item needs one owner-controlled
[authority binding](../../design/hosted-hub.md#who-may-publish) across
instances. Serialize first activation at that source, verify the binding
before admission and require a fenced, drained transfer to change it.
A future service could route each instance to its own database. Hosting unrelated instances together
requires a separate decision.

**Share storage behavior across databases.** Use embedded SQLite at
cutover. PostgreSQL for managed databases and larger teams is the first
infrastructure priority afterward. The [database design](../../design/hub-data.md#database-design)
covers both before implementation. Define one logical model and named,
atomic changes through [`StoragePort`](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/storage.ts).
Both engines run the same operations, and one place holds what PostgreSQL
needs in other words, as
[v1.20](#2026-12-23--postgresql-runs-the-same-storage-operations-v120)
decided in place of separate implementations. Keep the portability gate and
register each table under [ADR-0013](ADR-0013-records-not-a-daemon.md). Verify
the same safety rules and replay the same cases on each engine, including
[contention](../../design/hub-data.md#benchmark-profiles) in one work
partition per instance. Serverless deployment remains optional and
requires its own design. Verify each driver's transaction and recovery
behavior before sharing an implementation.

**Release the hub independently of agent installations.** One
[hub version](ADR-0004-change-notes-released-after-the-merge.md) covers the
server, app, dispatcher and private integration runtime. Build the web
and mobile app separately, preserving the
[reproducible dashboard build](ADR-0001-bun-typescript-toolchain.md).
The hub initially includes and serves the app. It runs in the browser.
Keep storage libraries and migrations with the server.

Each [installation](../../design/hosted-hub.md#what-each-installation-includes)
takes only the components it needs from the tested set. A dashboard
update can reuse the same dispatcher, integration runtime, harness
and [plugin](ADR-0002-the-plugin-is-its-directory.md) by digest.
A remote host adds only the dispatcher to its local tools. Both
attached and remote dispatchers keep their own credentials and state.

A new pull request must appear while every dispatcher is offline. The
[hosted hub](../../design/hosted-hub.md) may serve the dashboard and its
web API directly from a [stored inventory](../../design/hub-data.md).
The hub may maintain derived views and deliver changes and removals to
authorized viewers. Host reports describe execution and retain their own
age. The forge and tracker remain authoritative for their facts.

Expose a webhook route only to senders that need one. A fully private
deployment can install the [integration runtime](../../design/hub-interfaces.md#external-sources-and-chat)
separately. It polls with read-only source access and can submit observations
only for its assigned namespace. It has no execution or approval rights.

The hub may send signed [webhook notifications](../../design/hub-interfaces.md)
to explicitly registered destinations under its own service identity
through [governed transport](ADR-0021-outbound-calls-are-governed.md),
independently of dispatchers. An external receiver authorizes its own
actions and uses its own credentials for any tracker update. This grants
no right to impersonate a person, write to the forge or tracker from
the hub, or run a [local procedure](ADR-0032-procedure-permissions.md).

**Bound concurrent work.** The [hosted runtime](../../design/hub-reliability.md)
supervises subscriptions, deliveries, jobs and renewals concurrently.
This reopens the choice declined in [Concurrency and failures](#concurrency-and-failures)
for the hosted hub and its dispatchers. Require an
[effect](../../GLOSSARY.md#effect) contract with validated inputs, typed
dependencies and failures, deadlines, cancellation and cleanup. Evaluate
the Effect library behind that contract subject to portability, packaging
and cancellation tests. Keep [ADR-0012](ADR-0012-failures-as-values.md)'s
`Outcome` at service boundaries and [governed transport](ADR-0021-outbound-calls-are-governed.md)
for outbound calls. This decision adds no package dependency.

At cutover replace the dispatcher's tick, repository turn and stage
defect boundaries with the supervised subscription, each target
evaluation and each task attempt respectively. Isolate lease renewals
and acknowledgements from task failures. Record defects and recover
from durable records before restarting the affected work.

**Managed work has one publication path.** A local command targeting
managed work must use the same checks as a dispatched task. Every entry
point checks the forge's protected [mode history](../../design/hosted-hub.md#who-may-publish)
by stable repository identity before publication. Keep that history
independent of the checkout, policy and hub backups. Require proof of
no prior enrollment or a drained, authorized removal at a higher
generation before allowing local publication. Uncertainty blocks action.

- The hub owns [requests](ADR-0014-addresses-are-derived-and-requests-are-records.md),
  task eligibility, attempts, leases, retry limits, stops and outcomes.
  In one transaction require the observed generation to be current and
  pending, record eligibility, blockers, offers and the next deadline,
  and clear the pending flag. Discard a stale evaluation in full.
  Use one [work partition](../../design/hub-data.md#storage-and-retention)
  per instance for coordinated work, replacing the [original partition
  rule](#sized-for-50-hosts-partitioned) for those records.
  Keep source facts and host reports separate. Serialize
  stops, replacement and permission consumption with the attempt,
  lease, source branch writer and shared tracker claim in that
  partition. Hold effects that would require independent authorities.
  Require a drained transfer before any split. Preserve reports as
  received. Lease
  expiry alone proves nothing about a process or an external write.
  A [resident dispatcher](ADR-0013-records-not-a-daemon.md) calls out
  for work. The host chooses accounts, keeps execution credentials and
  enforces local policy, capacity and checks at the source. A shared
  [slot lease](../../GLOSSARY.md#slot-lease) can limit capacity only.
  [Delegated merge](ADR-0030-delegate-merges-at-the-certified-head.md)
  remains the dispatcher's alone under its existing policy.
- Require current authority for every managed launch and write, including
  a live [owner lease](../../GLOSSARY.md#owner-lease) for owner duties.
  Pause new admissions on loss of contact or incompatible versions.
  This takes precedence over any pool allowance for offline starts.
  The hub's durable consumption of one permission irrevocably admits
  one operation. Record a possible start or send at that commit. The
  host hands off separately, once, only on the signed receipt in the
  original invocation. On a lost reply allow status checks only.
  Never reissue permission on replay. Keep exclusive ownership through
  pauses, lost replies and revocation until reconciliation. Refuse
  an operation if its destination cannot enforce a required condition
  atomically.
- Use a trusted publisher that rejects superseded attempts. Disable
  bypasses before switching. A check followed by an unrestricted push
  leaves a race. GitHub's expected head check for a merge does not verify
  a Jig attempt. Keep external claims and pull request ledger checkpoints
  until every writer uses the publisher and every reader understands the
  replacement. Only then may machine coordination move entirely to the hub.
  Keep people's decisions and the evidence required for review on their
  existing paths.

**Verify authority before use.** For [hosted protocols](../../design/hub-verification.md#which-rules-to-prove)
that depend on event order, check races within stated bounds in
[Quint](../../GLOSSARY.md#quint). For multi-step decisions that grant or
revoke authority, exclude competing writers, settle a decision or admit
an irreversible action, also prove the safety rules of the pure transitions
in [Lean](../../GLOSSARY.md#lean). Replay model cases against the real
implementation. Rerun the affected checks when any direct or indirect
dependency changes. [Retire a redundant unit test](../../design/hub-verification.md#which-tests-can-go)
only when proof and replay cover its assertion and still catch the same
fault. Keep tests of assumptions outside the models, including parsers
and actual handoffs.

**Make one [coordinated cutover](../../design/hosted-hub.md#changing-mode-and-recovering-authority).**
Retire independent dispatch and the enrolled dispatcher's offline
fallback together. Disable new launches, drain active work and undo
offline owner releases while peers can acknowledge revocation. Stop
previous timers and launchers. Reconcile external claims, ledger
checkpoints and outstanding effects. Preserve stops and retry limits.
Migrate pending work and unacknowledged results or explicitly reconcile
them before switching. Block on missing evidence. Snapshot the settled state, exclude old
writers and advance the [authority generation](../../GLOSSARY.md#authority-generation)
outside the backup cycle. Keep independently anchored
[replay evidence](../../design/hub-data.md#storage-and-retention) before
acknowledging consequential changes. Require the versioned state
change or a verified, independently retained immutable payload.
Block recovery on a gap or missing payload.
Install the [tested set](ADR-0004-change-notes-released-after-the-merge.md)
together. Require a fresh handshake and snapshot before resuming.
Any recovery that transfers authority requires the same drain,
reconciliation and a higher generation. Stay paused if the recovered
system cannot represent current work and authority records.

Require [fresh registration](../../design/hub-interfaces.md#registering-a-dispatcher)
at cutover, even for an attached dispatcher. Bind approval to verified
keys and scope. Require proof of the [host signing key](../../GLOSSARY.md#host-signing-key)
and a signed recovery epoch on every enrolled request, including reads
and renewals. After a restore, advance the epoch outside the restore
set before reopening access. Reject every earlier proof, even if never
presented. Retire bearer-only access. Keep the signed leave acknowledgement
after revocation specific to the old enrollment.

Support only the tested set. Check the [message versions](../../design/hub-interfaces.md#one-definition-for-each-message)
and capabilities of the app, dispatcher, integration runtime and
[local `jig` client](../../design/hub-interfaces.md#the-local-cli-as-a-hub-client).
Refuse mismatches before accepting work. Leave the work pending and
give reinstall instructions. Supporting mixed releases would require a
separate decision.

Test a disconnected writer resuming after reassignment, a restored
database, and a lost reply after a successful write. Verify that delayed
host reports cannot overwrite newer source facts. At cutover replace the
independent fallback test in Extraction with one proving an outage stops
new admissions while local work outside managed scope can continue.

### 2026-12-15 · Hub-native human sign-in, self-enrollment, contributor mode and host-owner feed scope (v1.10)

Reopens `§ When to reopen` (_"A team needs to sign in to the hub without a
private-network front"_) and touches the Decision's portable core, listener
isolation, enrollment, owner duties and source-feed visibility rules. Multi-contributor
teams operating 20 to 50 engineer workstations alongside headless repository
owner hosts need browser sign-in without requiring a shared private-network
front, self-service host enrollment without bottlenecking on an administrator
running `jig hub approve`, contributor dispatchers that never thrash repository
owner leases, and per-contributor `/feed` visibility that exposes each
engineer's own enrolled host without leaking teammates' private hosts. The full
design is
[design/hub-enterprise-auth.md](../../design/hub-enterprise-auth.md) (plan item
63):

- **Private-network fronts and hub-native sign-in coexist.** A team using a
  [private-network front](../../GLOSSARY.md) (`Tailscale Serve`, Cloudflare
  Access, or a trusted reverse proxy) keeps working unchanged with zero
  external identity provider required. Hub-native human sign-in is an opt-in
  mode (`front`, `hub`, or `both`) running on a dedicated `"auth"` listener
  separate from the front-authenticated `"feed"` socket; both feed the same
  normalized viewer principal and repository grant model. On the `"auth"`
  listener, client-supplied front identity headers (`Tailscale-User-Login`,
  `X-Jig-Viewer`, `Tailscale-App-Capabilities`) are ignored and identity comes
  exclusively from a verified `__Host-jig_session` cookie. Viewer keys are
  immutable (`github:<numeric-id>` or `oidc:<sha256(iss + "\0" + sub)>`),
  never mutable handles.
- **Hosts keep authority and their own credentials.** This amendment preserves
  the core boundary intact: the hub still mints no forge or tracker tokens for
  hosts, stores no OAuth access tokens after sign-in, keeps browser sessions
  outside enrollment backups, and makes no write on the forge or tracker on a
  person's behalf beyond the [chat bridge](../../GLOSSARY.md)'s one named
  exception
  ([ADR-0022](ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md)).
  Merging, answering parked decisions, and `jig send` stay with the person's
  own machine or browser
  ([ADR-0019](ADR-0019-the-dashboard-page-answers-as-the-person.md),
  [ADR-0023](ADR-0023-browser-actions-use-a-local-unlock.md)).
- **Portable `HumanAuthPort` in `plugin/hub/core/`.** Human sign-in sits
  behind a small port (`HumanAuthPort` in `plugin/hub/core/human-auth.ts`,
  wired into `HubPorts` alongside `ServingPort` and `OutboundPort` extensions
  for cookies and allowlisted HTTPS IdP requests) with zero `bun:` or `node:`
  imports and zero runtime globals, held to
  [`scripts/check-portability.ts`](../../scripts/check-portability.ts) and
  single-partition Drizzle SQLite discipline so it runs identically on the
  process adapter and the planned Cloudflare adapter. Every provider outbound
  call runs through `OutboundPort`
  ([ADR-0021](ADR-0021-outbound-calls-are-governed.md)) and Web Crypto.
  - **GitHub OAuth comes first**, serving zero-[IdP](../../GLOSSARY.md#idp)
    teams: the OAuth token authenticates the immutable GitHub user ID and is
    discarded immediately, while the hub's existing read-only GitHub App
    (`Metadata: read`) verifies live repository collaborator permissions
    against that numeric ID with zero new App permissions.
  - **[OIDC](../../GLOSSARY.md#oidc) (OpenID Connect) comes second**, serving
    enterprise identity providers (such as Okta, Microsoft Entra ID and Google
    Workspace) with portable HTTPS-only discovery, [JWKS](../../GLOSSARY.md#jwks)
    signature verification, fail-closed claims mapping and forge
    write-permission verification via a required mapped login claim for
    self-enrollment (the claim is mandatory whenever self-enrollment is
    enabled).
- **[Host self-enrollment](../../GLOSSARY.md#host-self-enrollment) verified by
  the IdP.** When explicitly enabled by hub settings, a contributor starts
  `jig hub join` with the independently obtained `--fingerprint` (verified
  against the pinned hub identity), signs in through `HumanAuthPort`, types the
  8-character join code, and confirms the displayed host ephemeral public-key
  fingerprint, pinned hub fingerprint and requested scope. The hub runs a fresh
  live write-permission check on each requested repository at both approval
  and redemption, enforces per-viewer and hub host caps atomically at
  approval and redemption, binds the self-enrolled host ID to `owner_viewer`
  (refusing conflicting manual or peer hosts with `409 host-conflict`), issues
  the single-use signed join grant scoped to the verified `HostScope`, records
  `owner_viewer` and `owner_eligible = 0`, and audits the act in
  `hub_enrollment_audit`. Pinned hub identity, 90-day credential rotation,
  `POST /v1/leave` (with a retryable local revocation intent until
  confirmed) and `jig hub revoke` remain intact.
- **[Contributor-only dispatcher](../../GLOSSARY.md#contributor-only-dispatcher)
  mode (`owner: false`, `serve[]`-only).** Contributor workstations enroll as
  `owner_eligible: false` by default and run with `owner: false` (or top-level
  `mode: contributor`), serving only the people listed in their local `serve[]`
  and never acquiring, renewing, or deadlocking repository
  [owner leases](../../GLOSSARY.md#owner-lease) (excluded from `release-owner
--to` and `release-owner --undo` acknowledgements); pickup, rearm, and
  follow-up candidates are filtered to `serve[]` identities rather than added
  to factory and pool lanes. Before self-enrollment is enabled, `hello`,
  `/v1/renew`, `readOwnerRecipient`, and `sealOwnerUndo` refuse
  `owner_eligible = 0` hosts. Headless owner hosts hold
  `owner_eligible: true` and run single-writer repository owner duties
  (notices, labels, board writes, steward, reflection findings, `epic-accept`,
  and Reactive Remediation in
  [design/reactive-remediation.md](../../design/reactive-remediation.md)).
- **[Host-owner-scoped visibility](../../GLOSSARY.md#host-owner-scoped-visibility)
  on `/feed`.** `hub_viewer_grants` extends beyond repository-only `public`
  facts and global `fleet: true` with a tri-state `fleetScope` (`none`,
  `owned`, `all`), a `source` column (`settings`, `github-oauth`, `oidc`), and
  persisted [grant revisions](../../GLOSSARY.md#grant-revision) carried in
  stateless feed cursors for [scope invalidation](../../GLOSSARY.md#scope-invalidation).
  An authenticated contributor receives `fleet` and `machine` facts (capacity,
  accounts, walls, tick receipts and workspace paths) for their own enrolled
  hosts beside shared repository `public` work, with field-level scrubbing
  across every `/feed` operation (`hello`, `snapshot`, `changes`, `log.rows`,
  `receipt.get`, `thread.get`, `projections`, and `health.feeds`) so no peer's
  private host leaks — fitting the Relay dashboard's Work and Health views
  directly.
- **Listener isolation and operational bounds.** `/webhooks/` remains isolated
  on its own listener and public webhook tunnel; the `"auth"` listener stays
  separate from both `/webhooks/` and the front-authenticated `"feed"` socket,
  and `/v1/` never accepts human session cookies. Compromised-laptop blast
  radius stays bounded by `HostScope`, collision-proof host IDs,
  `owner_eligible: false`, per-host read-through quotas, instant host and
  session revocation, and zero hub-minted forge tokens. Simultaneous
  multi-laptop connectivity loss is throttled with full-jitter exponential hub
  reconnect backoff, signed `error.retryMs` load shedding, and tiered fallback
  budgets (`budget-counts-v2`) that protect owner hosts on shared quotas.
- **Standing decisions preserved (`ADR-0013` and `ADR-0028`).**
  [ADR-0013](ADR-0013-records-not-a-daemon.md#when-to-reopen) explicitly names
  _"a second person acts through a host's dashboard, or needs a scope Jig
  itself keeps rather than one a private-network front's grant carries"_ as a
  reopening condition answered by _"a small control-plane service with a
  database, which the hosts write to and a person reads"_ decided in ADR-0016.
  Accordingly, ADR-0013 stays unchanged: host-local dashboards still keep no
  human accounts or sessions, hub-managed viewer sessions and grants live in
  the hub's directory partition, and every new hub SQLite table registers in
  `plugin/shared/records/registry-hub.ts` under ADR-0013's records-registry
  gate. [ADR-0028](ADR-0028-a-person-profile-stays-on-the-host.md) also stays
  intact: no `$JIG_HOME/person.yaml`, routine, time zone, quiet hours or
  `priorities.local.yaml` is synced to the hub. Besides viewer authorization
  and host-ownership metadata, the hub holds the one individual priorities
  record that its owner hands over with a command.

### 2026-12-14 · Reorder claims and owner leases ahead of the Cloudflare adapter (v1.9)

Touches the Decision's adapter build order, owner-duty list and the
pre-wave measurement's status: the measurement
([#1459](https://github.com/jig-harness/jig/issues/1459)) was taken and
the first wave is built, with its live acceptance week
([#1471](https://github.com/jig-harness/jig/issues/1471)) open. Claims,
renewable leases, restart quarantine, owner leases and silent-host
detection move ahead of the Cloudflare Workers and Durable Objects
adapter, built directly on the portable core and the process adapter
(`jig hub serve`):

- **Claims and owner leases come ahead of the Cloudflare adapter.**
  Multi-host coordination — hub-fronted `SharedRecords` claims, pickup
  claims, renewable leases, 6-minute startup and restore quarantine,
  repository owner leases with a non-rollbackable disable record, and
  silent-host detection — is built directly on the portable core and the
  process adapter before the second runtime adapter. The Cloudflare
  adapter moves after the claims and owner-leases wave.
- **Portability stays mechanically enforced.** Reordering the second
  adapter does not relax the runtime boundary:
  [`scripts/check-portability.ts`](../../scripts/check-portability.ts)
  continues to guard `plugin/hub/core/` and `plugin/hub/storage/`, every
  new table keeps single-partition Drizzle SQLite discipline, and the
  owner-disable store sits behind a dedicated port (`DisableRecordPort`)
  implemented outside backup on the process adapter and ready for a
  key-value namespace on a serverless adapter.
- **Parallel progress with first-wave acceptance.** Work on the claims
  and owner-leases wave proceeds in parallel with the first wave's live
  acceptance week ([#1471](https://github.com/jig-harness/jig/issues/1471)),
  while first-wave correctness tails
  ([#3090](https://github.com/jig-harness/jig/issues/3090),
  [#1899](https://github.com/jig-harness/jig/issues/1899)) are fixed
  alongside.
- **The owner-lease duty gate includes `epic-accept`.** The
  non-repeatable owner duties gated on a live hub owner lease include
  `epic-accept` alongside notices, labels, board writes, the steward and
  reflection findings, aligning with
  [design/epic-delivery.md](../../design/epic-delivery.md#outbound-budget-adr-0021-and-owner-host-multi-host-deduplication).

### 2026-12-09 · Drive passes read their pull request through the hub (v1.8)

Touches the Decision's change feed and the rules it keeps. A drive pass on
an enrolled host reads its own pull request through the hub's `read`, and
reads the forge as it would without a hub wherever the hub cannot serve:

- **The watch credential reads pull requests.** Beside `changes`, it may
  call `read` for pull requests within the host's scope, and for no other
  target. It still cannot report, claim or renew, and the host credential
  stays out of sessions.
- **One read an evaluation, inside the active bound.** A polling
  evaluation asks for its pull request confirmed within the hub's active
  bound, 10 minutes, and takes from the copy each family it holds whole and
  current: the header with its mergeability, the head's check runs and
  statuses, the reviews and the conversation comments. A copy the hub held
  at its limits, older than the bound or absent, and a hub that does not
  answer or refuses, send the whole evaluation to the forge; a family the
  copy holds only in part is read on the forge.
- **Waits only.** An evaluation the copy serves answers only a wait for
  the reviewer that the change feed can end; whether the forge shows a push
  is the forge's to answer. Where it would enumerate the work or check the
  pull request again before a terminal claim, the evaluation is gathered
  again from the forge, so every verdict that ends a wait, and every read
  that guards a write, rests on the forge. A comment or review from the copy is
  trusted by its author's login, as one listed on the forge is; the copy's
  author association is never read. A hub that lies can make a pass wait,
  never end its wait.
- **An allowance of its own.** A host's passes read through to the forge
  within 10 read-throughs a minute among them, beside the host's 30, so
  passes cannot spend the host's reads.
- **The facts a pass judges by.** The hub keeps a check run's app, title
  and times, a review's commit, time and text, a status's description, and
  a mergeability's merge state and the base commit it was computed for. A
  copy written before the hub kept a field is not served for its family
  until the hub reads it again.

Each evaluation is counted on the host's outbound ledger as served from the
copy or read on the forge, with why, and the hub counts the targets it
answers by caller. The drive-pr status probe's tests hold the reads against
a fake hub that serves, goes stale, holds its read at its limits and does
not answer
([design/control-plane.md § The change feed](../../design/control-plane.md#the-change-feed)).

### 2026-12-08 · Routes of the reads outside the world view (v1.7)

Touches the 2026-12-07 list of reads an enrolled dispatcher keeps. Each
read outside the world view has one of these routes:

- **Refs and files through the clone.** One listing of the clone's remote
  answers every branch tip and tag of a repository for the tick: the base
  branch heads that serialization and a stopped drive's conflict compare
  against, and the release tags the release station waits for. The
  change-area catalog is fetched as the configuration file is. When the
  clone cannot be trusted to reach the forge itself, the host reads them
  on the forge.
- **From the hub's copy.** The hub's thread inventory counts each served
  pull request's unresolved threads for the thread samples. The hub lists
  an open pull request's changed files at its head, under the App's Pull
  requests permission, and keeps a listing only when the pull request
  still names the same head, base branch and base commit after the last
  page. Serialization reads it from the copy where it is whole, at the head,
  base branch and base commit the copy holds, and the base branch's live
  tip is still that base commit; otherwise the host lists the files on the
  forge.
- **Checks at use.** The board read grants or withdraws the readiness label
  from facts read on a pull request's head, and reads the configuration
  file at the default branch's head in the same query. A release hand-off
  reads its tag before it opens its tracker item, and the steward before
  it re-runs a release's failed jobs. These stay forge reads.
- **Direct until each moves to the hub.** Park threads, reviewer-failure
  check runs, plan merge proofs and pickup-condition liveness move to the
  hub in that order, the order of the cost the outbound-call ledger
  measures for each, and stay forge reads until then. A park thread holding
  a comment whose author's association in the hub's copy is not trusted
  stays a forge read after its move, as the drive ledgers' comments do.

None of these routes needs a permission beyond the App's: it has no
Contents permission.

### 2026-12-07 · Reads an enrolled dispatcher keeps (v1.6)

While the hub answers, an enrolled dispatcher still makes these reads:

- **GitHub Issues queues that use project boards.** The hub's GitHub App
  uses repository permissions only. Organization Projects permission
  cannot be scoped to the installed repositories. Revisit this choice
  when a served team needs the hub to serve its board queue.
- **Jira queues.** The approved service account has read access only to
  the served projects. Provision it when a team asks the hub to serve
  its Jira queue, then move that queue's reads to the hub.
- **Forge login.** The host reads and keeps its login until its credential
  changes. Any move of this read would require revisiting
  [ADR-0028](ADR-0028-a-person-profile-stays-on-the-host.md), which keeps
  credential-derived information on the host.
- **Configuration, branch tips, tags and the change-area catalog.** The
  host reads these with Git through its checkout's clone. These forge
  reads spend no API quota. The App has no Contents permission. Revisit
  the split if the App is approved to read those refs and files.
- **Fence read-backs and checks at use.** The host reads back its claims
  and checks each fact that gates a write on the system where it writes.
- **Reads the hub cannot serve.** The host reads within its fall-back
  share when the hub does not answer or cannot supply a complete,
  current copy. Reads outside the world view that stay direct after
  their routes are settled must be named here.

The hub is the intended reader for Linear and board-less GitHub Issues
queues. Other reads outside the world view move to the hub where the
App's existing permissions cover them, in order of measured cost.

### 2026-12-04 · Drive passes join the change feed whatever their share (v1.5)

Touches the Decision's change feed. Drive passes wait on the change feed
from the first wave, whatever drive polling's share of the busiest shared
credential's spend. The measurement before the first wave still records
that share, as a number to track rather than a condition of the step.
A woken drive reads only the kinds that moved when its waiting cache can
reuse the report it held. Otherwise it reads in full. A drive polls once
when its wait reaches the backoff ceiling because a reviewer run can stall
without moving anything carried by the feed, and polls as it would without a
hub when the feed does not answer. Each host counts the polls
its drive passes did not make, per repository and day, against the
drive's base poll interval, and sends the count in its `report` to a hub
that accepts it, so the saving is measured on the hosts' ledgers apart
from the hub's own spend.

The drive-pr status probe's tests hold it against a fake hub and with no
hub ([design/control-plane.md § The change feed](../../design/control-plane.md#the-change-feed)).
