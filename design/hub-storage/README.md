# Storage for the hosted hub

A lost reply must never start work twice. A source change must reach
both the person viewing a pull request and the decision about whether
to publish it, even when the dispatcher is offline.

This Stage 3a proposal maps the [protocol](../hub-protocol/README.md)
and [data requirements](../hub-data.md) to one logical store. SQLite
ships at cutover. PostgreSQL follows as the first infrastructure
priority. These are review schemas and [trial results](trial/README.md).
They leave the shipped plugin, local harness and external records intact.

- [Every operation](operations.md) lists its reads, invariant, write set and replay class.
- [Authority](authority.sql) and [inventory](inventory.sql) define the new local tables and indexes.
- [The fact matrix](fact-matrix.md) names the producer, identity, clocks, access, retention, gap and location of each fact an assessment needs.
- [The recovery log](anchor.sql) stays outside the Hub database backup.
  [ADR-0016](../../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-20--the-recovery-log-is-a-sqlite-file-by-default-v113)
  makes a second SQLite file the default and keeps PostgreSQL by
  configuration. The default shares the Hub's disk until there is a
  second copy on another disk. Never start the Hub from a whole-disk or
  virtual-machine snapshot.
- [First installation](cutover.md) provisions an independent hub and covers exclusion of earlier writers.
- [Log shortening and off-host restore](log-shortening.md) records the decided direction for beginning a new recovery log and restoring on another machine, with the implementation design still undecided.
- [Admission proof](proof/README.md) checks whether recovery could grant another launch in a model of one reservation.
- [Snapshot comparison](benchmark/README.md) measures the cost of retaining authorized pages across source changes.

