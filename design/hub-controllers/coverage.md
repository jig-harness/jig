# The hosted Hub's coverage map

One row for each operation and each suboperation in the
[operation registry](../hub-protocol/schemas/registry.json). Each row says where the signature is served, who owns
it, which later batch builds it and which evidence exists or is still owed.
The [test-only controller skeleton](README.md) and its check read this map
and fail when it disagrees with the registry, the
[catalog](../hub-protocol/catalog.md), the
[storage map](../hub-storage/operations.md) or the
[verification matrix](../hub-protocol/verification-matrix.md). Rows are
keyed the way the storage map keys them: the ID, then the operation's kind,
or for a suboperation its request kind and route.

How to read the columns:

- **Boundary** is where the signature is served. `hub` is a call a Hub
  listener answers (webhooks, host, feed and auth, deliveries included).
  `admin` is the Hub server's local administration channel. `worker` is the
  standard input and output between a dispatcher, harness or person and a
  worker. `outbound` is a call made to or from an external system over a
  connection the Hub opens. `internal` stays inside the Hub. `retired` is
  gone and must stay unserved. `OP-EFF-05` names the host audience but its
  route is outbound, and `OP-EXT-02` reaches the Hub over a socket the Hub
  opens, so neither is a Hub endpoint.
- **Status** is `cutover` (ships with the first Hub), `deferred` (registry
  scope `later`) or `retired`.
- **Endpoints** lists each listener, direction and route the registry gives
  the signature, with its MCP tool when it has one. A binding list replaces
  the signature's own route.
- **Owner** is the catalog entry's owner line.
- **Batch** is the later implementation batch that builds the signature, as
  the second table lists. `none` is allowed only for a retired row.
- **Storage** is the retry class letter from the storage map: R reads,
  S converges by state, K replays a durable key, A admits at most once and L
  hands off locally once.
- **Cases** lists the [independent contract cases](../hub-contract-cases/README.md)
  that exist. `owed` means a Hub cutover signature has none yet. `n/a` is
  the default when none exists for a signature outside cutover Hub coverage
  (not served on a Hub listener, deferred or retired); a signature outside
  cutover Hub coverage that has explicit cases lists them, such as the
  `OP-HOST-18` absence cases. An `exception:` cell explains a signature
  whose behavior is covered through its carrying operations. The
  [installed watch walkthrough](../../tools/packages/hub-sources-program.test.ts)
  exercises the JSON Lines stream and revocation. The Hub's wire contract
  for it is snapshot and changes.
- **Proof** is `lean: hub-admission` when the
  [Lean admission model](../../formal/README.md) covers the operation. The
  model covers part of what the matrix asks of it, and its Quint model stays
  owed. The other values are `owed` when the matrix requires a formal model
  that does not exist, `not required` for risk class C and `deferred` for
  risk class D.
- **Replay** is `owed` wherever the matrix requires replay that the verifier
  cannot yet check. A deferred row reads `deferred`.

