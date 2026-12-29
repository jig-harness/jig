# Shortening the recovery log and restoring on another machine

**Direction decided for [#5485](https://github.com/jig-harness/jig/issues/5485); implementation design undecided.**
The [measurement purge promise](README.md#counting-and-trimming) stands.
Nothing is built or switched on by this text, and nothing leaves a computer
until an owner sets it up.

## Decided direction

- **Starting a new log** — A new log starts by stopping the Hub once and
  replacing both copies after a checked backup; older backups cannot be used
  after that. The planned stop of half a minute to four minutes stays an
  unmeasured estimate. Deleting single entries in place and switching pieces
  while running were considered and not chosen (reasons in the table below).
- **Off-host protection** — For a single computer, the first protection is an
  encrypted backup kept elsewhere every hour: after losing the computer, you
  can lose only what changed since the last backup proved restorable without
  that computer (without such a backup, the whole history can be lost), so the
  hourly backup must hold everything such a restore needs, including the
  recovery log's part; today's database backup alone does not, and how that is
  built stays undecided. A second server that confirms every write is a later
  choice for teams that may lose nothing.
- **Scope and open work** — Nothing is built or switched on by this text, and
  nothing leaves a computer until an owner sets it up. What this page calls
  undecided stays undecided.

## Why start a fresh log?

One installation reported 11.16 gigabytes in a week ([#5485](https://github.com/jig-harness/jig/issues/5485)).
When upkeep removes eligible measurements after a purge or during the 28-day
clean-up, their old row images can remain in recovery payloads. Some evidence
stays longer because later facts still need it. Daily and monthly totals have
separate lifetimes. The separate evidence purge leaves those recovery payloads
intact. Database backups omit the log.

Sources below are relative to `packages/hub/src`. See
`storage/measurement/index.ts:147-193`, `storage/measurement/periods.ts:5-7,31-34`,
`storage/measurement/retention.ts:1-4,69-89,144-158,289-326`,
`storage/row-changes.ts:479-492`, `storage/postgres/functions.ts:317-333`,
`storage/recovered.ts:330-376`, `recovery-log/sqlite.ts:316-336`,
`recovery-log/postgres.sql:200-205`, `storage/backup.ts:83-116` and
`program/provision.ts:19-34`.

| Approach | Outcome | Reason and cost |
| --- | --- | --- |
| **Replace both copies while stopped** | **Chosen** | Starts a new log by stopping the Hub once and replacing both copies after a checked backup; older backups cannot be used after that. Costs one planned stop (estimated at half a minute to four minutes, unmeasured for rotation) and room for both sets, while keeping ordinary writes append-only. |
| Delete single entries in place (log prefix) | Considered, not chosen | Breaks append-only ordinary writes and requires special deletion powers, tracking shared payloads and reclaiming space on both copies. See `recovery-log/sqlite.sql:14-25`, `recovery-log/payload.sql:1-6` and `../README.md:6019-6038`. |
| Switch pieces while running (seal segments while serving) | Considered, not chosen | Shorter pauses are the aim, but every read, copy and rebuild must prove the order and completeness of the segments. |

## Proof before replacing anything

**Proposed implementation — undecided.** Under the proposal, `rotate-log` must
refuse retirement if any proof fails. References show what the implementation
would extend.

| Condition | Required proof |
| --- | --- |
| Exclusive clean stop | Block restarts, writers and competing maintenance. Require numeric `recovery_run.stopped_commits`. Check that the run, coordinator and database origin fences match, `isLastRuns` passes and `database_origin.commits = stopped_commits`. The existing last-run check also allows a missing final empty commit when the run file corroborates it. Recheck under lock before fencing (`program/transfer.ts:86-104`, `storage/origin.ts:151-172`, `storage/postgres/database.ts:79-87,128-129`). |
| Space | Reserve peak simultaneous space per filesystem and quota, sized from the stopped data. Sum backup, compacted output, rehearsal, new log and copy, temporary files, journals and standby wherever they share storage. Keep the old set on short writes. Startup's `requireRoomFor` tests only the write-ahead log plus 8 MiB per path (`storage/room.ts:14-43`). |
| Same history | Verify every entry and payload. Require the exact partition set, sequences and digests, matching serial and last operation, current epoch and generation, and a rehearsal with `replayed = 0`. Rehearsal alone permits replay and added partitions (`storage/rehearsal.ts:113-130`, `storage/recover.ts:367-456,485-515`). Require a synchronous copy. Check both SQLite files with `isWhole` and compare all logical state including evidence, fences and markers. For PostgreSQL require a synchronous standby and verify replay through the fenced primary's position (`recovery-log/sqlite-whole.ts:97-109`, `recovery-log/sqlite-copy.ts:434-461`, `recovery-log/postgres.ts:393-428`, `../README.md:5982-5987`). |
| Finished purges | Match log markers to `applied_purge` by object and boundary. For each measurement marker in every work, repo and tracker partition require a `measurement_erasure` row with `through_ms = through_rev` and null position (`storage/measurement/purge.ts:51-62`). |
| Restorable baseline | Stamp the baseline with the new log ID. For SQLite require `VACUUM INTO` from a finished backup, then check integrity, backup mark and `verifyStored`. `secure_delete` cannot clear older remnants (`../README.md:531-552`, `storage/backup.ts:95-112`). For PostgreSQL restore a logical dump into an empty database. Flush and read back the final artifacts. Compare table counts and digests against the stopped state, accounting only for declared rotation metadata (`storage/transfer.ts:35-57,147-168`). Rehearse a restore against isolated copies of both new replicas. |
| Replay obligations | Preserve every [replay horizon](README.md#replay-horizons), including retries without expiry, spent identities, leases, unsettled effects, handoffs, erasure digests and trimming records. Verify their rows in the baseline and carry forward any still needed independent proof. If any obligation still needs an old entry, stop (`storage/row-changes.ts:27-75`, `storage/measurement/erased.ts:16-35`). |

## A stop at any point

**Proposed implementation — undecided.** Under the proposal, keep one
authoritative rotation record outside the replaceable stores.
Atomically persist each phase with the instance, log IDs, paths, fences,
proofs and cleanup list. Keep it outside the machine for off-host restore.
All commands must lock and check it. Block older
clients and refuse missing or inconsistent state. Repeat interrupted steps
by ID, checking durable results before retrying.

| Last durable state | What happens after a stop |
| --- | --- |
| Old log active, no intent | Restart on the old set or repeat the checks. |
| Intent recorded, including during fencing or staging | Refuse ordinary opens with `cutover-incomplete` until cleanup and activation. Resume under lock, check which fence actually committed, finish synchronizing the old pair and rebuild incomplete drafts. Preserve the old set. |
| New set verified, switch recorded | Finish forward only. Install any missing primary, copy and configuration, commit the database's new ID and position once, then reread all of them. A mixed set stays blocked. |
| Database committed, even halfway through retirement | Recheck the new set, resume removal of each recorded old artifact and verify absence before activation. A failed removal keeps the Hub stopped. |
| Active record committed | Only now does the Hub begin the new log. A lost success response needs no second rotation. Start only with the verified new set. |

After recording intent, advance the fence and copy that fence to the new coordinator.
Keep the prior run and database origin together. Change the log ID in both
the coordinator and `recovery_position`. Preserve epoch and generation.
Restore advances both (`recovery-log/sqlite.ts:385-410`,
`recovery-log/postgres.sql:259-288`, `program/recovery.ts:152-172`).

Bind each partition's `log_base` to the log ID, sequence, digest, operation
ID and that operation's global serial. New partitions start at zero.
Keep continuous numbering and the global serial equal to the sum of sequences.
Verify a head at the base against this proof, later heads against
entries, and reject earlier ones. Check the first append against the base.
Preserve duplicate-operation checks with a separate index of spent IDs.
Count `head.seq - base.seq` entries and use the same base for reading,
copy comparison, synchronization and rebuild. Report size and oldest required
sequence per log. Today's checks assume the prefix exists
(`recovery-log/integrity.ts:313-368`, `recovery-log/postgres-chain.ts:105-132`,
`recovery-log/postgres.sql:75-104`, `recovery-log/sqlite.ts:145-156`,
`recovery-log/sqlite-entries.ts:78-108`, `recovery-log/sqlite-copy.ts:165-217,462-503`,
`recovery-log/sqlite-history.ts:79-112`).

## Where removed rows go

**Proposed implementation — undecided.** Under the proposal, seed only the
base, heads, coordinator, stopped run, authority advances, spent IDs, purge
markers and verified unpurged evidence. Require empty
`recovery_entry` and `recovery_payload` on both copies. Rebuild only from a
verified replica of the active log ID (`recovery-log/anchor.sql:2-20`, `recovery-log/payload.sql:1-31`).

- **SQLite** — Create fresh private files on separate disks with their own
  identities and notes. Close old handles, unlink retired files, drafts,
  notes and side files including `-wal` and `-shm`, and sync their directories
  (`recovery-log/sqlite-copy.ts:848-871`, `recovery-log/sqlite-place.ts:225-237`).
- **PostgreSQL** — Seed a dedicated new log database and verify standby replay.
  Switch both connection settings, disable access to the retired database,
  drop it and confirm the drop on the standby. Keep administrative rights
  separate (`../README.md:5965-5987,6012-6038`).

The promise covers row images in the log and copy. Removing a name
does not overwrite storage. Bar old backups, snapshots and write-ahead
archives from restore, restrict access, expire them and sanitize retired
media before reuse. Never boot a whole-machine snapshot. Joint rollback
can go undetected (`../README.md:228-233,6128-6130`).

## Restore on another machine

**Direction decided; implementation design undecided.** For a single computer,
the first protection is an encrypted backup kept elsewhere every hour: after
losing the computer, you can lose only what changed since the last backup
proved restorable without that computer (without such a backup, the whole
history can be lost), so the hourly backup must hold everything such a restore
needs, including the recovery log's part; today's database backup alone does
not, and how that is built stays undecided. A second server that confirms every
write is a later choice for teams that may lose nothing. Nothing leaves a
computer until an owner sets it up.

The procedure, matrix and safeguards below are an undecided proposal for
implementing those off-host models (for zero loss, keeping a PostgreSQL
recovery log and synchronous standby in separate failure domains away from the
Hub).

1. Permanently exclude the previous writer. Recover the approved package,
   configuration, instance identity, keys and current rotation record from
   independent storage. Finish any interrupted rotation first.
2. Verify the encrypted off-host baseline at or after `log_base`, with the
   same log ID. If a log survives, verify the backup lies on its chain.
   For zero loss require an unbroken chain and proof the replica was current
   through the last acknowledgement. File integrity alone cannot prove this.
   Reject older log IDs
   even at equal sequences. A rebuild may have advanced the epoch within
   one ID (`recovery-log/sqlite.ts:417-425`).
3. Use the table below. On another machine require an explicit verified
   import into fresh SQLite files. Ordinary opens still check local storage,
   permissions, path, identity and note (`recovery-log/sqlite-place.ts:177-191`,
   `recovery-log/sqlite-file.ts:187-204`). On `log-missing` name the applicable
   recovery path. Never silently seed a log.
4. Put back the database, repair the pair and rehearse. On `tail-limit-exceeded`
   stop and provide enough replay capacity. Run `restore`, then `start`.
   Require binding checks during restore, at least six minutes of quarantine
   and confirmation for waiting owners once other Hubs are excluded (`../README.md:554-571,5470-5472`,
   `program/recovery-commands.ts:134-192`, `storage/recover.ts:798-831`).

| What survives after shortening | Action and largest possible loss |
| --- | --- |
| Compatible archive and both current replicas | Restore against the verified pair. No acknowledged decisions lost. |
| Archive and current primary only | Recreate the copy (SQLite `provision`) or replace the standby. No acknowledged decisions lost. |
| Archive and current synchronous copy only | SQLite `rebuild-log` or promote a proven current standby and replace its standby. No acknowledged decisions lost. See `../README.md:187-224,355-363,5982-5987`. |
| Neither database nor compatible archive, regardless of replicas | Refuse even a freshly provisioned database. The whole history may be lost. |
| Archive without either log replica | Ordinary restore refuses. With the independent safeguards below, lose decisions since the verified archive. Without them, the whole history may be lost. |
| Archive plus periodic export only | Lose decisions since the last verified matching export. Refuse an incompatible pair. |

For **archive recovery**, explicitly seed fresh logs from verified database
heads and separately protected recovery state. For **periodic export**,
ship a consistent encrypted log copy with a compatible database. For every
off-host plan, verify the new off-host baseline and rehearse the pair
(database and surviving or recreated log) before deleting the prior set.
Retire old exports before activation.

For either lossy option, preserve purges, revocations, spent identities,
unsettled effects, generation, epoch and required live evidence independently
before acknowledging changes. Apply these safeguards before serving.
Refuse on any gap. A stale archive alone cannot prove them
(`recovery-log/payload.sql:8-31`, `storage/recover.ts:237-260,578-609`).
Advance beyond all prior generations and epochs. Save and verify the chosen
set at rotation and on the hourly schedule. Stopping writes when the last
backup proved restorable without that computer reaches an age cap is an
undecided option for a hard bound; without that cap, after losing the computer,
you can lose only what changed since that last restorable backup (without such
a backup, the whole history can be lost), which requires the hourly backup to
hold everything such a restore needs, including the recovery log's part;
today's database backup alone does not, and how that is built stays undecided.
