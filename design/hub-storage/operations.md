# Storage decisions by operation

Apply the [shared transaction and replay rules](README.md) to each row.
R reads, S converges by state, K replays a durable key, A admits at most
once and L hands off locally once. Each row gives the deciding reads
and the state committed together in the named partition. Arrows between
stores mean successive durable steps with resumable progress. “Event”
uses `event_record` with the named family, stable entity, revision,
binding and closed body of its [registered family](README.md#event-record-families).
The registry controls scope. Every extension is deferred past cutover.

The primary row names the registry kind. Additional rows use the same
ID and the suboperation’s exact request kind and route, or just its
route where the registry omits the kind. A primary class never overrides
a suboperation. For instance, losing a token refresh response calls for
listing and revoking the orphan, even though refresh carries a key.
The class describes the caller’s retry contract. See the
[verification matrix](../hub-protocol/verification-matrix.md) for proof
obligations and the [replay horizons](README.md#replay-horizons) for
retention. Neither a read nor replay of an outcome confers new authority.

| Registry ID | Operation or suboperation | Class | Read or guard | Result or atomic change |
| --- | --- | --- | --- | --- |
| `OP-ID-01` | `epoch.fetch` | R | External coordinator by instance | Return current epoch for challenge |
| `OP-ID-02` | `join.start` | A | Join attempts and key fingerprints | Directory join with `join` family event, hashed poll token, challenge and expiry |
| `OP-ID-03` | `join.approve` | S | Join code, keys, expiry, cap and approved scope | Directory approval, one redemption challenge and `audit` family event |
| `OP-ID-04` | `join.status` | R | Join by poll hash and challenge | Return current approval status |
| `OP-ID-05` | `join.redeem` | A | Approved unused challenge, keys and fresh boot | Directory consume, `enrollment` family event, profile, hashed credential, boot and grant propagation |
| `OP-ID-06` | `host.hello` | S | Active or matching previous boot and package set | Directory retire prior boot and enqueue advance → local access and anchor genesis |
| `OP-ID-07` | `credential.refresh` | K | Active credential, boot, grace and grant | Directory stage one hashed replacement and sealed outcome, retire predecessor on use |
| `OP-ID-08` | `host.leave` | S | Signing identity and prior revocation | Directory leave tombstone, `revocation` and `audit` family events and propagation |
| `OP-ID-09` | `admin.revoke` | S | Admin and host, viewer or token grant | Directory revoke, `revocation` and `audit` family events, block, invalidate tokens and propagate. For a host, also escalate its open work effects in the same entry, keeping their targets |
| `OP-ID-10` | `policy.sync` | K | Current owner lease, boot and repository policy | Repository policy event, evidence and invalidation under owner fence |
| `OP-ID-11` | `mode.verify` | R | Protected external mode registry, or the [`source-binding` and `source-owner` families](README.md#event-record-families) of the directory | Verify pinned instance and generation before action |
| `OP-ID-12` | `health.check` | R | Scoped job, breaker, quarantine and freshness state | Return scrubbed health including held scopes and recovery |
| `OP-ID-12` | `POST /v1/health` | R | Host grant and signature | Return scoped health under the host reply signature |
| `OP-ID-13` | `viewer.token.manage` | A | Issuer scope, cap, token and grace | Directory issue token and store hash, return raw secret once |
| `OP-ID-13` | `viewer.token.refresh @ POST /feed/tokens/refresh` | A | Unexpired token, live scope and grace | Directory rotate once, preserve bounded predecessor grace, never replay a raw secret |
| `OP-ID-13` | `viewer.token.revoke @ POST /feed/tokens/revoke` | S | Token identity and authority | Directory revoke, `audit` family event and propagate, preserve first revocation time |
| `OP-ID-13` | `viewer.token.list @ POST /feed/tokens/list` | R | Owner and live scope | Page own metadata to locate orphaned tokens, omit secrets |
| `OP-ID-14` | `admin.stop-release` | K | Local admin, directory and work locks | Work stop, invalidate offers and emit host events |
| `OP-ID-14` | `admin.release @ admin-cli` | K | Matching stop, scope and administrator | Work release under directory and work locks, invalidate offers and emit change once |
| `OP-ID-15` | `hub.version` | R | None beyond the caller's grant | Return the version and source commit the build wrote into the program; no store is read |
| `OP-SRC-01` | `webhook.github` | S | Verified forge delivery and digest | Repository delivery, facts or reread obligation and source fence |
| `OP-SRC-02` | `webhook.linear` | S | Verified tracker event and digest | Tracker delivery, facts or reread obligation and source fence |
| `OP-SRC-03` | `source.github.read` | R | Budget, forge validators and comparison commits | Refresh newer confirmed families including review events and decisions under the source fence |
| `OP-SRC-04` | `source.linear.read` | R | Tracker revision, coverage and budget | Tracker refresh with links, forecast, actor and source fence |
| `OP-SRC-05` | `tracker.observed` | K | Integration grant, tracker revision | Tracker issue, graph, facets, transition and scope events with coverage, source fence |
| `OP-SRC-06` | `forge.observed` | K | Forge revision and comparison commits | Store pull facts, landed range and [approval evidence](evidence.md#pull-request-approvals), clear stale readiness and advance source fence |
| `OP-SRC-07` | `ci.observed` | K | Run revision and commit | Repository check event and source fence |
| `OP-SRC-08` | `intake.inventory` | K | Boundary, scope, page sequence, scan revision | Source scan page event, validated changes and source fence, remove only on complete proof |
| `OP-SRC-08` | `intake.inventory.start @ POST /v1/intake/inventory/start` | K | Full source grant and evidence revision | Source scan boundary, baseline revision and expiry, never extend the window by replay |
| `OP-VIEW-01` | `viewer.hello` | R | Directory viewer and capabilities | Return effective scope and grant |
| `OP-VIEW-02` | `viewer.snapshot` | R | Authorized inventory, inbox and health | Pin snapshot and initial feed position |
| `OP-VIEW-03` | `viewer.changes` | R | Grant and stream positions | Return complete delta or continuation parts, reset on gap |
| `OP-VIEW-04` | `work.list` | R | Scoped source, graph, facets and work | Seek authorized work rows |
| `OP-VIEW-05` | `work.show` | R | Authorized work ID | Join current attempt, receipt, thread references and scoped approval history |
| `OP-VIEW-06` | `feed.watch` | R | Scoped stream and local cursor | Flush watch output before local cursor rename |
| `OP-VIEW-07` | `feed.receipt.get` | R | Receipt ID and binding | Return authorized receipt event |
| `OP-VIEW-08` | `feed.thread.get` | R | Thread ID, revision and grant | Read retained thread event |
| `OP-VIEW-09` | `work.retry` | K | Work evidence, controls and remaining budget | Work retry request and budget accounting, schedule once |
| `OP-VIEW-10` | `work.hold` | K | Scope and revision | Work hold, invalidate eligibility and notify |
| `OP-VIEW-11` | `work.release` | K | Matching control and actor class | Work release of the one named control and reevaluate, service cannot lift human stop |
| `OP-VIEW-12` | `work.stop` | K | Attempt, drive or stage and authority | Work stop and invalidate offers, preserve admitted effects |
| `OP-VIEW-13` | `request.show` | R | Request ID, actor and scope | Return current control disposition |
| `OP-VIEW-14` | `browser.personal.write` | A | Browser credential and target at source | One direct send attempt, resolve uncertainty at source, no hub credential or write |
| `OP-VIEW-15` | `host.capacity` | R | Authorized hosts, reports and work | Seek capacity and scoped rolling metrics |
| `OP-VIEW-16` | `merge.wish` | K | Pull request evidence, policy, `work.merge` and live wish | Work merge wish with its recovery epoch, at most one live per pull request |
| `OP-VIEW-17` | `merge.withdraw` | K | Live wish and its merge effect | Work end the wish unless its effect is consumed |
| `OP-VIEW-18` | `merge.show` | R | Pull request evidence, wish, check and grant | Compute the merge controls of the requested items |
| `OP-VIEW-19` | `work.publication.decide` | K | Human grant, current attempt, preview digest, decision and effects | Update the proposal and its decision in work. Record an approval event for its host and a keyed receipt |
| `OP-VIEW-20` | `work.publication.show` | R | Human grant and attempt | Read the bounded proposal preview and its decision |
| `OP-VIEW-21` | `work.dispatch` | K | Human grant, trusted issue evidence, blockers, controls, quarantine and host | Record one pickup offer, its host-feed event and a keyed receipt in work |
| `OP-VIEW-22` | `work.answer` | K | Human grant, waiting question, its digest, issue evidence and host | Record the answer with the attempt that asked, lift that question's hold and keep a keyed receipt in work |
| `OP-HOST-01` | `host.feed` | R | Boot, grant and stream position | Return eligible events, host journals before acknowledgement |
| `OP-HOST-02` | `host.ack` | S | Prior checkpoint and stream | Host advance checkpoint monotonically |
| `OP-HOST-03` | `host.status` | S | Current boot and sample sequence | Host report, capacity observation and evaluation event |
| `OP-HOST-04` | `work.claim` | K | Prior outcome then offer, evidence and exclusivity | Work claim, attempt, lease, target locks and budget debit once |
| `OP-HOST-05` | `lease.renew` | S | Live lease, boot, grant and controls | Work update eligible lease deadlines only |
| `OP-HOST-06` | `lease.release` | S | Lease and unsettled effects | Work release eligible lease, retain unresolved locks |
| `OP-HOST-07` | `work.result` | K | Attempt, effect status, result kind and usage | Work proposal or terminal, run, verification and charge observations, child facts |
| `OP-HOST-08` | `world.read` | R | Evidence revision, coverage and scope | Read authorized world and pinned review page, refresh via source path |
| `OP-HOST-09` | `owner.lease.acquire` | K | Eligibility, former owner and drain | Work owner lease and generation |
| `OP-HOST-10` | `duty.notice` | K | Owner and notice occurrence | Work duty offer → admitted delivery and receipt |
| `OP-HOST-11` | `duty.labels` | K | Owner and expected labels | Work duty offer → admitted label diff and settlement |
| `OP-HOST-12` | `duty.board` | K | Owner and board revision | Work duty offer → admitted tracker change and settlement |
| `OP-HOST-13` | `duty.steward` | K | Owner and steward submission | Work duty offer → launch and individually admitted actions |
| `OP-HOST-14` | `duty.reflection` | K | Owner and reflection evidence | Work duty offer → launch and admitted record or issue |
| `OP-HOST-15` | `duty.epic-accept` | K | Owner and epic evidence | Work duty offer → launch and admitted verdict |
| `OP-HOST-16` | `duty.maintenance` | K | Evaluation generation and maintenance holds | Work eligibility and controls, offer for host effects only |
| `OP-HOST-17` | `host.gc.candidates` | R | Scoped work, leases and effects | Return advisory cleanup candidates |
| `OP-HOST-18` | `legacy.retired` | R | Route and version | Reject, no legacy state change |
| `OP-HOST-19` | `host.resync` | R | Grant and active offers, stops | Seek resync snapshot |
| `OP-HOST-20` | `host.held-state` | R | Host identity and retained attempts, effects | Seek held state across boots, no new authority |
| `OP-HOST-21` | `work.decline` | K | Offer, host and evaluation | Work decline and reschedule, no duplicate reoffer |
| `OP-WORK-01` | `harness.handshake` | R | Local manifest, protocol and digest | Return harness compatibility |
| `OP-WORK-02` | `pickup.execute` | L | Admitted pickup and snapshot | Local handoff and patch, draft and tracker artifacts |
| `OP-WORK-03` | `conflict.resolve` | L | Admitted repair and head | Local handoff and conflict proposal |
| `OP-WORK-04` | `review.respond` | L | Admitted review page and frozen occurrences | Local handoff, thread and summary reply artifacts |
| `OP-WORK-05` | `ci.repair` | L | Admitted repair and checks | Local handoff and proposed patch |
| `OP-WORK-06` | `followup.execute` | L | Admitted follow-up and merge | Local handoff and verdict |
| `OP-WORK-07` | `owner.duty` | L | Admitted duty and owner | Local handoff and proposed records |
| `OP-WORK-08` | `worker.evidence.refresh` | R | Compatible snapshot and commit pair | Local immutable evidence replacement |
| `OP-WORK-09` | `local.unmanaged.run` | L | Verified unmanaged proof under `OP-ID-11` and external claims | Standalone local records only, no hub admission |
| `OP-WORK-10` | `worker.cancel` | S | Local run and prior cancellation | Persist cancellation, retain capacity until confirmed exit |
| `OP-WORK-11` | `merge.check` | L | Local run, head and base | Persist the order before launch, then its verdict |
| `OP-EFF-01` | `effect.reserve` | K | Lease, owner, evidence and target exclusivity | Work reservation and provisional locks |
| `OP-EFF-02` | `effect.consume` | A | Pending invocation, live reservation and proposal | Work consume, anchor progress, possible start or send and retained locks |
| `OP-EFF-03` | `effect.status` | R | Scoped reservation or caller reserve key | Return status only |
| `OP-EFF-04` | `effect.reconcile` | K | Invocation and proof against retained anchor or runtime | Work settlement or running state, anchor update, unlock only on proof |
| `OP-EFF-04` | `admin.effect.resolve @ admin-cli` | K | Local administrator, escalation and proof bound to the invocation, or to a reservation never consumed | Work operator settlement and audit, release only on authoritative resolution |
| `OP-EFF-05` | `merge.delegate` | A | Certified head, policy and current merge evidence | Work admission → local journal and merge once → verified settlement or escalation |
| `OP-EFF-06` | `authority.transfer` | S | Drained authority and old generation | External conditional generation advance → local verified binding |
| `OP-EFF-07` | `grant.propagate` | S | Grant revision and destination progress | Directory closure or approval → local revision and leases → directory confirmation |
| `OP-EFF-08` | `effect.abandon` | K | Still reserved | Work abandon and free provisional locks only |
| `OP-EFF-09` | `effect.escalate` | K | Unresolved invocation and cause | Work escalation and operator event, preserve locks |
| `OP-EFF-10` | `merge.send` | A | Work wish, readiness and host/viewer grants | Reserve, consume once, and settle the wish with repository exclusivity |
| `OP-EXT-01` | `chat.slack.notify` | K | Occurrence and destination | Work pending delivery and deduplicated outcome |
| `OP-EXT-02` | `chat.slack.action` | K | Verified interaction and authority | Work trigger event and checked request or pending comment |
| `OP-EXT-03` | `outbound.webhook.deliver` | K | Source revision and receiver horizon | Source event with pending delivery, preserve first send and receipt |
| `OP-EXT-04` | `outbound.webhook.callback` | K | Delivery ID and callback sequence | Origin partition delivery progress, settle once |
| `OP-EXT-05` | `slot.pool.acquire` | K | Pool membership and capacity | Work slot reservation event and debit |
| `OP-EXT-06` | `slot.pool.start` | A | Live reserved slot | Work possible-start event, uncertain usage remains charged |
| `OP-EXT-07` | `slot.pool.renew-end-sync` | S | Slot inventory revision and exit evidence | Work update pool events, preserve unknown starts |
| `OP-EXT-08` | `auth.login.start` | R | Provider and allowed redirect | Directory fresh expiring login flow event with sealed verifier |
| `OP-EXT-09` | `auth.login.callback` | A | Matching flow and nonce | Directory consume flow → exchange once → scoped session |
| `OP-EXT-10` | `auth.session.manage` | S | Session identity and ownership | Directory session revocation or host closure, current-user lookup reads only |
| `OP-EXT-11` | `auth.self-enroll` | K | Live access and cap | Directory self-enrollment grant with owner ineligible |
| `OP-EXT-12` | `inbox.post` | K | Sender and recipients | Work context event only, no eligibility change |
| `OP-EXT-13` | `inbox.list` | R | Recipient and grant | Page authorized untrusted context |
| `OP-EXT-14` | `analytics.export` | R | Pinned revisions and cutoff | Seek authorized export, cancel on correction or withdrawal |
| `OP-EXT-15` | `teams.hierarchy` | S | Team graph, revision and membership | Directory acyclic edge and membership events with grant propagation |
| `OP-EXT-16` | `scaffolding.bundles` | R | Reviewed pins and connector approvals | Read policy, capture applied digests on result |
| `OP-EXT-17` | `learnings.loop` | K | Advisory signals and evidence | Work proposal event and admitted review request, never self-apply |
| `OP-EXT-18` | `host.config.manage` | K | Fleet admin and expected configuration revision | Directory config event and audit → host update event |
| `OP-EXT-18` | `POST /v1/config/get` | R | Signed host identity and binding | Return own overlay and digest, apply locally only if verified and newer |
| `OP-EXT-19` | `host.ownership.reassign` | K | Fleet admin and expected host revision | Directory profile, audit, revised scopes and propagation |
