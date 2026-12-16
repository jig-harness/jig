# Hosted hub operation catalog

This catalog lists every protocol operation in both directions across all seven
participant boundaries of the [hosted hub](../hosted-hub.md). Each operation
has a stable reference identifier (`OP-<GROUP>-<NN>`) cross-referenced by the
[verification matrix](verification-matrix.md), the
[ordering and recovery rules](ordering-and-recovery.md), the
[transition traces](traces.md) and the
[TypeBox blueprint](typebox-blueprint.md).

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
- **Owner:** Component that defines the schema and publishes its generated
  [Jig Protocol](../../plugin/protocol/README.md) chapter (`hub`, `harness`,
  `dispatcher`, `external-adapter`).
- **Sender → Recipient & Audience:** Direction of the call or event and the
  isolated audience surface (`host`, `feed`, `auth`, `webhooks`, `local`,
  `outbound`).
- **Hub instance & Subject / Occurrence:** How the authenticated
  [hub instance](../../GLOSSARY.md#hub-instance) is bound and which target or
  [occurrence identity](../../GLOSSARY.md#occurrence-identity) the operation
  acts upon.
- **Permission & Preconditions:** Required grant, role, capability, sequence
  check or source binding that must hold before admission.
- **State transition & Durable decision point:** Exact storage/state change and
  the single atomic commit point at which the operation becomes authoritative
  (including independent write-ahead recovery log ordering where required).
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

| ID | Kind / Verb | Disposition | Scope | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- |
| `OP-ID-01` | `epoch.fetch` | `new` | `cutover` | Host / Integration → Hub | `POST /v1/epoch` (`host`) |
| `OP-ID-02` | `join.start` | `replaced` | `cutover` | Host / Integration → Hub | `POST /v1/join` (`host`) |
| `OP-ID-03` | `join.approve` | `replaced` | `cutover` | Operator → Hub server CLI | Local server admin CLI |
| `OP-ID-04` | `join.status` | `retained` | `cutover` | Host / Integration → Hub | `POST /v1/join-status` (`host`) |
| `OP-ID-05` | `join.redeem` | `replaced` | `cutover` | Host / Integration → Hub | `POST /v1/join-redeem` (`host`) |
| `OP-ID-06` | `host.hello` | `replaced` | `cutover` | Host / Integration → Hub | `POST /v1/hello` (`host`) |
| `OP-ID-07` | `credential.refresh` | `replaced` | `cutover` | Host / Integration → Hub | `POST /v1/refresh` (`host`) |
| `OP-ID-08` | `host.leave` | `new` | `cutover` | Host / Integration → Hub | `POST /v1/leave` (`host`) |
| `OP-ID-09` | `admin.revoke` | `replaced` | `cutover` | Operator → Hub server CLI | Local server admin CLI |
| `OP-ID-10` | `policy.sync` | `new` | `cutover` | Owner Dispatcher → Hub | `POST /v1/policy/sync` (`host`) |
| `OP-ID-11` | `mode.verify` | `new` | `cutover` | Dispatcher / Harness / Hub → Source Registry | Governed forge/tracker read |
| `OP-ID-12` | `health.check` | `retained` | `cutover` | Viewer / CLI / Host → Hub | `GET /health` (`feed`/`auth`), `POST /v1/health` (`host`) |

### Boundary 2: Source systems and hub

| ID | Kind / Verb | Disposition | Scope | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- |
| `OP-SRC-01` | `webhook.github` | `retained` | `cutover` | GitHub → Hub | `POST /webhooks/github` (`webhooks`) |
| `OP-SRC-02` | `webhook.linear` | `retained` | `cutover` | Linear → Hub | `POST /webhooks/linear` (`webhooks`) |
| `OP-SRC-03` | `source.github.read` | `retained` | `cutover` | Hub → GitHub API | Governed outbound HTTPS (`ADR-0021`) |
| `OP-SRC-04` | `source.linear.read` | `retained` | `cutover` | Hub → Linear API | Governed outbound HTTPS (`ADR-0021`) |
| `OP-SRC-05` | `tracker.observed` | `new` | `cutover` | Integration Runtime → Hub | `POST /v1/intake/tracker` (`host`) |
| `OP-SRC-06` | `forge.observed` | `new` | `cutover` | Integration Runtime → Hub | `POST /v1/intake/forge` (`host`) |
| `OP-SRC-07` | `ci.observed` | `new` | `cutover` | Integration Runtime / CI Adapter → Hub | `POST /v1/intake/ci` (`host`) |
| `OP-SRC-08` | `intake.inventory` | `new` | `cutover` | Integration Runtime → Hub | `POST /v1/intake/inventory` (`host`) |

### Boundary 3: Dashboard, CLI and MCP

| ID | Kind / Verb | Disposition | Scope | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- |
| `OP-VIEW-01` | `viewer.hello` | `replaced` | `cutover` | App / CLI / MCP → Hub | `POST /feed/hello` (`feed`/`auth`) |
| `OP-VIEW-02` | `viewer.snapshot` | `replaced` | `cutover` | App / CLI / MCP → Hub | `POST /feed/snapshot` (`feed`/`auth`) |
| `OP-VIEW-03` | `viewer.changes` | `replaced` | `cutover` | App / CLI / MCP ↔ Hub | `POST /feed/changes` 30s poll (`feed`/`auth`) |
| `OP-VIEW-04` | `work.list` | `new` | `cutover` | App / CLI / MCP → Hub | `POST /feed/work/list` (`feed`/`auth`) |
| `OP-VIEW-05` | `work.show` | `new` | `cutover` | App / CLI / MCP → Hub | `POST /feed/work/show` (`feed`/`auth`) |
| `OP-VIEW-06` | `feed.watch` | `new` | `cutover` | CLI `jig hub watch` ↔ Hub | `POST /feed/changes` + JSONL stdout (`feed`) |
| `OP-VIEW-07` | `feed.receipt.get` | `retained` | `cutover` | App / CLI / MCP → Hub | `POST /feed/receipt/get` (`feed`/`auth`) |
| `OP-VIEW-08` | `feed.thread.get` | `retained` | `cutover` | App / CLI / MCP → Hub | `POST /feed/thread/get` (`feed`/`auth`) |
| `OP-VIEW-09` | `work.retry` | `new` | `cutover` | App / CLI / MCP → Hub | `POST /feed/requests/retry` (`feed`/`auth`) |
| `OP-VIEW-10` | `work.hold` | `new` | `cutover` | App / CLI / MCP → Hub | `POST /feed/requests/hold` (`feed`/`auth`) |
| `OP-VIEW-11` | `work.release` | `new` | `cutover` | App / CLI / MCP → Hub | `POST /feed/requests/release` (`feed`/`auth`) |
| `OP-VIEW-12` | `work.stop` | `new` | `cutover` | App / CLI / MCP → Hub | `POST /feed/requests/stop` (`feed`/`auth`) |
| `OP-VIEW-13` | `request.show` | `new` | `cutover` | App / CLI / MCP → Hub | `POST /feed/requests/show` (`feed`/`auth`) |
| `OP-VIEW-14` | `browser.personal.write` | `retained` | `cutover` | Browser / Person → Forge / Tracker | Direct HTTPS (`ADR-0019` / `ADR-0023`) |

### Boundary 4: Hub and dispatcher

| ID | Kind / Verb | Disposition | Scope | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- |
| `OP-HOST-01` | `host.feed` | `replaced` | `cutover` | Hub → Dispatcher (via poll) | `POST /v1/feed` 30s poll (`host`) |
| `OP-HOST-02` | `host.ack` | `new` | `cutover` | Dispatcher → Hub | `POST /v1/ack` or piggybacked (`host`) |
| `OP-HOST-03` | `host.status` | `replaced` | `cutover` | Dispatcher → Hub | `POST /v1/status` or attached (`host`) |
| `OP-HOST-04` | `work.claim` | `new` | `cutover` | Dispatcher → Hub | `POST /v1/work/claim` (`host`) |
| `OP-HOST-05` | `lease.renew` | `replaced` | `cutover` | Dispatcher → Hub | `POST /v1/lease/renew` (`host`) |
| `OP-HOST-06` | `lease.release` | `new` | `cutover` | Dispatcher → Hub | `POST /v1/lease/release` (`host`) |
| `OP-HOST-07` | `work.result` | `new` | `cutover` | Dispatcher → Hub | `POST /v1/work/result` (`host`) |
| `OP-HOST-08` | `world.read` | `retained` | `cutover` | Dispatcher → Hub | `POST /v1/read` (`host`) |
| `OP-HOST-09` | `owner.lease.acquire` | `replaced` | `cutover` | Owner Dispatcher → Hub | `POST /v1/owner/acquire` (`host`) |
| `OP-HOST-10` | `duty.notice` | `replaced` | `cutover` | Hub → Owner Dispatcher → Source / Chat | `duty.offered` (`notice`) + `effect.*` |
| `OP-HOST-11` | `duty.labels` | `replaced` | `cutover` | Hub → Owner Dispatcher → Forge | `duty.offered` (`labels`) + `effect.*` |
| `OP-HOST-12` | `duty.board` | `replaced` | `cutover` | Hub → Owner Dispatcher → Tracker | `duty.offered` (`board`) + `effect.*` |
| `OP-HOST-13` | `duty.steward` | `replaced` | `cutover` | Hub → Owner Dispatcher → Worker / Source | `duty.offered` (`steward`) + `effect.*` |
| `OP-HOST-14` | `duty.reflection` | `replaced` | `cutover` | Hub → Owner Dispatcher → Worker / Store | `duty.offered` (`reflection`) + `effect.*` |
| `OP-HOST-15` | `duty.epic-accept` | `replaced` | `cutover` | Hub → Owner Dispatcher → Worker / Source | `duty.offered` (`epic-accept`) + `effect.*` |
| `OP-HOST-16` | `duty.maintenance` | `replaced` | `cutover` | Hub Evaluator ↔ Owner Dispatcher | `duty.offered` (follow-up, progress, conflict-rate, red-base, release-tag) |
| `OP-HOST-17` | `host.gc.candidates` | `new` | `cutover` | Hub → Dispatcher | `POST /v1/gc/candidates` (`host`) |
| `OP-HOST-18` | `legacy.retired` | `retired` | `cutover` | Retired legacy paths | Explicitly removed at cutover |

### Boundary 5: Plugin, harness and worker

| ID | Kind / Verb | Disposition | Scope | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- |
| `OP-WORK-01` | `harness.handshake` | `new` | `cutover` | Plugin / Dispatcher ↔ Harness | Local `stdin`/`stdout` (pinned binary) |
| `OP-WORK-02` | `pickup.execute` | `new` | `cutover` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-03` | `conflict.resolve` | `new` | `cutover` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-04` | `review.respond` | `new` | `cutover` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-05` | `ci.repair` | `new` | `cutover` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-06` | `followup.execute` | `new` | `cutover` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-07` | `owner.duty` | `new` | `cutover` | Dispatcher ↔ Local Worker | Local `stdin`/`stdout` (no `leaseId`) |
| `OP-WORK-08` | `worker.evidence.refresh` | `new` | `cutover` | Local Worker ↔ Dispatcher | Local `stdin`/`stdout` |
| `OP-WORK-09` | `local.unmanaged.run` | `retained` | `cutover` | Person / Plugin → Local Harness | Local CLI (after `OP-ID-11` unmanaged proof) |

### Boundary 6: Consequential actions

| ID | Kind / Verb | Disposition | Scope | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- |
| `OP-EFF-01` | `effect.reserve` | `new` | `cutover` | Trusted Publisher / Dispatcher → Hub | `POST /v1/effect/reserve` (`host`) |
| `OP-EFF-02` | `effect.consume` | `new` | `cutover` | Trusted Publisher / Dispatcher → Hub | `POST /v1/effect/consume` (`host`) |
| `OP-EFF-03` | `effect.status` | `new` | `cutover` | Trusted Publisher / Dispatcher → Hub | `POST /v1/effect/status` (`host`) |
| `OP-EFF-04` | `effect.reconcile` | `new` | `cutover` | Trusted Publisher / Operator → Hub | `POST /v1/effect/reconcile` (`host`) / admin CLI |
| `OP-EFF-05` | `merge.delegate` | `replaced` | `cutover` | Trusted Publisher → Hub + GitHub Merge App | `effect.*` (`pr.merge`) + governed GitHub App (`ADR-0030`) |
| `OP-EFF-06` | `authority.transfer` | `new` | `cutover` | Operator + Old Hub → Registry → New Hub | Admin CLI + protected forge/tracker registry |
| `OP-EFF-07` | `grant.propagate` | `new` | `cutover` | Hub Directory → Partitions & Feeds | Internal ordered transaction + `grant.changed` / `scopeInvalidation` |

### Boundary 7: Extensions

| ID | Kind / Verb | Disposition | Scope | Direction | Transport / Route |
| --- | --- | --- | --- | --- | --- |
| `OP-EXT-01` | `chat.slack.notify` | `retained` | `cutover` | Hub / Owner Host → Slack Webhook | Governed outbound HTTPS (`ADR-0021`) |
| `OP-EXT-02` | `chat.slack.action` | `retained` | `cutover` | Slack Socket Mode → Hub Chat Bridge | Outbound Socket Mode (`ADR-0022`) |
| `OP-EXT-03` | `outbound.webhook.deliver` | `new` | `later` | Hub → External HTTPS Receiver | Governed signed HTTPS + pinned DNS |
| `OP-EXT-04` | `outbound.webhook.callback` | `new` | `later` | External Receiver → Hub | `POST /webhooks/callback/:subscriptionId` (`webhooks`) |
| `OP-EXT-05` | `slot.pool.acquire` | `new` | `later` | Dispatcher → Hub | `POST /v1/slot/acquire` (`host`, `slot-pools-v1`) |
| `OP-EXT-06` | `slot.pool.start` | `new` | `later` | Dispatcher → Hub | `POST /v1/slot/start` (`host`, `slot-pools-v1`) |
| `OP-EXT-07` | `slot.pool.renew-end-sync` | `new` | `later` | Dispatcher → Hub | `POST /v1/slot/{renew,end,sync}` (`host`) |
| `OP-EXT-08` | `auth.login.start` | `new` | `later` | Browser → Hub → GitHub / OIDC IdP | `GET /auth/login` (`auth`) |
| `OP-EXT-09` | `auth.login.callback` | `new` | `later` | IdP → Browser → Hub | `GET /auth/callback` (`auth`) |
| `OP-EXT-10` | `auth.session.manage` | `new` | `later` | Browser → Hub | `/auth/me`, `/auth/logout*`, `/auth/hosts/revoke` (`auth`) |
| `OP-EXT-11` | `auth.self-enroll` | `new` | `later` | Browser → Hub | `GET /auth/enroll`, `POST /auth/enroll/approve` (`auth`) |
| `OP-EXT-12` | `inbox.post` | `new` | `later` | Viewer / CLI / Host → Hub | `POST /feed/inbox` / `POST /v1/inbox` |
| `OP-EXT-13` | `inbox.list` | `new` | `later` | Viewer / CLI / Host → Hub | `POST /feed/inbox/list` / `POST /v1/inbox/list` |
| `OP-EXT-14` | `analytics.export` | `new` | `later` | Viewer / CLI → Hub | `POST /feed/analytics/{query,export}` (`feed`/`auth`) |

## Explicit cutover retirements

The following legacy paths are explicitly retired at the managed-mode cutover
(`OP-HOST-18`) and must fail closed if invoked afterward:

| Retired mechanism | Replacement | Enforcement at cutover |
| --- | --- | --- |
| Timer-based discovery tick (`jig dispatch tick` sweeping every repo/queue) | Event-driven hub evaluator + 30s `host.feed` (`OP-HOST-01`) + targeted `duty.offered` (`OP-HOST-10`–`OP-HOST-16`) | Old timers stopped during cutover drain; `authorityGeneration` fences legacy publishers |
| Offline `OwnerReleaseProof` (`jig hub release-owner` / `owner_release_proof`) | Drained, fenced `authority.transfer` (`OP-EFF-06`) and live hub `owner.lease.acquire` (`OP-HOST-09`) | All active offline owner releases undone before cutover; route and config key removed |
| Bearer-only `/v1/*` requests without `RFC 9421` key proof and `recoveryEpoch` | `RFC 9421` Ed25519 request signatures + `X-Jig-Recovery-Epoch` (`README.md § Layer 1`) | Fresh host enrollment required at cutover; `host` listener rejects unsigned `/v1/*` requests with `401 signature-invalid` |
| Plugin-cache launcher (`plugin/runtime/launcher.ts` resolving into plugin cache) | Standalone pinned `jig` harness binary verified against signed release manifest (`OP-WORK-01`) | Plugin ships without server/dispatcher/full skill scripts; cache launcher deleted at cutover |
| Enrolled offline fallback dispatch (reading/claiming directly during hub outage) | Pause new managed admissions on hub outage; local unmanaged work continues only outside managed scope (`OP-WORK-09`) | `OP-ID-11` blocks direct writes on enrolled repositories/trackers; supersedes slot-pool offline starts (`F[h]`/`G[h]`) |
| Legacy `/v1/claim`, `/v1/check`, `/v1/end` target claims without effect admission | `work.claim` (`OP-HOST-04`) + unified `effect.reserve` / `effect.consume` / `effect.reconcile` (`OP-EFF-01`–`OP-EFF-04`) | Old routes removed on cutover `host` listener |
