# Serving the Hub and recovering its decisions

A person returning to a phone should see a complete, current view or a
clear warning that it is stale. A machine returning after a failed upgrade
must be able to tell whether an earlier decision took effect. Both need
an authoritative position to resume from.

This [stack study](hub-stack/README.md) recommends a browser and server
boundary and a production recovery service. The [trials](hub-stack/application/README.md)
exercise small contracts. Library and hosting choices remain provisional.

## Keep the listeners separate

Follow the [listener matrix](hub-protocol/README.md) even on one machine.
Build a separate route table and bind a separate socket for each audience.
Expose only source webhook routes through the public tunnel. Keep enrolled
hosts on their own private listener. Put the trusted front and scoped
command-line clients on `feed`, and the session cookie and dashboard
assets on `auth` when enabled. In front-only mode serve the static app
at the private front. Reject any route outside that listener's list
before dispatch. Never choose a listener or principal from a caller's
claimed identity. Test both direct socket access and the proxy routes.

- Use [TypeBox](../GLOSSARY.md#typebox) in the internal protocol package.
  Derive the browser-safe validators, types and portable schemas from the
  same closed declaration for each audience. The trial uses `typebox` 1.x.
  Before changing the [blueprint](hub-protocol/typebox-blueprint.md)
  from `@sinclair/typebox`, require agreement with the existing schema
  fixtures on accepted values, rejected values and unchanged output.
- Try [Elysia and Eden Treaty](../GLOSSARY.md#elysia-and-eden-treaty)
  on Bun. Emit each client's declaration from its actual routes.
  Keep [Eden](https://next.elysiajs.com/eden/treaty/overview/) behind a
  typed viewer client. Route outbound calls through the
  [governed transport](hub-resilience.md). A signed exchange needs
  access to bytes before any client decoder runs. Use the byte transport
  directly where a typed client cannot guarantee that order.
- Bound the stream, authenticate the exact bytes and target, then parse
  once and validate without conversion. Verify singleton security headers
  at an ingress that can observe duplicates. Reject a deployment that
  merges them or rewrites signed paths. Sign the final host status and
  serialized bytes, including refusals and overloads, before writing.
  An unverifiable error conveys no retry or grant. Follow the
  [signature and replay rules](hub-protocol/README.md) and
  [safe error mapping](hub-observability.md), including framework errors.
- Require explicit TypeBox initialization in the bundle and strict
  validation **before** framework normalization. In the trial, an
  unknown property and a string in an integer field both reached the
  handler under defaults. Disabling normalization alone still admitted
  the string. The viewer parser calls `Value.Check` on the original
  parsed value. Signed routes use `parse: "none"` and verify first.

If an adapter cannot meet these checks, keep the same generated contract
and use Bun's request handler and a small typed fetch adapter. Keep
routing, storage and signing code out of the protocol and browser graph.

## One feed for the whole dashboard

Keep the [Relay interactions](prototypes/relay-dashboard/README.md).
The interactive prototype used [React](../GLOSSARY.md#react),
[TanStack](../GLOSSARY.md#tanstack), [Base UI](../GLOSSARY.md#base-ui) and
compiled [Tailwind CSS](../GLOSSARY.md#tailwind-css); the shipped `packages/app`
dashboard on `hub-1.0` implements the same responsive views in plain TypeScript
and CSS, with the server owning filtering, sorting and keyset paging and
preserving focus by row identity across updates. The hub serves static files
from its tested app build, including the installable
[mobile PWA shell and Web Push boundary](hub-mobile.md).

1. One controller per active viewer scope owns the
   [snapshot and changes](hub-protocol/catalog-identity-and-sources.md)
   across routes. Key its in-memory Query entry by instance, principal,
   grant revision, scope digest and views. Stage all pages and keep page
   one's cursor; a load stopped in the middle goes on from the page it
   reached while the Hub keeps that snapshot. Suppress independent focus
   refetches and automatic mutation retries. Keep the last confirmed view
   and its cursor on the device as
   [ADR-0016 v1.15](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-21--the-dashboard-keeps-its-last-list-on-the-device-v115)
   allows: shown at a start as of its time, never evidence for an act,
   resumed from its cursor after hello confirms the same scope.
2. Hold one poll for up to ten seconds with an eighteen-second request deadline.
   On a split revision retain the last committed cursor and request consecutive
   parts by batch identifier and index. Check scope, grant, sequence and
   part totals throughout. Bound staging memory and lifetime. Publish
   rows, removals, Inbox, Health and final cursor in one immutable cache
   replacement. Invalidate affected filtered pages and details together.
   Never combine old action evidence with new rows.
3. On interruption discard partial work. Retry with jitter from the
   committed cursor. On foreground cancel the old poll, reject late
   responses by generation and resume. Enforce grant and readiness
   expiry offline using server time. On narrowing, logout, reset or
   invalid cursor, clear affected views, staged data, cached pages and
   action evidence before any repaint. Resnapshot only with current
   authorization. Keep unknown health distinct from a healthy reading.
4. Keep [personal actions](hub-protocol/dashboard-ux-inputs.md) under
   the person's own authority. A button or cached capability never
   authorizes a write. Recheck permissions and current evidence at the
   owning service.

## Deployment and recovery

Keep the [installation split](hosted-hub.md#what-each-installation-includes).
Ship the app, hub and integrations on the hub release line, and the
dispatcher with the harness ([releases](releases.md#three-version-lines)).
Keep the harness and plugin independently installable. An attached
dispatcher still has a separate account, supervisor and credentials.
At activation verify the package set, storage migrations and recovery
position before opening listeners. Retain the old package set, but
allow rollback only after verifying it can read and resume all retained
state. Use the [package checks](hub-verification.md) to build outside
the checkout. Add negative type checks per audience, inspect bundle
inputs, and run signed and browser replays against installed artifacts.
The trial runs separately from that proposed gate.

Keep SQLite for the hub at cutover. By default the independent
[recovery log](hub-storage/anchor.sql) will be a second SQLite file on
the same machine
([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-20--the-recovery-log-is-a-sqlite-file-by-default-v113)).
It is designed to survive crashes, power cuts and a damaged or restored
database. Losing the disk requires provisioning a new instance until
there is a synchronous copy on another disk. Never start a Hub from a
whole-disk or virtual-machine snapshot.

A team already operating databases can use a dedicated PostgreSQL
service outside the hub machine, backup and administrator boundary.
That costs a primary and a standby, independent storage and monitoring,
and a network round trip plus standby flush while the decision lock is
held. Losing the required standby stalls new decisions. Any other append
service must prove the same atomic comparison, fencing, durable
acknowledgement and recovery guarantees. Standalone harness use stays
independent of the log.

A Hub whose own database is PostgreSQL needs that database on the same
machine or in the same data centre: the Hub waits for each statement
([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-23--postgresql-runs-the-same-storage-operations-v120)).
No released Hub can use one yet.

## Production prerequisites

These apply to a log on a PostgreSQL service. The default file follows
the rules in the ADR above.

Use a separate operator identity for restore and promotion. Give the
hub only bounded append and read operations through the recovery
service. Restrict changes to coordinator ownership and deletion markers.
For PostgreSQL require [synchronous replication](https://www.postgresql.org/docs/current/warm-standby.html)
to an independent failure domain, durable local and standby flush before
acknowledgement, and promotion only of a verified current copy after
fencing the previous writer. Keep encrypted payloads, checkpoints and
purge evidence outside the hub restore set. Refuse asynchronous fallback
or promotion from an unverified backup.

Follow the [storage transaction](hub-storage/README.md) under its
partition lock. A timeout after sending the append leaves the outcome
unknown. Stop decisions and signing, advance the external token before
reading the tail, and replay the recorded transition once. Never infer
permission to send again. Missing evidence or an unreachable anchor
keeps admissions paused. On restore advance the independent epoch and
apply the [quarantine and reconciliation rules](hub-storage/README.md#restore-and-transfer).

Before production, measure append latency and contention with the
remote service unavailable or slow. Kill the writer during append,
drop its acknowledgement, isolate the primary, promote the standby,
restore an older hub backup and attempt a write and signature from the
old coordinator. Require zero lost acknowledged entries, no stale
signature or duplicate action, and a paused service whenever the
latest head cannot be proved. The local trial leaves these deployment
checks open.

## Review

On 2026-12-17 an independent reviewer examined the application boundary
study at `87ef05f4107e895a71a8617a499ce089d116c5f1`.
