# How clients and integrations talk to the hosted hub

When a check fails, a phone needs a changed row, a dispatcher needs to
know which work to reconsider, and a build service may need to start a
workflow. Each gets only the information and authority its job requires.
This companion to [the hosted hub](hosted-hub.md) describes the shared
contract for the [dashboard](hub-data.md) and dispatchers attached to
the hub or running remotely. Local harness commands work without it
outside managed scope. The [command-line interface](../GLOSSARY.md)
(CLI) can also use the hub directly. Private tools and external
integrations are optional extensions with independent permissions.

## One definition for each message

Give the shared contracts one internal workspace, `packages/protocol`.
The hub owns its network operations. The harness owns its local invocation
interface. Each owner maintains the corresponding declarations there
and publishes its own [Jig Protocol](../plugin/protocol/README.md) chapters.
The workspace has no process, install command or independent release.

For each new contract register its operation, message versions, audience,
direction, subject, size limit and meaning. Use [TypeBox](../GLOSSARY.md#typebox)
for the request, reply and coded error schemas. Derive
[TypeScript](../GLOSSARY.md) types, runtime validators, examples,
[JSON Schema](https://json-schema.org/draft/2020-12) and the generated
chapter from those declarations under [ADR-0020](../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md).
Keep the definitions portable across browsers, Bun and other adapters.
Exclude server code, storage, policy and secrets. Validate received
values on both ends. Reject unknown instruction and permission fields
before any conversion, defaulting or removal of fields.

For a contract being moved, compare the [current Jig shape](../plugin/shared/shapes.ts)
and its replacement against the same valid and invalid examples. Include
omitted versus null fields, integer bounds and unknown keys. Until the
move, the existing shape is authoritative. After the move, replace the
declaration. Generate any required internal `Shape` representation
from the same schema. Change the version for changed meaning. Keep
comparison fixtures outside shipped products.

In the [example exchange](hub-protocol-examples.md#what-changed), the
hub retries `pr.changed` message `m2` unchanged. The receiver records the
sender, message ID, content digest and outcome together with acceptance.
A duplicate of this notification gets its original acknowledgement
within the caller's current scope. Never reissue [permission to launch
or publish](hosted-hub.md#who-may-publish) on replay. Reusing the ID
with different content fails.

Revision 81 orders changes to this pull request within the source's
current incarnation. A [cursor](../GLOSSARY.md) records how far one
subscriber read. The change prompts reevaluation only.

Retire the illustrative exchange once generated examples cover it.
The [protocol design session](#reviewing-the-complete-protocol) will
settle the contracts before implementation.

Use the [host handshake](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/host-routes.ts), opening
viewer or CLI request and integration registration to check the
[approved package set](hosted-hub.md#what-each-installation-includes),
message versions and capabilities required for each operation. Check
the selected agent plugin, dispatcher and harness together for work
orders and results. These checks grant no authority. Today the hub's
configuration names the packages that pass. Released machines up to 8
weeks older than the hub will pass by their signature
([how the hub will decide](releases.md#what-the-hub-checks-at-sign-in)).

Reject unexpected versions or missing capabilities with a coded
error and reinstall guidance. Keep affected work pending. Never
acknowledge a message that cannot be applied or downgrade to an older
protocol. Before changing versions migrate retained state and pending
messages or reconcile them explicitly. Refuse activation on any gap.
Keep message versions distinct from chapter and product versions.

### Field names and operation names

Use [lower camel case](../GLOSSARY.md#lower-camel-case) for every
Jig-defined JSON field in these contracts, including nested fields,
CLI JSON and [JSON Lines](../GLOSSARY.md), and Model Context Protocol
([MCP](../GLOSSARY.md#mcp-model-context-protocol)) arguments and results.
Treat acronyms as words, as in `workId`, `runUrl`, `headSha`
and `ciStatus`. Spell message kinds as lowercase words separated by dots
(`pr.changed`). Use lowercase words joined by hyphens for error codes
(`rate-limited`) and CLI flags (`--expected-revision`).

Validate exact names. In a closed object reject `work_id` even if
`workId` is absent. Accept no aliases and never convert case on input.
Translate external fields explicitly at the source adapter after
authenticating the original bytes. Preserve opaque identifiers,
data used as map keys and literal values. Leave configuration files
and database names alone.

### Reviewing the complete protocol

The next design step after architecture review is a dedicated session
to design and review the full protocol. Finish that review before
breaking implementation into tasks or freezing any interface.

- List every operation in both directions across the hub, app, CLI,
  MCP tools, plugin, dispatcher, harness, worker, integration runtime
  and external adapters.
  Account for setup and revocation as well as normal operation. Name the
  owner, caller, recipient, hub instance, identity, permission, scope and point at
  which each consequential action becomes authoritative.
- Specify each request, response, event, acknowledgement and error.
  Describe how each message version maps to transports and routes,
  including authentication, signatures, timeouts and size limits.
  Define message ordering, duplicate handling, replay, cursor expiry,
  reconnects and recovery. State which combinations the
  [tested set](hosted-hub.md#what-each-installation-includes) accepts
  and how incompatible versions fail. Include migration of pending records.
- Review concrete schemas for `packages/protocol`, fixed examples of
  accepted and rejected messages with expected results, and a
  [verification matrix](hub-verification.md#what-a-change-must-show)
  mapping each operation to tests, models and proofs by risk.

Require independent review from both sides of each interface. Proceed
only when every operation has a complete entry, the example messages
match the schemas or fail as specified, and the participants agree on
the allowed effects and recovery after a lost reply.

## HTTP and reconnects

Keep typed operations in the [portable core](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/ports.ts).
Use [Elysia 2](https://next.elysiajs.com/blog/elysia-20-rc/) for HTTP
routing in the process adapter and
[Eden Treaty](https://next.elysiajs.com/eden/treaty/overview/) for
TypeScript clients. Build each audience's routes from its own part of the
registry. Emit only those route declarations for the client and import
them with `import type` for [Eden Treaty](../GLOSSARY.md#elysia-and-eden-treaty).
Bundle the client runtime and its validators separately. A viewer build
must neither expose host methods in its types nor pull in the server
at runtime. Check the declarations against the actual routes, compile a
wrong-audience call expecting failure and inspect the shipped bundle.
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
Spread retries over time on failure. A future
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

Bind every exchange to a [hub instance](hub-data.md#instance-boundaries).
A trusted listener or registered integration route fixes the expected
instance. Verify the caller and intended recipient against that
instance's keys and policy. A header, host name or field supplied by
a caller cannot select a different instance. Pass the verified context
to storage and background jobs. Refuse missing or conflicting bindings.

Bind credentials, enrollment, sessions, grants, signing and delegation
to that identity. Include it in signed requests and replies. Scope
feed subscriptions, cursors, idempotency keys and receipts to the same
instance. Recheck the binding on reconnect, delivery and replay.
Keep each external route and its verification secret specific to one
instance. A client switching hubs must open a new session and cannot
reuse the previous hub's cached answers or pending requests.

| Caller and proof | Allowed scope |
| --- | --- |
| Viewer via a trusted private front or a verified human session on its own listener | Granted repositories and permitted host details. Protect browser requests that change state against [cross-site request forgery](../GLOSSARY.md#csrf). |
| CLI via a short-lived credential for the signed-in person or an explicitly delegated service | The operations and resources allowed to that caller for this client. No inherited host, browser or administrator privileges. |
| Enrolled host via its credential and [proof of key possession](#registering-a-dispatcher) | Approved repositories, queues, roles and pool memberships. The [client](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/host/client.ts) checks the pinned hub signature over its nonce, response status and exact body. |
| Worker via the assigning host | Read its assigned snapshot and request a newer revision. Keep host and pool credentials local. Scope any [watch credential](../GLOSSARY.md#watch-credential) to that assignment and its lifetime. |
| Private tool client via a short-lived credential issued for that service | Only the intersection of explicitly delegated operations, current caller rights and assignment scope where applicable. |
| Source or callback via a distinct signing key | Its registered subjects and message kinds only. A callback can report on its own delivery. |

Bind cursors to audience, identity and scope. On a
[grant revision](../GLOSSARY.md#grant-revision) change, invalidate affected
reads, clear withdrawn rows, reject late replies and reacquire a scoped
snapshot. Refuse expired, revoked or unverifiable access, including on
replay and request lookup.

### Registering a dispatcher

Extend [the existing join](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md#enrolling-a-dispatcher)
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
   on each enrolled request, including reconnects. Cover instance identity,
   destination, method, path, query, verified body digest, credential identifier,
   incarnation, authority generation, recovery epoch, creation time, short
   expiry and a one-use nonce. Check the signature against the enrolled
   key. Reject stale or reused proofs before admitting work. Keep consumed
   nonces through expiry across restarts. On every restore, fence old
   replicas and advance the epoch outside the restore set before opening
   any listener. Require the current epoch in each signed request, including
   reads, refresh, leave and join redemption. Cancel old challenges and
   grants in progress. Obtain the new epoch in a pinned, signed reply
   bound to a fresh client challenge. Without a verified epoch, admit no
   operation. A retry uses a fresh proof and the original message ID.
4. Keep the [90-day lifetime and final 14-day rotation window](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/host-wire.ts).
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
including after restoring an older backup. Withhold a signed read and
refresh before restore. Deliver each unused proof afterwards, still
unexpired. Reject both even though neither nonce has been seen.

### Changing access across partitions

Follow the [proposed pool membership rule](hub-slot-pools.md#one-transaction-per-pool) for every
grant. Keep the approved scope and revision in the directory and an
enabled revision in each affected partition, including the hub's work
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

### The local CLI as a hub client

The installed `jig` executable calls the private hub directly. A person
or script can discover work, see why a pull request is blocked, inspect
checks and decisions, watch a selection, request a retry and follow its
receipt. With the appropriate grants, inspect fleet health and
[query or export measurements](hub-data.md#seeing-where-the-work-went).
The app, CLI and MCP tools call the same operations. The CLI needs
neither a browser nor an MCP client to run them.

An operator investigating a failed check could use these proposed commands.

```sh
jig hub work list --repo sample/widgets --json
jig hub work show w7 --json
jig hub watch --repo sample/widgets --cursor-file ./work.cursor --jsonl
jig hub work retry w7 --attempt 3 --expected-revision 42 --key retry-w7-r42 --json
jig hub request show r9 --json
```

The harness's `jig hub` client is separate from the [administrative
and enrollment commands](hosted-hub.md#what-each-installation-includes)
installed with the server and dispatcher. Select a trusted hub profile
and authenticate as the caller. Keep
credentials out of arguments, output, workspace files and child agents.
Scripts use a scoped service identity. Never borrow the dispatcher's
credential. A service cannot answer a question requiring a person.
Access or connection failure cannot trigger a fallback write. Unmanaged
local skills require no hub profile.

In `--json` mode return a versioned result or coded error on standard
output. Include a trace identifier for support when available.
Reserve standard error for diagnostics. Exit zero on a valid
answer or a recorded request. Document stable nonzero exits for invalid
input, denied access, stale revisions and transport failure. Return
request IDs and distinguish acceptance from completion. If a timeout
leaves acceptance unknown, repeat the same key and payload.

For a watch, `--jsonl` emits one JSON Lines record
per complete viewer batch, including its cursor. With `--cursor-file`
save progress atomically after successful output. A crash can repeat
the last batch. Consumers needing durable processing store the cursor
with their result and resume with `--start-cursor` instead. Limit
token length, validate it on every resume and bind it to the caller,
hub, filters and grant. A cursor confers no authority.
On expiry emit a reset and new snapshot. On revocation stop delivery
and discard withdrawn state. Reconnecting may never widen scope.

### Private tools and work requests

Expose [MCP tools](https://modelcontextprotocol.io/specification/latest/server/tools)
on a private endpoint over the same operations. A caller asking why a pull
request is blocked gets its revision, failed checks, unresolved threads
and pending decision. In [managed mode](../GLOSSARY.md#managed-mode), an
authorized retry from MCP, the CLI or the hosted dashboard names the work, expected
revision and [idempotency key](../GLOSSARY.md#idempotency-key). First check
current access, then look up the caller and key and verify the original request
digest. An exact duplicate returns its original durable request ID even when
the work has since advanced. Apply the expected-revision precondition only to
a new key. Reject changed inputs and return a durable request ID for progress
lookup. Recheck authority and eligibility before acting.

Drop the reply for the sample retry, let the work advance and repeat
the request through another client as the same caller with the same
scope. Expect the original receipt `r9`. Reusing the key with a different
revision fails. Revoking the caller's access prevents even receipt lookup.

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
  until a trusted [tracker adapter](../packages/harness/src/shared/tracker/index.ts)
  can check current facts and enforce the requested operation.
- **Slack.** Keep [notification delivery](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/chat/webhook.ts)
  separate from the [chat bridge](../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md).
  The bridge opens Socket Mode outbound, verifies workspace, linked login
  and repository rights, then submits one checked request per interaction.
  Its named identity exception applies only to the bridge.
- **Mobile Web Push.** Browser subscriptions, per-hub VAPID keys and governed
  Web Push delivery for the Hub-served PWA are specified in
  [hub-mobile.md](hub-mobile.md#web-push-notifications-in-hub-10-built).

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
   DNS result and egress policy. Reject loopback, link-local, metadata and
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
An independent Codex reviewer examined the CLI, shared contracts and
restore checks at `ba3b5200c86f4a4edf6d854e2c7ac154d6790fe1`.
An independent Codex reviewer examined the naming rules, example
exchange and protocol review criteria at
`78b5389f98599251c5cc3dcbd5486edd6d833ec4`.
