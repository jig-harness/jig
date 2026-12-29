# Shortening the recovery log and off-host restore

**Status: Proposal — not decided.** This page prepares the design decisions for
[#5485](https://github.com/jig-harness/jig/issues/5485). The measurement-purge
promise in [Counting and trimming](README.md#counting-and-trimming) is already
decided; the shortening design and off-host restore model below await a
decision before code is written.

## Why the log only grows today

On one busy installation the recovery log reached 11.16 GiB in seven days
(about 1.7 GiB a day, measured in
[#5485](https://github.com/jig-harness/jig/issues/5485)). Current code blocks
truncation and off-host restore in five places:

- **Append-only enforcement.** SQLite triggers block `UPDATE` and `DELETE` on
  `recovery_entry`, `recovery_payload` and `authority_advance`
  (`packages/hub/src/recovery-log/sqlite.sql:14-25`). PostgreSQL grants
  `hub_writer` and `recovery_operator` only `SELECT` and routine `EXECUTE`
  (`packages/hub/README.md:6019-6039`), with a foreign key from
  `recovery_entry` to `recovery_payload`
  (`packages/hub/src/recovery-log/postgres.sql:4-5`).
- **Chain checks from sequence zero.** `verifiedTail`
  (`packages/hub/src/recovery-log/sqlite.ts:184-209`), `tailVerifier`
  (`packages/hub/src/recovery-log/integrity.ts:317-368`), `isWhole` /
  `validCopySuffix` (`packages/hub/src/recovery-log/sqlite-whole.ts:97-109`,
  `packages/hub/src/recovery-log/sqlite-entries.ts:78-109`) and
  `verifyRetainedChain` (`packages/hub/src/recovery-log/postgres-chain.ts:107-132`)
  walk every entry from `EMPTY_RECOVERY_CHECKPOINT` (`seq = 0`,
  `packages/hub/src/recovery-log/port.ts:6-10`); any missing prefix returns
  `history-gap` (`packages/hub/src/recovery-log/integrity.ts:273-275`).
- **Database and copy coupling.** `verifyPosition` requires
  `sum(partition_head.applied_seq) === recovery_position.serial`
  (`packages/hub/src/storage/recover.ts:380-390`), `verifyLocalEntry` reads
  each partition's current entry from the log (`recover.ts:393-406`), and
  `holdsHistoryOf` checks that the newer file holds every `anchor_head` and
  `recovery_entry` of the older one
  (`packages/hub/src/recovery-log/sqlite-history.ts:44-133`).
- **Purged rows stay in payloads.** Every decision stores `before_row` and
  `after_row` of `RECORDED_TABLES` (`packages/hub/src/storage/row-changes.ts:27-75`)
  in `recovery_payload`. `purgeMeasurements` writes a `measurement:`
  `purge_marker` (`packages/hub/src/storage/measurement/index.ts:177-193`) via
  `purgeEvidence`, which deletes only `recovery_evidence`
  (`packages/hub/src/recovery-log/sqlite.ts:316-338`,
  `packages/hub/src/recovery-log/postgres.sql:184`). Upkeep deletions
  (`packages/hub/src/storage/measurement/retention.ts:69-89`) then append the
  deleted rows' images into `recovery_payload`.
- **No off-host restore without the log.** `writeBackup` copies only the
  database (`packages/hub/src/storage/backup.ts:83-116`, rehearsed at
  `packages/hub/src/program/recovery-commands.ts:78-80`). Without a log,
  `openLogFile` refuses with `log-missing`
  (`packages/hub/src/recovery-log/sqlite-place.ts:177-180`) and `provision`
  refuses to create a log for a used database
  (`packages/hub/src/program/provision.ts:27-29`).

## Three ways to shorten the log

| Way | Mechanism | Cost and trade-offs | Advice |
| --- | --- | --- | --- |
| **1. Stopped-Hub cutover to a new log (`log_base`)** | Stop the Hub cleanly, verify a baseline backup, build a fresh log and copy anchored at the database's `(seq, digest, serial)` with zero old entries, switch atomically, and remove the retired log and copy. | One planned stop, estimated 0.5–4 minutes (measured reference: a 5 GiB SQLite backup with `integrity_check` and rehearsal took ~2.5 minutes at 100 MiB/s or ~1 minute full speed, `packages/hub/README.md:508-509`). Space frees as soon as retired files or database drop. | **Recommended.** Fits the accepted standstill cost, keeps append-only triggers and grants intact, physically clears purged bytes on both engines, and reuses existing draft-and-link code. |
| **2. In-place prefix deletion** | Advance a `log_base` row in place and delete `recovery_entry` (`seq <= base_seq`) plus unreferenced `recovery_payload` rows. | Still needs `VACUUM` (SQLite) or `VACUUM FULL` (PostgreSQL) to shrink files and clear heap pages: estimated 1–5 minute exclusive lock and 2x temporary disk room. | **Not recommended.** Weakens append-only triggers (`sqlite.sql:14-21`) and PostgreSQL grants (`postgres.sql:292-300`), complicates shared payload collection (`payload.sql:1-6`), and leaves dead tuples in PostgreSQL write-ahead archives. |
| **3. Online rolling log segments** | Split the log into numbered SQLite files or PostgreSQL range partitions, each with its own payloads; seal online and drop old segments after a verified backup. | Estimated under 1 second standstill per rotation; drops whole files or partitions without `VACUUM`. | **Defer.** Multiplies file-identity, note, copy, rehearsal and rebuild complexity across N segments. Way 1's `log_base` schema can evolve into Way 3 later if a planned stop ever becomes unacceptable. |

Under **Way 1**, add `log_base(instance_id, p, base_seq, base_digest, base_serial, base_op_id, log_id)`
to the log and record `log_id` in `coordinator` and `recovery_position`
(`packages/hub/src/storage/migrations/0003_recovery.sql:2-9`). Sequence numbers
stay monotonic: `tailVerifier` (`integrity.ts:317-368`), `verifyRetainedChain`
(`postgres-chain.ts:107-132`) and `validCopySuffix` (`sqlite-entries.ts:78-109`)
start from `(base_seq, base_digest)` instead of sequence zero, and
`verifyLocalEntry` (`recover.ts:393-406`) accepts `localHead.seq === base_seq`
when digest and `op_id` match while refusing `localHead.seq < base_seq`. Health
and status commands report the log's size and oldest kept sequence (`base_seq`).

## When the Hub begins a new log: conditions and proofs

A proposed `rotate-log <configuration> <backup-path>` command begins a new log
only after proving every condition below:

| Condition | Proof |
| --- | --- |
| Clean stop and fence | `recovery_run.stopped_commits` matches `coordinator.coordinator_fence_token` and `database_origin` (`packages/hub/src/program/transfer.ts:86-92`, `packages/hub/src/storage/origin.ts:28-63`), then `advanceFence` fences the old log. |
| Whole log, copy and database match | `isWhole` (`sqlite-whole.ts:97-109`) or `verifyRetainedChain` (`postgres-chain.ts:107-132`), plus `rehearseRestore` confirming zero unapplied entries against every `anchor_head` (`packages/hub/src/program/recovery.ts:297-315`). |
| No unfinished measurement purge | `pendingPurge` (`packages/hub/src/storage/measurement/purge.ts:51-62`) returns none: every `measurement:` row in `applied_purge` has `measurement_erasure.position IS NULL` and `through_ms = through_rev`. |
| Verified baseline backup | SQLite: clean copy (`VACUUM INTO` or `secure_delete`, `packages/hub/README.md:531-552`), `PRAGMA integrity_check(1)` = `ok` (`backup.ts:32-37`), `verifyStored`, `fsync`, and read-back matching `partition_head` and `recovery_position`. PostgreSQL: verified dump or base backup matching `databaseProof` (`packages/hub/src/storage/transfer.ts:167-168`). |
| Replay horizons and independent state carried | Durable authority (`replay`, `spent_admission`, `owner_lease`, `effect`, `applied_purge`, `erased_tracker_event`, `trimmed_evidence`) lives in the baseline database. The new log copies `purge_marker`, latest `authority_advance` and live unpurged `recovery_evidence`. |
| Disk room | `requireRoomFor` (`packages/hub/src/storage/database.ts:57-59`) proves space for the baseline backup, new log, new copy and rehearsal copy. |

## Stop at any point and what stays refused

| Kill or power cut point | State on disk | `start` behaviour and recovery |
| --- | --- | --- |
| 1. Before fencing old log | Unchanged. | Starts on old log; re-run `rotate-log`. |
| 2. After fencing old log, during backup or drafts | Old log fenced (`F+1`); unfinished backup folder (`backup.ts:51-79`) or `-draft-*` (`sqlite-draft.ts:79-82`). | Normal `reconcile` starts on old log with zero loss; re-run `rotate-log`. |
| 3. After placing new primary log, before placing new copy | Primary log has new `log_id`, `epoch E+1`, `log_base`; copy still at `epoch E`. | `start` refuses with `cutover-incomplete`; re-run `rotate-log` to finish placing the copy. |
| 4. After placing both new log and copy, before updating database `recovery_position` | New log and copy hold `log_base` (`epoch E+1`); database still at `epoch E`; old files at `.retired-*`. | `start` refuses (`cutover-incomplete` / `restore-required`); re-run `rotate-log` to commit `recovery_position` and delete `.retired-*`. |
| 5. After database commit, before deleting `.retired-*` | Hub can serve on new log; retired files remain. | `start` succeeds on new log; re-run cleanup to unlink `.retired-*`. Purged rows are promised gone only after exit 0. |

**What stays refused:** any backup older than `log_base` (`localHead.seq < base_seq`
or older `log_id` / `epoch`, `recover.ts:380-406`); an empty freshly provisioned
database (`seq = 0`) against a shortened log (`integrity.ts:273-275`); a retired
log or mixed old/new pair; moved, copied, tampered, network-mounted or
world-readable logs (`sqlite-place.ts:177-191`, `sqlite-file.ts:348`);
whole-disk or virtual-machine snapshots (`packages/hub/README.md:228-233`);
rotating while serving, with an unfinished purge or without a verified backup;
and silent archive-only restore on ordinary `start` or `restore`
(`provision.ts:27-29`).

## How purged rows leave SQLite and PostgreSQL

- **SQLite:** Build the new log and copy as fresh files with
  `PRAGMA secure_delete=ON` (`packages/hub/src/recovery-log/sqlite-copy.ts:861`),
  containing `log_base`, `anchor_head`, `purge_marker`, `authority_advance` and
  live `recovery_evidence`, and zero `recovery_entry` or `recovery_payload`
  rows. Unlinking the retired log and copy (with `-wal`, `-shm`, `-note`)
  removes every purged and 28-day-trimmed row image from both disks;
  `rebuild-log` (`sqlite-copy.ts:894-972`) copies only from the new log.
- **PostgreSQL:** Provision a fresh log database (or schema keeping `hub_writer`
  free of `DELETE`, `packages/hub/README.md:6019-6039`), seed the same metadata
  and `log_base` in one transaction, mark the old coordinator retired, switch
  `recoveryUrlFile` / `recoveryOperatorUrlFile`, and `DROP DATABASE` (or
  `DROP SCHEMA ... CASCADE`) the retired log. PostgreSQL's own write-ahead
  archives and server base backups retain old pages until archive retention
  expires (`packages/hub/README.md:6129-6135`).
- **Kept on purpose:** current `source_item` titles, authors and reviewers, plus
  `purge_marker` (`anchor.sql:17-20`) and `erased_tracker_event` digests
  (`purge.ts:14`) so later reads cannot re-introduce purged measurements.

## Restore on another machine and largest possible loss

- **Model A (Archive-only disaster restore — no log leaves the machine).** Only
  encrypted database backups leave the host (`packages/hub/README.md:499-500`).
  On a new machine, an explicit command (proposed:
  `seed-log-from-backup <configuration> --authority-generation <N>`) verifies
  the archive and builds a fresh log and copy seeded at the archive's
  `partition_head`, `applied_purge` and `recovery_position` under a higher epoch
  and operator-supplied generation, after which `restore` and `start` run the
  six-minute quarantine (`recover.ts:822`) and source-binding confirmation
  (`packages/hub/README.md:683-728`). A `log-missing` refusal names this path
  and warns that the old Hub must be permanently stopped first.
- **Model B (Off-host recovery log).** Either **(B1)** run the PostgreSQL
  recovery log and synchronous standby in another failure domain (already
  supported, `packages/hub/README.md:5963-5987`) for zero-loss `restore`, or
  **(B2)** ship periodic encrypted copies of `recoveryCopyPath` off-host and
  delete older copies after each `rotate-log`.

| What survives | Recovery path | Largest possible loss |
| --- | --- | --- |
| Archive + log + copy | Put back archive, `restore`, `start`. | Zero acknowledged decisions. |
| Archive + copy (primary disk lost) | `rebuild-log`, put back archive, `restore`, `start`. | Zero acknowledged decisions. |
| Archive + log (copy disk lost) | Move copy away, `provision`, `restore`, `start`. | Zero acknowledged decisions. |
| Log + copy only (no archive) | `provision` + `restore` only while `base_seq = 0`; refused once shortened. | Zero if unshortened; unrecoverable once shortened without an archive at or after `log_base`. |
| Archive only (machine and copy lost) | **Model A:** stop old host, `seed-log-from-backup`, `restore`, `start`. **Model B1:** `restore` against remote PostgreSQL log. | **Model A:** decisions and purges since the last off-host archive (up to one backup interval). **Model B1:** zero acknowledged decisions. |
| Archive + off-host log copy (Model B2) | Explicit disaster restore from archive and latest off-host log copy. | Decisions and purges since the last off-host log copy. |

**Advice:** Adopt **Way 1** for log shortening (together with #5531), keep
**Model B1** (remote PostgreSQL log) for zero-loss off-host recovery, and add
**Model A** (explicit archive-only disaster restore) so single-machine SQLite
hosts can recover on a new machine without exporting recovery logs.

## Decisions needed from the owner

1. **Shortening:** Adopt Way 1 (stopped-Hub cutover with `log_base`), or prefer
   Way 2 or Way 3?
2. **Off-host restore:** Adopt Model A (archive-only disaster restore, accepting
   up to one backup interval of loss on full-machine loss) alongside Model B1,
   or also permit off-host copies of the file recovery log (Model B2)?
