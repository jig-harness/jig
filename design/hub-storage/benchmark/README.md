# How should Work keep a page stable?

A viewer must be able to continue a [Work list](../../hub-protocol/dashboard-ux-inputs.md)
while the underlying issues change. There are two ways to keep the page
stable. **Copy** stores each authorized row body in the snapshot when it is
published. **Pin** stores only the sort key, the row's ID and the version
number of an immutable row body, and keeps a version until the last snapshot
that points at it expires. Copy is simpler to read. Pin stores less and needs
a join on every read plus a rule for when a version may be deleted.

This benchmark compares the two layouts by running the **real** hub storage
operations (`packages/hub/src/storage`) on SQLite and on a PostgreSQL test
adapter, on a [fresh hub](../cutover.md). It checks every page first and
prints a timing only when every page was correct.

## Repeat

Use Linux with a writable home directory on disk, Bun and the same local
PostgreSQL image as the [recovery trial](../trial/README.md). From the
repository root run both orders.

```sh
docker image inspect postgres:18-alpine --format '{{.Id}}'
bun tools/design/verify-hub-storage.ts --benchmark
bun tools/design/verify-hub-storage.ts --benchmark --reverse
```

Each layout runs for 60 seconds on each engine, one run after another. Add
`--smoke` for 10 seconds per run to check the setup only. Run the benchmark
directly for finer control:

```sh
bun design/hub-storage/benchmark/run.ts --engine sqlite --seconds 20 --layout pin
```

`--engine` limits the run to `sqlite` (no Docker) or `postgres`; `--layout`
limits it to `copy` or `pin`; `--inject stale|duplicate|unauthorized|newer`
corrupts one stored snapshot while the run is live (see below).

The runner keeps each run's SQLite file or PostgreSQL database separate, in a
`~/.jig-bench-*` directory and an isolated `jig-bench-*` Docker container
that publishes only a loopback port with a random password, pulls no image
and mounts no host data. Startup has a 30-second deadline. SQLite lock waits
and PostgreSQL statements have a 10-second limit. A normal exit removes the
directory and the container; an interrupted parent can leave its own.

## The engines

- **SQLite** is provisioned with `migrateHub`, and every process opens it with
  the real `connect()` and `gatedWriter()`. `connect()` rejects a schema
  change, so each process connects first and reports ready. Only then does
  the runner apply the candidate layout's schema and start the run.
- **PostgreSQL** is a [test adapter](postgres.ts), not the production adapter.
  It runs the same operations unchanged: a worker thread owns the connection
  and the synchronous operations wait on it. It creates the hub schema
  without its SQLite trigger, adds small JSON functions with SQLite's names,
  returns integers as `bigint`, and locks the partition heads
  `FOR UPDATE` in the order the SQLite writer checks them, under read
  committed isolation.

## The layouts

Both layouts start from the same relational tables (`source_item`,
`item_facet`, `item_edge`, plus the real `attempt`, `access_revision` and
`scope_member`) and build the **same row body** with one shared SQL
expression, a valid `viewerRowUpdate` of about 1.5 KiB. They differ in what
they do when the work partition changes and when a snapshot is published:

| | Copy | Pin |
| --- | --- | --- |
| Source change or claim | Updates the relational rows | Also writes an immutable version row (typed sort keys and the body, version = work sequence) and moves a latest pointer |
| Publish a snapshot | Joins the tables scope-first and copies each authorized body into `query_row` | Stores (sort key, ID, version) with a foreign key to the version |
| Read a page | `query_row` only | `query_row` joined to the version; links to repositories the viewer cannot see are removed at emission |
| Feed | Stores the changed body once for all viewers | Stores the ID and version once for all viewers |
| Delete | Expired snapshots and old feed entries | Also versions that are not latest, not pinned and older than the feed floor |

A feed entry names no viewer. The reader's scope selects the entries and
removes hidden links when they are read, so feed cost does not grow with the
number of viewers in either layout.

Work lists issues with their linked pulls, ordered by priority then ID.
Merge lists open, non-draft pulls ordered by readiness then ID.

The layout's maintenance runs inside the same transaction as the real
decision that advanced the work partition, so the sequence of a change is the
work head plus one.

## The workload