Run `bun tools/design/verify-hub-storage.ts` from the repository root to
check the mapping against the operation registry, load empty SQLite stores,
test constraints and lookup paths, check the fact matrix and replay the
[worked delivery](evidence.md#replay-example). Use `--trial` for the
[recovery experiment](trial/README.md) or `--benchmark` for the
[snapshot comparison](benchmark/README.md). Both options need Docker
and a local PostgreSQL image. The default checks need neither. The [verification matrix](../hub-protocol/verification-matrix.md)
still governs implementation.

## Physical layout

Provision a database per [instance](../../GLOSSARY.md#hub-instance).
Resolve it from authenticated listener configuration and verify
`instance_root` against the pinned identity on every connection.
Bootstrap exactly one directory and one work row in `partition_head`.
Reject missing rows on startup. [Add](#adding-a-partition) a row for each
repository, tracker and host while the hub runs.
Column `p` names a [partition](../../GLOSSARY.md#hub-partition).
Use typed, collision-free encodings of stable repository, tracker and
host identities. Instance identity is implicit only inside this database.
Include it in external references, log entries, exports, jobs and caches.

Both engines run the same design tables and indexes. The SQL is written in
SQLite's dialect; PostgreSQL replaces the consumed-time trigger with its
own form ([trial/consumed-time.ts](trial/consumed-time.ts)), and the Hub's
[PostgreSQL schema](../../packages/hub/src/storage/postgres/schema.ts)
lists the same translation for the migration steps. Store identifiers and
closed enums as text, canonical [`RFC 8785`](../hub-protocol/ordering-and-recovery.md#canonical-encodings-and-digest-definitions)
JSON as text, digests with their algorithm prefix, flags as constrained
integers and time as integer epoch milliseconds. Bind counters and
milliseconds as exact integers within the wire schema's bounds. Reject
invalid storage classes and out-of-range values on input, read and
transfer. Use UTF-8 byte order for identifiers and encoded sort keys.

| Adapter | Physical choices | Transaction boundary |
| --- | --- | --- |
| SQLite | Local file, integer affinity for `BIGINT`, `BINARY` comparison, foreign keys on for each connection, write-ahead logging, and each commit on the disk before it is acknowledged | One gated writer, `BEGIN IMMEDIATE` before deciding. Keep read transactions short and checkpoint outside decisions. |
| PostgreSQL | Dedicated UTF-8 database with C collation, `BIGINT`, synchronous commit, logged tables, partial and composite B-tree indexes as shown | Read committed, with a transaction-level advisory lock before reading decision inputs, so one decision at a time in the whole database. Use fresh statements after locking. Use repeatable read for snapshot construction. |

Define the storage interface around complete operations. Both engines run the
same ones
([ADR-0016](../../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-23--postgresql-runs-the-same-storage-operations-v120)):
the PostgreSQL connection runs in a worker thread that the Hub waits on under
a deadline, and one place holds the statements it needs in other words. One
coordinator serves both engines too: it opens a transaction, asks what the
decision wrote, appends that to the recovery log and commits, through the same
small interface. [PostgreSQL under the coordinator](#postgresql-under-the-coordinator)
says what stands behind it there. The
adapter owns the [Drizzle](../../GLOSSARY.md#drizzle) queries, decoding,
constraints and transaction handle. Expose decisions such as claim,
consume and apply-source-change. No caller supplies a table name or
generic row edits. Require a supported schema version and exact typed
payload for each `event_record` family. Use the highest revision per
entity, reject divergent repeats and keep deletion markers. Put scope,
timing and indexed selectors in columns. Keep details like the exact
join challenge, proof, request arguments and delivery receipt in
restricted bodies or independently sealed payloads. Keep signing keys
outside the restored database. Never log raw viewer tokens, local
personal credentials or worker secrets.

### PostgreSQL under the coordinator

- **One Hub writes.** Each transaction first takes one advisory lock, which
  keeps every other Hub out and lets everybody read. A lock on a table would
  also wait for the server's own upkeep, such as an automatic vacuum. A Hub that
  starts beside one that is about to commit waits a short time, then gives up,
  so it never compares its log with a store that is still changing.
- **Three kinds of sessions.** Decisions have one. Reads of what is committed
  have another, so they never see a decision that still waits for its log.
  Each read of one moment holds a third, in a read-only transaction.
- **Every commit counts itself** in the database, as in a SQLite file. A
  server that took over without the last commits, or was restored, has another
  count. The Hub then pauses and decides nothing on it.
- **The deadline holds while the Hub serves.** All waits of one turn share it.
  A decision that doesn't fit is undone as a whole and answered as busy. A
  recovery serves nobody and may write back thousands of entries, so there
  each single wait has the deadline alone.
- **A lost answer to a `COMMIT`** is found out as
  [ADR-0016](../../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-23--postgresql-runs-the-same-storage-operations-v120)
  says. When the entry stands in the log and the database lacks it, the Hub
  pauses, and the next start applies the entry once.
- **Each new session is checked** before it decides or reads: its database must
  be this Hub's instance, and for a read it must hold the last commit. After a
  lost answer to a `COMMIT` the count of commits must be the new one, because a server that took over can have given the
  transaction's number to another.
- **After a read without an answer** the Hub refuses new read sessions for the
  length of one deadline, so a slow server can't stop it on every request.
- **A Hub that is gone frees its locks.** The server ends its transaction when
  the connection closes, within about 25 seconds when the machine vanished,
  and after a minute when the Hub stands still.

A PostgreSQL text can't hold the character NUL, and people write the texts that
the Hub stores. The characters U+FDD0 U+FDD1 stand for it there, and the escape
in a document changes in the same way. A text that has U+FDD0 of its own gets
U+FDD2 after it. The connection exchanges them on the way in and out, so every
text comes back as it was. Such a text sorts elsewhere than in SQLite, which no
statement of the Hub relies on.

The numbered `tools/packages/hub-postgres-storage-*.test.ts` run the storage
tests of the SQLite file once more on PostgreSQL, each a part of them. A test
that is about the file itself, SQLite's driver or its query plan is left out
there. Like every `hub-postgres-*.test.ts`, they need a server made for tests,
with its address in `JIG_HUB_POSTGRES_TEST_URL`; without the address they are
skipped, and the run still passes.

- **A recovery is tried first.** What the log holds beyond the database is
  written in one transaction and undone, and only then the log's fence moves. A
  Hub that still serves is refused its decisions while that takes, and loses
  none.
- **The same proof against a copy.** Beside its own files the Hub keeps the
  count of the last commit, as it does for a SQLite file. A server that lost
  commits, a restored one, or a missing count asks for a restore.
- **The installed Hub is still one file.** The build puts the worker thread's
  program inside it, so the digest of the Hub covers it.

The [Hub's README](../../packages/hub/README.md#the-database-in-postgresql) says
how to configure one. A backup is the server's own: the Hub's `backup` command
copies only a file.

### Durable records from first use

The hub owns all these records from its first transaction. Storage
names in the protocol such as `hub_joins` describe logical records.

| Responsibility | Representation |
| --- | --- |
| Enrollment and access | Directory `join`, `enrollment`, `revocation` and `audit` events in `event_record` keyed by join ID or host and enrollment generation. Bind key fingerprints, challenge, attempts and expiry. Use `credential`, `host_profile`, `incarnation_history` and local access revisions for current decisions. |
| Source coverage | Source events keyed by target, producer and fact family. Preserve revision, coverage, validators, freshness and provenance including thread roots, held comments, checks, reviews and merged file evidence. Rebuild projections from verified observations. |
| Delivery and refresh | Record intake ID, body digest and pending refresh or sealed body in source events before acknowledgement. Keep budget counters by source and window. Append scheduled job events by job ID with due time, lease and progress. Rebuild the due queue from the latest revisions on restart and recheck under the partition lock before running. |
| Reports and feeds | Persist per-boot report and acknowledgement checkpoints in host events. Keep raw observations and stream deltas separately. A gap requires resynchronization. |
| Work | Store owner generations in `owner_lease`, attempts and effects under work IDs and current controls in `control_request`. |

### Event record families

Each `event_record` family has one closed, versioned body. A reader
decodes only a family registered here; an unregistered family is never
written. The [contract freeze gate](../../GLOSSARY.md#contract-freeze-gate)
fails when these documents or the storage checks name a family this
table leaves out.

| Family | Entity | Binding | Body | Written by | Read by |
| --- | --- | --- | --- | --- | --- |
| `approval` | Pull, in its repository partition | The pull | The forge's `decision`, its `coverage`, the comparison (`baseRef`, `headSha`, `baseSha`), optional `requirementsDigest` and `decisionChangedAtMs`, and `reviewDigest` | `OP-SRC-06`, refreshed by `OP-SRC-03` | `OP-SRC-03`, `OP-SRC-06` and the approval columns of `source_item` and merge readiness |
| `breaker` | Registered outbound key, in the work partition | Immutable registration | `recoveryEpoch`, `probeGeneration`, `backoffStep` and one `state` [hold state](#outbound-holds) | The hub's governed outbound calls, including `OP-SRC-03`, `OP-SRC-04`, `OP-EXT-01` and `OP-EXT-03` | Health holds in `health.check` (`OP-ID-12`) and the dashboard's Health view |
| `outbound-budget` | Registered outbound key, in the work partition | Immutable registration | The `windowStartAtMs` of the hour and the `grantedUnits` taken from its allowance so far. Only the latest revision is kept | The hub's governed outbound calls, including `OP-SRC-03`, `OP-SRC-04`, `OP-EXT-01` and `OP-EXT-03` | The hub's governed outbound calls (`OP-SRC-03`, `OP-SRC-04`, `OP-EXT-01` and `OP-EXT-03`), before they [take another block](#outbound-holds) |
| `delivery-attempt` | GitHub App, repository and delivery identifier, in the work partition, with the attempt count as the revision | The work partition | Empty | `OP-SRC-01` | `OP-SRC-01` |
| `delivery-repair` | GitHub App and repository, in the work partition, with the reconciled delivery time as the revision | The work partition | Empty | `OP-SRC-01` | `OP-SRC-01` |
| `delivery` | Authenticated payload identity, in the source's partition | The source target | The `bodyDigest` and authenticated `authenticatedIdentity` for deduplication, the `pendingRefresh` or `sealedBody`, and the unsigned `providerDeliveryId` retained only as a diagnostic hint | `OP-SRC-01`, `OP-SRC-02` | `OP-SRC-01`, `OP-SRC-02` and `OP-SRC-03`, authenticated redelivery deduplication and the refresh queue |
| `delivery-refresh` | Authenticated payload identity, in the source's partition | The source target | The `capturedWatermark` of the trusted read or verified absence covering the receipt | `OP-SRC-03`, `OP-SRC-04`, `OP-SRC-08` | `OP-SRC-01`, `OP-SRC-02` |
| `issue-offer-clock` | Issue work in the work partition | Latest offer ID | The row time is the time the Hub made that offer. `pastUnread` names the pulls that a person dispatched the issue past: their lists are not known whole, so they may close it. They count only for the offer that `offerId` names | The Hub when it offers an issue | The Hub when it orders issues to offer, and when it serves or claims that offer |
| `offered-scope` | Acceptance work, in the work partition | The work's evidence revision | The `scope` event identity and `revision`, `criteriaDigest` and `requiredPulls` the offer carried | The hub, when it offers `OP-HOST-15` | `OP-HOST-07` and the scope an acceptance verdict covers |
| `published-verdict` | Acceptance work, in the work partition | The work's evidence revision | The `disposition` and its `settledAtMs` | The hub, when it settles the `OP-HOST-15` result reported through `OP-HOST-07` | `OP-HOST-07`, `OP-HOST-15` and acceptance in delivery measurement |
| `join` | Join attempt, in the directory partition | The join's hashed poll token | The `pollTokenHash`, `challenge`, `keyFingerprint`, `attempts`, `expiresAtMs` and `status` | `OP-ID-02`, `OP-ID-03` | `OP-ID-04`, `OP-ID-05` |
| `enrollment` | Host, in the directory partition | The host's enrollment generation | The `hostId`, `credentialHash`, `keyFingerprint`, `boot`, `scope` and `grantRevision` | `OP-ID-05`, `OP-ID-06`, `OP-ID-07` | `OP-ID-08`, `OP-ID-09` |
| `revocation` | Join ID or host, in the directory partition | The enrollment generation or token identity | The `reason`, `revokedAtMs`, `priorStatus` and `propagation` obligations | `OP-ID-08`, `OP-ID-09`, `OP-ID-13` | `OP-ID-09`, `OP-ID-13` |
| `audit` | Directory subject or operation, in the directory partition | The operation's identity | The `actor`, `action`, `target`, `decision`, `recordedAtMs` and `revision` | `OP-ID-03`, `OP-ID-08`, `OP-ID-09`, `OP-ID-13` | `OP-ID-09`, `OP-ID-13` |
| `connector-hint` | Source target, in its source partition | The target | What one connector report stated without confirmation: its `kind`, `sourceRevision`, `coverage`, `factFamilies` and the `evidenceRevision` that recorded it | `OP-SRC-05`, `OP-SRC-06`, `OP-SRC-07` | The hub, to say where an unconfirmed fact came from, and [restore and transfer](#restore-and-transfer) |
| `connector-dispute` | Source target, or the target's merge, in the target's source partition | The target | Whether what was reported or read of the target still disagrees about its history: the `status` (`open` or `settled`), `settledBy` (`trusted-read`, or null while open), and the `sourceRevision` and `evidenceRevision` of the report or read that wrote it | Opened by `OP-SRC-03`, `OP-SRC-04`, `OP-SRC-05` and `OP-SRC-06`, settled by `OP-SRC-03` and `OP-SRC-04` | `OP-SRC-03`, `OP-SRC-04`, `OP-SRC-05` and `OP-SRC-06`, which withhold disputed history and approval evidence |
| `connector-unconfirmed` | Connector event, in the target's source partition, with the event's own revision | The target | The `sourceRevision` of the trusted read that did not bear the event out | Written by `OP-SRC-03` and `OP-SRC-04`, removed by these, `OP-SRC-05` and `OP-SRC-06` when the event is stated again | `OP-SRC-05`, `OP-SRC-06`, which may leave the event out of a later report |
| `trusted-confirmation` | Source target, in its source partition | The target | What one governed read confirmed: its `kind`, the `sourceRevision` the hub allocated, `coverage`, `factFamilies`, the `evidenceRevision` that recorded it, the source's own `sourceUpdatedAtMs` and the `capturedWatermark` the read started from | `OP-SRC-03`, `OP-SRC-04` | `OP-SRC-03`, `OP-SRC-04`, to allocate the next revision and to date a gap, and the hub for the check state of a commit |
| `base-move` | Repository | Repository | The `ref` whose stored mergeability was retired | `OP-SRC-01`, `OP-SRC-03`, `OP-EFF-10` | `OP-SRC-03` |
| `mergeability-attempt` | Pull, in its repository partition | The pull | The `watermark`, the start `since`, the `next` read, the last time the forge was `asked` and whether it is still `unanswered` | `OP-SRC-03` | The hub (`OP-SRC-03`) and the viewer (`OP-VIEW-02`, `OP-VIEW-03`) |
| `readiness-attempt` | Pull, in its repository partition | The pull | The `watermark`, the `headSha`, the start `since` of unsuccessful full readiness reads, the last time the forge was `asked` for one and, after reads that brought no answer, `unreadSince` when and when the `next` is due | `OP-SRC-03` | The hub (`OP-SRC-03`) and the viewer (`OP-VIEW-02`, `OP-VIEW-03`) |
| `publisher-base-move` | Repository | Repository | The `ref` retired in the work partition, and the repository's `through` cursor after it applies the event | `OP-EFF-10`, `OP-SRC-03` | `OP-SRC-03` |
| `pull-readiness` | Pull, in its repository partition | The pull | The comparison’s check and policy `facts`, its `verdict`, and the `evidenceRevision` and `expiresAtMs` that bind it. `roundWait` keeps the start and evidence of a wait on this head. `openWaits` keeps since when the pull has waited for its checks over all its commits, and after a read that can't tell, also for its base branch and until when each was known | `OP-SRC-03` | The Hub in Work and Merge reads (`OP-VIEW-02`, `OP-VIEW-03`, `OP-VIEW-04`, `OP-VIEW-05`) |
| `repair-place-wait` | Taken-over pull, in its repository partition | The pull | The current wait `reason` and its first observation time. The Hub removes this record when the wait ends | The Hub when it checks repair places | The Hub for automatic takeovers and Work (`OP-VIEW-02`, `OP-VIEW-03`) |
| `awaited-issue` | Merged pull, in its repository partition | The pull | The `key` of a known Jira issue that the merge names and Jira has not proven, the last `result` (`absent`, `unanswered`, `unconfirmed` or `elsewhere`) and `againAtMs`, null once seven days are over and a person follows up. Only the newest record is kept, and the Hub removes it once the merge no longer waits | The Hub when it looks for the issues that merges name | Work and the Inbox (`OP-VIEW-02`, `OP-VIEW-03`) |
| `round-standing-wait` | Managed pull, in its repository partition | The pull | What only a change from outside ends: the `reason` (`base-red`, `unrelated-check` or `comparison-refused`), the `headSha`, `baseSha` and `baseBranch` it counts for, and in `waits` each run of a check with its start and, for a red base, the start that the pulls waiting for it share. `began` is the start of the pull's whole wait, where another commit or run began these anew. The Hub removes this record when the wait ends | `OP-SRC-03` | The Hub in Work and the Inbox (`OP-VIEW-02`, `OP-VIEW-03`) |
| `round-held-back` | Managed pull, in its repository partition | The pull | What holds its next repair round back: the `reason`, with the `headSha` and the newest `attempt` it counts for. The time of the record is when the reason was first seen. The Hub removes this record when the reason ends | `OP-SRC-03` | The Hub in Work and the Inbox (`OP-VIEW-02`, `OP-VIEW-03`) |
| `reviewer-health` | Managed base, in its repository partition | The managed base | `health` holds reviewer activity, waiting heads and the recovery or start of an incident. `policyObservedAtMs` records when the latest policy read began | `OP-SRC-03` | The Hub when offering, claiming and reporting Health (`OP-HOST-01`, `OP-HOST-04`, `OP-VIEW-02`, `OP-VIEW-03`) |
| `pull-settlement` | Pull that an attempt opened or an owner handed over, in its repository partition, with one revision for each change of its end | The pull | The `outcome` (`merged`, `closed` or `reopened`) and, for a merge, the `mergeSha` GitHub names. A merge is final | `OP-SRC-03` | The Hub, to offer the one follow-up of a merge (`OP-HOST-01`, `OP-HOST-04`), and Work and Merge reads (`OP-VIEW-02`, `OP-VIEW-03`) |
| `merge-author-policy` | The configured authors of all repositories, in the work partition | The setting itself | The `enabled` map: for each repository partition, each enabled login and when its current period of eligibility began | The Hub when it starts | The Hub when looking for merges that need a follow-up |
| `pull-takeover` | Pull that an attempt did not open and an owner handed over, in its repository partition, with one revision for each change of the issue behind it | The work ID of the issue behind it | Its `repo`, `branch` and `baseBranch`, the work ID of the `issue` behind it (its own number when there is none), and the `actor`. Automatic repair takeovers record `configured-author` and takeovers of merges record `configured-author-merge` | The hub, through the operator's `take-over` command, or by itself for an author that the configuration lists | The hub, wherever it asks whether it looks after the pull: repair rounds, the follow-up, merges (`OP-HOST-01`, `OP-HOST-04`), and Work and Merge reads (`OP-VIEW-02`, `OP-VIEW-03`) |
| `owner-priorities` | The one individual setting, in the directory partition, with one revision for each change | The setting itself | The `revision` that the individual priorities record states, the `record` and the `weights` as JSON text, and the operating-system `actor`. A `record` of null says that the setting was removed. No version is removed | The hub, through the operator's `priorities` command | The hub, wherever it orders issues to offer |
| `inbox-message` | One sender's message under one idempotency key, in the work partition, written once | The repository, in lower case | The `sender`'s principal, the `repoId`, the `workId` it concerns or null, the `kind` (`message` or `question`), the `dueAtMs` and the `device` (`phone` or `computer`), each null when not stated, and the `contentDigest` of its free text: the message, what an answer frees and where to answer. The text is sensitive evidence beside the log, under the message and its post time. Every ten minutes the Hub's upkeep purges the text of messages posted 14 days or more before, then removes their records; a failed purge leaves the record for the next pass. It never answers a parked decision, authorizes a write or changes what is eligible | `OP-EXT-12` | `OP-EXT-13`, the Inbox |
| `coverage-gap` | Source target, or the whole scope of a scan, in its source partition | The target | The `status` (`open` or `closed`), the closed-list `reason` nobody could read it, `holdUntilAtMs` for the earliest retry when known, and the `watermark` the target had when the gap was written | `OP-SRC-03`, `OP-SRC-04`, `OP-SRC-08` | `OP-SRC-03`, `OP-SRC-04`, through the refresh queue |
| `closing-unread` | Pull whose list of the issues it closes is not known whole, in its repository partition | The pull | The row time is since when the list is not known. The `watermark` of the pull then and, for a list that was read in part, the present wait `waitMs` and `holdUntilAtMs` for the next read; `reason` reads as that of a coverage gap. The `status` is `open`, or `closed` while the pull is closed: it then keeps no issue waiting, and the next news of the pull (a delivery, a connector's report or a listing of the open pulls) opens it again. The Hub removes this record when a read shows the whole list or the pull merged | `OP-SRC-01`, `OP-SRC-02`, `OP-SRC-03`, `OP-SRC-06`, `OP-SRC-08` | `OP-SRC-03`, through the refresh queue, and the Hub when offering, claiming and retrying an issue |
| `link` | Item, producer, source scope and fact family, in the item's partition | The item | One change to a producer's set of links: `producer`, `scope`, `factFamily`, `sourceRevision`, the whole set now `asserted` and the links `retracted` | `OP-SRC-03`, `OP-SRC-04`, `OP-SRC-05`, `OP-SRC-08` | The hub, for the history behind `item_edge` |
| `linear-listing` | Team, in the tracker workspace partition | The team | The `backfill` position and the `changes` window. The Hub keeps the latest revision so a restart can resume both listings | `OP-SRC-04` | `OP-SRC-04` |
| `inventory-scan` | Scan boundary ID, in the source partition | The canonical scope | The `scope`, `grantRevision`, `issuedTo` (the host of the connector that asked, or null for the Hub's own scan), `baselineEvidenceRevision`, `issuedAtMs`, `expiresAtMs` and, in the revision that closes the enumeration, `completedAtMs`. `settling` is `mark` or `remove` while rows that the scan missed are left, else null. `rest` is where an interrupted scan of the Hub's own goes on (`step`, `cursor` and `after`), else null | `OP-SRC-08` | `OP-SRC-08` |
| `inventory-page` | Scan boundary ID, in the source partition, with the page sequence as revision | The canonical scope | The `presentIds` one page named, the `totalPages` it declared, whether it makes the enumeration `complete` and `next`, the source's cursor of the page after it, or null | `OP-SRC-08` | `OP-SRC-08` |
| `inventory-deletion` | Item, in its source partition | The scan boundary ID | The `scanBoundaryId`, `grantRevision`, the last `sourceRevision` and `evidenceRevision` of the deleted row, `verifiedAtMs` and `hubVerificationDigest` | `OP-SRC-08` | `OP-SRC-08`, and `OP-SRC-05` and `OP-SRC-06`, whose older reports cannot bring the item back |
| `source-binding` | Repository or tracker namespace, in the directory partition | The owner's account or workspace, by its stable ID | One version of a [source binding](../../GLOSSARY.md#source-binding) that the hub keeps itself: `subject`, `record` (a `ModeRecord`, linked to the version before it) and the operating-system `actor`. No version is removed, because each one proves the next | `OP-ID-11`, through the operator's `bind-source` command | `OP-ID-11`, and the hub's decisions that offer work or admit a merge |
| `source-owner` | Forge account or tracker workspace, in the directory partition | The owner's account or workspace, by its stable ID | The `owner`, the `recoveryEpoch` the operator last confirmed it in, the operating-system `actor`, `inRegistry` once the bindings went into a registry, which then alone answers for them, and `otherHubs`: by source, the instance ID of another hub that was seen there since the last confirmation. Of a Jira project it holds the reason instead, and `otherHubs.evidence` the `reason`, `id`, `atMs` and `itemId` of what shows it. `settled` holds, by project, the evidence that the last confirmation covers although its time does not say so. Both keep at most 50 for a project. `otherHubs.unlisted` names a project of which more came than that; without it, no more came. `otherHubs.ownSinceMs` holds, for a project that stayed stopped at a confirmation because it was not configured, the time of the last confirmation that covers it. The first one that covers it again removes it | `OP-ID-11`, through the operator's `bind-source` command, and a dispatcher's `jira-claim.stop` | `OP-ID-11`, and the hub's decisions that offer work or admit a merge |
| `source-give-back` | Repository, in the directory partition | The owner's account, by its stable ID | That the operator gives a repository that the hub binds itself back to another dispatcher: the `subject`, the `authorityGeneration` of the binding it is about, `inForce` (false once it was called off) and the operating-system `actor`. It counts for that one generation, so the end of the binding or a new one ends it | `OP-ID-11`, through the operator's `give-back` and `take-back` commands | `OP-ID-11`, and the hub's decisions that offer work, admit a claim or admit a merge |
| [`chat-link`](../../GLOSSARY.md#chat-link) | Chat user in a workspace, in the directory partition | The linked principal | The `workspaceId`, optional `enterpriseId`, `chatUserId`, verified `forgeLogin`, `principalId`, `linkedAtMs` and optional `revokedAtMs` | `OP-EXT-02` | `OP-EXT-02` |
| `host-packages` | Host, in the directory partition, with one revision for each process, or for each new thing it said | The boot of that process, or nothing once a later word of it could not be kept, so that no later claim names the row | The `packages` the process said it runs: from version 2 of the hello its `platform` and the digests of `dispatcher`, `harness`, each of `plugins` and, where it has one, `integration`; from version 1 the dispatcher's alone. A `platform` that Jig is not built for stands as `other`, and tools that it doesn't start stand together as `other: true` among the `plugins`. A revision goes once no claim names it, unless it is the newest word of a running process | `OP-ID-06` | The Hub in delivery measurement, by the host of an attempt and the revision that its `claim-facts` name. No figure uses it yet |
| `claim-facts` | Work ID, in the work partition, with the attempt's number as the revision | A list with the repository of the item at the claim, empty when none is known | What was in force at the claim: the `hubDigest` of the Hub that granted it, the `hostPackages` revision of what the host's process had said by then, and the item's `type`, `size`, `areas`, `priority` and `parent`. A type, size, area or priority is kept only if `.config/jig.yaml` on the managed base of the item's repository lists it, as the Hub last read it, and then in the spelling of that file. A native priority that is a rank from 0 to 4 is kept without a listing, and a name that stood in its place only if the file also listed it when the issue was read. Any other one stands as `{"listed": false}`, once however many areas there were, and as `{"listed": null}` when that file was not known. Of more than eight listed areas the first eight stand, and `{"listed": true}` for the rest. Null, or an empty list of areas, was read as none. What was not known or could not be read is left out. A priority field that was read and holds none wins over a label, and a native type or priority that a read could not see is left out, whatever the labels say. Where the repository names no priority field, and on a pull request, the labels alone decide. A parent has its `id` as work, its `repository` where that is another one than the item's, and `epic`: whether it counted as an epic under the label roles of its repository, left out when that is not known or the parent's repository isn't. Written once, but a claim that finds a row in its place writes its own facts and time over it and says `replaced`. A row goes 180 days after the last end of its runs, or after the claim if none is known. A purge of a repository removes those of its work, and from other work the parent that is an item of it. A purge of any repository also takes a claim or a parent that can't be read or that nothing gives a repository. A purge of a pull request does the same for the work on it | `OP-HOST-04` | The Hub in delivery measurement. No figure uses it yet |
| `run-record` | Work ID, in the work partition, with the attempt's number as the revision | A list of the repositories of the work when it was reported, as far as they were known, empty when none was or when they are too many for an index | `reports`, what each report of a run said: its `kind` (`proposal` or `terminal`), the number of its `run` inside the attempt (1 for the attempt's own, and 52 bits of a digest of any other name, which is not kept), `atMs`, when the run ended or when the Hub heard of it if that was earlier, its `outcome`, `stage`, `billing` and `coverage`, `durationMs`, model `calls`, and `tokens` by model: input, output, cache read, cache write and reasoning, which is a part of the output. `longCacheWriteTokens` is the part of all cache writes that is kept for longer, one sum for the report. A model stands under its name only if Jig's own catalog of models has it, also with a level of effort; all others stand together as `other`, as does a stage that is no order of the harness. What was not stated is left out or null, and a sum that no stored number can hold is `too-large`. A second statement of a run changes nothing but `disputed`: `first` when the entry holds the first statement, `later` when that was gone. `more` says that there were more reports than the eight a row takes, `lost` that an earlier row could not be read, and `isPartial` that a repository of the work was not known. `repositories` lists those that are too many for the binding. The route, the purpose and the start of the run stay with its launch and its offer. A row goes 180 days after the last of its runs ended. A purge of a repository removes the reports that ended, or that the Hub heard of, until then, also of work that is about another repository too. A purge of any repository also takes a row that can't be read, and the reports until then of one that nothing gives a repository. A purge of a pull request does the same for the work on it | `OP-HOST-07` | The Hub, to add the next report. No figure uses it yet |
| `change-record` | Pull, in its repository partition | A list of the repositories that the work of the change rests on, empty when they are too many for an index | The row of one pull request that an attempt opened or that an owner handed over, and that was merged. The time of the row is the day (UTC) of the merge, or the day on which the Hub heard of it if that was earlier. It holds no time of day, only durations. `end` is `merged`, and `learnedDayMs` the day on which the Hub heard of it when that is a later one. `takenOver` says that a person began it. `runs` lists its attempts, one entry each: `workId`, `attempt`, the `dayMs` of its last report or, without one, the day on which the Hub sent it, how long before the merge it began, how long it ran, its purpose, the tool, model, tier and effort chosen for it, whether it was metered, what its reports said as its own row has it, and at the first start of each issue what was in force then, with the packages of the host, and `startDayMs` as the day of it. `isLess` says that not all of its reports are there. An attempt counts for one change: the pull request that it led to or, when that one was closed without a merge, the next one of the issue. After the last opening it is the next one that was handed over for the issue. The runs on a pull request that was closed without a merge go to its successor, and with several issues to the one of the first. `versions` lists each head and base once, in the order in which reads first saw them, with the lines added and removed where a read counted them. `last` is the place of the one that was merged when it is not the last, where a head that a read compared stays the merged one when only its base moved on, and `moreVersions` says that the ones between are left out after 50. `lastRead` is the revision of the last read that was gone through, so that a later one is noticed. `areas` has the names of the areas at the last comparison with the catalogue's commit, or the `gap` that says why nobody knows them, and `isEarlier` when a later version was never compared. `isPartial` says that something had its time or was purged, so that sums are at least. `moreRuns` says that there were more than 100, `sharedRuns` that an attempt that opened it counts for another change, and `lost` that an earlier row could not be read. `repositories` lists those that are too many for the binding. No title, path, person, check or comment is named. What is known never gives way to what is not. A run goes 180 days after its day and the row 180 days after its own. A purge of a repository removes the changes that ended until then and rest on it, the runs until then of one that ended later, and the parent of an item in it. A purge of a pull request does the same for its change and for the runs that led to it. A purge of any repository also takes a row that can't be read | The Hub in its measurement upkeep | The Hub, to keep what it knew. No figure uses it yet |
| `place-wait` | Work ID, in the work partition | The loop that looks for a host: `pickups`, `rounds` or `followups` | `seenMs`, the last noted look that found no host with a free slot for the work. The time of the row is the first one. A wait that goes on is noted again after five minutes, and a note speaks for seven. `paused` says that only paused hosts could take the work since its last offer: the row then has no start, its times are rounded down to five minutes, and no wait is recorded from it. Such a note speaks for twelve minutes, because the rounding takes up to five. The Hub removes this record at the offer of the work, or once its note no longer speaks. `repositories` lists those that the work was in since the row began, as far as they were known, and it is left out when none was. A purge of one of them removes the row, also the mark of a pause, and so does a purge of the pull request that the work is on | `OP-HOST-01`, when the Hub looks for a host | The Hub, to end the wait |
| `ended-wait` | Pull, in its repository partition, or work ID, in the work partition, with one revision for each wait that ended | A list of the repositories of the pull or the work when the wait ended, and of those that work was in while it waited for a place, as far as they were known, empty when none was or when they are too many for an index | A wait that is over: its `reason` and `sinceMs`, when it began. The time of the row is its end. `checks` is a required check of the pull that had not ended or appeared, or one that failed for a reason outside the change, and `base-red` a check that also failed on the base branch, both in the repository partition. `place` is work that no host had a free slot for, in the work partition. It is no such wait while each host that could take the work is paused. Another commit, base commit or check didn't end a wait. `cut` says that the end was not seen, or that a pause of the hosts ended the wait: the row ends where the last look stopped to speak, for `place` at the last noted look, and what still waited at the next look began anew. No check, branch, commit or person is named, and a wait for a person or a reviewer is never recorded. A row goes 180 days after the wait ended, and a wait that began before that leaves none. A purge of a repository removes the waits that ended until then, and one that began before it leaves no row. A purge of any repository also takes a row that can't be read or that nothing gives a repository. A purge of a pull request does the same for the work on it | `OP-SRC-03` for a check and a red base, `OP-HOST-01` for a free slot | The Hub in delivery measurement. No figure uses it yet |
| `review-answers` | Work ID, in the work partition, with the attempt's number as the revision, or a digest of one review comment's thread, in its repository partition | A list of the repositories of the work when it answered, as far as they were known, empty when none was. For a comment, its repository | In the work partition what one attempt said of the comments of its review round: `answers`, each with the digest of its `thread`, the `answer` (`fixed`, `answered`, `deferred`, `person`, which leaves it to one, or `rejected`) and what the Hub knew of the comment by then, `raisedBy` and `seenOn`; and `hasCommit`, whether the round handed in a commit with them. They stand in the order of the digests, not of the offer. An attempt whose host did not say has no row, which means not known. `dropped` says that something else came with them, which is not kept: a thread that the attempt's own offer did not name, one a second time, or any answer of an attempt that is no review round. The first statement stands, and `disputed` says that a later one differs. In a repository partition one row for each comment that a read showed, answered or not: `raisedBy`, `person` or `automatic`, and `seenOn`, a digest of the version it was written on. An app is `automatic`, and so is an account that the repository's configuration names as its reviewer. What nobody knew is left out. `pull` is a digest of the comment and its pull request together, by which only a purge of that one finds the row, and no two rows share it. The time of that row is the start of the day on which the comment was raised. `lost` says that an earlier row could not be read. The digests are made with a key of the Hub's own, from the repository, the word thread, version or pull, and the thread's ID, the commit or the pull request with the thread's digest. So each is the same in every round, a thread never equals a version, and no ID, commit, login or text is kept. With another signing key a thread looks new. A row goes 180 days after its time. A purge of a repository removes the answers of the runs that ended until then and the comments up to the day of the purge, and a purge of any repository a row that can't be read or that nothing gives a repository. A purge of a pull request does the same for the work on it | `OP-HOST-07` and `OP-SRC-03` | The Hub in delivery measurement. No figure uses it yet |
| `topic-event` | Topic ID, in the work partition, with one revision for each write to the topic | The topic ID | One write to the topic: `what` it was and the `term` of the lead. A session that leads writes `created`, `lead-taken`, `brief-written`, `journal` and `asked`, and for tasks `task-added`, `task-revised`, `task-withdrawn` and `task-reopened`. A person on their own page writes `answered`, `own-words`, `explain`, `task-done`, `task-words`, `archived` and `taken-back`, and the body never says who, because the answer's own row does and only the owner can archive. `by`, in the first revision alone, is a mark of the token that created the topic: a digest of the topic and the token under a key of the Hub, so that the permanent log leads from no topic to a person. `textRevision` and `digest` name the brief, `text` and `digest` the words of a journal entry, and `batchId` and `numbers` the questions of one call. An answer has the `number` of its question, its `answerNo`, the one it `changes` and the Hub's key of the `option`. Own words and a request to explain have the `number`, `tellId`, `text` and `digest`. An event of a task has the `number` of the task, a revised one its `version`, a done one its `answerNo`, and a reopened one the `text` and `digest` of the reason. Every word stands only in a text of its own that can be erased. The revision is the cursor with which a session goes on | The Hub when a token for an agent writes to a topic, and when a person answers a question or does a task on their page | The Hub when such a token reads one, when it checks whether the token may, and when a page shows whether an answer was read |

### Delivery family lifecycle

The delivery family keeps two separate lifetimes. Its deduplication receipt
is redacted: the authenticated payload identity, body digest and recorded
outcome never carry the sealed source body, and the receipt is retained for
at least seven days and while a pending refresh or obligation remains. The
sealed original body is sensitive evidence: it is deletable once its pending
refresh completes and no delivery obligation remains, and its purge marker
propagates outside the restore set to every sealed copy. Restore replays
those purge markers, including for a pending refresh, before admitting a
delivery.

The trusted read or verified absence records completion in `delivery-refresh`
for each receipt covered by its capture. Applying an invalidation to Work
leaves this completion to the source read. For older receipts the same rule
applies on the next read.

### Approval receipts

The report holds the validated source facts and superseded reports expire
with the evidence retention window. The separate approval receipt holds
the comparison and a digest of its reviews for readiness checks and
history. Upkeep compacts older receipts that still hold review identities
when their evidence window ends. Historical recovery log images remain
subject to recovery log retention.

### Request reasons

A control in `control_request` and its recovery log entry keep the request's
kind, scope, actor and time and a digest of its free-text reason, never the
text. The text is sensitive evidence beside the log, under the request's ID,
and commits with the entry. A purge marker removes it from every recoverable
copy while the control stays in force. A missing or altered text changes no
decision.

### Topic person numbers

Every `/*P*/` column in the schema-14 topic, decision, task and shelf tables
holds a Hub-local `person:<32 lowercase hex>` number, 128 random bits from the
operating system (or `session:<32 lowercase hex>` for `session_id` and
`reporter`), never an account or viewer identifier. The redo codec derives the
guarded columns directly from the schema migrations from step 14 onward and
refuses any other value before it can enter `recovery_payload`. Every recorded
column added from step 14 onward must carry `/*P*/` or appear on
`NON_PERSON_TOPIC_COLUMNS` beside the schema check, and any unparseable DDL
statement fails the check and runtime guard.

- **Where the joining entry lives:** Each person's joining entry
  `{ v: 1, personNumber, principalId, salt }` (16 random salt bytes) is bound
  directly to a fresh random `person:<32 lowercase hex>` and stored only in
  erasable `recovery_evidence` under
  `object_id = "topic-person:" + personNumber`, `revision = 1`, written via
  `storeEvidence` (`public.recovery_store_evidence` on PostgreSQL; mirrored
  `file.write` on SQLite). Binding appends zero `recovery_entry` rows and zero
  `event_record` rows, so the permanent log learns nothing about when any number
  was bound.
- **Backup, restore, standby and way back:** Database backups and log-only
  restores replay every `purge_marker` into `applied_purge`, while the recovery
  log (and its synchronous copy on SQLite or synchronous standby on PostgreSQL)
  carries `recovery_evidence` for every live binding. Because there is no
  reusable pool of pre-allocated numbers, a missing joining entry does not free
  its number for another person: across restore, copy rebuild, standby takeover,
  database transfer, or an entry lost without a restore. The Hub keeps no list
  of the numbers it gave. A new number is compared with every live, damaged and
  erased entry, but one whose entry is missing is kept apart from new ones by
  its 128 random bits alone: after a million numbers, a new draw meets one of
  them with a chance of about 1 in 3 × 10³². Nobody gets access through a
  missing, damaged or doubled entry. If a person's entry is truly gone and they
  later bind afresh, they receive a new number and lose access to the old
  number's topics; if the joining-entry store cannot be read or answers late,
  binding refuses and writes nothing. The Hub waits at most 10 seconds for that
  read, and the next look-up reads again. On SQLite, the first prefix read after
  a start runs `PRAGMA integrity_check('recovery_evidence')` (once after it
  passes) and refuses if the table or its index is not whole; while the table or
  its index is damaged, nobody's number is found (including intact people) until
  it is repaired or rebuilt from an intact copy and restarted. Any
  `topic-person:` entry with corrupted bytes, invalid JSON, a malformed key, a
  revision other than 1, or a doubled binding counts as damaged: everyone who
  already has an intact number keeps serving, while lookups and new bindings for
  anyone without a verified number fail (refusing new numbers with
  `damaged-joining-entry`) so the damaged entry's owner neither sees a false
  empty list nor gets a second number. An operator repairs the entry from an
  intact copy and restarts, or removes a well-formed number with
  `removeTopicPerson` (which takes effect without a restart and permanently
  loses that person's topics); an entry with a malformed key or non-1 revision
  can only be repaired and restarted, not removed. What stays open: changing the
  `topic-person:` prefix itself in both the row and its index alike, changing
  `instance_id` by hand (either moves the row outside what the Hub reads; on
  SQLite a single flipped bit in either field is caught, and the synchronous
  copy catches file tampering at startup), or rewriting an entry by hand
  (payload and digest together) into a valid entry for another person. While no
  topic row has been written, SQLite can still return to schema 13 without a new
  migration.
- **At sign-in and reads:** Sign-in writes zero `recovery_evidence`. The first
  lookup after a start hydrates all live joining entries in one prefix read
  (`readEvidencePrefix`) and one `applied_purge` range read, verifying rows in
  chunks so the event loop stays responsive; later lookups are in-memory
  (re-checking `applied_purge`). A person with no number yet or whose joining
  entry was purged resolves to `undefined`, yielding the exact same empty or
  absent reply shape (including `{ items: [], more: false }` for bounded
  readers) as a non-member while keeping every topic reader SQL query on its
  indexes. The storage readers return raw person numbers in internal row
  fields; any route exposing those rows must strip or resolve them before
  replying.
- **Erasing and scope:** Removing a joining entry writes a permanent
  `purge_marker` / `applied_purge` and deletes `recovery_evidence`, leaving the
  number with past choices and unjoined forever. This change covers what topics
  write. It does not make a person anonymous to somebody who holds the whole
  recovery log. Records from before topics are unchanged and are a matter of
  their own. Binding immutability rests on `recovery_evidence`'s write-once
  store (`SECURITY DEFINER`, mirrored copy, `purge_marker`) rather than
  `recovery_entry`'s hash chain.

### Outbound holds

Keep [breaker decisions](../hub-resilience.md) in the work partition
beside the granted quota, including for a credential shared by
repositories. Use `event_record` family `breaker` with the registered key
as entity, the destination of its immutable registration as binding and a
strictly increasing revision. A key without a record was never held, and
only a lost log entry could hide one, which keeps recovery paused. Decode
the latest revision under the work writer lock with the ordinary decision
and recovery rules below. Its versioned body holds the recovery epoch,
probe generation, backoff step and one of the following states.

| State | Additional durable fields |
| --- | --- |
| Closed | None. Keep the generation through closure. |
| Open | Cause, first hold time and chosen next probe time |
| Operator action required | Cause and first hold time |
| Half-open | Open history plus one owner, coordinator fence and expiry |

Two decisions for each outbound call would make every read wait for the
recovery log twice. So grant the hour's allowance of a key in blocks, each
by one decision in family `outbound-budget`, and spend a granted block from
the memory of the process. A block is a twentieth of the hour's number,
rounded up, and one request for a small number. A key then takes at most
twenty decisions in an hour, unless the process restarted.

- Charge the whole block when it is granted. The sends of an hour never
  exceed its number, whatever is lost with the process.
- Do not return what a stopped process left. A restart wastes at most one
  block for each key, and the requests that were reserved and not yet sent.
- Settle spend once by reservation, even for stale replies, in the process
  that reserved it. Return unsent requests to its block and keep uncertain
  spend charged.
- When the clock went back by an hour over a restart, refuse until the latest
  recorded hour begins. A recorded hour or due time two hours ahead or more
  came from a wrong clock: open the current hour, and check a held key again
  at a start, so that no source stays closed until that time.

Append a block before the first send that it covers, and a probe's permit
before its send. Rebuild the due queue from verified revisions, never
replay a send. Include all keys, closed generations and granted blocks in
[restore and transfer](#restore-and-transfer). After a restore move each
key to the new recovery epoch before its first send. A damaged or
contradictory record blocks admission for that key, and an earlier
revision never stands in for it. The bounded registration set permits a
latest revision lookup per key by primary key.

### Adding a partition

Only the active fenced coordinator adds a repository, tracker or host
partition, as one step under the writer lock. On a row-locking store hold the
directory lock, so two callers cannot add the same key.

1. Create the empty head in the recovery log. The SQLite adapter checks
   the instance, fence, epoch and partition kind inside the write
   transaction. It refuses an existing head and inserts the empty head
   before releasing the write lock. In PostgreSQL, the Hub's writer role
   calls an administrator-owned routine that enforces the same checks.
   The role has no direct insert permission on `anchor_head`. The log
   commit is the decision.
2. Insert the same key in `partition_head` at sequence zero and commit. Only
   the coordinator and recovery insert there after provisioning.

After an uncertain reply or a failed local commit, pause as for an append.
The partition list of the log is the authority. Recovery reads it under the
new fence and inserts each partition the database misses before replaying
its entries. Repeating the step then changes nothing. A crash can leave one
partition or one decision missing, never both, so anything more needs a
restore. Refuse a partition that only the database has, and a key in the log
that names no known kind.

## Decision order

1. Authenticate, check generation and grant, reserve each signed nonce
   atomically through `(expires + 30) * 1000`. Use a fresh nonce on retry.
   Perform remote lookups before taking the writer lock. All writers,
   including maintenance, use one active fenced coordinator. Take needed
   partition locks in directory, work, then byte-sorted remaining order.
   Reserve directory lock also for keyed operations routable to multiple
   destination partitions, so changing target cannot race the global
   replay key. Fail closed on missing locks.
2. Lock existing `source_fence` rows by sorted source partition and
   target for **all** inputs to claim, reserve and consume. Missing
   inputs block admission. A new source writer creates its row under
   the source partition lock. Every source mutation, including a refresh
   after a read, takes the same target lock, advances `latest` and stores
   the facts and unapplied `invalidation` together. Hold through append
   and commit. Apply deltas in order to `work_input` under the work lock,
   then mark each source obligation complete separately. After a crash,
   an already applied watermark only needs marking. Require matching
   watermarks and zero outstanding obligations. Never let a held source
   lock wait for a work lock.
3. Recheck local grant, current incarnation, generation and binding.
   Check keyed replay **before** offer freshness. For new decisions
   validate evidence, eligibility, budgets, controls, live lease and
   owner generation, real branch and shared item locks. Record exact
   values, previous revisions, removals, actor, receipt, remaining budget
   and refresh events. Ordinary refusals append nothing. Commit a
   durable idempotent refusal only where the contract requires one.
4. Under the lock, persist any referenced immutable payload independently
   and verify its digest. The sole external call inside this section is
   the bounded recovery append including its payload. The anchor locks
   the coordinator and partition head, verifies the current
   `coordinatorFenceToken`, previous sequence and digest, inserts the
   versioned decided transition at the next sequence and advances the
   head in **one transaction**. Directory entries also serve as the
   authorization ledger. Give each decision a unique internal `op_id`,
   independent of registry operation and nullable retry key. An entry
   changes rows of its own partition only, with one exception: a host
   revocation in the directory escalates that host's open effects.
5. After durable confirmation apply exactly that decision, including
   replay outcome, local change event and `partition_head`, atomically.
   Commit, then check the token inside the signing boundary and recheck
   the grant before sending. Never release an effect on an unsigned,
   late or replayed admission. Multi-partition changes use separately
   logged, resumable steps. Under joint admin locks keep the stop and
   notifications in work, with directory used to authorize it.

Proposed contention limit is two retries with jitter inside the original
deadline for busy, deadlock or serialization errors **before** any
append attempt. Reacquire and recheck everything. Never retry a client
admission automatically. On uncertain append or failed local commit,
close the coordinator to further decisions and signatures before
releasing competing work. Fence the old coordinator externally, drain
or terminate old database writers, then inspect the fenced tail. This
also applies on startup after process or connection loss. Compare
sequence, operation, digest and prior state. Apply a missing confirmed
entry once. An absent entry is final only after fencing. A delayed
append cannot then land. Never repeat an external action on replay.

### Grants, claims and handoff

For narrowing, the directory logs the surviving scope and propagation
obligations, closes admissions, tokens and polls, then disables each
local revision and affected leases under its partition lock. Confirm
only when all destinations acknowledge. On widening approve first,
enable locally second. Resume partial changes closed. The local
disable orders against an in-flight consume. Preserve earlier
admissions and all corresponding locks. Retire boot identifiers
permanently and propagate a successor the same way, keeping outstanding
invocations bound to the original boot.

For `OP-HOST-09` keep one `owner_lease` row per stable forge and
repository identity. Under the work lock verify owner eligibility and
the host, incarnation and grant. After release or expiry plus the
60-second drain margin, check outstanding duties and effects before
reassignment. An attempt with a recorded
offer in another repository does not block this drain. An older attempt
whose repository cannot be read from its offer still blocks reassignment
until terminal. Owner duties also need a binding to the owner lease
generation when those offers are introduced. Advance the
retained generation on each new acquisition, including by the same host.
Renewal and release require the current lease ID and generation.
Preserve the generation floor on release. Check it again before policy
sync and duty admission.

Key `exclusive_target` on canonical source repository identity and
full branch ref, or tracker instance, workspace and item identity. Acquire the
complete set atomically. An attempt can reserve only its own resources.
A null reservation holds the target for the attempt. Binding it requires
a matching effect for the same attempt by composite foreign key. Check
the effect state and exact target before changing a lock.
Expire an unused reservation after 60 seconds or abandon conditionally
against consume. Before consuming a push require a durable matching
proposal and patch digest. Record possible start or send at consume.
Hold launch through proven exit and zero live processes, retain attempt
through publication and reject terminal closure with unresolved effects.
An escalated lock survives all lease expiry until verified resolution.
There are no offline managed starts. The `effect.consume` deciding write
records `effect.consumed_ms` once; the schema refuses its replacement, so
settlement and recovery preserve the original time. `attempt.granted_ms` is
recorded at the granting write and `replay.received_ms` at first acceptance
of the replay key; all three timestamps are nonnegative.

For the [effect state machine](../hub-protocol/ordering-and-recovery.md),
only `reserved` and `abandoned` have no invocation. Expiry closes an
unused reservation as abandoned, retaining the reason in evidence.
Worker cancellation requests an exit and cannot close a consumed
effect. A successful launch acknowledgement records `running`, then
`settled` on proven exit. Successful publication records
`confirmed-applied`. SQL checks these row shapes, invocation length
and uniqueness. The adapter verifies the exact hexadecimal encoding,
prior state, proof and authority under the work lock before append.

The host journals consume-pending before sending, then persists
handoff-started or burned-unused under its local writer lock. The
work partition keeps `burn_anchor` by host, incarnation and sequence.
Initialize canonical genesis at zero. The highest verified sequence
is the live tip. Preserve prior anchors for concurrent lanes. Extend
only after validating a contiguous hash chain from a retained base
through the live tip. Verify the signed burn against the original
reservation and invocation, checkpoint, independent local rollback
guard and [proof rules](../hub-protocol/ordering-and-recovery.md).
Commit verified advancement with settlement. A stale signer may
re-sign once against the live tip with a fresh key. Escalate on
overflow beyond 256 entries. Never truncate a proof.

## Replay horizons

| Class | Durable identity and lower bound |
| --- | --- |
| `read-idempotent` | No reusable authority. Cache only through grant and evidence expiry. A refresh uses source ordering, a new login challenge has its own expiry. |
| `state-idempotent` | Keep revision, sequence or tombstone through the last possible replay and restore. Retired incarnations never become available. Retain admitted delivery IDs at least seven days and while pending. |
| `keyed-replay` | Within the instance use stable caller, operation and key across boots, partitions and token rotation. Bind the canonical payload digest. Keep the outcome through all valid retries, delivery windows, open obligations, settlement and supported restores. |
| `at-most-once-no-retry` | Keep spent identity and settlement proof through outstanding risk and restore. Return no replacement secret or admission. Inspect, revoke, reconcile or escalate on loss. |
| `local-one-use-handoff` | Retain local invocation and chain until acknowledged settlement, all dependent proofs and rollback risk clear. Retain hub anchors while that boot can participate in any proof or recovery. Standalone runs retain their own local records. |

A different digest fails with `409 key-reused`. A repeat returns the
same authorized outcome. A claim returns the original live lease or
`lease-expired` / `attempt-closed`, even after the offer expired.
Record duty offers by owner and offer ID, Slack by destination and
occurrence or workspace and interaction, and outbound delivery by
subscription and delivery ID.
A receiver's deduplication deadline bounds sends even if the record
lives longer. No resend on uncertain non-idempotent delivery.

The general keyed retry period has no fixed end in Stage 2.
The proposed default leaves `retain_until` null (protected) until the last
possible replay is demonstrably bounded. Keep minimal outcome metadata,
never reuse a key, purge sensitive payloads on schedule and retain
only a non-reversible spent-key marker after authorized replay becomes
impossible. Exclude expiry from ordinary chart and feed trimming.
A finite retry period would need a protocol decision before adopting
time-based eviction.

## Lookups while decisions are serialized

Run `bun design/hub-storage/check-authority.ts` from the repository root.
The [check](check-authority.ts) tries each wire effect kind and state
with and without an invocation. It also compares SQLite query plans
before and after removing the following indexes from an in-memory copy.

| Decision | Lookup |
| --- | --- |
| Apply source invalidation | `target_orders` finds the work IDs for a target |
| Hold or stop work (`OP-VIEW-10`, `OP-VIEW-12`) | `work_offers` finds outstanding offers to cancel across hosts |
| Inspect or settle a reservation (`OP-EFF-03`, `OP-EFF-04`) | `held_targets` checks for locks held by that attempt and reservation. The primary key still excludes conflicting owners by resource. |

On 2026-12-17 SQLite 3.53.4 used covering index searches for these
lookups on 10,000 synthetic orders with one offer, attempt and lock
each. Removing the indexes gave full scans with identical answers.
For 10,000 claim receipts with no message ID or expiry, `dbstat`
reported 388 KiB for full secondary indexes on message and expiry,
versus 8 KiB for the partial indexes. Both variants keep every
logical replay key unique. Recheck mixed intake batches and finite
horizons, where more entries will need indexing. Compare actual plans,
write cost and writer wait on both adapters before release. Drop a
lookup index if the adapter already knows the primary key or maintaining
the index costs more than the search saves.

## Source writes

For [connector batches](../hub-protocol/ordering-and-recovery.md#source-batch-replay)
hold the directory lock for both global replay identities, then the
one authorized source partition lock and the affected target locks.
Store the original envelope ID in `replay.message_id` and the payload
key in `retry_key`. Reject mixed partitions before any append. Include
the complete acceptance reply and each observation’s trust level
and provenance in the decision. Recheck both identities before applying
staleness rules. A failed local commit after append pauses competing
decisions across the instance until replay restores both identities.

Store connector hints and trusted confirmations as distinct
`event_record` families by binding, target, fact family and source
revision. Preserve provenance and confidence in derived work inputs,
restore and transfer. An unverified hint can prompt refresh, invalidate
a comparison or inform a scoped display. It cannot replace a trusted
confirmation or establish eligibility. Recheck current trusted evidence
before claim, launch, repair, publication, merge and follow-up.

Bind each governed read to the watermark its target had before the read.
Commit it only while that watermark is still the latest, otherwise refuse
it as `stale-evidence` and read again, so a delivery that lands mid-read is
never certified by an older answer. Commit all answers about the target,
their links, one confirmation and one invalidation together. Allocate the
source revision in the hub: at least the source's own update time and above
every earlier revision of the target, because two changes can share a
timestamp. The answers for a commit are its complete set of checks. A
complete read that finds none is a confirmation without an observation: the
commit's pulls then show no check state, and no work can be offered on it.

Keep each event of a confirmed approval or delivery history in `observation`,
once per revision, under the source `forge-history` or `tracker-history`. A
history that contradicts a kept event, or calls itself complete without one,
is disputed: keep the report, show its coverage as `unknown` and give the
approval no deadline until a read accounts for every kept event. See
[pull request approvals](evidence.md#pull-request-approvals).

A dispute, between connector reports or between trusted reads, stays open
through pruning and restore until a trusted read settles it in the transaction
that commits the read. The read must state the whole history without
contradicting an event kept from an earlier read. A merge is settled by a read
that states the merge, or by a complete read of a pull that is not merged. A
read with a partial history settles nothing, even when the read itself is
complete, and neither does a further connector report or one that sends the
dropped events again. While the dispute is open, no read gives the approval a
deadline. Opening a dispute ends any current expiry and makes history coverage
unknown while preserving the facts from confirmed reads.

Keep every connector claim. A trusted read of the whole history marks the
claims it does not bear out, so that a connector which then agrees with the
source is neither refused nor disputed over them. The mark ends when a newer
report or a trusted read states the event again. A connector that leaves out a
confirmed event is disputed again.

Refresh every target whose newest invalidation is not a trusted read, oldest
change first. Record a read that was refused or failed as a
[coverage gap](../../GLOSSARY.md#coverage-gap) and change no fact. The gap
keeps the watermark it covers. While its hold lasts, leave the target out of
the queue, so it never takes the place of one that can be read. After that it
comes back behind the targets nobody has tried. A change newer than the gap
ends the wait at once. The next trusted read closes the gap, and a failure
observed before that read cannot open it again.

A pull whose list of the issues it closes was never read, was cut short or
could not be read since something was heard of the pull never proves that an
issue is free. Keep the links that the list did show, and since when the rest
is not known. An issue then waits only while its own list of closing pulls,
which comes with a read of that one issue but not with a listing, names that pull, is not newer than that
time, or is not whole itself. A link that a read did show outweighs the issue's
own list, unless the pull has a `closing-unread` record, open or closed, its
last read failed or, while that record is open, no longer showed the link, and
the issue's list is whole, newer than that record and than the last read that
showed the link, and leaves the pull out. Both times are the Hub's own: when the read of
the issue began, and when the Hub kept the news. A connector's clock and its
`sourceRevision` compare with neither.

A person's own dispatch goes past a pull that only may close the issue: neither
a read of the pull nor the visible part of the issue's own list names the two
together. `issue-offer-clock` then keeps `pastUnread` with that offer, so its
claim does not refuse it for the same reason. A pull that is announced later is not among them, and holds the claim back. An automatic offer, and one that
the Hub makes again after a decline, waits.

A direct read can prove an item absent of which no row is kept. Commit that
absence too, as a trusted invalidation that closes the gap, or the change that
named the item would wait for a read for ever. Refuse it while a row exists:
only an inventory scan removes one.

## Inventory and scoped reads

Build `source_item` from the forge and tracker even with zero hosts.
Key issues on tracker instance, namespace and immutable item ID,
and pulls on forge, stable repository and pull identity. Encode these
tuples in `item`. Preserve source kind and state even before enrichment.
A missing issue key, title or tracker-to-repository binding stays null.
Keep unbound items out of viewer rows, counts and work eligibility until
a verified binding supplies the required repository and the viewer is
authorized. Never infer a binding from a display label. Map IDs to work IDs,
and store independently versioned fact families in source events. Encode canonical `issueRef` and the full comparison identity
for `mergeTarget` in versioned item events. `presence` distinguishes
absent, known empty and explicit null fields. A host overlay cannot
resurrect closed work. Use an `item_edge` row per assertion. Retain the producer,
source scope and fact family in `assertion_source`, with its revision
and retraction history in link events. Retract only that producer’s
covered assertion. A set of links stated beside an observation retracts only
in a complete read, because one with gaps can miss a link that still holds.
A list inside an observation, such as `blockedBy[]`, is whole whenever it is
present. Left out, it retracts nothing: it stays as last known, or `absent`
when nobody has stated it. When the trusted read that left it out was not
complete, the coverage of that family becomes `unknown`, so a blocker list
nobody could read again is not shown as confirmed empty. Collapse authorized surviving assertions by endpoint
pair and relationship. Traverse both indexes for `linkedIssues[]` and `linkedPulls[]` and deduplicate
independent assertions. Use `epicId`, parent and directed `blockedBy[]`
edges. Flag cycles or incomplete visibility as unknown eligibility.
Scope both ends before traversal. Store issue labels, pull labels and
requested reviewers as separate facets. Match any/all/none within
each family. Apply assignee, author, draft, workflow, drive, blocker
and time predicates to the permitted fields. Use exact issue and pull
indexes plus bounded literal title search for lookup and `titleContains`.
Retain native pull statistics and invalidate readiness on either
commit change. Expire at the earliest evidence deadline, at most
ten minutes. Emit Checking and remove stale commands. Publish Work and
Merge in one stream revision, removing confirmed conflicts from Merge.
Keep recently done tracker projections for 14 days by default, distinct
from seven-day closed forge evidence.

`evidence_rev` is the partition sequence of the write that decided the row,
so one scan baseline compares with every row. `family_revision` maps each
fact family to the source revision, trust and coverage that decided it. A
trusted value yields only to a newer trusted one, and a connector report
fills only a family no trusted read has settled. A member that a later
report leaves out keeps its value only when the same trust decided it and
the fact it depends on has not changed. `presence` is keyed by the
observation's own field names. A changed head or base clears the readiness
deadline and forgets the approval of the earlier comparison. At the same head,
readiness is also cleared by any change to the confirmed approval evidence, to
the pull's labels, or to the trust or coverage of a fact it rests on. A
signed delivery about a pull clears both its deadlines, one about a commit
the readiness of the pulls it heads, and both leave the facts for the reread.

An [inventory scan](../../GLOSSARY.md#inventory-scan), run by the Hub or by an
enrolled connector, enumerates every item of its scope, open and closed. A
connector's scan also ends with the grant it was issued under. The boundary
lives 15 minutes and nothing extends it. Its baseline is the sequence of the
write that started it. An incomplete enumeration changes no row. Without a
signed snapshot, a complete one only marks the rows it missed: `presence` then
holds `stale-unverified` under the key `item` until a trusted read settles
whether the item exists. Delete a marked row only while the boundary and its
grant are live, the row is no newer than the baseline, and a direct read begun
after the enumeration found the item absent with no delivery in between. The
one other proof is a snapshot of the whole scope whose provider signed it: the
rows it leaves out are removed instead of marked.

One write marks or removes at most 200 rows and about 8 MiB as the recovery
log keeps them, because each changed row is in the entry of its write. The
write that closes the enumeration takes the first part. While rows are left,
the scan's `settling` names what to do with them, and later writes go on, also
after the boundary ended or the Hub started again. A scan changes no row once another scan of its
scope that began later is complete.

The Hub's own hourly scan can be interrupted: by a time limit, a spent
allowance, an outage or a restart. Its place is in its events, so the next part
goes on from there: with the next page, with the next missed row or with the
next open pull request. If the boundary has ended meanwhile, the next part gets a new one.
That takes over the pages and the baseline of the first, so a row decided since
the scan began is still no row it missed. The first boundary then ends. A scan
starts over instead when the source refuses the place, when its authority
changed, or when it got no further for a day. The scan of a delivery repair and
one of a connector always start over.

The deletion removes the row, its facets and the links
it asserts, leaves a marker and tells work. Links that other items assert to
it stay theirs to retract.

1. Resolve effective grant and [scopeDigest](../hub-protocol/ordering-and-recovery.md#canonical-encodings-and-digest-definitions).
   Intersect `scope_member` with resources and requested `hostIds[]`
   before joins, counts, facets or sort. Unknown and hidden hosts
   produce identical empty matches. Shared profiles enforce null
   ownership. Intersect shared workload, usage and occupancy with
   visible repositories and teams before computing capacity. Host-wide
   posture alone follows the fleet visibility rule. No private paths.
2. In one consistent read capture authorized data and stream heads.
   Pin page one's feed position through the last page. For arbitrary
   sort combinations materialize a bounded immutable query result,
   publishing header and rows together after grant revalidation.
   Encode each normalized sort value as ordered bytes with explicit
   null rank, fixed-width unsigned integers or escaped terminated
   strings. Complement descending components and hex encode. End
   with stable ID, using work ID on work lists. Seek
   `(sort_tuple,stable_id) > (?,?)` within the indexed watermark and
   fetch limit plus one. Cap concurrent builds, bytes and lifetime.
   Refuse overload without truncating results silently. Benchmark
   first-page materialization against the [profiles](../hub-data.md#benchmark-profiles).
3. Authenticate the full protocol tuple (instance, audience, operation,
   principal, grant revision, scope digest, query digest including
   filters and sort, watermark and seek tuple) with a keyed hash
   message authentication code (HMAC). Bind stream cursors separately
   to subscription and heads. Rotate on restore. Reject tampering or
   query changes, invalidate trimmed or purged snapshots, revalidate
   grant before every emission including split parts. Apply all parts
   before advancing the cursor. Bound cached data by the earliest
   underlying expiry or withdrawal. Clients also expire readiness
   offline from `meta.serverTimeMs`.

### Choosing a snapshot representation

**Use [copied snapshot rows](../../GLOSSARY.md#copied-snapshot-rows).** When a
snapshot is published, join the relational tables scope-first and copy each
authorized row body into `query_row`. Later pages read only that table. The existing snapshot tables
need no change. Publication needs an index on
`source_item(source_kind, repo, item)`.

The [comparison](benchmark/README.md#results-on-2026-12-19) ran copies and
[pinned immutable versions](../../GLOSSARY.md#pinned-immutable-versions)
through the real storage operations at Team size.
Both passed every correctness check, including a grant narrowed between reading
a page and sending it. Pins had to lower the 95th percentile of both page 1 and
admission in every SQLite pair to replace the simpler baseline. They did in the
first four pairs, by small margins, but not in four more added to test those
margins. Copies therefore stay as the default. The numbers do not show that
copies are faster; pins had the lower tail in most pairs:

| SQLite, eight paired runs | Copy | Pin |
| --- | ---: | ---: |
| Page 1, 95th percentile (ms) | 26–102 | 21–121 |
| Pairs with the lower page 1 tail | 3 | 5 |
| Admission, 95th percentile (ms) | 30–146 | 29–135 |
| Pairs with the lower admission tail | 2 | 6 |
| Live storage (KiB) | 10,956–11,476 | 2,640–2,904 |
| Rebuild (ms) | 15–26 | 29–62 |

Pins keep one advantage, about a quarter of the live storage, at the cost of
a version table, a foreign key and a collector. About 11 MiB for ten viewers
does not justify that. Compare again if snapshots must live much longer than
the 2.5 seconds measured, or when the production PostgreSQL adapter is built.
Pins had the lower page 1 tail there in three of four pairs.

Three rules follow for the Work and Merge views:

- Store each feed change once for all viewers. Apply the reader's scope and
  remove hidden links when the feed is read.
- Order publication against a purge. SQLite's single writer already does. On
  PostgreSQL a snapshot that began before a purge must not be sent after it.
- The recovery coordinator refuses a decision that writes a table missing
  from its [row changes](../../packages/hub/src/storage/row-changes.ts). List
  the view tables there before a decision maintains them. The comparison used
  the plain SQLite writer, which has no such check.

## Facts to keep from cutover

Follow the [capture boundaries and replay examples](evidence.md#capture-boundaries)
for delivery, review, verification and quality.
Commit observations in the originating partition alongside acceptance,
including event and observation times, binding, source, revision,
coverage, external actor (`externalActorId`) and nullable mapped
`principalId`. Preserve the original forecast, units, scope, routing,
model, effort, harness, procedure, execution times, parent and child
runs, outcome and later corrections. Keep the approved connector IDs,
usage totals and cost basis in typed details. Store every
`usage.tokenBreakdown[]` line and `appliedContextBundles[]` reference
in order. Keep `learningSignals[]` as advisory facts, including optional
artifact references in details. Never infer approval or initiate a write
from a signal. Missing facts remain unknown.

Fold the latest revision per source event into work via durable
refresh events. Deduplicate provider charges across reporters and
parent totals. Without reliable charge identity leave attribution
incomplete. Keep open-work contributions beyond raw expiry, allocate
only measured parts and transfer once at verified merge. Preserve
charge-date spend separately. Compute `metrics24h` from authorized
attempt completions, failures, aborts, median duration, occupied slot
time over available slot time and optional token summary. Return null
for missing inputs. Offline capacity contributes no current slots.

Use [measurement retention](../hub-data.md#storage-and-retention)
from period end in universal time. Keep individual numeric evidence
28 days, daily totals, counts, denominators, missing counts and fixed
histograms 400 days and monthly summaries 24 months. Publish before
trim or mark a gap. Use one resolution per interval. Recompute affected
periods on late revisions or deletion. Withdraw dependent summaries,
caches and exports when reconstruction is impossible.

### Counting and trimming

A fact counts on the UTC day it happened, or on the day it was observed when
its source names no time. Only its newest revision counts, and a disputed one
adds to the missing count instead of the total. A check counts once, on the
day a trusted read first saw it, with the state it has now. A confirmed charge
counts on the day it was made. Once its work has merged, it also counts on the
day of the merge, under a measure of its own.

Keep totals apart by [measurement boundary](../../GLOSSARY.md#measurement-boundary),
the repositories a fact tells something about. `period_summary.binding` holds
them as a sorted list. Show a total only to a reader whose grant covers the
whole list. Withhold a total that also rests on work outside the grant, since
a smaller number would look like the whole. An empty list means that the
repositories are not known, and nobody is shown its total.

Fix the boundary of a fact about work when the fact is recorded, and keep it in
`observation.boundary` or `charge.boundary`. It holds the repositories of
everything the work was offered on until then, because an attempt does not say
which offer it took. A later offer, or an issue that moves, changes neither a
stored fact nor its totals. A row without a boundary counts for all inputs of
its work. A single row also needs a grant for the repositories its inputs
belong to now. Retained issue history counts for the repository its current
report names, including days before that report. When the issue moves, only
history that survives the purge rules below counts for the new repository.
When the issue is deleted, its retained history keeps the last repository as
its boundary.

A fact can be counted in another one: a run in a parent run that includes its
children, a claim in another claim of the same charge, or a proposal in the
terminal report of its run. If the two have different boundaries, store an
empty total under both together. It adds nothing, and it withholds the figure
from a reader who may see only one of them.

Upkeep takes one kind of step in each decision, in this order:

1. Remove what is kept of the claims, runs, changes, answers and waits of a purge. Once
   none is left, remove what is kept of those that ended 180 days ago, and then
   the totals that a purge covers.
2. Store the totals of the next finished day, then of the next finished month.
3. Remove the evidence of a purge.
4. Take up the stored reports that no kept row holds.
5. Give the charges of merged work the day of the merge, at most one batch
   of charges in a decision.
6. Keep the row of the next merged change that has something new, before
   anything below it goes. A decision writes one row, looks at no more than
   eight that stay the same, and goes through ten reads of a pull request. Once
   a day it looks for runs that had their time, 20 rows in a decision.
7. Withdraw the days of trimmed evidence that has no lineage.
8. Trim evidence that has had its time.
9. Expire totals that have had their time.
10. End the waits for a host whose last note no longer speaks.

In the directory partition the one step removes what hosts said of their packages
and no claim names any more.

`measurement_progress` says how far days and months are stored, and evidence
after that point is never trimmed. A total that cannot be stored exactly is
stored as withdrawn. Once a day is past its 28 days, a smaller figure never
replaces a stored one, because part of the evidence may be gone. The total is
withdrawn instead. The issue history of unknown repositories is the exception:
its total shrinks when an issue gets its repository.

Keep [what is left of trimmed evidence](../../GLOSSARY.md#trimmed-evidence) in
`trimmed_evidence` for as long as its daily total lives, because the next
complete history of the source names the same events again. The same statement
adds nothing. Any other statement withdraws the totals of that day and its
month for the boundary it is about, and marks what is left as disputed. A
charge with an identity that the Hub has never seen corrects nothing, so it is
added to the stored totals of its day, its merge and their months.

What is left of a run or a claim also keeps its lineage: the run it was
about, the run above it, and whether its figures held those of the runs below.
A relative that arrives after it was trimmed cannot be subtracted from a
stored figure, so the trimmed day is withdrawn and the new evidence counts on
its own day. That holds for a run below a trimmed parent that held its
children, for a parent that holds its children when one of them was trimmed,
for runs further up or down the same line, and for another claim of a charge
whose claim was trimmed. Nothing counts twice, and nothing is stored as zero.
Rows trimmed before the Hub kept lineage cannot be told apart, so upkeep
withdraws the run and claim totals of their days once, months included.

The two reports of one attempt can lie on two old days and go in different
steps. Each part of a run is counted in only one of them. The report that goes
first therefore also leaves `countedFor` in its lineage: the revision of the
report that stays, the parts it counted for it, and how long the run took if the
one that stays asks a proposal for that. The other day can then be counted again
without counting the run twice. A later revision says something new and counts
on its own. Such a row stays for as long as the other report does, also when its
own day has expired. From then on it is kept for that report alone: its lineage
is `expired`, with the run it named, and `countedFor`. No walk from run to run
finds it, and a late report contradicts it only if it names the same run. Rows
without `countedFor` say nothing about the other report, and an older release
ignores it.

Some evidence outlives the 28 days, because something still needs it:

- the current report of an item, and the checks on the head of a pull for as
  long as it is the head;
- the history of an open item, and the newest scope event of every issue, which
  names the pulls that finish it;
- the charges of work that has not merged;
- a run, report or claim that younger evidence is counted in.

A purge names one repository and a time. It is a purge marker in the recovery
log, under `measurement:` and the repository, so a restored copy applies it
before it serves. From then on nothing of that time is shown or stored again,
and upkeep removes the rows in steps. `measurement_erasure` says how far each
purge has come. Erasing tracker history keeps only an event identity digest in
`erased_tracker_event`. A move removes covered events that upkeep has yet to
erase and records their identity digests too. The Hub uses those digests to
reject the same events on later source reads, including in the new repository.
Every total with a part in the repository goes, months included, because its row
would still name the repository, a day on which it was worked on and a model. The
marker alone says that no figure up to then is whole for a reader who sees the
repository. For work that it shared with others, their list without it gets a row
for the period and each measure that the work counted in. Its measure is
`purged`, its only dimension the name of that measure, and it has no figure.
Their readers get `withheld` for that measure and keep every other one. A row
that names no measure stands for all of them. A day that is not stored yet gets that row before
the first evidence goes, or it would look whole afterwards.

A purge of one pull request is a marker under `measurement-pull:` and the pull
request's work ID. It ends the kept rows of its runs, claims, answers, waits and
comments, and no total. An older release ignores it.

Rows removed by a purge of a repository's measurements, and by the clean-up
after 28 days, are gone from the recovery log and its copy once the Hub begins a
new log. That is built together with shortening the recovery log
([#5485](https://github.com/jig-harness/jig/issues/5485)). Until that is built,
no release has a command, route or page that starts either purge. The accepted
cost is that the Hub stands still once, estimated at half a minute to four
minutes, and no older backup can be used after that. It does not erase a person:
titles, authors and reviewers of current issues and pull requests stay on
purpose.

## Restore and transfer

Fence writers before reading the external tail. Verify instance,
versions, payloads, sequence continuity and independent checkpoint
digests. Replay with original preconditions and purge markers through
each partition head. Missing evidence, unknown latest sequence or a
local head ahead of its anchor keeps recovery paused. Protect retained
logs back to the oldest supported backup. Propagate deletion markers
outside the restore set through the lifetime of every recoverable copy.
Purge independent payloads and backups when obligations end.

For an engine move, freeze the verified source. Compare sorted,
canonical typed rows including explicit nulls by table and primary
key at both ends, with counts and cryptographic digests. Include all
authority even after its original log expired, including grants,
locks, budgets, replay outcomes, deletions and pending requests.
Verify destination checkpoints against the same independent log.
Rebuild derived streams and invalidate cached cursors. Require the
same proof before switching back.

The Hub's [`transfer` command](../../packages/hub/README.md#move-an-existing-hub-to-postgresql-or-back)
does this between SQLite and PostgreSQL, in both directions:

- **The source is frozen by the log.** Only the database of the last run is
  taken, and only after that run recorded its clean end. A rehearsed recovery
  checks its partition heads against the log first.
- **All tables go, in one transaction.** That includes the numbers of the rows
  whose order statements ask for. The digest of a table covers the sorted
  digests of its rows, with a null, a number and a text each in a form of its
  own, so it doesn't depend on how an engine sorts. The rows are read back
  from the destination inside the transaction. `head_change` isn't written:
  the destination's own triggers make it, and it is compared all the same.
- **The fence decides who goes on.** Both databases then match the log's last
  run. The first start from either moves the fence, which shuts the other out.
  Streams and cursors are then what they are after any restart.

On restore advance the independent recovery epoch before any listener
opens. Cancel old challenges and cursors. Quarantine at least six
minutes, reconcile outstanding effects to settlement or explicit
escalation with locks, then advance and verify external authority
bindings before admitting work. Follow [the recovery sequence](../hub-protocol/ordering-and-recovery.md).

### Push seed boundary and decision transitions

The Hub database keeps the Push seed boundary (`push_seed_boundary`) and the
baseline entries captured at that boundary (`push_seed_capture`) inside the
boundary transaction. Later decisions wait for the capture to commit. A failure
to begin that transaction, including a database lock held elsewhere, or a read,
write, or commit failure during capture pauses the Hub writer until recovery.
Startup captures a missing or expired baseline before it admits new decisions.
A failed seal in the companion store leaves the committed capture for a restart
to resume at the same serial. The Hub clears the capture once the companion
store applies the seed. Returning to schema 7 requires that the capture has
been cleared.

The Hub installs the Push inspector when it opens recovered storage, so the
first decision after startup uses it. Before appending a decision, the writer
inspects its work at the decision's time. A failed inspection rolls back the
decision before it can enter the recovery log. Each decision inspected for Push
also updates a `decision-clock` row in `event_record` in its own partition, with
the decision serial and time. Replay uses that time to reconstruct the keys
even when the evidence has since expired. Older entries without a decision
clock use the recovery time. The resulting transition keys remain derived
state in the Hub database and its backups. Device endpoints, delivery receipts
and VAPID keys stay outside the Hub database.

### Host status history

Schema 12 indexes host status observations by host and observation time so
Health can page through a host's history in order. Other observation sources
stay outside this partial index.

### Changes of a pull request's head

A pull request has hundreds of stored reads and a few heads. Schema 13 keeps
the reads that name another head than the one before, or that saw the pull
closed, in `head_change`, so a page of Work rows doesn't read all of them.

The table is derived. Triggers on `observation` keep it, on both engines, when a
read arrives, also late, and when upkeep or an erasure removes one. No decision
writes it, and the recovery log leaves it out: replaying the reads makes it
again, also from entries older than schema 13. The recording of a decision
counts these rows separately and still refuses a write that it did not record.
What a stored read says is immutable, so the triggers need no rule for a
rewritten one.

A release with schema 12 therefore repeats every log entry of this one, and
`provision <configuration> --schema 12` gives it the database: it drops the
table with what keeps it, and leaves every other row as it was.

### Entries with several erasable texts

One recovery-log entry can carry up to five independently erasable texts in one
transaction (`MAX_ENTRY_EVIDENCE = 5`, `evidenceList`). Existing entries with
zero or one erasable text keep `version = 1` and
`{"kind":"sqlite-redo-v1","opId":...,"serial":N}` in `decided_transition` byte
for byte.

- **New entry form:** An entry carrying `evidenceList` (1 to 5 items) keeps
  `recovery_entry.version = 1` and writes canonical JSON
  `{"evidence":[{"digest":"sha256:...","objectId":"...","revision":1},...],"kind":"sqlite-redo-v2","opId":...,"serial":N}`
  in `decided_transition`. Because `entry_digest` hashes `decided_transition`
  verbatim on both engines, the log's hash chain covers every `(objectId,
  revision, digest)` reference. Each text is stored in its own
  `recovery_evidence` row in the same transaction as `recovery_entry` and
  `anchor_head` (and `recovery_payload` on SQLite).
- **Refusals before any write:** Before writing payload, evidence or entry on
  either engine, validation refuses a sixth text, a repeated `objectId` within
  one entry, a missing or malformed item (including an empty list or a mismatch
  between the `sqlite-redo-v2` manifest and `evidenceList`), a list under any
  other kind or spelling of the transition, which no start could decode, a
  digest mismatch, or mixing `evidence` with `evidenceList`. It also refuses a
  list of more than 64 MiB in total (`MAX_ENTRY_EVIDENCE_BYTES`) and an
  `objectId` in a list of more than 1,024 UTF-8 bytes
  (`MAX_EVIDENCE_OBJECT_ID_BYTES`, because PostgreSQL cannot index a much longer
  one). The Hub's writer makes these checks before it calls the log, so the
  decision is undone, nothing is written and the Hub goes on, alike on SQLite
  and PostgreSQL. An entry with a single `evidence` keeps the rules it had.
- **SQLite and PostgreSQL:** Neither `anchor.sql`, `payload.sql`, `sqlite.sql`
  nor `postgres.sql` changes, so PostgreSQL operators need no routine update or
  new grant. On PostgreSQL, after storing the payload, each
  `recovery_store_evidence` call and `recovery_append` run inside one
  `BEGIN ... COMMIT` transaction under `synchronous_commit = 'on'`, replicating
  all five texts and the entry to the synchronous standby in one commit or
  rolling back all of them on any refusal or kill. On SQLite, `file.write`
  commits all rows together on the log and its synchronous copy.
- **Erasing one of five:** `purgeEvidence` removes a single
  `(object_id, revision)` row, writes its `purge_marker`, and empties SQLite's
  write-ahead log (and synchronous copy). The other four texts stay readable
  and the hash chain stays intact across live stores, copies, `rehearse-restore`,
  restores from older backups (`applied_purge` and `repeatLostPurges`), and
  database transfers (`transferDatabase`). On PostgreSQL an erased text can no
  longer be read through the log, but its bytes stay in the server's table file
  and write-ahead log, on the primary and the standby. `VACUUM` only frees their
  place: they stay until other rows are written over them, or until
  `VACUUM FULL` rewrites the table. The write-ahead log keeps them until the
  server overwrites or removes those files; archives and backups keep their own
  copies. This holds for every erasable text today, not only for these.
- **Damage to one of five:** A `recovery_evidence` row whose bytes no longer
  match its stored digest fails only reads of that key
  (`payload-digest-mismatch`) on PostgreSQL and single-file SQLite, while replay
  and the other four keep working. On SQLite with a synchronous copy, opening
  after single-file damage catches the mismatch and directs `rebuild-log` from
  the healthy copy. `readEvidence` compares a row only with the digest stored
  beside it, so it cannot see that two whole texts were exchanged. A reader
  must therefore compare the digest with the one in its own record, as
  `readVerifiedEvidence` does. A missing text without a purge marker is damage,
  not an erasure, although both read as absent.
- **Serving order and way back:** A write to a topic that carries
  texts appends `sqlite-redo-v2`, also for a single one, and every other write
  appends `sqlite-redo-v1`. The release that brought step 14 already read and
  replayed both, so it could serve before the first of these writes. A release
  before that one accepts only `sqlite-redo-v1`, and a start also reads the last
  entry that the database has applied in each partition. So it refuses to start
  (`recovery-unsafe`, `invalid-anchor-evidence`) while a `sqlite-redo-v2` entry
  is the last one of its partition, and refuses every restore or rehearsal that
  has to repeat one, on SQLite and PostgreSQL. It starts only when a later entry
  of the old form stands above it in the same partition. A schema-13 release
  opens a schema-14 database only after `provision <configuration> --schema 13`,
  which SQLite alone has and which refuses once a topic or shelf row exists;
  after it, that release behaves in the same way. Nothing is lost by any of
  these refusals: go on with this release or a newer one.

### A recovery log in a file

The log can be a second SQLite file instead of a PostgreSQL service. No server
enforces its rules then, so the
[adapter](../../packages/hub/src/recovery-log/sqlite.ts) does:

- Each write checks the fence inside its transaction. A signature holds the
  write lock. The handle of the running Hub has no operation that moves the
  fence.
- Payload, evidence, entry and head commit together, with write-ahead logging.
  An append of the serving Hub commits with `synchronous=NORMAL`. The Hub then
  flushes the write-ahead log itself, beside its loop, and answers only after
  that. A flush that fails stops the Hub, and is never repeated. Everything
  else commits with full synchronization. Both settings are read back when the
  log is opened. The serving database commits in the same way.
- Only provisioning creates a log. A start without one is refused. So is
  provisioning beside the files that a lost log left.
- Provisioning makes the database and the log each as a draft, and links it into
  place when it is whole. So is the synchronous copy made, and a log that is
  rebuilt from it. SQLite moves the write-ahead log into the main file when a
  draft closes and does not report a full disk there, so that is done, and
  checked, before the link. The note of a draft that already holds changes gets
  its name before the draft does, because without it the file is refused. The
  first open of a log that a kill left with the draft's name too takes that name
  away. A new database keeps a write-ahead log from then on, so
  neither making it nor its first start leaves a rollback journal. Provisioning
  that finishes an empty file, or a schema without its instance row, works in
  place and can leave one. No command
  rolls back a journal that it finds beside a database: it could belong to
  another one. The refusal names the files. It offers to provision again only
  when the files, a log in a file and its copy show no run, and asks to mount
  the disk of a log that is absent first.
- The log records its path, inode and creation time. A note beside it records
  the main file's last change that the Hub made. A moved, copied or replaced
  log is refused, and a Hub that serves stops at its next append or signature.
- The main file changes only while the write lock is held and the note says so.
  A kill or a power cut during the change therefore does not look like a copy.
  The `changing` note records how many changes the main file held before the
  move. A main file that can be read without its write-ahead log is refused
  if its count is lower. A backup taken since the last completed move can pass
  that check when written over the log in place. Without a synchronous copy,
  the log may then open with acknowledged changes missing
  ([#5395](https://github.com/jig-harness/jig/issues/5395)). During a later move
  the Hub keeps the existing note until the checkpoint returns. A power cut
  before the flush can take the main file back to the recorded count.
- Opening the log and its copy opens both or neither. A connection that stays
  open after a failure would let SQLite fold the log when the process ends,
  without a note, and the next start would refuse it.
- A stop only records the end of the run. The first write of the next run moves
  the write-ahead log into the main file, so short runs don't add up. So does a
  serving Hub, once that log passes 4 MiB.
- The end of the run enters the log beside the database's last commit, before
  either is on the disk. A stop that is killed while it waits for the disk has
  therefore ended cleanly. After a power cut the log can count one commit that
  the database lost. That commit is empty, and `<databasePath>-run` still holds
  the count before it, so the start accepts the database.
- A purge overwrites the evidence and empties the write-ahead log. While
  another process reads the log, the next write after it ends does that, or the
  stop.
- A network file system, another owner, a mode that lets others in and a
  directory in which others can write are refused. A full disk and a failed
  write stop the Hub.
- A recovery reads at most 512 MiB of missing payloads into memory.

These limits remain, as
[ADR-0016](../../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-20--the-recovery-log-is-a-sqlite-file-by-default-v113)
states:

- The log shares a disk with the database. It survives a crash, a power cut and
  a damaged or restored database. Losing the disk loses both, and a new
  instance must be provisioned.
- A snapshot of the whole disk or virtual machine takes back both files and the
  identity of each. Nothing detects that, so never start a Hub from one.
- The Hub's account can rewrite the log. Agents must run where they cannot open
  it.
- While a disk hangs, no decision ends, and neither does what asks for one or
  copies a long page. Other reads go on. A long wait is logged as
  `hub.storage-wait`.

## Other engines

Documentation assessment on 2026-12-17, with no support claim or trial.

- [Embedded Turso](https://docs.turso.tech/tursodb/concurrent-writes)
  can reject conflicting concurrent writes. Require a serialized writer
  and reconcile any conflict after append. For [managed Turso](https://turso.tech/what-is-turso)
  separately prove remote transaction lifetime, lost commit recovery
  and authoritative readback through the selected driver.
- [D1 batches](https://developers.cloudflare.com/d1/worker-api/d1-database/)
  roll back on failure. A guard matching zero rows must also suppress
  every dependent write. The independent append between decision and
  commit remains unproven, as does fit within [service limits](https://developers.cloudflare.com/d1/platform/limits/).
- [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
  could isolate each partition with all work in one object. A local
  transaction cannot alone fence another object's source changes.
  Prove the shared ordering point and independent append across
  restarts before considering deployment.
