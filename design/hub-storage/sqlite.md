# Testing a fresh SQLite Hub

A new Hub needs to recognize its own database before changing it. The
[schema migration](../../packages/hub/src/storage/schema.ts) runs only on disposable connections
supplied by tests. It opens no plugin store, provisions no instance and
grants no authority. The [independent recovery log](anchor.sql) stays
outside the database and its backups.

## Version boundary

Start with a dedicated connection outside any transaction. Enable foreign
keys and take the writer lock with `BEGIN IMMEDIATE` before inspecting the
schema. Only an empty database with zero application and user versions
can acquire the `JHUB` application ID (hexadecimal `4a485542`). Otherwise
require that ID, a supported user version and the matching table and index
definitions. Refuse mismatches without attempting repair or downgrade.

| User version | Schema | Next step |
| --- | --- | --- |
| 1 | [Authority](authority.sql) | Add [inventory](inventory.sql) without rewriting existing records |
| 2 | Authority and inventory | Add the [recovery state](recovery.sql) tables |
| 3 | Authority, inventory and recovery state | Add the [origin](origin.sql) table, which counts the commits of a run |
| 4 | Authority, inventory, recovery state and origin | Add the [measurement](measurement.sql) tables, which hold what is left of trimmed evidence, how far the totals are stored and how far purges have come. Add the column `boundary` to `observation` and `charge`, which is null in the rows from before |
| 5 | All of the above | Rebuild the `effect` table with its rows, so that a reservation that nobody consumed can be escalated and decided |
| 6 | The same tables | Add [merge wishes](merge-wishes.sql) to the work partition |
| 7 | All of the above | Add the [rollout](rollouts.sql) tables to the directory partition. They stay empty until an administrator records a [rolling upgrade](../hub-rolling-upgrades.md) |
| 8 | All of the above | Add the [work group](work-groups.sql) indexes and the assignee column of `source_item` |
| 9 | All of the above | Add the [lineage](trimmed-lineage.sql) of trimmed evidence, which is null in the rows from before |
| 10 | All of the above | Add the [Push seed boundary](push-seed.sql) to the Hub database, which records the serial and baseline entries that a Push seed captured before its companion store sealed them |
| 11 | All of the above | Add the [host status index](host-status-index.sql) to page reports by host and observation time |
| 12 | All of the above | Add the [head changes](head-changes.sql) of each pull request, made from its stored reads, and the triggers that keep them |
| 13 | All of the above | Add the [topics, decisions, tasks and shelf](topics-decisions-shelf.sql) tables and `topics_used` marker, all empty until a later release writes them |
| 14 | All of the above | Validate and reopen |

Apply all missing steps and stamp the current version in one transaction.
On interruption roll back the definitions, identity and version together.
Each version step is preserved under [migrations](../../packages/hub/src/storage/migrations): a future
upgrade adds a new step and never edits an earlier one, so every supported
predecessor keeps its baseline. The current schema inputs
([authority](authority.sql), [inventory](inventory.sql),
[recovery state](recovery.sql), [origin](origin.sql),
[measurement](measurement.sql), [merge wishes](merge-wishes.sql),
[rollouts](rollouts.sql), [work groups](work-groups.sql),
[trimmed lineage](trimmed-lineage.sql),
[Push seed boundary](push-seed.sql),
[host status index](host-status-index.sql),
[head changes](head-changes.sql) and
[topics, decisions and the shelf](topics-decisions-shelf.sql)) match the freshly migrated schema.

### The PostgreSQL side of a step

The [PostgreSQL schema](../../packages/hub/src/storage/postgres/schema.ts) runs
the same steps. For each step it lists the texts that PostgreSQL needs in other
words, or an empty list. A new SQLite step therefore needs a decision about
PostgreSQL in the same change: without its list the Hub package does not pass
its type check. On a real server the
[schema tests](../../tools/packages/hub-postgres-schema.test.ts) then compare
columns and their order, types, keys, foreign keys, indexes and the number of
checks at every version, and refuse the same bad rows on both engines.