| ID | Operation or suboperation | v | Boundary | Status | Endpoints | Owner | Batch | Storage | Cases | Proof | Replay |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `OP-ID-01` | `epoch.fetch` | 1 | hub | cutover | `host client-to-hub POST /v1/epoch` | hub | A6 | R | `epoch-current`, `epoch-other-instance` | owed | owed |
| `OP-ID-02` | `join.start` | 1 | hub | cutover | `host client-to-hub POST /v1/join` | hub | A6 | A | `join-echoes-challenge` | owed | owed |
| `OP-ID-03` | `join.approve` | 1 | admin | cutover | `local admin-cli-to-hub admin-cli` | hub | A6 | S | n/a | owed | owed |
| `OP-ID-04` | `join.status` | 1 | hub | cutover | `host client-to-hub POST /v1/join-status` | hub | A6 | R | `join-poll-with-wrong-token` | owed | owed |
| `OP-ID-05` | `join.redeem` | 1 | hub | cutover | `host client-to-hub POST /v1/join-redeem` | hub | A6 | A | `redeem-from-before-restore` | owed | owed |
| `OP-ID-06` | `host.hello` | 1 | hub | cutover | `host client-to-hub POST /v1/hello` | hub | A6 | S | `hello-cannot-reuse-retired-incarnation` | lean: hub-admission | owed |
| `OP-ID-07` | `credential.refresh` | 1 | hub | cutover | `host client-to-hub POST /v1/refresh` | hub | A6 | K | `refresh-rejects-fenced-incarnation` | owed | owed |
| `OP-ID-08` | `host.leave` | 1 | hub | cutover | `host client-to-hub POST /v1/leave` | hub | A6 | S | `leave-replay-spares-new-enrollment` | owed | owed |
| `OP-ID-09` | `admin.revoke` | 1 | admin | cutover | `local admin-cli-to-hub admin-cli` | hub | A6 | S | n/a | owed | owed |
| `OP-ID-10` | `policy.sync` | 1 | hub | cutover | `host client-to-hub POST /v1/policy/sync` | hub | A6 | K | `policy-sync-rejects-stale-owner` | owed | owed |
| `OP-ID-11` | `mode.verify` | 1 | outbound | cutover | `outbound client-to-source outbound` | dispatcher / harness / hub | A3 | R | n/a | owed | owed |
| `OP-ID-12` | `health.check` | 1 | hub | cutover | `feed client-to-hub GET /health` `auth client-to-hub GET /health` | hub | A6 | R | `health-feed-hides-foreign-hold` | not required | owed |
| `OP-ID-12` | `POST /v1/health` | 1 | hub | cutover | `host client-to-hub POST /v1/health` | hub | A6 | R | `health-host-hides-foreign-hold` | not required | owed |
| `OP-ID-13` | `viewer.token.manage` | 1 | hub | cutover | `feed client-to-hub POST /feed/tokens/issue` `auth client-to-hub POST /feed/tokens/issue` `local admin-cli-to-hub admin-cli` | hub | A6 | A | `token-issue-service-from-browser` | owed | owed |
| `OP-ID-13` | `viewer.token.refresh @ POST /feed/tokens/refresh` | 1 | hub | cutover | `feed client-to-hub POST /feed/tokens/refresh` `auth client-to-hub POST /feed/tokens/refresh` | hub | A6 | A | `token-refresh-foreign-owner` | owed | owed |
| `OP-ID-13` | `viewer.token.revoke @ POST /feed/tokens/revoke` | 1 | hub | cutover | `feed client-to-hub POST /feed/tokens/revoke` `auth client-to-hub POST /feed/tokens/revoke` `local admin-cli-to-hub admin-cli` | hub | A6 | S | `token-revoke-foreign-owner` | owed | owed |
| `OP-ID-13` | `viewer.token.list @ POST /feed/tokens/list` | 1 | hub | cutover | `feed client-to-hub POST /feed/tokens/list` `auth client-to-hub POST /feed/tokens/list` | hub | A6 | R | `token-list-omits-storage-secrets` | owed | owed |
| `OP-ID-14` | `admin.stop-release` | 1 | admin | cutover | `local admin-cli-to-hub admin-cli` | hub | A6 | K | n/a | owed | owed |
| `OP-ID-14` | `admin.release @ admin-cli` | 1 | admin | cutover | `local admin-cli-to-hub admin-cli` | hub | A6 | K | n/a | owed | owed |
| `OP-ID-15` | `hub.version` | 1 | hub | cutover | `feed client-to-hub POST /feed/version` `auth client-to-hub POST /feed/version` | hub | A6 | R | `hub-version-names-the-build` | not required | owed |
| `OP-SRC-01` | `webhook.github` | 1 | hub | cutover | `webhooks source-to-hub POST /webhooks/github` | hub | L1 | S | `github-header-is-not-authentication` | owed | owed |
| `OP-SRC-02` | `webhook.linear` | 1 | hub | cutover | `webhooks source-to-hub POST /webhooks/linear` | hub | L1 | S | `linear-stale-signed-body` | owed | owed |
| `OP-SRC-03` | `source.github.read` | 1 | outbound | cutover | `outbound hub-to-source outbound` | hub | L1 | R | n/a | owed | owed |
| `OP-SRC-04` | `source.linear.read` | 1 | outbound | cutover | `outbound hub-to-source outbound` | hub | L1 | R | n/a | owed | owed |
| `OP-SRC-05` | `tracker.observed` | 1 | hub | cutover | `host client-to-hub POST /v1/intake/tracker` | hub | L2 | K | `tracker-equal-revision-cannot-replace-facts` | owed | owed |
| `OP-SRC-06` | `forge.observed` | 1 | hub | cutover | `host client-to-hub POST /v1/intake/forge` | hub | L2 | K | `forge-report-cannot-cross-repository` | owed | owed |
| `OP-SRC-07` | `ci.observed` | 1 | hub | cutover | `host client-to-hub POST /v1/intake/ci` | hub | L2 | K | `ci-report-requires-granted-provider` | owed | owed |
| `OP-SRC-08` | `intake.inventory` | 1 | hub | cutover | `host client-to-hub POST /v1/intake/inventory/submit` | hub | L2 | K | `inventory-final-page-cannot-skip-page-one` | owed | owed |
| `OP-SRC-08` | `intake.inventory.start @ POST /v1/intake/inventory/start` | 1 | hub | cutover | `host client-to-hub POST /v1/intake/inventory/start` | hub | L2 | K | `inventory-start-pins-baseline` | owed | owed |
| `OP-VIEW-01` | `viewer.hello` | 1 | hub | cutover | `feed client-to-hub POST /feed/hello` `auth client-to-hub POST /feed/hello` | hub | L4 | R | `viewer-hello-requires-shared-version` | owed | owed |
| `OP-VIEW-02` | `viewer.snapshot` | 1 | hub | cutover | `feed client-to-hub POST /feed/snapshot` `auth client-to-hub POST /feed/snapshot` `feed client-to-hub POST /mcp (tool hub_snapshot)` | hub | L5 | R | `viewer-snapshot-scopes-work-and-inbox` | owed | owed |
| `OP-VIEW-03` | `viewer.changes` | 1 | hub | cutover | `feed client-to-hub POST /feed/changes` `auth client-to-hub POST /feed/changes` | hub | L5 | R | `viewer-intermediate-part-has-no-cursor` | owed | owed |
| `OP-VIEW-04` | `work.list` | 1 | hub | cutover | `feed client-to-hub POST /feed/work/list` `auth client-to-hub POST /feed/work/list` `feed client-to-hub POST /mcp (tool hub_work_list)` | hub | L5 | R | `list-hides-foreign-host-count` | owed | owed |
| `OP-VIEW-05` | `work.show` | 1 | hub | cutover | `feed client-to-hub POST /feed/work/show` `auth client-to-hub POST /feed/work/show` `feed client-to-hub POST /mcp (tool hub_work_show)` | hub | L4 | R | `show-hides-foreign-work` | owed | owed |
| `OP-VIEW-06` | `feed.watch` | 1 | hub | cutover | `feed hub-to-client POST /feed/snapshot` `auth hub-to-client POST /feed/snapshot` `feed hub-to-client POST /feed/changes` `auth hub-to-client POST /feed/changes` | harness / hub | L5 | R | exception: CLI JSON Lines output; snapshot and changes carry the Hub traffic | not required | owed |
| `OP-VIEW-07` | `feed.receipt.get` | 1 | hub | cutover | `feed client-to-hub POST /feed/receipt/get` `auth client-to-hub POST /feed/receipt/get` `feed client-to-hub POST /mcp (tool hub_receipt_get)` | hub | L5 | R | `receipt-existence-hidden-without-fleet-scope` | owed | owed |
| `OP-VIEW-08` | `feed.thread.get` | 1 | hub | cutover | `feed client-to-hub POST /feed/thread/get` `auth client-to-hub POST /feed/thread/get` `feed client-to-hub POST /mcp (tool hub_thread_get)` | hub | L5 | R | `thread-existence-hidden-outside-repo` | owed | owed |
| `OP-VIEW-09` | `work.retry` | 1 | hub | cutover | `feed client-to-hub POST /feed/requests/retry` `auth client-to-hub POST /feed/requests/retry` `feed client-to-hub POST /mcp (tool hub_work_retry)` | hub | R2 | K | `retry-replay-returns-original-receipt` | owed | owed |
| `OP-VIEW-10` | `work.hold` | 1 | hub | cutover | `feed client-to-hub POST /feed/requests/hold` `auth client-to-hub POST /feed/requests/hold` `feed client-to-hub POST /mcp (tool hub_work_hold)` | hub | R2 | K | `hold-recorded`, `hold-without-operate`, `hold-stale-revision`, `hold-replayed` | owed | owed |
| `OP-VIEW-11` | `work.release` | 1 | hub | cutover | `feed client-to-hub POST /feed/requests/release` `auth client-to-hub POST /feed/requests/release` `feed client-to-hub POST /mcp (tool hub_work_release)` | hub | R2 | K | `release-service-cannot-clear-human-stop` | owed | owed |
| `OP-VIEW-12` | `work.stop` | 1 | hub | cutover | `feed client-to-hub POST /feed/requests/stop` `auth client-to-hub POST /feed/requests/stop` `feed client-to-hub POST /mcp (tool hub_work_stop)` | hub | R2 | K | `stop-service-cannot-stop-drive` | owed | owed |
| `OP-VIEW-13` | `request.show` | 1 | hub | cutover | `feed client-to-hub POST /feed/requests/show` `auth client-to-hub POST /feed/requests/show` `feed client-to-hub POST /mcp (tool hub_request_show)` | hub | R2 | R | `request-show-loses-repo-access` | owed | owed |
| `OP-VIEW-14` | `browser.personal.write` | 1 | outbound | cutover | `outbound client-to-source outbound` | hub (UI framing) / external forge and tracker | R2 | A | n/a | owed | owed |
| `OP-VIEW-15` | `host.capacity` | 1 | hub | cutover | `feed client-to-hub POST /feed/fleet/hosts` `auth client-to-hub POST /feed/fleet/hosts` `feed client-to-hub POST /mcp (tool hub_host_capacity)` | hub | R3 | R | `capacity-hides-hosts-outside-fleet` | owed | owed |
| `OP-VIEW-16` | `merge.wish` | 1 | hub | deferred | `feed client-to-hub POST /feed/merge/wish` `auth client-to-hub POST /feed/merge/wish` | hub | E8 | K | n/a | deferred | deferred |
| `OP-VIEW-17` | `merge.withdraw` | 1 | hub | deferred | `feed client-to-hub POST /feed/merge/withdraw` `auth client-to-hub POST /feed/merge/withdraw` | hub | E8 | K | n/a | deferred | deferred |
| `OP-VIEW-18` | `merge.show` | 1 | hub | deferred | `feed client-to-hub POST /feed/merge/show` `auth client-to-hub POST /feed/merge/show` | hub | E8 | R | n/a | deferred | deferred |
| `OP-VIEW-19` | `work.publication.decide` | 1 | hub | cutover | `feed client-to-hub POST /feed/work/publication/decide` `auth client-to-hub POST /feed/work/publication/decide` | hub | E9 | K | `publication-cli-cannot-approve` | owed | owed |
| `OP-VIEW-20` | `work.publication.show` | 1 | hub | cutover | `feed client-to-hub POST /feed/work/publication/show` `auth client-to-hub POST /feed/work/publication/show` | hub | E9 | R | `publication-preview-hides-foreign-work` | owed | owed |
| `OP-VIEW-21` | `work.dispatch` | 1 | hub | cutover | `feed client-to-hub POST /feed/work/dispatch` `auth client-to-hub POST /feed/work/dispatch` | hub | E9 | K | `dispatch-cli-cannot-dispatch` | owed | owed |
| `OP-VIEW-22` | `work.answer` | 1 | hub | cutover | `feed client-to-hub POST /feed/work/answer` `auth client-to-hub POST /feed/work/answer` | hub | E9 | K | `answer-cli-cannot-answer`, `answer-earlier-question` | owed | owed |
| `OP-HOST-01` | `host.feed` | 1 | hub | cutover | `host client-to-hub POST /v1/feed` | hub | M1 | R | `offer-outside-host-scope` | owed | owed |
| `OP-HOST-02` | `host.ack` | 1 | hub | cutover | `host client-to-hub POST /v1/ack` `host client-to-hub POST /v1/feed` | hub | M2 | S | `host-ack-cannot-rewind-checkpoint` | owed | owed |
| `OP-HOST-03` | `host.status` | 1 | hub | cutover | `host client-to-hub POST /v1/status` | hub | M2 | S | `host-status-stale-sample-is-atomic` | not required | owed |
| `OP-HOST-04` | `work.claim` | 1 | hub | cutover | `host client-to-hub POST /v1/work/claim` | hub | M2 | K | `claim-granted`, `claim-superseded-grant`, `claim-outside-scope`, `claim-replayed`, `claim-key-reused`, `claim-stale-revision`, `claim-held-work`, `claim-fenced-incarnation`, `claim-coerced-revision` | lean: hub-admission | owed |
| `OP-HOST-05` | `lease.renew` | 1 | hub | cutover | `host client-to-hub POST /v1/lease/renew` | hub | M2 | S | `renew-stopped-and-live` | lean: hub-admission | owed |
| `OP-HOST-06` | `lease.release` | 1 | hub | cutover | `host client-to-hub POST /v1/lease/release` | hub | M2 | S | `release-retains-unsettled-effect` | lean: hub-admission | owed |
| `OP-HOST-07` | `work.result` | 1 | hub | cutover | `host client-to-hub POST /v1/work/result` | hub | M4 | K | `result-foreign-lease` | owed | owed |
| `OP-HOST-08` | `world.read` | 1 | hub | cutover | `host client-to-hub POST /v1/read` | hub | M4 | R | `world-read-cannot-cross-repository` | owed | owed |
| `OP-HOST-09` | `owner.lease.acquire` | 1 | hub | cutover | `host client-to-hub POST /v1/owner/acquire` | hub | M5 | K | `owner-lease-rejects-contributor` | owed | owed |
| `OP-HOST-10` | `duty.notice` | 1 | hub | cutover | `host hub-to-client POST /v1/feed` | hub / dispatcher | M5 | K | `notice-duty-excludes-stale-owner-generation` | owed | owed |
| `OP-HOST-11` | `duty.labels` | 1 | hub | cutover | `host hub-to-client POST /v1/feed` | hub / dispatcher | M5 | K | `labels-duty-excludes-stale-owner-generation` | owed | owed |
| `OP-HOST-12` | `duty.board` | 1 | hub | cutover | `host hub-to-client POST /v1/feed` | hub / dispatcher | M5 | K | `board-duty-excludes-stale-owner-generation` | owed | owed |
| `OP-HOST-13` | `duty.steward` | 1 | hub | cutover | `host hub-to-client POST /v1/feed` | hub / dispatcher | M5 | K | `steward-duty-excludes-stale-owner-generation` | owed | owed |
| `OP-HOST-14` | `duty.reflection` | 1 | hub | cutover | `host hub-to-client POST /v1/feed` | hub / dispatcher | M5 | K | `reflection-duty-excludes-stale-owner-generation` | owed | owed |
| `OP-HOST-15` | `duty.epic-accept` | 1 | hub | cutover | `host hub-to-client POST /v1/feed` | hub / dispatcher | M5 | K | `epic-accept-duty-excludes-stale-owner-generation` | owed | owed |
| `OP-HOST-16` | `duty.maintenance` | 1 | hub | cutover | `host hub-to-client POST /v1/feed` | hub / dispatcher | M5 | K | `maintenance-delivers-all-duty-kinds` | owed | owed |
| `OP-HOST-17` | `host.gc.candidates` | 1 | hub | cutover | `host client-to-hub POST /v1/gc/candidates` | hub | M5 | R | `gc-candidates-include-only-claimants-own-work` | not required | owed |
| `OP-HOST-18` | `legacy.retired` | 1 | retired | retired | `host retired retired` | hub / dispatcher | none | R | `retired-claim-route`, `retired-check-route`, `retired-end-route` | not required | owed |
| `OP-HOST-19` | `host.resync` | 1 | hub | cutover | `host client-to-hub POST /v1/resync` | hub | M1 | R | `host-resync-rejects-old-grant-page` | owed | owed |
| `OP-HOST-20` | `host.held-state` | 1 | hub | cutover | `host client-to-hub POST /v1/held-state` | hub | M2 | R | `held-state-keeps-prior-but-excludes-peers` | owed | owed |
| `OP-HOST-21` | `work.decline` | 1 | hub | cutover | `host client-to-hub POST /v1/work/decline` | hub | M2 | K | `decline-cannot-withdraw-peer-offer` | owed | owed |
| `OP-WORK-01` | `harness.handshake` | 1 | worker | cutover | `local dispatcher-to-worker stdio` | harness | A4 | R | n/a | not required | owed |
| `OP-WORK-02` | `pickup.execute` | 1 | worker | cutover | `local dispatcher-to-worker stdio` | harness | M4 | L | n/a | not required | owed |
| `OP-WORK-03` | `conflict.resolve` | 1 | worker | cutover | `local dispatcher-to-worker stdio` | harness | M5 | L | n/a | not required | owed |
| `OP-WORK-04` | `review.respond` | 1 | worker | cutover | `local dispatcher-to-worker stdio` | harness | M5 | L | n/a | not required | owed |
| `OP-WORK-05` | `ci.repair` | 1 | worker | cutover | `local dispatcher-to-worker stdio` | harness | M5 | L | n/a | not required | owed |
| `OP-WORK-06` | `followup.execute` | 1 | worker | cutover | `local dispatcher-to-worker stdio` | harness | M5 | L | n/a | not required | owed |
| `OP-WORK-07` | `owner.duty` | 1 | worker | cutover | `local dispatcher-to-worker stdio` | harness | M5 | L | n/a | not required | owed |
| `OP-WORK-08` | `worker.evidence.refresh` | 1 | worker | cutover | `local worker-to-dispatcher stdio` | harness / dispatcher | M4 | R | n/a | not required | owed |
| `OP-WORK-09` | `local.unmanaged.run` | 1 | worker | cutover | `local person-to-harness stdio` | harness | A4 | L | n/a | owed | owed |
| `OP-WORK-10` | `worker.cancel` | 1 | worker | cutover | `local dispatcher-to-worker stdio` | harness / dispatcher | M4 | S | n/a | not required | owed |
| `OP-WORK-11` | `merge.check` | 1 | worker | deferred | `local dispatcher-to-worker stdio` | harness / dispatcher | E8 | L | n/a | deferred | deferred |
| `OP-EFF-01` | `effect.reserve` | 1 | hub | cutover | `host client-to-hub POST /v1/effect/reserve` | hub | M3 | K | `reserve-stale-evidence-is-atomic` | lean: hub-admission | owed |
| `OP-EFF-02` | `effect.consume` | 1 | hub | cutover | `host client-to-hub POST /v1/effect/consume` | hub | M3 | A | `consume-admits-once`, `consume-merge-receipt-ends-at-deadline`, `consume-replayed`, `consume-expired-reservation`, `consume-past-expiry`, `consume-stale-revision`, `consume-superseded-grant`, `consume-without-proposal` | lean: hub-admission | owed |
| `OP-EFF-03` | `effect.status` | 1 | hub | cutover | `host client-to-hub POST /v1/effect/status` | hub | M3 | R | `effect-status-hides-peer-reservation` | owed | owed |
| `OP-EFF-04` | `effect.reconcile` | 1 | hub | cutover | `host client-to-hub POST /v1/effect/reconcile` | hub | M3 | K | `settle-wrong-push-head` | lean: hub-admission | owed |
| `OP-EFF-04` | `admin.effect.resolve @ admin-cli` | 1 | admin | cutover | `local admin-cli-to-hub admin-cli` | hub | M3 | K | n/a | lean: hub-admission | owed |
| `OP-EFF-05` | `merge.delegate` | 1 | outbound | cutover | `host client-to-hub outbound` | dispatcher / hub | M5 | A | n/a | owed | owed |
| `OP-EFF-06` | `authority.transfer` | 1 | admin | cutover | `local admin-cli-to-hub admin-cli` | hub | A6 | S | n/a | owed | owed |
| `OP-EFF-07` | `grant.propagate` | 1 | internal | cutover | `internal hub-internal internal` | hub | A6 | S | n/a | lean: hub-admission | owed |
| `OP-EFF-08` | `effect.abandon` | 1 | hub | cutover | `host client-to-hub POST /v1/effect/abandon` | hub | M3 | K | `effect-abandon-cannot-clear-consumed` | lean: hub-admission | owed |
| `OP-EFF-09` | `effect.escalate` | 1 | hub | cutover | `host client-to-hub POST /v1/effect/escalate` | hub | M3 | K | `effect-escalate-keeps-uncertain-lock` | lean: hub-admission | owed |
| `OP-EFF-10` | `merge.send` | 1 | hub | deferred | `host client-to-hub POST /v1/merge/send` | hub | E8 | A | n/a | deferred | deferred |
| `OP-EXT-01` | `chat.slack.notify` | 1 | outbound | deferred | `outbound hub-to-source outbound` | hub / dispatcher | M6 | K | n/a | deferred | deferred |
| `OP-EXT-02` | `chat.slack.action` | 1 | outbound | deferred | `outbound source-to-hub outbound` | hub | M6 | K | n/a | deferred | deferred |
| `OP-EXT-03` | `outbound.webhook.deliver` | 1 | outbound | deferred | `outbound hub-to-source outbound` | hub | E1 | K | n/a | deferred | deferred |
| `OP-EXT-04` | `outbound.webhook.callback` | 1 | hub | deferred | `webhooks source-to-hub POST /webhooks/callback/:subscriptionId` | hub | E1 | K | n/a | deferred | deferred |
| `OP-EXT-05` | `slot.pool.acquire` | 1 | hub | deferred | `host client-to-hub POST /v1/slot/acquire` | hub | E7 | K | n/a | deferred | deferred |
| `OP-EXT-06` | `slot.pool.start` | 1 | hub | deferred | `host client-to-hub POST /v1/slot/start` | hub | E7 | A | n/a | deferred | deferred |
| `OP-EXT-07` | `slot.pool.renew-end-sync` | 1 | hub | deferred | `host client-to-hub POST /v1/slot/renew` | hub | E7 | S | n/a | deferred | deferred |
| `OP-EXT-08` | `auth.login.start` | 1 | hub | deferred | `auth client-to-hub GET /auth/login` | hub | E2 | R | n/a | deferred | deferred |
| `OP-EXT-09` | `auth.login.callback` | 1 | hub | deferred | `auth client-to-hub GET /auth/callback` | hub | E2 | A | n/a | deferred | deferred |
| `OP-EXT-10` | `auth.session.manage` | 1 | hub | deferred | `auth client-to-hub GET /auth/me` | hub | E2 | S | n/a | deferred | deferred |
| `OP-EXT-11` | `auth.self-enroll` | 1 | hub | deferred | `auth client-to-hub GET /auth/enroll` | hub | E2 | K | n/a | deferred | deferred |
| `OP-EXT-12` | `inbox.post` | 1 | hub | deferred | `feed client-to-hub POST /feed/inbox` | hub | E1 | K | n/a | deferred | deferred |
| `OP-EXT-13` | `inbox.list` | 1 | hub | deferred | `feed client-to-hub POST /feed/inbox/list` `auth client-to-hub POST /feed/inbox/list` `host client-to-hub POST /v1/inbox/list` `feed client-to-hub POST /mcp (tool hub_inbox_list)` | hub | E1 | R | n/a | deferred | deferred |
| `OP-EXT-14` | `analytics.export` | 1 | hub | deferred | `feed client-to-hub POST /feed/analytics/query` `auth client-to-hub POST /feed/analytics/query` `feed client-to-hub POST /feed/analytics/export` `auth client-to-hub POST /feed/analytics/export` | hub | E3 | R | n/a | deferred | deferred |
| `OP-EXT-15` | `teams.hierarchy` | 1 | admin | deferred | `local admin-cli-to-hub admin-cli` | hub | E4 | S | n/a | deferred | deferred |
| `OP-EXT-16` | `scaffolding.bundles` | 1 | hub | deferred | `host hub-to-client POST /v1/feed` | hub / dispatcher / harness | E5 | R | n/a | deferred | deferred |
| `OP-EXT-17` | `learnings.loop` | 1 | outbound | deferred | `outbound hub-to-source outbound` | hub | E6 | K | n/a | deferred | deferred |
| `OP-EXT-18` | `host.config.manage` | 1 | hub | deferred | `feed client-to-hub POST /feed/fleet/hosts/:hostId/config` `auth client-to-hub POST /feed/fleet/hosts/:hostId/config` | hub / dispatcher | E4 | K | n/a | deferred | deferred |
| `OP-EXT-18` | `POST /v1/config/get` | 1 | hub | deferred | `host client-to-hub POST /v1/config/get` | hub / dispatcher | E4 | R | n/a | deferred | deferred |
| `OP-EXT-19` | `host.ownership.reassign` | 1 | hub | deferred | `feed client-to-hub POST /feed/fleet/hosts/:hostId/ownership` `auth client-to-hub POST /feed/fleet/hosts/:hostId/ownership` | hub | E4 | K | n/a | deferred | deferred |

