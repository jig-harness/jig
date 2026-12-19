# Independent Hub recovery log

A restored Hub database can be missing decisions that were already made.
The [recovery log](../../design/hub-storage/README.md#restore-and-transfer)
keeps those decisions outside the Hub backup set so recovery can verify and
replay them in order.

`@jig/hub/recovery-log` defines the reader and writer contract. The
[PostgreSQL adapter](src/recovery-log/postgres.ts) exposes
`openPostgresRecoveryLog` for the Hub and `openPostgresRecoveryCoordinator`
for the operator, each with its own connection credentials.

- `append` commits the immutable payload by digest before it references the
  payload. It then locks the coordinator and partition head, verifies the
  expected fence, epoch, sequence and digest, and commits the decision and new
  head together.
- `advanceFence` compares the current coordinator state and advances its fence.
  A restore also increments the [recovery epoch](../../GLOSSARY.md#recovery-epoch).
  This value is an unsigned integer at rest. The Hub protocol signs the
  epoch when it is exchanged with enrolled clients.
- `readTail` takes the active fence and a local checkpoint. It verifies the
  retained chain, its payloads and the latest head in one database snapshot,
  returning the entries after the local checkpoint once all checks pass.
  A newer [authority generation](../../GLOSSARY.md#authority-generation)
  cannot substitute for a verified chain.

An `unavailable` append may have committed. Pause decisions and signing,
read the current coordinator state and confirm a successful fence advance
before inspecting the verified tail. If the advance returns `unavailable`,
read the current state again and obtain a successful advance before reading
the tail. Each operation has a configurable client timeout, 5 seconds by
default. A deadline expiring during synchronization leaves the transaction
outcome unknown until recovery. On a deadline the adapter discards the operation's connection and attempts
to terminate its database session using a separate connection with the same
login role.
An optional `onDiagnostic` callback receives deadline and database error
events with a driver or server code when available.

Tail verification fetches history in pages. The returned tail and each
individual entry are subject to the adapter's configurable `maxTailBytes`
budget, 64 MiB by default. A read that exceeds it returns
`tail-limit-exceeded`. Increase the budget for larger recoveries.

## PostgreSQL setup

Use a dedicated database per trust boundary. Keep its credentials, storage
and backups outside the Hub machine and backup set. Configure a required
synchronous standby in an independent failure domain, keep `fsync` enabled
and promote only a verified current copy. The adapter requires synchronous
commit and waits for the database to acknowledge it. Keep the required
standby configured while the Hub is serving.

For both connections, use a PostgreSQL URL with an explicit database and
login role. Remote connections require [Transport Layer Security (TLS)](../../GLOSSARY.md#tls)
with the server certificate chain and hostname verified before authentication.
Use the DNS name in the PostgreSQL server certificate and the default
certificate trust roots, or supply the private certificate authority with
the adapter's `ca` option. The adapter sets `sslmode=verify-full` for
remote addresses and rejects connection URL overrides. Direct connections
to `127.0.0.1` or `[::1]` allow plaintext for trusted local fixtures.
Use verified TLS for production connections, including local tunnels.

As the owner of the anchor tables and routines, set the setup session's
search path with `SET search_path TO public;` and apply these files in order.

1. [Anchor schema](../../design/hub-storage/anchor.sql)
2. [Immutable payload schema](src/recovery-log/payload.sql)
3. [PostgreSQL write routines](src/recovery-log/postgres.sql)

The files assume the `public` schema. Restrict its creation privilege to
trusted administrators. Provision fresh login roles for the Hub writer and
the recovery operator, each with its own credentials, database access and
the grants below. Keep table and routine ownership, administrative
attributes, role memberships and other write grants with the database
administrator.

```sql
GRANT USAGE ON SCHEMA public TO hub_writer, recovery_operator;
GRANT SELECT ON public.coordinator, public.anchor_head,
  public.recovery_entry, public.recovery_payload TO hub_writer;
GRANT EXECUTE ON FUNCTION
  public.recovery_store_payload(text, bigint, bigint, text, bytea),
  public.recovery_append(text, text, bigint, bigint, bigint, text, integer, text, text, text, text)
  TO hub_writer;

GRANT SELECT ON public.coordinator TO recovery_operator;
GRANT EXECUTE ON FUNCTION
  public.recovery_advance_fence(text, bigint, bigint, boolean)
  TO recovery_operator;
```

Provision each instance and its partition heads as the database owner.
Start the coordinator at fence `1` and epoch `0`. Set each new head's
sequence to `0` and its digest to
`EMPTY_RECOVERY_CHECKPOINT.digest` from the recovery log port.
A missing head pauses recovery.

[The verification suite](../../tools/packages/recovery-log.test.ts) uses
separate writer and local anchor processes with a disposable anchor
database. It exercises the port across process crashes, fence advances,
concurrent appends and damaged recovery evidence.

## Private viewer ingress

The Hub package exports `createPrivateViewerFeed` for the private HTTPS
viewer listener. Mount the returned request handler on that ingress with a
connection timeout that allows the 30-second viewer poll. It serves the
[harness command line](../harness/README.md) on the generated feed routes
and private Model Context Protocol tools on `POST /mcp`. MCP discovery
advertises only the generated tool arguments that the caller can use.
Calls return the same versioned result as the feed routes. MCP uses
stateless JSON responses over [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

Provide the live `ViewerProjection` and `ViewerTokenDirectory` for the
instance. The projection applies repository and fleet visibility before
paging, filtering or counting. It authenticates and expires feed cursors
using the effective scope in each request. The directory indexes hashed
viewer credentials, projects live membership at the intersection of token
scope and grant and signals withdrawals to held feed requests. Its `find`
and `read` operations take an `AbortSignal`. Supply an
instance-specific HMAC-SHA-256 key for token metadata paging. The optional
browser token session callback belongs on the trusted browser listener and
verifies both Origin and the session's anti-forgery token for writes.
Serve `/mcp` on the bearer-only private ingress.
The optional `onDefect` callback receives a trace ID and an exception category
for failures at the viewer boundary, including late failures from abandoned
work that settle after the response deadline.

Use `createSqliteViewerWorkStore` with the Hub's migrated authority database,
the independent recovery log and the shared directory-then-work writer
coordinator. Supply the work state lookup and a local apply function that
updates control state, invalidates affected offers and schedules evaluation
in the same SQLite transaction. The store appends the accepted decision to
the independent log before committing that work state and its replay
receipt. A lost or ambiguous append closes admission until fenced recovery.
The recovery coordinator can apply verified viewer decisions using
`applyRecoveredViewerRequest`. The browser's shared viewer operations can
use the same store to replay the same receipt across clients.
Use `onDiagnostic` to capture a work transaction phase and safe storage or
recovery code.
