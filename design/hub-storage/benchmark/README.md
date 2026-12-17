# How should Work keep a page stable?

A viewer must be able to continue a [Work list](../../hub-protocol/dashboard-ux-inputs.md)
while the underlying issues change. Copying each visible row into each
snapshot is straightforward. Keeping only an ordered work ID and immutable
version saves space if viewers share many rows. It also requires a join on
every read and a way to protect old versions until the last pin expires.
This design experiment compares those costs on a [fresh hub](../cutover.md).

## Repeat

Use Linux with a writable home directory on disk, Bun and the same local
PostgreSQL image as the [recovery trial](../trial/README.md). From the
repository root run both orders.

```sh
docker image inspect postgres:18-alpine --format '{{.Id}}'
bun design/hub-storage/benchmark/run.ts
bun design/hub-storage/benchmark/run.ts --reverse
```

Each command runs each layout for one minute. Add `--smoke` for ten seconds
per layout to check the setup only. The [runner](run.ts) creates separate
databases. SQLite and PostgreSQL exercise the same layout at the same time
on the same machine. The [connections](connection.ts) use a file under
`~/.jig-bench-*` and an isolated `jig-bench-*` Docker container with no
network, published ports, image pull or mounted host data. Startup has a
30-second deadline. SQLite busy waits and PostgreSQL statements have a
10-second limit. Normal exit removes both stores. An interrupted parent
can leave its own scratch directory or container behind.

## Measured workload

- Start from the [authority](../authority.sql) and [inventory](../inventory.sql)
  schemas plus a synthetic typed Work projection and latest-version pointer.
  Both layouts use the same common projection. The copy layout keeps
  `query_row.body`. The pin layout substitutes a version number with a
  composite foreign key and reverse index on work ID and version. Include
  the index and retained bodies in its cost.
- Seed the [Team profile](../../hub-data.md#benchmark-profiles) with 500
  new targets across 30 repositories. Bodies contain ID, repository,
  revision and 1,500 bytes of padding. Each of ten distinct principals
  sees a different set of 27 repositories. Sort by priority with work ID
  breaking ties. Filter by current grant and scope digest before sorting.
- A [separate writer process](workload.ts) schedules 20 changes per second
  for 60 seconds. Each transaction rotates through the targets, advances
  the sequence and records one usage observation from one of 50 host IDs.
  Duplicate one receipt in the same transaction. Check the final
  observation count and host coverage. Record time from the scheduled
  start through commit, including any backlog.
- Once per second a single client builds ten live snapshots sequentially,
  reading 50 rows per viewer. Before the next page, try to reclaim old
  versions while all snapshots are pinned. Seek the next 50 rows using
  the last priority and ID. Check both pages against independently
  calculated visible IDs, order and exact revisions at the captured
  sequence. Check total authorized row count. Verify that old referenced
  versions survive collection. Expire the cohort on a logical clock,
  prune the rows and versions, and fold usage counts per repository.
- Narrow the first viewer's grant after fetching a continuation but
  before the final authorization check. Suppress that page. Check new
  pages and totals against the smaller scope from then on. This tests
  one change at a known boundary. A production adapter must also order
  the final authorization check with actual emission and invalidate
  derived results on purge.

## Interpretation

Measure elapsed milliseconds with a monotonic clock and report the
nearest-rank 95th percentile per run. Page one includes publication,
retrieval, sequence lookup and grant recheck. The ten-view group also
includes the runner's count and result checks. Write time covers the
transaction through commit. Lock acquisition includes client round trips.
SQLite uses write-ahead logging, full synchronization and immediate write
transactions. PostgreSQL uses default durability, repeatable read for
publication and a work row lock for updates through a persistent
`docker exec` session. Compare layouts **within** an engine. The client
paths have different overhead.

Live size measures the increase over the seeded baseline at the first
continuation, after collecting unpinned versions. Include the projection,
latest pointers, snapshot headers, row tables and all their indexes.
SQLite uses allocated pages in `dbstat`. PostgreSQL uses relation sizes
including dead tuples and unused space. This excludes logs and measures
neither peak disk use nor long-term retention.

## Results on 2026-12-17

Bun 1.4.4 ran SQLite 3.53.4 on ext4 and PostgreSQL 18.7 in the
Alpine image documented in the trial. The shared Linux host had an
`AMD Ryzen AI Max+ 395` and 122 GiB of memory. Runs A and B started
with copies and pins respectively. Each row covers 600 first pages,
599 allowed second pages, 60 ten-view groups and 1,200 writes.
Timing columns show the 95th percentile in milliseconds. Size is in
kibibytes (KiB). The prune column measures expiry and collection
after closing the cohort.

| Run | Engine | Layout | Page 1 | Page 2 | Group | Lock | Write | Prune | Live KiB |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | SQLite | Copy | 5.19 | 0.24 | 39.05 | 0.05 | 1.86 | 7.07 | 9,152 |
| A | PostgreSQL | Copy | 14.63 | 1.18 | 107.99 | 1.09 | 2.54 | 9.02 | 7,512 |
| A | SQLite | Pin | 6.18 | 0.27 | 57.21 | 0.06 | 5.96 | 12.12 | 288 |
| A | PostgreSQL | Pin | 22.05 | 2.97 | 219.83 | 1.81 | 6.03 | 12.95 | 640 |
| B | SQLite | Pin | 6.74 | 0.24 | 51.28 | 0.06 | 5.37 | 12.23 | 288 |
| B | PostgreSQL | Pin | 18.92 | 1.86 | 186.29 | 1.48 | 5.01 | 9.91 | 640 |
| B | SQLite | Copy | 4.96 | 0.25 | 38.72 | 0.05 | 1.95 | 7.94 | 9,152 |
| B | PostgreSQL | Copy | 11.29 | 1.01 | 96.73 | 0.93 | 2.48 | 3.88 | 7,512 |

After each allowed continuation, the observed sequence exceeded the
snapshot sequence. In each PostgreSQL group the first and last viewer observed different sequence
numbers. SQLite interleaved writes within two to seven groups per run.
Every run suppressed the stale grant and counted each usage receipt once.
In disposable SQLite controls, omitting the grant binding, deleting a
pinned revision or joining to the most recent version failed the checks.
The last control required a long enough burst to update a second-page row.

## Decision for the next trial

Pins saved about 97% of incremental live space on SQLite and 91% on
PostgreSQL. After the last expiry PostgreSQL relation size still exceeded
baseline by 444,616 KiB with copies and 29,520 to 29,592 KiB with pins.
Unused pages may be reused. SQLite's measured active pages returned to
baseline, which says nothing about file shrinkage.

Advance pins as a space-saving candidate for frequent rebuilds with
overlapping grants. Retain copies as the simpler baseline. They had lower
first-page and writer tail latency in both orders. PostgreSQL pinning
added work at publication and retrieval. The shared host and concurrent
database workloads prevent attributing the difference to any single
index, lock or join. Scheduled-to-commit delays reached 628 milliseconds
in a pin run. Repeat on isolated hardware with longer-lived views,
different grant overlap and realistic data ages before selecting a layout.

This experiment covers only a slice of the [cutover checks](../../hub-data.md#required-at-cutover).
It omits simultaneous readers, multiple writers, physical write volume,
full-day traffic, actual host requests, admission, independent logging,
reconnects, per-field redaction, real Work and Merge joins and browser
latency. Compare those in both adapters. The [recovery trial](../trial/README.md)
covers separate fault scenarios.