Two differences hold for every step. An `INTEGER` column is a `BIGINT`, because
PostgreSQL's `INTEGER` ends at 32 bits. An index over a text in a stored
document holds a digest of it, `hub_json_key`, because PostgreSQL limits the
size of an index entry and can't decode every document that SQLite takes. Look
such a text up with `hub_text_key`. A text with U+0000 or half a surrogate pair
in it keeps its row and its place in the index, but PostgreSQL has no such text
to look up with. The Hub's identifiers can't hold either.

### Waiting for PostgreSQL

The [PostgreSQL store](../../packages/hub/src/storage/postgres/connection.ts)
runs the same decisions as SQLite's through the same writer. Its connection
lives in a worker thread, and the Hub waits for its answers under a deadline
([ADR-0016](../../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
All waits between two turns of the event loop share it, however many
statements there are, because nothing else runs in the meantime. Statements may
use half of the time. The other half is kept for the steps below. A decision
that runs out of time is undone and refused.

Every statement is written once, in SQLite's words
([below](#saying-a-statement-to-postgresql)).

When an answer is missing:

1. A second session ends the lost one and sees that the server is rid of it.
   Until then it could hold its locks, or a `COMMIT` on its way could land.
2. If `COMMIT` was sent, the store asks the server what became of that
   transaction. A committed one is a decision that was made. Any other is gone.
3. If either can't be found out, the store pauses: it refuses every decision
   and read until the Hub starts again.

The [store tests](../../tools/packages/hub-postgres-store.test.ts) run one set
of contract cases on both engines, and
[others](../../tools/packages/hub-postgres-store-breaks.test.ts) break the
connection in four ways at every statement of a decision. This writer has no
recovery log yet.

### Saying a statement to PostgreSQL

SQLite gets a statement exactly as the code has it. For PostgreSQL the Hub
rewrites the text just before it sends it. All that differs is in these files:

- [`dialect.ts`](../../packages/hub/src/storage/postgres/dialect.ts) has the
  rules: where an empty value sorts, `LIKE` without case, `IS` between two values, a
  number that stands as a condition, the type of each parameter.
- [`functions.ts`](../../packages/hub/src/storage/postgres/functions.ts) has the
  functions and operators that PostgreSQL lacks, such as `json_extract`.
  Provisioning puts them into the schema `hub_functions`, and a Hub refuses a
  database that holds those of another version.
- [`differences.ts`](../../packages/hub/src/storage/postgres/differences.ts)
  names the few statements that no rule reaches, with both texts.

A refused statement is found by the first test that runs it. A different answer
is not, so the types are chosen to make PostgreSQL refuse what it would answer
otherwise: comparing a text column with a number is an error there. The
[dialect tests](../../tools/packages/hub-postgres-dialect.test.ts) put the kinds
of expressions that the Hub uses to both engines, over stored values of every
kind, and compare the answers.

PostgreSQL reads a stored document anew for each value that a statement takes
from it. Most of the time of a long list went there, so `functions.ts` reads it
as seldom as it can, and a value that is compared with a word is compared as
text. A list that comes as one parameter becomes an array, which lets the
column's index answer.

When you write a statement:

- Ask for the order that the caller relies on. Without `ORDER BY` the engines
  give the same rows in different orders. The same goes for the members of
  `json_group_array`.
- Name the columns of an `INSERT` into a table whose `rowid` a statement reads.
  There the number is a column of its own.
- Cast a value from `json_extract` when it goes into a text column.
- Give a list that is compared with a text column texts only. SQLite finds no
  number of the list in such a column, and PostgreSQL leaves them out.

### What a decision writes, in PostgreSQL

A recovery entry holds the rows of a decision before and after it, and has the
same bytes from both engines. In PostgreSQL a trigger on each recorded table
notes them in a temporary table of the session. It does so only in a session
that asked for it, so an upgrade or a test writes without. As on SQLite, a
decision that changed a row nobody noted gets no entry.

[`row-changes.ts`](../../packages/hub/src/storage/row-changes.ts) reads, checks
and writes back entries for both engines. The
[redo tests](../../tools/packages/hub-postgres-redo.test.ts) let one engine
decide and the other write back the entry, in turn. One statement that changes
several rows may note them in another order on each engine, because neither
promises one.

The [migration tests](../../tools/design/hub-sqlite.test.ts) build the
version-1 image from the preserved [version-1 schema](fixtures/hub-v1.sql),
inject an exception before commit and reopen a serialized image. They also
remove the unique message index, admit a duplicate, detect it and reject
the altered schema. The [adapter tests](../../tools/design/hub-storage-adapter.test.ts)
also race independent writers against a provisioned database and force
a rollback after the decision has written its state and refresh records.
The [recovery tests](../../tools/design/hub-storage-recovery.test.ts) exercise
the serialized append and commit path with a separate durable anchor and
verify the restored records and signatures. The [admission tests](../../tools/design/hub-storage-admission.test.ts)
cover decisions that wait for each other, a restarted host and burn proofs
that are forged, too long or overtaken twice.

## Adapter failure classes

The adapter's mutating operations return a typed `Decision` (with
`{ ok: false, code: "busy" }` for `SQLITE_BUSY` and `SQLITE_LOCKED`
contention, carrying the original caught error as a non-enumerable
`cause`, which may be a wrapper around the native SQLite error). Its read
operations return their result directly: a partition head, arrays or an
optional source position. Once a decision may have reached the
recovery log, a failure pauses the coordinator and returns
`recovery-paused`. Any other failure throws `HubStorageError` with one
of these closed codes; when it wraps a driver error the native error is
`cause`, while caller validation and invalid stored records may have no
`cause`:

| Code | Meaning |
| --- | --- |
| `invalid-input` | Caller arguments outside the storage contract. |
| `invalid-database` | Failed startup verification, corrupt or invalid stored records (including a stored work offer whose input partition is not a `repo:` or `tracker:` source partition), or SQLite database corruption (`SQLITE_CORRUPT`, `SQLITE_NOTADB`). |
| `storage-error` | Any other SQLite or driver failure (constraint violation, trigger abort, I/O error, read-only database, full disk, closed connection, or contention on a read method that does not return a `Decision`). |

## From an operation to its SQL check

Use the exact ID and operation or suboperation in the
[transaction map](operations.md). Its guard and atomic change identify
the decision boundary. Its class selects the corresponding
[replay test](../../tools/design/hub-replay.test.ts) below. Each test
matches the registry's ID, operation or suboperation and class to the
row's first three columns before running the class's shared SQL example;
the guard and atomic-change prose is not checked per row. The examples
isolate the [retention rules](README.md#replay-horizons). They use
representative keys and synthetic clocks. They do not execute handlers
or assign Hub storage to local, external or retired routes.

| Class | Lookup and decision under test | Earliest release |
| --- | --- | --- |
| R | Read a grant by the access revision primary key without minting a replay record | Stop reuse at the earlier of grant or evidence expiry |
| S | Advance the source fence by partition and target only on a newer revision | Keep the high-water mark through stale deliveries and restores. Never reuse retired incarnations |
| S for authenticated webhooks | Insert one delivery event by partition, family, authenticated identity and revision, ignoring changes to the unsigned hint | Seven days after receipt and only after refresh and delivery obligations clear |
| K | Insert once by caller, operation and retry key across partitions. Compare the digest before returning the outcome. The separate replay_message index guards source message IDs | No fixed end. A null deadline stays outside replay_expiry even after ordinary trimming |
| A | Insert one spent identity using an event primary key. A repeat cannot return a fresh admission or secret | After both outstanding risk and restore exposure clear |
| L | Insert once by invocation in a separate local journal | After acknowledgment, dependent proofs and rollback risk clear |

The [lookup checks](check-authority.ts) cover the additional indexes used
while making decisions. An operation that crosses stores still follows
the [ordered durable steps](README.md) in its row. No SQLite transaction
spans the independent stores.
