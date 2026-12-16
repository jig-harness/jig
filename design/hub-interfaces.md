# How clients and integrations talk to the hosted hub

When a check fails, a phone needs a changed row, a dispatcher needs to
know which work to reconsider, and a build service may need to start a
workflow. Each gets only the information and authority its job requires.
This companion to [the hosted hub](hosted-hub.md) describes the shared
contract for the [dashboard](hub-data.md) and dispatchers attached to
the hub or running remotely. Local harness commands work without it
outside managed scope. Private tools and external integrations are optional
extensions with independent permissions.

## One definition for each message

Register each kind and version in code with its permitted senders,
direction, subject, size limits and meaning. Define requests, results and
coded failures with [Jig's shapes](../plugin/shared/shapes.ts). Infer
[TypeScript](../GLOSSARY.md) types, validate incoming data on both ends
and generate the [Jig Protocol](../plugin/protocol/README.md) chapter,
examples and machine-readable JSON schemas from those definitions
([ADR-0020](../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md)).
The [release that owns an interface](hosted-hub.md#what-each-installation-includes)
publishes its definitions. Package only the needed operations with
each client. A new dashboard operation alone changes no plugin files.
Reject unrecognized fields on instructions and permission-bearing inputs.
Only pass validated fields to handlers.

Here is how a change might look on the host feed.

```json
{
  "kind": "pr.changed", "v": 1, "id": "m7", "revision": 42,
  "payload": { "repo": "sample/widgets", "pr": 7, "fields": ["checks"] }
}
```

The authenticated sender retries `m7` unchanged. The receiver records the
sender, message ID, content digest and outcome together with acceptance.
The same message gets its previous receipt within the caller's current
scope. Reusing the ID with different content fails. Revision 42 orders
changes to this pull request within the source's current incarnation. A
[cursor](../GLOSSARY.md) records how far one subscriber read. A change
prompts reevaluation. It grants no permission to run anything.

Extend [the host handshake](../plugin/hub/core/host-routes.ts) with the
kinds and versions each end supports. Viewers negotiate on opening a
snapshot. External adapters agree versions when registered. Use the
highest common version. An optional field is compatible only where older
readers can safely ignore it. A required field, new meaning or incompatible
reader needs a new version. Unsupported work remains pending with a visible
reason. Never acknowledge data the client cannot apply. Resynchronize
with a compatible reader. Managed work pauses on incompatibility.

Make one coordinated breaking cutover. Upgrade the hub, dispatchers and
dashboard together. Retire the earlier [host protocol](control-plane.md)
without its 60-day overlap. Reject stale clients and require a fresh
handshake and snapshot. For subsequent releases support the hub, app,
dispatcher and integration runtime protocols released within 60 days in
either direction. Older packages can keep working when required
capabilities still match. Test actual combinations. The independently
released harness and plugin negotiate their local interface within their
declared range. A dispatcher declares the work order and result versions
it supports. Require one installed harness that satisfies both ranges
and the selected task's capabilities. A wire change beyond capability negotiation requires a
new path served alongside the old one for 60 days. Keep readers for retained
messages or migrate them before retiring a version. Test old and new peers
in both directions, independently of the published chapter's version.

## HTTP and reconnects

Keep typed operations in the [portable core](../plugin/hub/core/ports.ts).
Use [Elysia 2](https://next.elysiajs.com/blog/elysia-20-rc/) for HTTP
routing in the process adapter and
[Eden Treaty](https://next.elysiajs.com/eden/treaty/overview/) for
TypeScript clients. This [server and client pair](../GLOSSARY.md#elysia-and-eden-treaty)
shares types within a build. Adapt Jig shapes to the server's validator.
Keep deadlines, cancellation, byte limits, signature checks and governed
requests around the typed calls. Verify signed bytes before parsing or
transforming them. Keep framework imports outside the core.

The framework choice remains provisional until release verification provides
a pinned, reproducible trial. That verification needs an installed server without
the plugin or checkout, a real browser reconnect, isolation
between listeners, signed error responses and slow-client load tests.

Start each new subscription with a 30-second [long poll](../GLOSSARY.md)
over HTTPS. Answer immediately when data is ready. Set the request deadline
above the hold, bound each batch and reconnect immediately on success.
Spread retries over time on failure. A negotiated
[WebSocket](../GLOSSARY.md) could later carry the
same messages, acknowledgements and cursors.

- The [viewer feed](../GLOSSARY.md#viewer-feed) starts with a snapshot and
  its matching cursor. Apply changes and removals together before advancing
  the cursor. Resume on phone foreground. Replace the snapshot on expiry.
- A host holds one subscription for its scope. Save pending targets, kinds
  and revisions before advancing its separate cursor. On expiry, reconcile
  the whole authorized scope from a fresh starting cursor. Combine repeated
  signals and evaluate the latest facts once.
- Attach the latest routine resource sample to the next host request.
  Send urgent reports such as worker exit immediately in a separate short
  request while the poll is open. Persist results until acknowledged.
  Renew leases and acknowledge deliveries on their own deadlines even
  under continuous traffic.

## Who can do what

Derive identity from authentication. Check the operation, audience, current
grant and target at admission, again before releasing a held answer and
before any effect. Keep [listener isolation](hub-enterprise-auth.md#explicit-listener-isolation)
and keep all application interfaces private. Where a sender needs a
public path, expose only its registered `/webhooks/` route through the
webhook tunnel.

| Caller and proof | Allowed scope |
| --- | --- |
| Viewer via a trusted private front or a verified human session on its own listener | Granted repositories and permitted host details. Protect browser requests that change state against [cross-site request forgery](../GLOSSARY.md#csrf). |
| Enrolled host via its credential and [proof of key possession](#registering-a-dispatcher) | Approved repositories, queues, roles and pool memberships. The [client](../plugin/hub/host/client.ts) checks the pinned hub signature over its nonce, response status and exact body. |
| Worker via the assigning host | Read its assigned snapshot and request a newer revision. Keep host and pool credentials local. Scope any [watch credential](../GLOSSARY.md#watch-credential) to that assignment and its lifetime. |
| Private tool client via a short-lived credential issued for that service | Only the intersection of explicitly delegated operations, current caller rights and assignment scope where applicable. |
| Source or callback via a distinct signing key | Its registered subjects and message kinds only. A callback can report on its own delivery. |

Bind cursors to audience, identity and scope. On a
[grant revision](../GLOSSARY.md#grant-revision) change, invalidate affected
reads, clear withdrawn rows, reject late replies and reacquire a scoped
snapshot. Refuse expired, revoked or unverifiable access, including on
replay and request lookup.

### Registering a dispatcher

Extend [the existing join](../plugin/hub/README.md#enrolling-a-dispatcher)
and the [enterprise enrollment proposal](hub-enterprise-auth.md#idp-verified-host-self-enrollment).
At cutover every dispatcher needs a fresh grant. Keep join and host
traffic on the private listener. The attached installer asks the operator
to confirm both identities and the requested access as part of setup.
It reads the hub fingerprint from trusted local installation state and
connects over loopback. Keep administrator credentials off the dispatcher.
Remote operators obtain the fingerprint through a separate trusted
channel and use private HTTPS. Require the pin before join and verify every reply.
Being on the same machine confers no authority.

1. Generate a persistent [host signing key](../GLOSSARY.md#host-signing-key)
   and a separate temporary key to decrypt the grant's credentials.
   Keep both private keys outside workspaces, agent access, backups and
   images. Rate-limit join attempts. Keep the eight-character code's
   ten-minute expiry and five-failure lockout. Use a separate secret to
   poll for approval.
2. In a separate authenticated session the approver types the code and
   matches **both** key fingerprints to the joining machine's display.
   Names are for display only. Confirm the machine, user, state
   incarnation, repositories, tracker queues and roles. Grant only the
   approved subset. Owner duties and pool membership require separate
   grants. Registration alone grants no merge authority. Self-enrollment,
   if enabled, gives contributors only their verified scope.
   Sign the grant over those bindings, the hub identity, join ID,
   immutable host and owner IDs, enrollment generation, expiration and
   a single-use challenge. Require the host's signature over the grant
   and challenge to redeem. Check access, uniqueness and host limits
   at approval and again atomically with consuming the grant. Seal
   credentials to the approved temporary key.
3. Require the credential and a fresh [signed request](https://www.rfc-editor.org/rfc/rfc9421.html#section-7.2.2)
   on each enrolled request, including reconnects. Cover destination,
   method, path, query, verified body digest, credential identifier,
   incarnation, authority generation or recovery epoch, creation time, short
   expiry and a one-use nonce. Check the signature against the enrolled
   key. Reject stale or reused proofs before admitting work. Keep consumed
   nonces through expiry across restarts and restores. Restore either preserves
   the nonce-consumption state independently of the restored database or
   advances the recovery epoch; in either case it rejects every pre-restore
   proof. A retry uses a fresh proof and the original message ID.
4. Keep the [90-day lifetime and final 14-day rotation window](../plugin/hub/core/host-wire.ts).
   Refresh only with current proof and verified scope. Stage a single
   replacement, invalidate its predecessor on first use and never extend
   the old expiry. Expired credentials, lost or changed signing keys and
   new host incarnations require fresh approval. Revoke the old enrollment
   before replacing a cloned or restored host. A copied token alone fails.
   A copied private key and token can impersonate the machine until
   revocation. Treat suspected copies as compromise.

Record grants, rotation, scope changes, leave and revocation without
secrets in the [durable history](hub-data.md#storage-and-retention).
Persist leave requests and retry to confirmation. The sole exception to
live credentials after revocation is a signed retry for that exact
enrollment generation. Check the key in its durable revocation record.
Return only an acknowledgement. Leave any newer enrollment untouched.

Test a key substitution at redemption, replay after restart and revocation
during a held poll. Expect no grant, duplicate action or protected reply,
including after restoring an older backup. Exercise reads and credential
operations with a still-unexpired pre-restore proof and require refusal.

### Changing access across partitions

Follow the [proposed pool membership rule](hub-slot-pools.md#one-transaction-per-pool) for every
grant. Keep the approved scope and revision in the directory and an
enabled revision in each affected repository, tracker, host and pool
partition. Compare the local enabled revision in the same transaction
that grants work, renews a lease or [consumes permission](hosted-hub.md#who-may-publish).

On revocation or narrowing, block new admissions in the directory
first. Reject affected current and staged credentials, pending grants
and delegated access, including watches. Close held requests and
recheck scope before releasing replies. Disable the old revision and
its leases in every affected partition before confirming revocation
in the directory. Enabling goes in reverse. Approve a fresh revision
in the directory before enabling it locally. Require both checks.
Reject out-of-order updates. Keep incomplete changes closed and resume
them from durable progress.

Pause a launch after its directory check. Complete revocation, then
resume it. Expect the work partition to refuse the stale revision.
If permission consumption won the race before local closure, reconcile
the possible start or send before transferring work.

### Private tools and work requests

Expose [Model Context Protocol](../GLOSSARY.md#mcp-model-context-protocol)
(MCP) [tools](https://modelcontextprotocol.io/specification/latest/server/tools)
on a private endpoint over the same operations. A caller asking why a pull
request is blocked gets its revision, failed checks, unresolved threads
and pending decision. In [managed mode](../GLOSSARY.md#managed-mode), an
authorized retry from MCP or the hosted dashboard names the work, expected
revision and [idempotency key](../GLOSSARY.md#idempotency-key). First check
current access, then look up the caller and key and verify the original request
digest. An exact duplicate returns its original durable request ID even when
the work has since advanced; apply the expected-revision precondition only to
a new key. Reject changed inputs and return a durable request ID for progress
lookup. Recheck authority and eligibility before acting.

The host prepares a [work order](../GLOSSARY.md#work-order) after admission.
It binds one work ID and numbered attempt to the
[authority generation](../GLOSSARY.md#authority-generation), evidence
revision and scoped snapshot. A conflict names head and base commits, a
review round its threads, a repair its build run and run attempt, and a
follow-up its merge commit. The host chooses the account and checks the
current grant and target before publishing. Local commands cannot bypass
these checks on managed work. A superseded attempt cannot settle current work.

Personal writes still go [directly from the browser](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)
or the person's own machine. Verify the actor and question version or
reviewed commit. Decisions requiring proof of human presence retain their
attestation rules. A later inbox and outbox could carry context addressed
to an issue, pull request or attempt, visible only to authorized recipients.
Reading that text never grants permission or answers a decision.

## External sources and chat

Use external adapters for new sources. They translate native events or
poll the source, then submit typed observations through a narrow hub
interface. The hub runs no supplied polling scripts.

For a fully private installation, run a polling connector outside the hub
where it can reach the [forge](../GLOSSARY.md), tracker and private intake.
Give it read-only source access and a separate credential valid only for
ingesting its own namespace. It cannot claim work, launch sessions or
request actions. Bound page counts, read rate, time and spend. Persist
progress after acknowledgement, resume after interruptions and periodically
check the complete inventory. Display sync age, gaps and incomplete scans.
To infer removal from absence, [check the row revision](hub-data.md#the-live-inventory)
from before the scan against a complete, consistent snapshot of the
same scope. Confirm missing items individually if pages can shift.

Otherwise the signed [webhook](../GLOSSARY.md) route must be reachable by
its sender. When both paths operate, assign one reader per source and
scope. Share the latest source revision, collapse concurrent hints into
one refresh and skip reads already satisfied by an observation. Reserve
polling for reconciliation and uncovered facts.

For new intake routes, bound the raw body and rate. Verify the signature
over the exact bytes, timestamp and delivery ID, reject expired deliveries
and check the payload against the sender's scope. Acknowledge only after
durable intake. Reject older source revisions. Reconcile conflicting
observations without a reliable order before relying on them.

- **Continuous integration** ([CI](../GLOSSARY.md)). A Jenkins adapter or
  another build service can report repository, commit, job, run, attempt,
  status and evidence reference. Keep logs at the source. Confirm the
  current run before repair. A report alone cannot certify a required
  check for [merge](../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md).
- **Issue trackers.** The hub accepts a scoped hint to refresh an issue
  it can read, or normalized observations and explicit
  removals for a [tracker namespace](../GLOSSARY.md) it cannot read.
  For instance, an omitted assignee is unknown and a null assignee
  confirms the issue is unassigned. A partial inventory cannot delete
  items. Limit unverified sources to display and notifications
  until a trusted [tracker adapter](../plugin/skills/do-item/scripts/lib/tracker/index.ts)
  can check current facts and enforce the requested operation.
- **Slack.** Keep [notification delivery](../plugin/chat/webhook.ts)
  separate from the [chat bridge](../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md).
  The bridge opens Socket Mode outbound, verifies workspace, linked login
  and repository rights, then submits one checked request per interaction.
  Its named identity exception applies only to the bridge.

## Triggering a workflow elsewhere

A team can subscribe its own service to an approved event, for example
a confirmed merge. The hub sends a signed webhook even with all
dispatchers offline. The receiver can run a procedure anywhere and update
its tracker with its own credentials. Its policy controls that action.
This grants no access to [isolated Jig procedures](../docs/adr/ADR-0032-procedure-permissions.md)
or to a person's accounts.

1. A hub administrator approves a service identity, fixed HTTPS destination,
   repository scope, event filter, permitted fields, costs and callback
   key. Recheck policy before each send. Reject redirects and destinations
   supplied in event data. Commit the pending delivery with the triggering
   change. Derive its identity from the subscription and the transition
   at the source. For a merge use the source instance, repository and
   pull request identifiers and merge commit. A poll and a webhook
   reporting that merge create one delivery even with different message IDs.
2. Resolve the approved destination through the governed transport immediately
   before every send and status check. Bind that connection to the approved
   DNS result and egress policy; reject loopback, link-local, metadata and
   unauthorized private addresses, including after a redirect or DNS rebinding.
   A private receiver needs an explicit isolated egress authorization.
   Sign the destination, timestamp, stable delivery ID and exact payload
   with the hub's integration key. Use [governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md)
   for sends and status checks. Reserve budget, enforce deadlines and
   retry limits, classify failures and record costs. A receipt acknowledges
   acceptance. Require the receiver to deduplicate by delivery ID before
   starting work.
3. If completion matters, accept a signed callback for that subscription,
   delivery and external run. Record progress in order and settle once.
   On a lost response, reconcile by ID or retry the same delivery within
   the receiver's deduplication window. After acceptance, check status
   without starting a new run. Preserve delivery identities, first send
   times and receipts outside the restore set through the replay horizon.
   Reconcile before resuming after restore. A missing send history,
   exhausted retry budget or expired deduplication window blocks another
   send. Surface the uncertain outcome for reconciliation. Recheck
   tracker facts before any dependent action.
4. Carry origin and cause through updates, suppress returns to a preceding
   subscription and bound the chain. For systems that lose this information,
   restrict triggers to transitions the workflow cannot regenerate.
   Replaying a delivery preserves its identity.

## Review

On 2026-12-16 an independent Codex reviewer examined the data and
integration contracts at `dd1c23b6ae8711755080ae4415d1893c2b1bfd05`.
An independent Codex architecture reviewer examined the revised
design, including enrollment, at `e985e886e365e469a349481667fbf0324c2591e2`.
