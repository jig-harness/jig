# Hosted hub operation catalog

This catalog lists every protocol operation in both directions across all seven
participant boundaries of the [hosted hub](../hosted-hub.md). Each operation
has a stable reference identifier (`OP-<GROUP>-<NN>`) cross-referenced by the
machine-checked operation registry ([schemas/registry.json](schemas/registry.json)),
the [verification matrix](verification-matrix.md), the
[ordering and recovery rules](ordering-and-recovery.md), the
[transition traces](traces.md), the
[TypeBox blueprint](typebox-blueprint.md) and the strict JSON Schemas under
`schemas/`.

## Catalog sub-chapters

| Boundary group | Reference prefix | Sub-chapter |
| --- | --- | --- |
| 1. Identity and management | `OP-ID-*` | [catalog-identity-and-sources.md](catalog-identity-and-sources.md#boundary-1-identity-and-management) |
| 2. Source systems and hub | `OP-SRC-*` | [catalog-identity-and-sources.md](catalog-identity-and-sources.md#boundary-2-source-systems-and-hub) |
| 3. Dashboard, CLI and MCP | `OP-VIEW-*` | [catalog-identity-and-sources.md](catalog-identity-and-sources.md#boundary-3-dashboard-cli-and-mcp) |
| 4. Hub and dispatcher | `OP-HOST-*` | [catalog-host-and-worker.md](catalog-host-and-worker.md#boundary-4-hub-and-dispatcher) |
| 5. Plugin, harness and worker | `OP-WORK-*` | [catalog-host-and-worker.md](catalog-host-and-worker.md#boundary-5-plugin-harness-and-worker) |
| 6. Consequential actions | `OP-EFF-*` | [catalog-effects-and-extensions.md](catalog-effects-and-extensions.md#boundary-6-consequential-actions) |
| 7. Extensions | `OP-EXT-*` | [catalog-effects-and-extensions.md](catalog-effects-and-extensions.md#boundary-7-extensions) |

## Field definitions

Every operation entry in the sub-chapters specifies these mandatory fields:

- **ID & Kind / Version:** Stable `OP-*` reference ID, Layer 2 `kind` (or local
  invocation / external route name) and schema version `v`.
- **Disposition & Scope:** One of `retained`, `replaced`, `new`, or `retired`,
  and whether it ships at `cutover` or is deferred to `later`.
- **Idempotency Class:** One of the five closed `idempotencyClass` categories in
  [ordering-and-recovery.md § Protocol idempotency classes](ordering-and-recovery.md#protocol-idempotency-classes):
  `read-idempotent`, `state-idempotent`, `keyed-replay`, `at-most-once-no-retry`,
  or `local-one-use-handoff`.
- **Owner:** Component that defines the schema and publishes its generated
  [Jig Protocol](../../plugin/protocol/README.md) chapter (`hub`, `harness`,
  `dispatcher`, `external-adapter`).
- **Sender → Recipient & Audience:** Direction of the call or event and the
  isolated audience surface (`host`, `feed`, `auth`, `webhooks`, `local`,
  `outbound`, `internal`).
- **Hub instance & Subject / Occurrence:** How the authenticated
  [hub instance](../../GLOSSARY.md#hub-instance) is bound and which target or
  [occurrence identity](../../GLOSSARY.md#occurrence-identity) the operation
  acts upon.
- **Permission & Preconditions:** Required grant, capability, role, sequence
  check or source binding that must hold before admission.
- **State transition & Durable decision point:** Exact storage/state change and
  the single serialized atomic commit point at which the operation becomes
  authoritative (including independent write-ahead recovery log ordering).
- **Allowed effects:** What side effects the sender or recipient may perform
  after the reply (and what it may never infer).
- **Transport / Route & Proof:** Listener, HTTP method and path (or local
  `stdin`/`stdout`), request authentication proof and reply signature/binding.
- **Limits, Timeouts & Retries:** Body byte cap, batch/rate limits, unit
  deadline and safe retry/idempotency rule.
- **Coded failure modes:** Closed set of lowercase hyphenated error codes from
  [README.md § Coded failure catalog](README.md#coded-failure-catalog).

## Master operation index

### Boundary 1: Identity and management

| ID | Kind / Verb | Disposition | Scope | Idempotency | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- | --- |
| `OP-ID-01` | `epoch.fetch` | `new` | `cutover` | `read-idempotent` | Host / Integration → Hub | `POST /v1/epoch` (`host` bounded lane) |
| `OP-ID-02` | `join.start` | `replaced` | `cutover` | `at-most-once-no-retry` | Host / Integration → Hub | `POST /v1/join` (`host`) |
| `OP-ID-03` | `join.approve` | `replaced` | `cutover` | `state-idempotent` | Operator → Hub server CLI | Local server admin CLI |
| `OP-ID-04` | `join.status` | `retained` | `cutover` | `read-idempotent` | Host / Integration → Hub | `POST /v1/join-status` (`host`) |
| `OP-ID-05` | `join.redeem` | `replaced` | `cutover` | `at-most-once-no-retry` | Host / Integration → Hub | `POST /v1/join-redeem` (`host`) |
| `OP-ID-06` | `host.hello` | `replaced` | `cutover` | `state-idempotent` | Host / Integration → Hub | `POST /v1/hello` (`host`) |
| `OP-ID-07` | `credential.refresh` | `replaced` | `cutover` | `keyed-replay` | Host / Integration → Hub | `POST /v1/refresh` (`host`) |
| `OP-ID-08` | `host.leave` | `new` | `cutover` | `state-idempotent` | Host / Integration → Hub | `POST /v1/leave` (`host`) |
| `OP-ID-09` | `admin.revoke` | `replaced` | `cutover` | `state-idempotent` | Operator → Hub server CLI | Local server admin CLI |
| `OP-ID-10` | `policy.sync` | `new` | `cutover` | `keyed-replay` | Owner Dispatcher → Hub | `POST /v1/policy/sync` (`host`) |
| `OP-ID-11` | `mode.verify` | `new` | `cutover` | `read-idempotent` | Dispatcher / Harness / Hub → Source Registry | Governed forge/tracker read |
| `OP-ID-12` | `health.check` | `retained` | `cutover` | `read-idempotent` | Viewer / CLI / Host → Hub | `GET /health` (`feed`/`auth`), `POST /v1/health` (`host`) |
| `OP-ID-13` | `viewer.token.manage` | `new` | `cutover` | `at-most-once-no-retry` | Viewer / Operator → Hub | `POST /feed/tokens/{issue,refresh,revoke,list}` (`feed`/`auth`) & admin CLI |
| `OP-ID-14` | `admin.stop-release` | `new` | `cutover` | `keyed-replay` | Operator → Hub server CLI | Local server admin CLI (`admin.stop`, `admin.release`) |
| `OP-ID-15` | `hub.version` | `new` | `cutover` | `read-idempotent` | Viewer / CLI → Hub | `POST /feed/version` (`feed`/`auth`) |

### Boundary 2: Source systems and hub

| ID | Kind / Verb | Disposition | Scope | Idempotency | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- | --- |
| `OP-SRC-01` | `webhook.github` | `retained` | `cutover` | `state-idempotent` | GitHub → Hub | `POST /webhooks/github` (`webhooks`) |
| `OP-SRC-02` | `webhook.linear` | `retained` | `cutover` | `state-idempotent` | Linear → Hub | `POST /webhooks/linear` (`webhooks`) |
| `OP-SRC-03` | `source.github.read` | `retained` | `cutover` | `read-idempotent` | Hub → GitHub API | Governed outbound HTTPS (`ADR-0021`) |
| `OP-SRC-04` | `source.linear.read` | `retained` | `cutover` | `read-idempotent` | Hub → Linear API | Governed outbound HTTPS (`ADR-0021`) |
| `OP-SRC-05` | `tracker.observed` | `new` | `cutover` | `keyed-replay` | Integration Runtime → Hub | `POST /v1/intake/tracker` (`host`) |
| `OP-SRC-06` | `forge.observed` | `new` | `cutover` | `keyed-replay` | Integration Runtime → Hub | `POST /v1/intake/forge` (`host`) |
| `OP-SRC-07` | `ci.observed` | `new` | `cutover` | `keyed-replay` | Integration Runtime / CI Adapter → Hub | `POST /v1/intake/ci` (`host`) |
| `OP-SRC-08` | `intake.inventory` | `new` | `cutover` | `keyed-replay` | Integration Runtime ↔ Hub | `POST /v1/intake/inventory/{start,submit}` (`host`) |

### Boundary 3: Dashboard, CLI and MCP

| ID | Kind / Verb | Disposition | Scope | Idempotency | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- | --- |
| `OP-VIEW-01` | `viewer.hello` | `replaced` | `cutover` | `read-idempotent` | App / CLI / MCP → Hub | `POST /feed/hello` (`feed`/`auth`) |
| `OP-VIEW-02` | `viewer.snapshot` | `replaced` | `cutover` | `read-idempotent` | App / CLI / MCP → Hub | `POST /feed/snapshot` (`feed`/`auth`) |
| `OP-VIEW-03` | `viewer.changes` | `replaced` | `cutover` | `read-idempotent` | App / CLI / MCP ↔ Hub | `POST /feed/changes` 30s poll (`feed`/`auth`) |
| `OP-VIEW-04` | `work.list` | `new` | `cutover` | `read-idempotent` | App / CLI / MCP → Hub | `POST /feed/work/list` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-05` | `work.show` | `new` | `cutover` | `read-idempotent` | App / CLI / MCP → Hub | `POST /feed/work/show` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-06` | `feed.watch` | `new` | `cutover` | `read-idempotent` | CLI `jig hub watch` ↔ Hub | `POST /feed/changes` + JSON Lines stdout (`feed`) |
| `OP-VIEW-07` | `feed.receipt.get` | `retained` | `cutover` | `read-idempotent` | App / CLI / MCP → Hub | `POST /feed/receipt/get` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-08` | `feed.thread.get` | `retained` | `cutover` | `read-idempotent` | App / CLI / MCP → Hub | `POST /feed/thread/get` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-09` | `work.retry` | `new` | `cutover` | `keyed-replay` | App / CLI / MCP → Hub | `POST /feed/requests/retry` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-10` | `work.hold` | `new` | `cutover` | `keyed-replay` | App / CLI / MCP → Hub | `POST /feed/requests/hold` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-11` | `work.release` | `new` | `cutover` | `keyed-replay` | App / CLI / MCP → Hub | `POST /feed/requests/release` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-12` | `work.stop` | `new` | `cutover` | `keyed-replay` | App / CLI / MCP → Hub | `POST /feed/requests/stop` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-13` | `request.show` | `new` | `cutover` | `read-idempotent` | App / CLI / MCP → Hub | `POST /feed/requests/show` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-14` | `browser.personal.write` | `retained` | `cutover` | `at-most-once-no-retry` | Browser / Person → Forge / Tracker | Direct HTTPS (`ADR-0019` / `ADR-0023`) |
| `OP-VIEW-15` | `host.capacity` | `new` | `cutover` | `read-idempotent` | App / CLI / MCP → Hub | `POST /feed/fleet/hosts` (`feed`/`auth`) & `POST /mcp` |
| `OP-VIEW-16` | `merge.wish` | `new` | `later` | `keyed-replay` | App → Hub | `POST /feed/merge/wish` (`feed`/`auth`) |
| `OP-VIEW-17` | `merge.withdraw` | `new` | `later` | `keyed-replay` | App → Hub | `POST /feed/merge/withdraw` (`feed`/`auth`) |
| `OP-VIEW-18` | `merge.show` | `new` | `later` | `read-idempotent` | App → Hub | `POST /feed/merge/show` (`feed`/`auth`) |
| `OP-VIEW-19` | `work.publication.decide` | `new` | `cutover` | `keyed-replay` | App → Hub | `POST /feed/work/publication/decide` (`feed`/`auth`) |
| `OP-VIEW-20` | `work.publication.show` | `new` | `cutover` | `read-idempotent` | App → Hub | `POST /feed/work/publication/show` (`feed`/`auth`) |
| `OP-VIEW-21` | `work.dispatch` | `new` | `cutover` | `keyed-replay` | App → Hub | `POST /feed/work/dispatch` (`feed`/`auth`) |
| `OP-VIEW-22` | `work.answer` | `new` | `cutover` | `keyed-replay` | App → Hub | `POST /feed/work/answer` (`feed`/`auth`) |

Repair-round publication binds the prepared patch and replies to the round's
pull request, head and the base commit it was offered for. A
conflict-resolution round pushes its merge when the base branch advanced
while still containing that merged base commit and the pull request's head and
policy facts still match, asking for fresh checks; only a pull request that
still conflicts then starts another conflict round. A moved head, retargeted
pull request or rewritten base branch is refused, and changed gating policy
facts are rechecked before publication. The viewer sees the round's assigned
threads or failed checks. A
conflict round identifies edits outside the conflict and the files kept
wholesale from either parent. Its diff compares the result with the pull
request's head. The Hub checks the decision before admitting each push or
thread write. Withdrawal ends at the first consumption.

### Boundary 4: Hub and dispatcher

| ID | Kind / Verb | Disposition | Scope | Idempotency | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- | --- |
| `OP-HOST-01` | `host.feed` | `replaced` | `cutover` | `read-idempotent` | Hub → Dispatcher (via poll) | `POST /v1/feed` 30s poll (`host`) |
| `OP-HOST-02` | `host.ack` | `new` | `cutover` | `state-idempotent` | Dispatcher → Hub | `POST /v1/ack` or piggybacked (`host`) |
| `OP-HOST-03` | `host.status` | `replaced` | `cutover` | `state-idempotent` | Dispatcher → Hub | `POST /v1/status` or attached (`host`) |
| `OP-HOST-04` | `work.claim` | `new` | `cutover` | `keyed-replay` | Dispatcher → Hub | `POST /v1/work/claim` (`host`) |
| `OP-HOST-05` | `lease.renew` | `replaced` | `cutover` | `state-idempotent` | Dispatcher → Hub | `POST /v1/lease/renew` (`host`) |
| `OP-HOST-06` | `lease.release` | `new` | `cutover` | `state-idempotent` | Dispatcher → Hub | `POST /v1/lease/release` (`host`) |
| `OP-HOST-07` | `work.result` | `new` | `cutover` | `keyed-replay` | Dispatcher → Hub | `POST /v1/work/result` (`host`) |
| `OP-HOST-08` | `world.read` | `retained` | `cutover` | `read-idempotent` | Dispatcher → Hub | `POST /v1/read` (`host`) |
| `OP-HOST-09` | `owner.lease.acquire` | `replaced` | `cutover` | `keyed-replay` | Owner Dispatcher → Hub | `POST /v1/owner/acquire` (`host`) |
| `OP-HOST-10` | `duty.notice` | `replaced` | `cutover` | `keyed-replay` | Hub → Owner Dispatcher → Source / Chat | `duty.offered` (`notice`) + `effect.*` |
| `OP-HOST-11` | `duty.labels` | `replaced` | `cutover` | `keyed-replay` | Hub → Owner Dispatcher → Forge | `duty.offered` (`labels`) + `effect.*` |
| `OP-HOST-12` | `duty.board` | `replaced` | `cutover` | `keyed-replay` | Hub → Owner Dispatcher → Tracker | `duty.offered` (`board`) + `effect.*` |
| `OP-HOST-13` | `duty.steward` | `replaced` | `cutover` | `keyed-replay` | Hub → Owner Dispatcher → Worker / Source | `duty.offered` (`steward`) + `effect.*` |
| `OP-HOST-14` | `duty.reflection` | `replaced` | `cutover` | `keyed-replay` | Hub → Owner Dispatcher → Worker / Store | `duty.offered` (`reflection`) + `effect.*` |
| `OP-HOST-15` | `duty.epic-accept` | `replaced` | `cutover` | `keyed-replay` | Hub → Owner Dispatcher → Worker / Source | `duty.offered` (`epic-accept`) + `effect.*` |
| `OP-HOST-16` | `duty.maintenance` | `replaced` | `cutover` | `keyed-replay` | Hub Evaluator ↔ Owner Dispatcher | `duty.offered` (follow-up, progress-review, conflict-rate-refresh, red-base-check, release-tag) |
| `OP-HOST-17` | `host.gc.candidates` | `new` | `cutover` | `read-idempotent` | Hub → Dispatcher | `POST /v1/gc/candidates` (`host`) |
| `OP-HOST-18` | `legacy.retired` | `retired` | `cutover` | `read-idempotent` | Retired legacy paths | Explicitly removed at cutover |
| `OP-HOST-19` | `host.resync` | `new` | `cutover` | `read-idempotent` | Dispatcher ↔ Hub | `POST /v1/resync` paged scope snapshot (`host`) |
| `OP-HOST-20` | `host.held-state` | `new` | `cutover` | `read-idempotent` | Dispatcher → Hub | `POST /v1/held-state` paged crash recovery listing (`host`) |
| `OP-HOST-21` | `work.decline` | `new` | `cutover` | `keyed-replay` | Dispatcher → Hub | `POST /v1/work/decline` (`host`) |

### Boundary 5: Plugin, harness and worker

| ID | Kind / Verb | Disposition | Scope | Idempotency | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- | --- |
| `OP-WORK-01` | `harness.handshake` | `new` | `cutover` | `read-idempotent` | Plugin / Dispatcher ↔ Harness | Local `stdin`/`stdout` (pinned binary) |
| `OP-WORK-02` | `pickup.execute` | `new` | `cutover` | `local-one-use-handoff` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-03` | `conflict.resolve` | `new` | `cutover` | `local-one-use-handoff` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-04` | `review.respond` | `new` | `cutover` | `local-one-use-handoff` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-05` | `ci.repair` | `new` | `cutover` | `local-one-use-handoff` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-06` | `followup.execute` | `new` | `cutover` | `local-one-use-handoff` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-07` | `owner.duty` | `new` | `cutover` | `local-one-use-handoff` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-08` | `worker.evidence.refresh` | `new` | `cutover` | `read-idempotent` | Local Worker ↔ Dispatcher | Local `stdin`/`stdout` |
| `OP-WORK-09` | `local.unmanaged.run` | `retained` | `cutover` | `local-one-use-handoff` | Person / Plugin → Local Harness | Local CLI (after `OP-ID-11` unmanaged proof; filing an issue is also allowed on a managed target) |
| `OP-WORK-10` | `worker.cancel` | `new` | `cutover` | `state-idempotent` | Dispatcher → Local Worker | Local `stdin` cancel frame + cleanup deadline |
| `OP-WORK-11` | `merge.check` | `new` | `later` | `local-one-use-handoff` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |

### Boundary 6: Consequential actions

| ID | Kind / Verb | Disposition | Scope | Idempotency | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- | --- |
| `OP-EFF-01` | `effect.reserve` | `new` | `cutover` | `keyed-replay` | Trusted Publisher / Dispatcher → Hub | `POST /v1/effect/reserve` (`host`) |
| `OP-EFF-02` | `effect.consume` | `new` | `cutover` | `at-most-once-no-retry` | Trusted Publisher / Dispatcher → Hub | `POST /v1/effect/consume` (`host`) |
| `OP-EFF-03` | `effect.status` | `new` | `cutover` | `read-idempotent` | Trusted Publisher / Dispatcher → Hub | `POST /v1/effect/status` (`host`) |
| `OP-EFF-04` | `effect.reconcile` | `new` | `cutover` | `keyed-replay` | Trusted Publisher → Hub (and Admin CLI or dashboard for `operator-resolved`) | `POST /v1/effect/reconcile` (`host`) / server admin CLI |
| `OP-EFF-05` | `merge.delegate` | `replaced` | `cutover` | `at-most-once-no-retry` | Trusted Publisher → Hub + GitHub Merge App | `effect.*` (`pr.merge`) + governed GitHub App (`ADR-0030`) |
| `OP-EFF-06` | `authority.transfer` | `new` | `cutover` | `state-idempotent` | Operator + Old Hub → Registry → New Hub | Admin CLI + protected forge/tracker registry |
| `OP-EFF-07` | `grant.propagate` | `new` | `cutover` | `state-idempotent` | Hub Directory → Partitions & Feeds | Internal ordered transaction + `grant.changed` / `scopeInvalidation` |
| `OP-EFF-08` | `effect.abandon` | `new` | `cutover` | `keyed-replay` | Trusted Publisher / Dispatcher → Hub | `POST /v1/effect/abandon` (`host`) |
| `OP-EFF-09` | `effect.escalate` | `new` | `cutover` | `keyed-replay` | Trusted Publisher / Dispatcher → Hub | `POST /v1/effect/escalate` (`host`) |
| `OP-EFF-10` | `merge.send` | `new` | `later` | `at-most-once-no-retry` | Trusted Publisher → Hub | `POST /v1/merge/send` (`host`) |

### Boundary 7: Extensions

| ID | Kind / Verb | Disposition | Scope | Idempotency | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- | --- |
| `OP-EXT-01` | `chat.slack.notify` | `retained` | `later` | `keyed-replay` | Hub / Owner Host → Slack Webhook | Governed outbound HTTPS (`ADR-0021`) |
| `OP-EXT-02` | `chat.slack.action` | `retained` | `later` | `keyed-replay` | Slack Socket Mode → Hub Chat Bridge | Outbound Socket Mode (`ADR-0022`) |
| `OP-EXT-03` | `outbound.webhook.deliver` | `new` | `later` | `keyed-replay` | Hub → External HTTPS Receiver | Governed signed HTTPS + pinned DNS |
| `OP-EXT-04` | `outbound.webhook.callback` | `new` | `later` | `keyed-replay` | External Receiver → Hub | `POST /webhooks/callback/:subscriptionId` (`webhooks`) |
| `OP-EXT-05` | `slot.pool.acquire` | `new` | `later` | `keyed-replay` | Dispatcher → Hub | `POST /v1/slot/acquire` (`host`, `slot-pools-v1`) |
| `OP-EXT-06` | `slot.pool.start` | `new` | `later` | `at-most-once-no-retry` | Dispatcher → Hub | `POST /v1/slot/start` (`host`, `slot-pools-v1`) |
| `OP-EXT-07` | `slot.pool.renew-end-sync` | `new` | `later` | `state-idempotent` | Dispatcher → Hub | `POST /v1/slot/{renew,end,sync}` (`host`) |
| `OP-EXT-08` | `auth.login.start` | `new` | `later` | `read-idempotent` | Browser → Hub → GitHub / OIDC IdP | `GET /auth/login` (`auth`) |
| `OP-EXT-09` | `auth.login.callback` | `new` | `later` | `at-most-once-no-retry` | IdP → Browser → Hub | `GET /auth/callback` (`auth`) |
| `OP-EXT-10` | `auth.session.manage` | `new` | `later` | `state-idempotent` | Browser → Hub | `/auth/me`, `/auth/logout*`, `/auth/hosts/revoke` (`auth`) |
| `OP-EXT-11` | `auth.self-enroll` | `new` | `later` | `keyed-replay` | Browser → Hub | `GET /auth/enroll`, `POST /auth/enroll/approve` (`auth`) |
| `OP-EXT-12` | `inbox.post` | `new` | `later` | `keyed-replay` | Viewer / CLI / Host → Hub | `POST /feed/inbox` / `POST /v1/inbox` |
| `OP-EXT-13` | `inbox.list` | `new` | `later` | `read-idempotent` | Viewer / CLI / Host → Hub | `POST /feed/inbox/list` / `POST /v1/inbox/list` |
| `OP-EXT-14` | `analytics.export` | `new` | `later` | `read-idempotent` | Viewer / CLI → Hub | `POST /feed/analytics/{query,export}` (`feed`/`auth`) |
| `OP-EXT-15` | `teams.hierarchy` | `new` | `later` | `state-idempotent` | Admin / IdP Sync / Viewer → Hub | Post-cutover teams graph & `"scoped"` visibility |
| `OP-EXT-16` | `scaffolding.bundles` | `new` | `later` | `read-idempotent` | Policy / Hub / Dispatcher → Harness | Pinned org scaffolding bundles & host-brokered connectors |
| `OP-EXT-17` | `learnings.loop` | `new` | `later` | `keyed-replay` | Hub Aggregator → Tracker / Forge Draft PR | Advisory `learningSignals[]` aggregated into human-reviewed proposals |
| `OP-EXT-18` | `host.config.manage` | `new` | `later` | `keyed-replay` | Fleet Admin → Hub → Dispatcher | `POST /feed/fleet/hosts/:hostId/config` (`feed`/`auth`) + `host.config.updated` |
| `OP-EXT-19` | `host.ownership.reassign` | `new` | `later` | `keyed-replay` | Fleet Admin → Hub Directory | `POST /feed/fleet/hosts/:hostId/ownership` (`feed`/`auth`) + `OP-EFF-07` |

## Complete surviving dispatcher-action parity mapping

Every action previously performed by `jig dispatch tick` or `jig send` maps
explicitly to a managed-mode operation, a retained local behaviour or a named
retirement:

| Legacy dispatcher / `jig send` action | Managed-mode mapping | Disposition |
| --- | --- | --- |
| `jig send drive@… hold` / `release` / `stop` / `rearm` / `redrive` | Durable hub operator requests `OP-VIEW-10` (`work.hold`), `OP-VIEW-11` (`work.release`), `OP-VIEW-12` (`work.stop` for `attempt`/`drive`/`stage`, `OP-ID-14` for `repo`/`hub`), `OP-VIEW-09` (`work.retry`) and direct forge comments/labels (`OP-VIEW-14`); hub observes forge records via `OP-SRC-01` and evaluates | `replaced` |
| `jig send pickup@…` / `followup@…` / `steward@…` (`answer`, `steer`, `nudge`, `retry`) | Direct personal forge/tracker answer (`OP-VIEW-14`) or `OP-VIEW-09` (`work.retry`); hub observes answer/comment occurrence and schedules targeted task | `replaced` |
| Parked-decision answer resume and drive re-arm | Hub observes structured answer (`OP-SRC-01` / `OP-SRC-06`), verifies occurrence match and increments `evaluationGeneration` → offers `work.offered` (`review.respond` / `conflict.resolve` / `ci.repair`); dispatcher re-verifies actor, question occurrence and answer before `OP-EFF-02` | `replaced` |
| Drive `rearm`, `redrive`, `arm`, `adopt` and `takeover` | Replaced by hub-scheduled task attempts (`OP-HOST-04` `work.claim`): each review round, CI repair or conflict repair is a bounded task attempt; dead-host takeover occurs automatically when lease + 60s drain lapses (once no unresolved effect holds exclusivity) | `replaced` |
| Steer nudges (working-tree mailbox directives) | Unmanaged local runs retain `plugin/protocol/mailbox.md` (`OP-WORK-09`); managed workers run bounded short tasks so operator steers enter via `OP-VIEW-10`/`OP-VIEW-12` + `OP-WORK-10` (`worker.cancel`) and next task offer | `replaced` (managed) / `retained` (local) |
| Stale follow-up claim release | Hub work partition tracks follow-up lease expiry (+ 60s drain) and re-offers after verifying no unresolved effect; trusted publisher updates external `followup-claim` marker via `OP-EFF-01`–`OP-EFF-04` (`forge.write`) | `replaced` |
| Forge claims (`dispatch-launch-claim`, `drive-takeover-claim`, `drive-merge-ready`) & `drive-ledger` checkpoints | Retained at cutover: written by trusted host publisher via `OP-EFF-01`–`OP-EFF-04` (`forge.write`) so external readers and humans keep full visibility | `retained` |
| `pr_open` tracker state moves, pickup assignee claim (`tracker claim`) & board synchronization | Pickup claims assign via `OP-EFF-01`–`OP-EFF-04` (`tracker.write` `action: "assign"` with `assignee`); board and state moves run under `OP-HOST-12` (`duty.board`) + `OP-EFF-01`–`OP-EFF-04` (`tracker.write`) | `replaced` |
| Draft pull request creation & mark-ready transition (`mark-ready.ts`) | Pickup creates a draft PR via `OP-EFF-01`–`OP-EFF-04` (`forge.write` `action: "pr-open"`, creating draft by default); drive promotes a ready PR via `OP-EFF-01`–`OP-EFF-04` (`forge.write` `action: "pr-ready"`) so draft-skipping reviewers run | `replaced` |
| Stalled pickup detection & retry | Hub evaluator monitors pickup lease/deadline and schedules `OP-HOST-01` (`work.offered` `pickup`) or `OP-HOST-10` (`duty.notice`) | `replaced` |
| Batch pickups (`work-batch`) | Hub evaluator groups eligible same-area batchable items per policy and emits `OP-HOST-01` (`work.offered` `pickup`) with multi-item `target.subjects[]` serialized under shared tracker-item exclusivity | `replaced` |
| Release gates & release-tag / final-park observation | Hub observes release tags and final-park comments centrally (`OP-SRC-01`, `OP-SRC-03`) and triggers `OP-HOST-16` (`duty.maintenance` `followup-settle` / `release-tag`); the counted re-run of a releasing commit's failed checks is `OP-EFF-01`–`OP-EFF-04` (`forge.write` `rerun-checks`) under the `release-tag` duty's `ownerLeaseId` + `ownerGeneration`, one reservation per failed `runId` naming `headSha`, `runId`, `runAttempt` and `authorizedReruns` (no `prNumber` for a releasing commit), admitted while `runAttempt <= authorizedReruns`; each counted authorization (a `gates` answer or a steward record) pins `authorizedReruns` to the run's observed attempt, so it admits exactly one more re-run of each failed run, and none is reserved where the release decision offers no re-run (`OP-HOST-16` item 7) | `replaced` |
| Red-base detection & check (`red-base-check`) | Hub observes default-branch CI failure (`OP-SRC-01` / `OP-SRC-07`), holds affected pickups/rearms, and offers `OP-HOST-16` (`dutyKind: "red-base-check"`) → `OP-WORK-07` (`owner.duty`) | `replaced` |
| Steward records submission (`steward-records.md`) | Record schemas unchanged; in managed mode the steward worker emits submissions inside `owner.duty.proposed` (`OP-WORK-07`) and the owner publisher validates and executes each via `OP-EFF-01`–`OP-EFF-04` (including `rerun-checks` on `forge.write`) | `replaced` |
| Notices (`duty.notice`), label projection (`duty.labels`), reflection routing (`duty.reflection`), `epic-accept` (`duty.epic-accept`), `progress-review` & `conflict-rate-refresh` | Hub-scheduled targeted `duty.offered` (`OP-HOST-10`–`OP-HOST-16`) under live `ownerLeaseId` | `replaced` |

## Explicit cutover retirements

The following legacy paths are explicitly retired at the managed-mode cutover
(`OP-HOST-18`) and must fail closed if invoked afterward:

| Retired mechanism | Replacement | Enforcement at cutover |
| --- | --- | --- |
| Timer-based discovery tick (`jig dispatch tick` sweeping every repo/queue) | Event-driven hub evaluator + 30s `host.feed` (`OP-HOST-01`) + paged `host.resync` (`OP-HOST-19`) + targeted `duty.offered` (`OP-HOST-10`–`OP-HOST-16`) | Old timers stopped during cutover drain; `authorityGeneration` fences legacy publishers |
| Offline `OwnerReleaseProof` (`jig hub release-owner` / `owner_release_proof`) | Drained, fenced `authority.transfer` (`OP-EFF-06`) and live hub `owner.lease.acquire` (`OP-HOST-09`) | All active offline owner releases undone before cutover; route and config key removed |
| Bearer-only `/v1/*` requests without `RFC 9421` key proof and `recoveryEpoch` | `RFC 9421` Ed25519 request signatures + `X-Jig-Recovery-Epoch` (`README.md § Layer 1`) | Fresh host enrollment required at cutover; `host` listener rejects unsigned `/v1/*` requests with `401 signature-invalid` |
| Plugin-cache launcher (`plugin/runtime/launcher.ts` resolving into plugin cache) | Standalone pinned `jig` harness binary verified against signed release manifest (`OP-WORK-01`) | Plugin ships without server/dispatcher/full skill scripts; cache launcher deleted at cutover |
| Enrolled offline fallback dispatch (reading/claiming directly during hub outage) | Pause new managed admissions on hub outage; local unmanaged work continues only outside managed scope (`OP-WORK-09`) | `OP-ID-11` blocks direct writes on enrolled repositories/trackers; supersedes slot-pool offline starts (`F[h]`/`G[h]`) |
| Legacy `/v1/claim`, `/v1/check`, `/v1/end` target claims without effect admission | `work.claim` (`OP-HOST-04`) + unified `effect.reserve` / `effect.consume` / `effect.abandon` / `effect.reconcile` / `effect.escalate` (`OP-EFF-01`–`OP-EFF-09`) | Old routes removed on cutover `host` listener |