## Batches

The branch serves enrollment, viewer identity, source webhooks and
private intake, offers and claims, lease renewal and release, effect
reservation, consumption and settlement, work results, and scoped Work
and Merge views and commands, including retry. A batch is `merged` when its tracked
delivery is complete. An `open` batch may already serve some operations.
The case gate applies to the cutover Hub rows of merged batches.
A deferred batch builds post-cutover extensions. `E7` is an epic of its own. `OP-EFF-06` is work for
the same wave as A6, which builds the server's administration command line it
is served on.

| Batch | Issue | Subject | Status |
| --- | --- | --- | --- |
| A3 | [#3529](https://github.com/jig-harness/jig/issues/3529) | Protected source bindings | open |
| A4 | [#3530](https://github.com/jig-harness/jig/issues/3530) | Standalone harness and minimal plugin launcher | open |
| A6 | [#3532](https://github.com/jig-harness/jig/issues/3532) | Server administration and host enrollment with scoped sessions | merged |
| L1 | [#3548](https://github.com/jig-harness/jig/issues/3548) | Signed forge and tracker updates | merged |
| L2 | [#3550](https://github.com/jig-harness/jig/issues/3550) | Private reporting poller and reconciliation checkpoint | open |
| L4 | [#3554](https://github.com/jig-harness/jig/issues/3554) | First scoped read with zero hosts | open |
| L5 | [#3555](https://github.com/jig-harness/jig/issues/3555) | Work and Merge views, authorized snapshots and atomic feeds | open |
| M1 | [#3558](https://github.com/jig-harness/jig/issues/3558) | Event-driven eligibility and offers | open |
| M2 | [#3559](https://github.com/jig-harness/jig/issues/3559) | Host selection, capacity leases, durable intent and worker isolation | open |
| M3 | [#3560](https://github.com/jig-harness/jig/issues/3560) | Shared reservation, consumption and reconciliation | open |
| M4 | [#3561](https://github.com/jig-harness/jig/issues/3561) | First end-to-end managed loop in an isolated sandbox | open |
| M5 | [#3562](https://github.com/jig-harness/jig/issues/3562) | Drive rounds, repairs, follow-up, owner duties and safe cleanup | open |
| M6 | [#3563](https://github.com/jig-harness/jig/issues/3563) | Supported notifications and Slack chat actions (deferred) | open |
| R2 | [#3565](https://github.com/jig-harness/jig/issues/3565) | Direct browser Inbox replies and personal dispatch | merged |
| R3 | [#3566](https://github.com/jig-harness/jig/issues/3566) | Relay Fleet Health | merged |
| E1 | [#3588](https://github.com/jig-harness/jig/issues/3588) | Outbound workflow webhooks and agent inbox and outbox messages (deferred) | open |
| E2 | [#3585](https://github.com/jig-harness/jig/issues/3585) | Enterprise identity provider sign-in and host self-enrollment (deferred) | open |
| E3 | [#3589](https://github.com/jig-harness/jig/issues/3589) | Advanced analytics comparisons and JSON Lines export (deferred) | open |
| E4 | [#3586](https://github.com/jig-harness/jig/issues/3586) | Hierarchical teams, host configuration overlays and ownership reassignment (deferred) | open |
| E5 | [#3587](https://github.com/jig-harness/jig/issues/3587) | Shared organizational scaffolding bundles (deferred) | open |
| E6 | [#3592](https://github.com/jig-harness/jig/issues/3592) | Offline verification-coverage, change-quality and learnings trials (deferred) | open |
| E7 | [#3408](https://github.com/jig-harness/jig/issues/3408) | Shared account slot pools (deferred) | open |
| E8 | [#3555](https://github.com/jig-harness/jig/issues/3555) | [Merging from the dashboard](../merge-from-dashboard.md), until it has an issue of its own (deferred) | open |
| E9 | [#4017](https://github.com/jig-harness/jig/issues/4017) | Review and approve a prepared result from Work | open |
