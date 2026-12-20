# Can both stores keep one decision across a crash?

The [storage design](../README.md) needs competing writers to agree on a
single outcome even if a process dies before acknowledging it. This is a
disposable [Stage 3a experiment](../../hub-data.md#database-design). It ships
outside the plugin and exercises a small set of storage operations.

## Repeat the experiment

From the repository root with Bun and Docker on Linux, first check that
the local image matches the intended version. The script will never pull
an image. On 2026-12-17 the local image ID was
`sha256:4239b4eefbca93fc6c8acc998198c6fdccfdf74d1c05f4aebf882998bdc01411`.

```sh
docker image inspect postgres:18-alpine --format '{{.Id}}'
bun design/hub-storage/trial/run.ts
```

[The runner](run.ts) creates temporary files and one randomly named
container with networking disabled and only a local socket. It connects through
`docker exec` and local sockets. No credentials, ports or host data mounts
are needed. It cleans up the container, anonymous volume and temporary
directory on exit through `finally`. Interrupting the runner itself may
leave a `jig-trial-*` container or directory. Startup polling has a
30-second deadline, blocker observation five seconds, and the competing
PostgreSQL statement and SQLite writer child each have a ten-second timeout.
A failed assertion aborts the run.

## Results

On 2026-12-17, Bun 1.4.4 ran the same ordered assertions on SQLite 3.53.4
and PostgreSQL 18.7 (Alpine, x86-64). Both passed. Each row describes
an explicit schedule or fault injection per engine. No timing or capacity
estimate follows from this sample.

| Experiment | Observation |
| --- | --- |
| Fresh database definitions | The runner loads [authority](../authority.sql) then [inventory](../inventory.sql), and [anchor](../anchor.sql) in a separate database. PostgreSQL uses its own form of the consumption timestamp trigger. The trial checks that both engines allow the initial timestamp and reject a subsequent change. |
| Two claimants | PostgreSQL at `READ COMMITTED` blocked the second connection on the work row under `FOR UPDATE`, observed by a third connection via `pg_blocking_pids`. SQLite returned busy on the second `BEGIN IMMEDIATE`. After the first commit, the waiter or retry reread the state, refused the claim and left the log at sequence 1. |
| Stop or grant narrowing against admission | With either restriction first, the contender was refused before append. Admission first left the effect possibly sent after the restriction committed at sequence 2. |
| Timeout before append | Advancing the external coordinator token before reading an empty tail rejected both a late append and the former token at the simulated reply boundary. Wrong instance and stale previous sequence also failed. |
| Crash after confirmed append | Terminating a PostgreSQL backend or killing a SQLite child with an uncommitted local write rolled back the local change. The independent entry survived. A fresh decision paused, replay recovered the original receipt and possibly sent effect, a second admission failed, and simulated destination confirmation settled the effect. |
| Lost retry reply and restore | The same key and payload recovered receipt `r3`. Changing the payload failed. Resetting local state to the empty baseline and replaying twice restored sequence 4, confirmed effect, narrowed access and a budget of 1 from 2. Corrupting then removing entry 3 blocked recovery separately and left the local sequence at zero. |
| Paged Work list | Grant filtering before counting and seeking excluded the highest ranked private row. Pages of size 2 returned `b,c` then `d,e` across a priority tie and a new snapshot. The authenticated cursor rejected tampering, changed sort and a removed repository even with the same revision. Narrowing between construction and emission suppressed the page. A new request counted 2 visible rows. |

As negative controls, temporary copies removed the PostgreSQL row lock,
accepted older coordinator tokens or joined every inventory row. Each
failed at the expected assertion (missing waiter, accepted late append
or leaked private row). The unchanged experiment then passed again.

## Boundaries

The trial uses the design's `partition_head` and an independent SQLite
anchor with full synchronization for both engines. The anchor sits outside
the local reset and transaction on the same machine. Its atomic
compare-and-append checks instance, partition, coordinator token and prior
sequence. Replay verifies linked digests and applies recorded transitions
in order. Work, outcomes, inventory and grants use reduced fixture tables,
a single principal, one prevalidated target and closed input values.
The cursor uses a fresh in-memory HMAC key and an immutable test snapshot.

These checks leave physical backup transfer, disk loss, a remote anchor,
production signing, the recovery epoch and quarantine, cross-partition
invalidation, isolation across live instances, real destination proof,
full-query index plans and load testing to the
[adapter acceptance suite](../../hub-verification.md#checking-storage-adapters).