The [Team profile](../../hub-data.md#benchmark-profiles): 50 hosts, 30
repositories, 500 open targets (300 issues and 200 pulls) and ten viewers who
each see 27 repositories. Separate processes run for the whole time:

- **One source writer** makes 20 changes per second. Each is
  `recordSourceObservation`, `applySourceInvalidation`,
  `confirmSourceInvalidation`. Some move a sort key or Merge membership; one
  receipt is sent twice and must report no change.
- **Two admission processes** call `recordWorkOffer` and `claimWork` for the
  50 hosts. Every few ticks both claim one branch and exactly one may win. A
  claim also updates the item's row. A refusal for stale evidence is retried
  at most twice with fresh evidence, and the retries are counted. Any other
  refusal, except losing a contested branch, fails the run.
- **Five reader processes** serve two viewers each. Every second each viewer
  publishes a snapshot (Work and Merge alternate), reads its first page, then
  on the next tick reads the second page (keyset seek, 50 rows) and the
  changes since its cursor. At every emission one statement rechecks the
  directory and work grant revisions, the work head and that the snapshot
  still exists. The replies are built as `work.list` or `viewer.snapshot` and
  validated with the generated guards outside the timed section.
- **One maintenance process** each second expires snapshots and prunes
  versions and feed entries. Partway through it narrows a viewer's grant with
  `recordDirectoryGrant`, `applyDirectoryGrant` and
  `confirmDirectoryGrant`, and once it purges (redacts) an item.
- **Viewer 0** also narrows itself between reading a continuation and
  emitting it. That page must be suppressed, and later pages and totals must
  match the narrower scope.

After the load, with the processes stopped, the read model is rebuilt from the
stored observations and compared with the oracle.

## Correctness first

Every process writes a journal of its committed changes with their work
sequence: item revisions, offers, claims, grants, purges and branch
contests. Readers also journal every page and feed batch they built or
suppressed. After the run, and before any timing is printed, the
[oracle](oracle.ts) replays the merged journal with its own model, never the
store's SQL, and checks every page at its pinned sequence for:

- missing, duplicated, stale, newer-than-position and unauthorized rows
  (links included), wrong order and wrong total;
- an emission after a narrowing or purge had committed;
- feed entries that are missing, unexpected or unauthorized;
- more than one winner of a contested branch;
- a gap or a repeat in the work sequence;
- a viewer who never received a first page, a second page or a feed read,
  since a run that emits nothing proves nothing (viewer 0 needs a page under
  its narrowed grant in place of the second page);
- a run of four seconds or more without a purge or a grant narrowed by the
  maintenance process. Shorter runs can end before both happen.

The failure names the fault kind and the run exits non-zero without printing
a timing. `--inject` proves each check: `stale` points one stored snapshot row
at an older revision, `duplicate` repeats a row, `unauthorized` adds a row of
a repository the viewer cannot see, and `newer` points a row at a revision
newer than the snapshot's position.

## What is reported

One JSON line per engine and layout, then a Markdown table. Each timing is
p50, p95, p99 and maximum in milliseconds (nearest rank):

- **Page 1** includes publication, retrieval, the total, the grant recheck and
  link restriction. **Page 1 after lock** leaves out the wait for the
  publication transaction to begin. **Page 2** is the continuation and its
  recheck.
- **Writer wait** is the time from entering the operation to holding the
  lock on the partitions it needs. **Admission** runs from the start of an
  offer to the claim's commit, retries included. **Feed lag** runs from the
  scheduled time of a source change to the commit of its feed entries.
- **Prune** is the expiry and collection each second and **redaction** the
  purge transaction, including invalidating snapshots that held the item.
- **Rebuild** is the time to recreate the read model from stored observations.
- **Bytes written**: for SQLite the sum of `write_bytes` in `/proc/self/io`
  of the actor processes; for PostgreSQL the difference in
  write-ahead log position.
- **Live KiB** is the largest size of the layout's tables and indexes sampled
  while snapshots were pinned; **final KiB** is the size after every snapshot
  expired and the last prune. SQLite counts allocated pages in `dbstat`;
  PostgreSQL counts relation sizes including indexes.
- Counts of emitted and suppressed pages, feed reads, claims, retries and
  duplicate receipts, plus the hardware, load average, Bun and engine
  versions, database settings and traffic mix.

Compare the layouts **within** an engine: the client paths of the two engines
have different overhead.

The hub queues its SQLite decisions in one gated writer. Here separate
processes compete for the file lock and retry every few milliseconds, because
SQLite's own busy wait sleeps in steps that grow to 100 milliseconds and would
hide the work behind its tail. Ten viewers also publish at the same moment each
second, so the waits here are a worst case.

## How the layout is chosen

This rule was fixed before the recorded runs. Copies are the baseline. Pins
replace them only if every run on SQLite, the engine used at cutover, gives
pins a lower 95th percentile for both page 1 and admission. A layout that fails
a correctness check is out. Storage alone does not decide, because neither
layout holds enough at Team size to limit the hub.

## Results on 2026-12-19

Copies stay. Every run passed the correctness checks, so timing decided. In
runs A to D pins met the rule on SQLite, but their page 1 margin was 0.4 ms in
one run and 2.6 ms in another, on a busy machine. Four more SQLite pairs, E to
H, were then added under the same rule. Pins had the slower page 1 in F, G and
H and the slower admission in G and H.

Read this as keeping a default, not as a measured win for copies. The extra
pairs were chosen after seeing A to D, and under a rule that needs every run,
more runs can only help the baseline. Over all eight pairs pins had the lower
page 1 tail five times and the lower admission tail six times. What the runs
show is that the advantage of pins is too small to survive a busy machine.

Runs A, C, E and G started with copies; B, D, F and H started with pins. Each
row covers 60 seconds: 600 first pages, 581 to 584 second pages, 1,200 source
changes and 215 or 216 claims. Timing columns show the 95th percentile in
milliseconds, except Rebuild, which is one measurement.

| Run | Engine | Layout | Page 1 | Page 1 after lock | Page 2 | Writer wait | Admission | Feed lag | Prune | Rebuild | Written MiB | Live KiB |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | SQLite | Copy | 26.59 | 6.28 | 0.87 | 0.09 | 34.12 | 11.00 | 12.86 | 15.09 | 689 | 11,148 |
| A | PostgreSQL | Copy | 40.17 | 36.28 | 4.45 | 4.97 | 93.36 | 49.00 | 6.48 | 290.86 | 165 | 105,424 |
| A | SQLite | Pin | 23.95 | 6.67 | 0.94 | 0.08 | 33.47 | 12.00 | 20.90 | 28.93 | 564 | 2,656 |
| A | PostgreSQL | Pin | 10.01 | 9.76 | 2.59 | 3.45 | 21.36 | 9.00 | 6.18 | 336.85 | 61 | 21,688 |
| B | SQLite | Pin | 21.16 | 5.15 | 0.89 | 0.09 | 30.64 | 12.00 | 22.86 | 34.98 | 561 | 2,640 |
| B | PostgreSQL | Pin | 10.94 | 10.80 | 2.82 | 3.62 | 22.72 | 9.00 | 6.43 | 447.98 | 61 | 19,560 |
| B | SQLite | Copy | 65.42 | 15.99 | 1.36 | 0.13 | 72.41 | 24.00 | 30.69 | 14.90 | 697 | 11,140 |
| B | PostgreSQL | Copy | 138.75 | 138.50 | 4.30 | 8.00 | 306.32 | 508.00 | 18.76 | 735.59 | 164 | 129,200 |
| C | SQLite | Copy | 58.65 | 15.70 | 0.54 | 0.09 | 115.63 | 19.00 | 27.91 | 14.70 | 701 | 11,136 |
| C | PostgreSQL | Copy | 39.29 | 39.02 | 2.26 | 4.77 | 88.51 | 33.00 | 8.48 | 285.50 | 165 | 110,248 |
| C | SQLite | Pin | 58.28 | 12.94 | 1.56 | 0.13 | 67.68 | 21.00 | 45.84 | 62.35 | 566 | 2,660 |
| C | PostgreSQL | Pin | 45.58 | 41.67 | 9.41 | 11.59 | 135.76 | 244.00 | 29.77 | 383.93 | 60 | 24,000 |
| D | SQLite | Pin | 28.11 | 6.44 | 0.84 | 0.08 | 28.64 | 13.00 | 23.27 | 41.66 | 563 | 2,644 |
| D | PostgreSQL | Pin | 195.57 | 195.37 | 3.75 | 6.01 | 231.49 | 888.00 | 308.83 | 436.49 | 61 | 20,864 |
| D | SQLite | Copy | 70.06 | 11.83 | 0.52 | 0.10 | 130.89 | 119.00 | 100.93 | 22.82 | 700 | 11,112 |
| D | PostgreSQL | Copy | 196.67 | 196.46 | 2.22 | 7.18 | 278.56 | 431.00 | 204.73 | 327.49 | 163 | 146,536 |
| E | SQLite | Copy | 86.52 | 23.97 | 1.19 | 0.10 | 89.71 | 92.00 | 65.85 | 24.69 | 705 | 10,956 |
| E | SQLite | Pin | 54.25 | 10.18 | 1.57 | 0.10 | 87.77 | 35.00 | 115.32 | 37.10 | 559 | 2,660 |
| F | SQLite | Pin | 120.94 | 19.17 | 1.41 | 0.15 | 135.07 | 1432.00 | 109.72 | 56.80 | 568 | 2,904 |
| F | SQLite | Copy | 101.53 | 16.32 | 1.13 | 0.12 | 145.92 | 83.00 | 51.82 | 25.89 | 702 | 10,972 |
| G | SQLite | Copy | 55.18 | 11.51 | 1.22 | 0.11 | 55.14 | 49.00 | 27.97 | 15.71 | 701 | 11,476 |
| G | SQLite | Pin | 76.35 | 13.76 | 1.45 | 0.11 | 83.21 | 48.00 | 60.58 | 53.74 | 561 | 2,648 |
| H | SQLite | Pin | 43.59 | 9.95 | 1.64 | 0.10 | 55.85 | 22.00 | 55.54 | 41.60 | 561 | 2,640 |
| H | SQLite | Copy | 26.42 | 6.11 | 0.45 | 0.09 | 30.15 | 8.00 | 12.67 | 16.52 | 695 | 11,152 |

| Environment | Value |
| --- | --- |
| Machine | Ryzen AI Max+ 395, 32 threads, 123 GiB of memory, ext4, Linux 7.0.0 |
| Load | Shared with other work. The one-minute load average after each pair ran from 9 to 97 |
| Runtime | Bun 1.5.0 |
| SQLite 3.54.1 | Write-ahead log, full synchronization, 4 KiB pages, checkpoint every 1,000 pages, 2,000 KiB cache |
| PostgreSQL 18.7 | `postgres:18-alpine` with its defaults: 128 MiB shared buffers, synchronous commit, write-ahead log limit of 1 GiB |

What held across the runs:

- **Pins store and write less.** On SQLite they held about a quarter of the
  live storage and wrote about a fifth fewer bytes. The SQLite figures in
  this table also include the journal files, which both layouts write and
  which are not part of the load. The runner's own "bytes written" excludes
  them, so a repeat prints a smaller number.
- **Pins do less work per first page on SQLite, but not enough to show.** The
  median after the lock was lower in seven of eight pairs, by 0.9 to 2.1 ms.
  Waiting for the writer dominated the tail in both layouts. The medians are in
  the table below.
- **Pins cost more elsewhere on SQLite.** Rebuild took
  1.5 to 4.2 times as long.
  The 95th percentile of page 2 was higher in seven of eight pairs, and that of
  prune in six.
- **PostgreSQL leaned towards pins.** They had the lower page 1 tail in three
  of four pairs. Copies held 103 to 143 MiB of relations, dead rows included,
  against 19 to 23 MiB.
- **Both layouts met the [300 ms snapshot target](../../hub-data.md#required-at-cutover)**
  at the 95th percentile in every run.

| SQLite page 1 after lock, median (ms) | A | B | C | D | E | F | G | H |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Copy | 2.59 | 3.45 | 3.68 | 3.46 | 4.45 | 4.38 | 3.58 | 2.97 |
| Pin | 1.73 | 1.73 | 2.15 | 1.86 | 2.34 | 5.27 | 2.20 | 2.10 |

## Limits

- The load on the shared machine moved the tails more than the layout did.
  These numbers support a choice between layouts, not a capacity claim.
- Snapshots live for 2.5 seconds here. Copied storage grows with the number of
  live snapshots, so longer lifetimes favour pins.
- The recovery log append, per-field redaction, browser latency and the
  Organization and Enterprise profiles are not covered.
- The purge runs while no reader is publishing. On PostgreSQL a publication
  that began before a purge could commit copied rows after it, because it reads
  an earlier state. This benchmark does not exercise that race.
