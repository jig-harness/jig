# How clients and integrations talk to the hosted hub

When a check fails, a phone needs a changed row, a dispatcher needs to
know which work to reconsider, and a build service may need to start a
workflow. Each gets only the information and authority its job requires.
This companion to [the hosted hub](hosted-hub.md) describes the shared
contract for the [dashboard](hub-data.md) and dispatchers attached to
the hub or running remotely. Local harness commands
work without it. Private tools and external integrations are optional
extensions with independent permissions.

## One definition for each message

Register each kind and version in code with its permitted senders,
direction, subject, size limits and meaning. Define requests, results and
coded failures with [Jig's shapes](../plugin/shared/shapes.ts). Infer
[TypeScript](../GLOSSARY.md) types, validate incoming data on both ends
and generate the [Jig Protocol](../plugin/protocol/README.md) chapter,
examples and machine-readable JSON schemas from those definitions
([ADR-0020](../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md)).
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
handshake and snapshot. For subsequent releases restore the 60-day window
in either direction. Changes beyond capability negotiation then require a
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

An isolated [Bun](../GLOSSARY.md) trial with release candidates exercised
a held viewer request, a separate host submission, client type errors and
rejected inputs. The browser bundle only compiled. Release verification
needs pinned, licensed, reproducible [vendored bundles](../CONTRIBUTING.md#adding-or-changing-a-plugin-skill),
an installed copy without dependencies, a real browser reconnect, isolation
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
| Enrolled host via its own bearer credential | Approved repositories, queues, roles and pool memberships. The [client](../plugin/hub/host/client.ts) checks the pinned hub signature over its nonce, response status and exact body. |
| Worker via the assigning host | Read its assigned snapshot and request a newer revision. Keep host and pool credentials local. Existing drives retain their narrow [watch credential](../GLOSSARY.md#watch-credential). |
| Private tool client via a short-lived credential issued for that service | Only the intersection of explicitly delegated operations, current caller rights and assignment scope where applicable. |
| Source or callback via a distinct signing key | Its registered subjects and message kinds only. A callback can report on its own delivery. |

Bind cursors to audience, identity and scope. On a
[grant revision](../GLOSSARY.md#grant-revision) change, invalidate affected
reads, clear withdrawn rows, reject late replies and reacquire a scoped
snapshot. Refuse expired, revoked or unverifiable access, including on
replay and request lookup.

### Private tools and work requests

Expose [Model Context Protocol](../GLOSSARY.md#mcp-model-context-protocol)
(MCP) [tools](https://modelcontextprotocol.io/specification/latest/server/tools)
on a private endpoint over the same operations. A caller asking why a pull
request is blocked gets its revision, failed checks, unresolved threads
and pending decision. In [managed mode](../GLOSSARY.md#managed-mode), an
authorized retry from MCP or the hosted dashboard names the work, expected
revision and [idempotency key](../GLOSSARY.md#idempotency-key). Store the
request once per caller and key, reject changed inputs and return a durable
request ID for progress lookup. Refuse stale revisions. Recheck authority
and eligibility before acting.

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
   change, unique per subscription and event. Keep it until acknowledged
   or the retry budget expires.
2. Sign the destination, timestamp, stable delivery ID and exact payload
   with the hub's integration key. Use [governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md)
   for sends and status checks. Reserve budget, enforce deadlines and
   retry limits, classify failures and record costs. A receipt acknowledges
   acceptance. Require the receiver to deduplicate by delivery ID before
   starting work.
3. If completion matters, accept a signed callback for that subscription,
   delivery and external run. Record progress in order and settle once.
   On a lost response, reconcile by ID or retry the same delivery within
   the receiver's deduplication window. After acceptance, check status
   without starting a new run. Surface an unknown outcome when proof runs out.
   Recheck tracker facts before any dependent action.
4. Carry origin and cause through updates, suppress returns to a preceding
   subscription and bound the chain. For systems that lose this information,
   restrict triggers to transitions the workflow cannot regenerate.
   Replaying a delivery preserves its identity.
