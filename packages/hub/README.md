# Hosted Hub

A webhook must never reach a host operation, even when a proxy forwards it
to the wrong socket. The Hub binds a separate server for each audience and
selects routes from the [protocol bindings](../protocol/src/bindings/).
The installed dispatcher's publisher (`packages/dispatcher`) pushes the
branches and opens the pull requests ([publish what an attempt
made](#publish-what-an-attempt-made)).

## Run the installed Hub

Install the contents of the Hub and app [builds](../README.md) in separate
directories. The example runs from the Hub directory and reads Relay from
`/srv/relay`. Keep both directories read-only.

Save the following as `hub.json` after replacing the paths and digest
placeholders. All paths must be absolute. `recoveryLogPath` names the file of
the [recovery log](#the-recovery-log-in-a-file), which needs no database
server, and `recoveryCopyPath` optionally names its synchronous copy on another
disk. A team that runs PostgreSQL can
[keep the log there](#the-recovery-log-in-postgresql) instead, and
[the database too](#the-database-in-postgresql). Mount an Ed25519
private key in Privacy-Enhanced Mail format as a file
readable only by the service account: start refuses a file that group or others
can write, or can read unless it sits on a read-only mount that root or the
service account owns. `provision` does not read this key. Keep secret values out of the
configuration. Use the approved lowercase SHA-256 values for the release
manifest and each package. The package values come from `outputDigest` in
each trusted build's `.evidence/build.record`. Until signed manifests arrive
in #3572, protect the configuration itself as the source of approval.

```json
{
  "instanceId": "hub",
  "generation": 1,
  "databasePath": "/var/lib/hub/hub.sqlite",
  "relayPath": "/srv/relay",
  "signingKeyFile": "/run/secrets/hub-signing-key",
  "recoveryLogPath": "/var/lib/hub/recovery-log.sqlite",
  "expectedManifestDigest": "<approved manifest digest>",
  "expectedPackageDigest": "<approved Hub digest>",
  "compatiblePackageDigests": ["<approved dispatcher digest>"],
  "expectedRelayDigest": "<approved app digest>",
  "authMode": "hub",
  "dashboardOrigin": "http://127.0.0.1:8083",
  "listeners": {
    "webhooks": { "hostname": "127.0.0.1", "port": 8080 },
    "host": { "hostname": "127.0.0.1", "port": 8081 },
    "feed": { "hostname": "127.0.0.1", "port": 8082 },
    "auth": { "hostname": "127.0.0.1", "port": 8083 }
  },
  "shutdownMs": 5000
}
```

With `"authMode": "front"` or `"both"`, also name a `frontSecretFile`: at least
32 printable characters that only the trusted front knows. The front sends them
as `X-Jig-Front-Secret`, with the identity it verified as `X-Jig-Viewer`, and
drops both headers from what a browser sent. In `front` mode leave out the
`auth` listener. The [Tailscale front](../front/README.md) is one such front.

Set `"serviceWorker": false` to switch off the dashboard's service worker for
good: `/sw.js` then answers with `X-Jig-Service-Worker: off` and a
self-unregistering worker that clears Cache Storage, and Relay runs without a
worker.

Create the directory of the database and the log on a local disk. The service
account owns it, and no other account may write in it:

```sh
sudo install -d -o hub -g hub -m 0700 /var/lib/hub
```

As the service account, provision the database and the log once, then start the
foreground process.

```sh
bun --no-env-file --no-install main.js provision hub.json
bun --no-env-file --no-install main.js start hub.json
```

To give it work, name a repository in the
[`sources` field](#configuring-the-sources), start the Hub and
[bind the repository](#binding-a-source) with one command:

```sh
bun --no-env-file --no-install main.js bind-source hub.json bind example-owner/sample
```

Provisioning migrates the database and pins the instance, generation and
manifest. It also makes the recovery log, which no other command does. Run
again, it makes only what is missing, and it never makes a new log for a
database that a Hub has served from. Stop the Hub before running `provision`
for a release with a newer schema: `provision` refuses a schema upgrade while a
Hub of the same machine runs on the database, and changes nothing. With the
database [in PostgreSQL](#the-database-in-postgresql) it cannot see every
Hub on another machine. On a database that is already at the current version,
`provision` only checks it and leaves a serving Hub alone. `generation` is the
[authority generation](../../GLOSSARY.md#authority-generation) the Hub begins
with. Leave it as it is afterwards: each [restore](#back-up-and-restore)
advances the stored one, and the recovery log keeps it. Startup requires an existing matching database. An empty file, or one
whose provisioning stopped before its instance row, is refused as unprovisioned;
run `provision` again to finish it.

`provision` makes a new database, and the recovery log and copy that are
configured as files, beside their paths, and puts each in place when it is
whole. If a kill, a power failure or a full disk ends it earlier, make room and
run it again. A kill or a power failure can leave a file
with `-draft-` in its name, which you can delete after that. A Hub of an
earlier release could leave a half-made database and a `-journal` file instead.
`start` and `provision` then refuse with `unfinished-first-start`, name both
files and say what to do. They say so only when nothing in the files shows that
a Hub has served from them. If they also name a recovery log that is absent,
mount its disk first.

Startup then takes its listener
addresses and checks that the database is [not a copy](#back-up-and-restore)
and that its recovery would succeed. A start refused by one of these checks
leaves the log's fence alone, so it cannot stop a Hub that is serving. After
them startup fences the independent log, replays the decisions this database
missed and passes the recovered authority to the listeners, which sign host
replies under that fence. Each start logs `hub.start-step` for every step of
the start, with its fixed name and elapsed milliseconds, and `hub.started` with
the whole start's milliseconds once the listeners are reported; a step is
logged whether or not it crossed the loop-stall threshold. Each start verifies
every entry and payload of the log, and keeps only those after the local
checkpoint in memory. The rehearsal and the recovery after fencing each
verify the retained chain. For a log in a file, each of the two reads every
payload once, in the order in which the file stores them, and then the entries
of each partition. With small payloads, allow the process 400 MiB plus 128 bytes
for each payload in the log until these two checks end: 990 MiB for 4.8 million
payloads of 200 bytes. The runtime frees memory when it chooses, so equal starts
differ: 490 to 620 MiB were measured there, and 440 to 680 MiB for 3.6 million.
Each payload is read whole, so large ones need more, and the entries after the
local checkpoint come on top. A lost or changed entry or payload on either side
of the checkpoint refuses the start. A [pause](#when-the-hub-pauses) or a stopped recovery logs
`hub.recovery-failure` once, with a closed code, the kind of partition and
the entry it concerns. The event excludes messages and connection strings. For
an entry that this release can't apply it also says
[what the entry is and what is wrong](#rehearse-a-way-back). A
cause that concerns no single entry, such as a fence that another start
moved, names the last decision this Hub recorded.
The two are left out when recovery stops before it can tell, as when the
coordinator cannot be read. Once it has started, the Hub also checks its stored
rows about viewers: grants, profiles, the group mapping, teams, tokens, sessions
and work requests. It logs `hub.viewer-rows-damaged` with a code, the kind and the
number of rows for each kind that has damaged ones, and nothing that a row
holds. The check only logs: a row that is not JSON refuses the request that reads
it, but a wrong field may be read as it is. A damaged [team](#teams) refuses
nothing: it shows no machine. A group mapping
that the start itself cannot read refuses the start, which logs the same event
first. A new Hub's first start also records a six-minute
[quarantine](#opening-recovered-storage) from the Hub's clock, and a later
start keeps that end time. `/ready` answers 503 once another start has fenced
the log. A database that disagrees with the log is refused as
`recovery-unsafe`. No command repairs it: put back a backup and restore that.
An accepted start first finishes any grant change that a stopped Hub left
unconfirmed. It prints the bound addresses and the fingerprint of the Hub's key
on standard output and writes structured logs to standard error. Probe `GET /ready` directly
on the loopback feed socket. This local startup probe is separate from the
protocol health route. Only a 200 response means ready. Exclude
this path from reverse proxy routes, since a local proxy also connects
from loopback.

A quarantined Hub serves, so `/ready` still answers 200. Its body adds a line:
`quarantine-active until <time>`, or, when only a restored effect holds
admissions, that it waits for restored effects to be settled, escalated or, for
a revoked host, decided by the owner.
Until then the Hub refuses admissions with `quarantine-active`, including a
host's join, so enroll hosts after it ends. The server's `approve`, `grant`,
`allow` and `token` commands are refused too, and so is a viewer who issues or
refreshes a token. No browser session opens either. Lists, `revoke`, `reason` and signing
out still work.

### The recovery log in a file

A restored Hub database can be missing decisions that were already made. The
recovery log holds each decision before the database does, so a
[restore](#back-up-and-restore) replays what the copy misses. With
`recoveryLogPath` the log is a second SQLite file.

It survives a crash, a power cut, and a damaged, lost or restored database. It
does not survive its disk, which it usually shares with the database: losing
that disk loses the Hub.

After a write error of the disk, the Hub stops deciding. Check the disk, then
start the Hub again. The system may have dropped what it could not write, and
still show it to every program until the next power cut. So each start first
writes the end of the log, and of its copy, to the disk again, and only then
relies on it. A disk that fails again there refuses the start.

With `recoveryCopyPath`, a second SQLite file on another disk keeps a
synchronous copy of the log. Every append, erasure and fence move is synced in
the copy before the Hub acknowledges it, and a copy that cannot be written stops
the Hub. A start refuses a log that is behind its copy, because the database and
log may have been rolled back together. A copy that misses only the last entries
is brought up to date by the start.

When the two files do not fit, the start checks both: SQLite's structure, the
entries, payloads and evidence, and what each file tells of that the other one
lacks. `provision` and `restore` do the same. Each refusal names the next step,
and says so when that step can lose something:

- **The log is whole and holds all that the copy tells of.** The copy is damaged,
  lost something or was put back. The refusal is `log-invalid` or `log-replaced`
  and names the copy. If `recoveryCopyPath` is right, stop the Hub and move the
  copy and its `-wal`, `-shm` and `-note` files away. If `recoveryCopyPath` is a
  symbolic link, move the link away too. Run `provision` to make a new copy from
  the log. When the copy is damaged, do this only if neither the database nor the
  log was put back from a backup or a snapshot.
- **Otherwise, when the copy is whole and holds all that the log tells of,** follow
  [After the recovery log is lost](#after-the-recovery-log-is-lost).
- **One file is whole, but the other one tells of something that it lacks.** The
  Hub cannot tell a change that nobody was told of, as a power cut leaves it, from
  one that is lost. The refusal says what the way by hand can lose. From a whole
  copy: move the log away and follow
  [After the recovery log is lost](#after-the-recovery-log-is-lost). From a whole
  log: move the copy away and run `provision`. Keep the files that you move away.
- **Neither is whole and as the Hub left it.** The refusal says that neither file
  can be made again from the other, and changes nothing. Keep both files. Put back
  the directory of the log that the Hub used last, if it was only moved. Otherwise
  [set up a new Hub](#after-the-recovery-log-is-lost).

A start does not look for damage that both files share. The Hub warns with
`hub.recovery-copy` when the copy and the log share a file system. The copy covers
a lost first disk, and `rebuild-log` makes the log again from it under a new
recovery epoch. It first checks the copy in the same way, and makes no log from a
damaged one. With the log gone, nothing shows that a copy lost evidence, a purge
mark or an authority advance.

Keep these rules, because no database server enforces them:

- **Never start a Hub from a snapshot of a whole disk or virtual machine.**
  Without a synchronous copy outside the snapshot (or when the snapshot rolls
  back the copy too), the snapshot takes back the database and the log together
  and the Hub cannot notice: it could start work twice or accept a host that you
  revoked. When `recoveryCopyPath` sits on a second disk outside the snapshot,
  startup catches a rolled-back log and refuses it as `log-behind-copy`.
- **Run agents where they cannot open the log**, under another account or in
  an isolation without its directory. Whoever can write the log can rewrite
  what the Hub decided.
- **Leave the file alone.** Never write a backup over the recovery log in place.
  If a move of the write-ahead log (`-wal`) into the main file is interrupted,
  a backup taken since the last completed move can pass the checks on the
  main file until another move finishes. Without a synchronous copy, the log
  can then lose acknowledged changes without reporting the loss
  ([#5395](https://github.com/jig-harness/jig/issues/5395)). The Hub normally
  refuses a log that was copied back, renamed, written to by another program,
  or had its mode or owner changed. The files beside it whose names begin with
  its name belong to it. Open it only read-only, for example with
  `sqlite3 -readonly`.
- **Keep it on a local disk**, with more free space than the file that ends in
  `-wal` takes. The Hub moves that file into the log from time to time.

A refused log ends the command with one line: the cause, the file and the next
step. A Hub that already serves [pauses](#when-the-hub-pauses) instead.

SQLite reports most reads that the disk refuses exactly like damage, so the Hub
cannot always tell the two apart. Its line then says so. Check the disk, for
example with `journalctl -k` for its read errors, and run the command once more.
A refused start serves nothing, and starting again loses nothing. Only if it says
the same again, take the step that the line names. If it names another cause,
follow that one.

An error in background work that nothing waits for does not end a serving Hub.
Its log has `hub.stray-error` with the kind of the error and the places in the
code it came from. `hub.fatal` is the last line of a Hub that ended by an exit
nobody asked for: it kills itself then, which leaves the log fit for the next
start.

| Cause | What happened |
| --- | --- |
| `log-missing` | There is no log, or the database was used with another one. |
| `log-leftovers` | A log that is gone left files at this path. If a kill or a power failure just ended the command that was making the log or its copy, and the file ending in `-note` is the only one there, move it away and run the command again. |
| `log-exists` | Another `provision` was faster. For `rebuild-log`: there is a log already, which an earlier `rebuild-log` may have made before a full disk ended it. |
| `log-invalid` | The file is not a recovery log, or it is damaged. The line names the synchronous copy when it fails its check and the log passes its own. One failed read of the disk can look the same. |
| `log-moved` | The log was made at another path. |
| `log-replaced` | The file is not as the Hub left it. One failed read of the disk can look the same. |
| `log-older` | The log misses runs of this database. `restore` refuses it too. |
| `log-foreign` | The log belongs to another Hub. |
| `log-insecure` | Another account owns the log, can open it, or can write in its directory. |
| `log-on-network` | The log is on a network file system, or on one that a program provides, such as `sshfs`. |
| `log-behind-copy` | The log is behind its synchronous copy, so the database and log may have been rolled back together. |
| `log-busy` | Another process holds the log. |
| `log-full` | The disk is full. No acknowledged decision is lost. |
| `log-unavailable` | The file cannot be read or written. |

#### When the Hub pauses

A decision goes into the recovery log first and into the database after it.
When one of these writes fails, or its answer is lost, the Hub cannot know
whether both have the decision. It then pauses: it decides and signs nothing,
`/ready` answers 503, and nothing that it acknowledged is lost. Its log has
`hub.recovery-pause` with the time, a closed `code` and what ends the pause:

| `needs` | What ends the pause |
| --- | --- |
| `nothing` | The Hub itself. It has not looked yet, or it could not read or write the log or the database and looks again. `problem` says what it met. |
| `room` | You free space on the disk of the database, the recovery log or its copy. The Hub then goes on by itself. |
| `repair` | You repair what kept the Hub from reading or writing the log or the database for more than an hour. `code` and `problem` name it: a disk that is read-only or gone, a missing permission, a server that is down, another program that holds the log. The Hub then goes on by itself. |
| `restart` | A person. Another start took over, the database and the log do not fit, a file or the installed package was changed, or the look itself failed or took longer than 15 minutes. Read the log, then start the Hub again: a start that cannot go on says why. |

The Hub never goes on in the same process. It checks what a start checks before
it changes anything, with the configuration it runs with: the installed package,
the dashboard's files, the database and the log. It tries on a copy the
decisions that the database misses, and proves that the disks take the first
writes of a start, all at the same time. For that it writes to new files beside
the database and the log, whose names it removes before it writes, so they take
no room once it ends, even after a kill. It looks at the end again whether
another start took over. Only when all of this succeeds does it end, with exit
code 1 and the line `pause-over`. The start after it settles the open decision
once. So **run the Hub under a service manager that starts it again after a
failure**, such as systemd with `Restart=on-failure`. Without one it stays down until you start it.

It first looks when it has run for 20 minutes, or a second after the pause when
it has run longer. A service manager gives up on a program that fails too often,
and this keeps the Hub to three starts an hour. To go on earlier, restart it
yourself. Later looks come after 5 seconds, 15 seconds, a minute, and then every
five minutes, also while it needs `room` or `repair`.

A disk can fill up again between the last look and the start after it. A start
that meets a full disk therefore does not end at once: it logs
`hub.recovery-pause` with `room`, waits until it has run for 20 minutes, and
then ends for the service manager to start it again. Free space and restart it
to go on earlier. Until then nothing listens, so only this log tells of it.

The check for room doesn't cover the disk that holds PostgreSQL's own
write-ahead log: it writes a temporary table, which passes while that disk
is full. Watch that disk on the server.

A start whose PostgreSQL server is away, for the database or for the recovery
log, waits as well. It logs `hub.recovery-pause` with `nothing` and the
`problem`, and tries again after 1 second, 5 seconds, 15 seconds, and then every
30 seconds, in the same process. So the Hub serves again soon after the server
answers. After 20 minutes it ends, for the service manager to start it again.

The same holds while a session that was cut off still has the lock on the
decisions (`problem` is `55P03`): the start waits until PostgreSQL has ended that
session, and does not end it itself. While a start waits it keeps no session, lock or
address, and a stop ends it at once. Another Hub can start on the same store
meanwhile. The waiting start then ends with `recovery-unsafe` and leaves the
store to that Hub.

A start that fails for any other reason ends at once: a wrong password, a
database that does not exist, a server without the configured TLS, or storage
that is damaged or does not fit. A wrong host name or port looks like a server
that is away, so that start waits.

Don't start a second Hub beside a paused one: stop the paused one first. One
that starts in the moment between the last look and the end loses the Hub to the
service manager's start.

The dashboard says the same. Health and one card in the Inbox name the time,
the cause and what to do while the pause needs `room`, `repair` or `restart`,
and both go when the pause ends. A paused Hub cannot sign, so a dispatcher
trusts none of its replies. It only names the pause in its error.

#### After the recovery log is lost

Without `recoveryCopyPath`, no command makes a lost or refused log again, and a
database backup cannot be opened without it. With the copy still on its second
disk, stop the Hub and prevent automatic restart until recovery is complete.
Verify the Hub process has stopped before moving or rebuilding any log files.
Move any older or refused log and its `-wal`, `-shm` and `-note` files away if
they remain. Run `rebuild-log` to make the log again from the copy under a new
recovery epoch. If the database was lost too, put back a backup or run
`provision`. Run `restore` before starting the Hub, even if the database
survived.

If `rebuild-log` ends with an error, as on a full disk, repair the cause and run
it again. When it then answers `log-exists`, the earlier run may have made the
log before it ended. If you had moved every older log away before that run, this
is the new one: run `provision`, which brings the copy up to date, and then
`restore`. Otherwise it may be an older or refused log: move it away as above and
run `rebuild-log` again.

```sh
bun --no-env-file --no-install main.js rebuild-log hub.json
bun --no-env-file --no-install main.js restore hub.json
bun --no-env-file --no-install main.js start hub.json
```

Otherwise set up a new Hub:

1. Stop the Hub, keep it from starting again by itself throughout the rebuild,
   and verify the Hub process is no longer running before moving files,
   rotating credentials, or reinstalling. Keep any preserved copy of the
   database, configuration, or evidence restricted to the service account
   (0600 files in a 0700 directory) and encrypt any copy moved off-host.
2. Move the old database, the log and every file whose name begins with theirs
   out of the directory.
3. Give the configuration a new `instanceId` and a new signing key, so nothing
   that the old Hub signed is accepted.
4. Run `provision` and `start`.
5. Bind the [sources](#configuring-the-sources) to the new instance and
   [enroll each host](#enroll-a-host) again.
6. Settle by hand what the old Hub had started: its open pull requests and
   branches are still on the forge.

### The database in PostgreSQL

The Hub can keep its own database on a PostgreSQL 18 server. Replace
`databasePath` in `hub.json` by these two fields:

```json
{
  "databaseUrlFile": "/run/secrets/hub-database-url",
  "statePath": "/var/lib/hub/hub"
}
```

- `databaseUrlFile` names a file with the connection URL, under the same rules
  as the [recovery log's](#the-recovery-log-in-postgresql): a secret file, with
  a password in the URL, and `verify-full` for any server that isn't on this
  machine's loopback address. `provision` reads this file too.
- `statePath` is where the names of the Hub's own files begin: the count of its
  last commit (`<statePath>-run`), its administration socket and the devices
  that receive notices. Keep it on a local disk that only the service account
  can write.

Give the Hub a database of its own, with the C locale. Its login role owns the
database, because `provision` makes and upgrades the tables:

```sql
CREATE ROLE hub LOGIN PASSWORD '<password>';
CREATE DATABASE hub OWNER hub TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C';
```

Then run `provision` and `start` as above. For an upgrade that changes the
schema, stop the Hub first, run `provision` with the new release, and then
start it. `provision` refuses a schema upgrade, before it changes anything,
while a Hub

- holds the session for its decisions on the database, from any machine. A Hub
  opens this session while it starts and keeps it until it ends. Its other
  sessions only read, and count only during a read. An idle session of another
  program does not count. After the machine of a Hub is gone, PostgreSQL ends
  the session in about 25 seconds.
- runs on this machine, also without that session: it answers on its administration
  socket beside `statePath`, or holds the recovery log at `recoveryLogPath`. A
  socket file that a killed Hub left does not count, unless it belongs to
  another account, for example because a Hub once ran as root. `provision` can't
  ask such a file, so it refuses with `storage-unavailable`, names the file and
  says what to do. Never remove it while a Hub could still run.

`provision` cannot see a Hub on another machine that does not hold this session.
After the database server restarts or a standby takes over, an idle Hub can be
without it for about a minute, although it still runs and PostgreSQL may show
another session of it. So before you upgrade, stop the Hub
on every machine that used this database, and make sure that no service manager
starts it again. If one was overlooked, it cannot start again on the upgraded
database: stop it and start the new release.

A transaction of another program that has read the Hub's tables also makes
`provision` refuse until it ends. A Hub that hangs while it starts can keep
`provision` waiting for a minute, which then says only `storage-unavailable`:
end that Hub. When the database is already at the current version and has this
release's functions, `provision` only checks it and leaves a serving Hub alone.

**Keep the server close.** While the Hub waits for its database it does nothing
else, so the server belongs on the same machine or in the same data centre, at
half a millisecond or less. No request waits longer than five seconds: a
decision that takes longer is undone and refused as busy. After an answer that
is lost, the Hub finds out whether the decision was stored. When it can't, it
stops deciding, `/ready` answers 503, and the next start sorts it out.

**Back up with the server's own tools**, `pg_dump` or continuous archiving. The
Hub's `backup` command copies only a database in a file and refuses here. To
put one back, stop the Hub, restore the dump into an empty database made as
above, name it in `databaseUrlFile`, and run:

```sh
bun --no-env-file --no-install main.js provision hub.json
bun --no-env-file --no-install main.js restore hub.json
bun --no-env-file --no-install main.js start hub.json
```

`provision` upgrades a backup of an earlier release and changes nothing else.
[Restore](#back-up-and-restore) then replays from the recovery log what the
backup misses. `start` refuses a restored database, and one whose server lost
the last commits when another took over, as `restore-required`. A server that
only restarted, or a standby that has every commit, goes on without a restore.

#### Move an existing Hub to PostgreSQL, or back

The `transfer` command copies a stopped Hub's database into an empty one of the
other kind and proves the copy. It works the same in both directions.

1. Write a second configuration, for example `hub-postgres.json`: the first one
   with only the [database's fields](#the-database-in-postgresql) changed. The
   recovery log stays the same one.
   Give `statePath` the first one's `databasePath`: the devices of
   [Web Push](#web-push-notifications) and the questions that people put aside are
   in files beside it, `<databasePath>.push` and `<databasePath>.topics`, which
   `transfer` doesn't copy. On the way back to a new file, copy them to
   the new name while the Hub is stopped.
2. Stop the Hub with SIGTERM, wait until it has ended by itself, and keep it
   from starting again. After a crash, start it once more and stop it.
3. Make the new database and fill it:

   ```sh
   bun --no-env-file --no-install main.js provision hub-postgres.json
   bun --no-env-file --no-install main.js transfer hub.json hub-postgres.json
   ```

4. Start the Hub with the second configuration.

`transfer` reads every row back from the new database and compares the number
of rows and a SHA-256 digest of each table before it commits. Any difference
leaves the new database empty. It prints the counts and digests, and changes
neither the first database nor the recovery log. Until the Hub starts from the
new database, you can still start it from the first one instead. Whichever
starts first goes on, and the other is refused as `restore-required`. To move
back later, run `transfer` the other way into a new empty database: the old one
lacks every decision since.

It refuses as `hub-not-stopped` unless the last run ended by itself, as
`restore-required` when the first database isn't the one that the last run
left, and as `database-in-use` when the new one has rows of its own. If the Hub
is started while a copy runs, `transfer` reports `hub-not-stopped` after the
copy: provision another empty database for the next try.

### Back up and restore

Take a backup with the `backup` command. The Hub may keep serving. The command
writes the committed state to a new file that only the service account can
read, and refuses a file that exists. First it rehearses the restore of that
file, which reads every entry of the recovery log: a log that lost or changed
an entry is found now, not when you need the backup. If the Hub is too busy
writing or restarts during the backup, `backup` refuses as `hub-busy` without
writing the file; try again. It also checks the whole copy with SQLite's
`integrity_check`, which takes some seconds for each gigabyte, and writes no file when the
database [is damaged](#after-the-database-is-damaged). Encrypt the file and
store it away from the Hub machine.
The backup does not contain the recovery log, and cannot be restored without it.

```sh
bun --no-env-file --no-install main.js backup hub.json /srv/backups/hub.sqlite
```

A backup writes at most 100 MiB a second, so that the Hub's own writes on the
same disk do not wait long behind it. With its checks and the rehearsal, a backup
of 5 GiB took about 2.5 minutes in a trial, instead of 1 at full speed. Set
another whole number, from 1 to 10,000, in the Hub's configuration:

```json
"backupMiBPerSecond": 100
```

Take this line out before you return to a release from before the setting. With
the line still there, that release's `start` prints only `invalid-configuration`
and does not name it, and its `doctor` says that the settings are ok.

The Hub cannot shorten the file that ends in `-wal` while the copy is made, so a
slower backup lets that file grow for longer.

The disk of the backup needs room for the database twice, since the rehearsal
works on a copy of its own, and 256 MiB that stay free. With less, `backup`
refuses as `storage-unavailable`, names the folder and leaves nothing there. A
backup that is killed never leaves an unfinished file under the name you gave.
Its folder, whose name begins with `hub-backup-unfinished-`, stays until the next
backup to the same place removes it. One killed in its first or last moments can
leave such a folder without a copy in it; delete that yourself.

The copy is made page by page, so it is as large as the database file, and it
holds what stands in the unused parts of that file. The Hub overwrites each row
that it deletes, also after a [purge](#reading-measurements) or at the end of its
retention. Three things can stay readable in the file and in its backups, for a
program that looks for them, until the Hub uses their place again:

- rows that a release from before this rule deleted;
- old copies of rows that an upgrade of the database moved to a new table;
- in rare cases a single index entry, such as the identifier of an event.

For a small copy without any of them, let SQLite write one from the finished
backup:

```sh
umask 077
sqlite3 -readonly /srv/backups/hub.sqlite \
  "VACUUM INTO '/mnt/other/hub-small.sqlite'"
```

`restore` takes the small file like the first one. Write it to another disk than
the Hub's, because this command keeps to no rate. Then delete the first file.
The Hub's own database stays as it is.

To restore it:

1. Stop the Hub, keep it from starting again by itself, and verify the Hub
   process is no longer running before touching the database files.
2. Delete the database with its `-wal` and `-shm` files, and copy the backup to
   `databasePath`, owned by the service account.
3. Open the copy with the `restore` command. It verifies the
   [binding of every configured source](#source-bindings-at-a-restore), upgrades
   a backup that an earlier version of the Hub wrote, replays every decision the
   copy misses, advances the
   [recovery epoch](../../GLOSSARY.md#recovery-epoch) and the
   [authority generation](../../GLOSSARY.md#authority-generation),
   starts the quarantine of at least six minutes and exits. It opens no
   listener, and prints the new epoch and generation, the end of the quarantine,
   the sources it refused and the owners that wait for you.
4. Start the Hub.
5. [Confirm each waiting owner](#source-bindings-at-a-restore), once no other
   Hub works for it.

```sh
bun --no-env-file --no-install main.js restore hub.json
bun --no-env-file --no-install main.js start hub.json
```

`start` refuses a copy as `restore-required` until `restore` has opened it,
even a copy that misses no decision. Such a copy has still forgotten the nonces
of recent requests, so only the new epoch keeps a captured request from being
accepted twice. A file made by `backup` carries a mark that only `restore`
removes. For any other copy the Hub compares contents:

- Each start opens a new run, named by its fence. Every commit to the database
  also counts itself within that run.
- `<databasePath>-run` holds the same count and is written after each commit.
  After a crash the database is at most one commit ahead of it.
- The recovery log records which run serves. A clean stop commits once more and
  records the final count there, so every copy made during the run is behind.
  A power cut during the stop can lose that last, empty commit of the database.
  The `-run` file is then behind the recovery log as well, and the Hub starts.
  An older release that doesn't know this case refuses that database as
  `restore-required`. Its `restore` keeps every decision.
- The database remembers what its last checkpoint moved into the main file. A
  main file that is older does not belong to the write-ahead log beside it.
  `restore` then drops that log, and replays the decisions from the recovery log.

When this evidence is missing or unclear, the Hub asks for a restore, and
`restore` accepts every database that can be read. A restore that was not
needed costs a new epoch and a quarantine, and loses no
decision. To rebuild a lost database, `provision` a new one and run `restore`.

A serving Hub pauses when another program replaces or changes the main database
file (writes that touch only its write-ahead log do not trigger that check).
Commands that are refused, and `backup`, only read it. When decisions are missing, they
are first applied to a private copy in a new directory beside the database,
which is then deleted. Keep enough free space there for a second database. A
command that was killed can leave its `<databasePath>-rehearsal-…` directory;
delete it.

One case leaves no trace. A volume or machine snapshot that holds the database
and its `-run` file, taken while the Hub runs and put back after that same run
crashed or could not record its stop, looks like the crash itself. It starts
only when it misses at most one decision, which is then replayed. Always run
`restore` after you put back a snapshot. A copy taken after a clean stop and
put back before the next start is the same database, and it starts. So does a
snapshot of the database and its `-run` file that was taken after the run's last
change: it misses nothing.

A stop leaves the write-ahead logs beside both files, and the next start moves
them in. Whoever copies `hub.sqlite` or the recovery log of a stopped Hub by hand
must copy its `-wal` file too, or the copy misses the latest decisions.

A restore refused as `recovery-unsafe` found a copy that does not belong to
this recovery log, for example another installation's backup, or a log with an
entry that this release can't apply. It changed nothing in the log.

#### Rehearse a way back

A release that changes the database's schema can write decisions that the
release before it can't replay. Then the older release's `restore` refuses, and
no backup helps. Find out before you need it, with the **older** release's
`main.js`, a backup that this release wrote, and the recovery log or a copy of
it:

```sh
bun --no-env-file --no-install main.js rehearse-restore hub.json \
  /srv/backups/hub.sqlite /srv/backups/recovery-log.sqlite
```

The command only reads the files you name, and restores on private copies in a
new directory beside the database, which it then deletes. Keep enough free
space there for the log and two databases. A rehearsal that is killed leaves
that directory, `hub-restore-rehearsal-` and six characters: delete it, since
it holds copies of both files. It needs none of the Hub's
secrets. It prints one line and ends with exit code 0 only when this release can
replay the whole log onto the database:

```json
{"rehearsed":{"replays":false,"refused":{"code":"invalid-database","partition":"repo","seq":412,"kind":"future_wait","problem":"unknown-kind"},"originalsUnchanged":true}}
```

- `replayed` counts the decisions it tried, when all of them apply. Only the
  kinds of entries that this log holds are proven, so rehearse again with the
  log of a Hub that has served for a while.
- `refused` is the first entry that stopped it: the kind of partition, the
  entry's number there, its `kind` (the table it writes) and, for an event, its
  `family`.
- `originalsUnchanged` compares SHA-256 digests of the files from before and
  after. When a program changed them meanwhile, as a serving Hub does, a
  rehearsal that found no fault ends as `hub-busy`: give it copies.

It rehearses the replay alone. The real `restore` also checks the installed
package's digest and the [source bindings](#source-bindings-at-a-restore).

`restore` and `start` log the same fields in `hub.recovery-failure`:

| `problem` | What stands in the way |
| --- | --- |
| `unknown-kind` | This release has no such table in its entries. |
| `unknown-column` | The row has a column that this schema lacks. |
| `missing-column` | The row lacks a column that this schema has. |
| `refused-value` | A constraint of this schema refuses a value. |
| `unreadable-value` | This release can store the row but not read it. |
| `different-row` | The database holds another row than the entry replaces, as when it isn't this Hub's. |
| `other-partition` | The row belongs to a partition that the entry may not change. |
| `malformed` | The entry isn't in the log's form. |

The older release must have this command itself. It rehearses a database and
a log in files, not in PostgreSQL. The release
notes of each release that moves the schema say "Way back after serving: yes"
or "no". With no, plan the switch as forward-only.

#### Source bindings at a restore

While this Hub was down, somebody may have started another one from the same
backup, or bound a source to a new Hub. The backup cannot know that.

**Bindings in the Hub's own store.** Nothing outside the Hub can say it either.
So after every restore the Hub pauses each owner whose bindings it keeps itself:
it reads none of the owner's sources, offers no work and sends no merge.
`restore` lists these owners in `unconfirmedOwners`, and `bind-source … list`
shows their sources as `restore-unconfirmed`. Look at the other machines that
may run a Hub for the owner. When none does, say so, once for each owner:

```sh
bun main.js bind-source hub.json confirm example-owner
```

The [recovery log](#independent-hub-recovery-log) keeps who confirmed and when.
The next restore asks again. For a Linear organization, give its ID as the owner.

**Bindings in a registry.** For an owner with a [registry](#tighten-security-later),
`restore` asks the registry who holds each source now, before it changes the
database or the recovery log. No confirmation is needed. A source in `sources`
that the backup does not know and that no registry binds is refused the same way.

| What the registry says | What `restore` does |
| --- | --- |
| The source is bound to this Hub. | Goes on. |
| The source is bound elsewhere or to nobody, or its record cannot be trusted. | Logs `hub.binding-refused` with the source and the cause, lists it in `refusedSources`, and goes on with the others. |
| Nothing: the registry could not be read. | Logs the same event, then stops as `registry-unavailable`. Nothing has changed, and `start` still refuses the copy. |

After `registry-unavailable`, make the registry reachable or replace the token
that reads it, then run `restore` again. That token only has to read: a
restore needs no registry-write credential, so one revoked after the activation
stays revoked. To go on without a source, take it out of `sources` first. The other refusals need no second restore: the running Hub
asks the registry itself before it reads a source, and serves one again only
once the registry binds it to this Hub.

The new authority generation ends every attempt from before the restore: the
Hub admits no further effect of it. The restore also ends every offer that still
waited for a host in the backup. Issues with the pickup label are offered again
after the quarantine; repeat `dispatch` for any other. A running dispatcher
greets the Hub again by itself as soon as it sees the new recovery epoch, learns
the new generation, settles any effects it had already started, and claims new
work once the quarantine ends; no dispatcher restart is needed. The restore
does not write to a registry, so the generation in a source's own record stays
as its owner left it.

### After the database is damaged

When the disk reports a write error at a commit, the Hub pauses with
`storage-error`. The next start writes the database's write-ahead log to the
disk again before it moves that log into the database, and so do `restore` and
an upgrade by `provision`. While the disk still refuses, they refuse too and
leave the database as it is.

Releases before this one did not do that. A power failure during the start after
such an error could leave a database whose pages or indexes do not fit each
other. No start looks for that, since the check reads the whole file: a Hub can
serve from a damaged index. `backup` refuses when the damage is in the data or
its indexes. It checks its copy, which leaves unused pages out, so damage in
those shows only in step 2.

After a write error the log can hold a commit that is on no disk. Any program
that opens the database to write, such as `sqlite3` without `-readonly`, moves
that commit into the database when it closes, and a power failure then damages
it. So do these steps in this order, as the service account. They need the
`sqlite3` program (on Debian and Ubuntu the package `sqlite3`); if you can't
install it, do step 1 and then step 6, which needs none:

1. Stop the Hub, keep it from starting again by itself, and keep a copy of the
   database with its `-wal` and `-run` files.
2. Look at the whole file without changing it:

   ```sh
   sqlite3 -readonly /var/lib/hub/hub.sqlite 'PRAGMA integrity_check;'
   ```

   If the answer is `ok`, there is nothing to repair: start the Hub.
3. Put a copy of the log that is on the disk in its place. Without a `-wal`
   file, go on with step 4. Only if the last line is `done` is the copy on the
   disk. Otherwise the disk still refuses: repair or replace it, mount its file
   system again if it became read-only, and begin this step again.

   ```sh
   cd /var/lib/hub &&
     cp -p hub.sqlite-wal hub.sqlite-wal.new &&
     dd if=hub.sqlite-wal of=hub.sqlite-wal.new bs=1M conv=notrunc,fsync &&
     mv hub.sqlite-wal.new hub.sqlite-wal &&
     dd if=/dev/null of=hub.sqlite-wal conv=notrunc,fsync &&
     echo done
   ```

   The second `dd` writes nothing into the log. It makes the disk take the new
   name, and reports an error. This was tried on ext4; other file systems may
   not promise it. Don't use `sync` instead: on some systems, such as Ubuntu
   26.04, `sync` with a file name reports no error, and `sync -f` can report an
   old one from before the disk was repaired.

4. Make every index again and check the result:

   ```sh
   sqlite3 /var/lib/hub/hub.sqlite 'REINDEX; PRAGMA integrity_check;'
   ```

5. If the answer is `ok`, start the Hub and take a new backup.
6. With any other answer or an error, put back a backup made before the damage,
   or delete the database with its `-wal` and `-shm` files and `provision` a new
   one. Then run `restore`, which replays from the recovery log what is missing,
   as [Back up and restore](#back-up-and-restore) says.

A backup that an earlier release made after the damage can carry it. Check one
with `PRAGMA integrity_check` before you rely on it.

### Go back to a release with schema 13

A release that adds the tables for topics, decisions and the shelf moves the
database to schema 14, which no earlier release opens. On SQLite, stop the Hub
and run this with the newer release:

```sh
bun --no-env-file --no-install main.js provision hub.json --schema 13
```

This removes the empty tables for topics, decisions and the shelf and nothing
else, and refuses while a Hub serves the database. The older release then opens
the same database and recovery log with no decision lost and no restore needed,
and `provision` of the newer release brings the database forward again. The way
back stays open until an agent creates the first topic. From then on
`topics_used` keeps that fact even if every topic is deleted again, and
`provision --schema 13` (as well as `--schema 12` and `--schema 7`) refuses.

Agents can create topics from the release that has `jig topic`. Before you
install it, let the Hub serve a storage release: one that has schema 14 and
whose recovery log can keep several texts in one entry. Then take a backup.
After the first topic you can go back to that storage release and to none
before it. It keeps the topics, but serves no call on them.

A schema-13 release refuses a SQLite backup made by a schema-14 release
(`restore` answers `recovery-unsafe`, `rehearse-restore` answers
`invalid-database`), and `provision --schema 13` refuses an unrestored backup
with `storage-unavailable`. To go back from a backup made by schema 14 while
no topic or shelf write has been recorded: run `restore` with the schema-14
release first, then run `provision hub.json --schema 13` with the schema-14
release, and then start the schema-13 release.

On PostgreSQL, `provision --schema` is not supported and refuses; to keep a way
back to schema 13, take a `pg_dump` before running `provision` for schema 14.
While no topic or shelf write has been recorded, stop the Hub, make an empty
database [as described above](#the-database-in-postgresql) (with the C locale;
`restore` refuses any other), load the pre-step `pg_dump` into it, name it in
`databaseUrlFile`, and run `restore` and `start` with the schema-13 release
(which replays decisions recorded under schema 14 from the recovery log,
including newly enrolled hosts). Once an agent has created a topic, the
recovery log holds an entry that the schema-13 release cannot replay. Go on
with this release, a newer one or the storage release named above.

### Go back to a release with schema 12

A release that keeps the changes of each pull request's head moves the database
to schema 13, which no earlier release opens. To go back, stop the Hub and run
this with the newer release:

```sh
bun --no-env-file --no-install main.js provision hub.json --schema 12
```

It removes the empty topic and shelf tables (refusing once `topics_used` has a
row) and the head-change rows that the Hub can make again from its stored reads,
and refuses while a Hub serves the database. Then start the older release on the
same database and recovery log. No decision is lost and no restore is needed.
`provision` of the newer release brings the database forward again.

### Go back to the release before schema 8

The first `provision` of a release with rolling upgrades moves the database to
schema 8, and the release before it refuses to open that. Take a backup before
you provision. To go back, stop the Hub and give the older release its schema:

```sh
bun --no-env-file --no-install main.js provision hub.json --schema 7
```

This removes the empty tables of topics, decisions, the shelf and rolling
upgrades, and the head-change table, and refuses while a Hub serves the
database. The older release then starts as before, and its `restore` opens the
older backup too. Both ways end once `topics_used` has a row or you first use
`rollout add`: from then on the recovery log holds decisions that the older
release cannot repeat. Go on with this release or a newer one.

### Walk through Relay

1. Open the dashboard origin in a browser. The auth listener serves Relay
   in `hub` and `both` modes, the feed listener in `front` and `both`. In
   `front` mode omit the auth listener and route browser requests to the feed
   listener. Preserve the public Host header.
2. Open `/auth/login` on the auth listener. With the `oidc` settings of
   [the company's identity provider](#people-of-the-companys-identity-provider)
   it sends you there to sign in; without them it answers `not-found`.
3. Request an item with `POST /feed/work/show` on the same dashboard
   origin as Relay. An anonymous request returns `unauthorized`. To read a
   stored item, let a viewer in and [follow the work](#follow-the-work).
4. Send SIGTERM or press Ctrl+C. The Hub withdraws readiness, stops
   accepting requests and drains pending work within `shutdownMs` before
   closing storage and flushing the log. Closing waits for about three disk
   flushes.

The [installed walkthrough](../../tools/packages/hub-program.test.ts) exercises
these steps and restarts the same database, with the log in PostgreSQL. The
[walkthrough with the log in a file](../../tools/packages/hub-log-file-program.test.ts)
needs no server. The first needs a disposable local
PostgreSQL primary with a synchronous standby and an empty `jig_hub_test`
database, and the owner connection in `JIG_HUB_POSTGRES_TEST_URL`. It creates
roles and tables. `tools/packages/start-hub-postgres.sh` starts such a pair in
Docker and prints the URL; the
[tools README](../../tools/packages/README.md#installed-hub-walkthrough-on-postgresql)
shows how to run the test and remove the pair. CI's `packages` job runs it.

## Enroll a host

A host must never act on a Hub because it found the address, and a Hub must
never take work from a host nobody approved. So each side proves itself to the
other before any credential exists, and an administrator compares the proofs.
The host needs only the installed [dispatcher build](../README.md), and the
server needs no agent plugin.

Write the repositories and queues the host asks for to a file:

```json
{ "repositories": ["acme/app"], "queues": ["engineering"] }
```

On the host, give the Hub's host address, its instance ID and the key
fingerprint its startup printed, which you bring over another channel:

```sh
bun --no-env-file --no-install main.js join --hub https://hub.example \
  --instance hub --fingerprint "sha256:<hub key fingerprint>" \
  --scope scope.json --label builder --slots 4
```

The host makes a fresh signing key, prints a code and two fingerprints, and
waits. On the server, as the account that runs the Hub, compare both
fingerprints with the host's screen and approve:

```sh
bun --no-env-file --no-install main.js joins hub.json
bun --no-env-file --no-install main.js approve hub.json "<code>" \
  --key-fingerprint "sha256:<signing key>" \
  --encryption-key-fingerprint "sha256:<encryption key>" --owner-eligible
```

A host that only reports about sources joins with `--role integration` and is
approved without `--owner-eligible`, as
[private connectors](#private-connectors) describes.

A code lives ten minutes, and five mismatched fingerprints end it. The host
then holds its enrollment in a private file below `~/.jig/dispatcher/`.

While the Hub is too busy, `join` tries four times before it ends and asks you
to join again. `join-uncertain` means that the Hub may have enrolled the host,
or may still do so, but the host has no credential. Revoke the host that the
message names, also if `hosts` does not list it: that withdraws an approval
that a request under way could still use. `not-found` means that there was
nothing to end. Then join again. Do not revoke the host if somebody has done so
since and approved another computer for it with `--host`: you would end that
one. If the message says that the credential is saved, run `status` and do not
join again.

| On the server | What it does |
| --- | --- |
| `joins hub.json` | Lists the joins that wait for an answer. |
| `approve hub.json <code> ...` | Approves one. `--scope` names a file with less than was asked; `--host` continues a revoked host's identity, and answers `host-conflict` while an earlier approval for that host is unused, also when it ran out. If `hosts` lists the host as revoked, revoke it once more and approve again: nobody works under it then. |
| `hosts hub.json` | Lists the enrolled and revoked hosts. |
| `grant hub.json <host> --scope <file>` | Replaces what a host may do. Repeat `--owner-eligible` to keep it. |
| `revoke hub.json host <host>` | Ends the enrollment, its credentials and an approval that the host has not used yet. The host's open effects then wait for [your decision](#decide-an-effect-that-nothing-settles), also when you revoke it again. |

| On the host, with `--instance <id>` | What it does |
| --- | --- |
| `status` | Says hello and prints the grant the Hub holds. |
| `restart` | Starts a new process incarnation and fences the previous one. |
| `rotate` | Replaces the signing key, in the last 14 of its 90 days. |
| `leave` | Ends the enrollment and then deletes the key. It also works after a revocation. |

A `restart`, and the first use of a rotated key, raise the host's grant
revision. The host can no longer renew an owner lease that it took before. It
takes a new one after the old one has ended and its work has drained. A
`leave` also works during the [quarantine](#opening-recovered-storage).

The server commands ask the running Hub through a socket in
`<databasePath>.admin/`, a directory only its own account can open. They never
open the database, which would fence the Hub they mean to administer.

A revocation or a changed grant is reported only after every partition that
held the prior grant has applied the new one. If the command fails with
`recovery-paused`, the revocation may already be recorded and is not confirmed:
the prior grant admits nothing, and the next start finishes it. Run the command
again to see it confirmed.

### Change a host's enrolled slots

The slot count approved at enrollment cannot be changed with `grant`, and `join`
refuses a host while its enrollment file is still on disk (`already-enrolled`).
To raise or lower a host's enrolled slots, leave and join again:

1. **Drain and stop the host.** Pause new claims with
   `main.js pause --config host.json`, wait for running agents to finish and
   publish or stop every waiting result (check `proposals` on the host — pass
   `proposals --state "$state_dir"` when the host uses a state directory other
   than `~/.jig/dispatcher/` — and Work on the Hub). Then stop the dispatcher
   (`systemctl --user stop jig-dispatcher`). Note the host's ID, scope and
   `ownerEligible` from `hosts hub.json` on the server; on the host,
   `status --instance "$hub_instance_id"` (passing the Hub's instance ID, plus
   `--state "$state_dir"` for a custom state directory) also prints the host's
   ID.
2. **Leave the Hub.** On the host, run (using the Hub's instance ID):

   ```sh
   bun --no-env-file --no-install main.js leave --instance "$hub_instance_id"
   ```

   Append `--state "$state_dir"` when the host uses a state directory other than
   `~/.jig/dispatcher/`. This ends the enrollment on the Hub, releases its owner
   leases and deletes the local enrollment file. If any effects from the earlier
   enrollment were left open, run
   `bun --no-env-file --no-install main.js revoke hub.json host "$host_id"` on
   the server now — **after** `leave` and **before** approving a new enrollment
   with the same `--host "$host_id"` — then
   [decide them](#decide-an-effect-that-nothing-settles).
3. **Join again with the new slot count.** Start `main.js join` on the host with
   the same Hub address, Hub instance ID, Hub key fingerprint, scope file, label
   (and `--state`, `--kind` or `--role` if used) and the new `--slots` count.
   Approve it in step 4 while `join` waits, and wait for `join` to finish before
   starting the dispatcher.
4. **Approve on the server.** Compare the two fingerprints printed by `join`
   with the corresponding entry in `joins hub.json`, and approve the join while
   `join` waits:

   ```sh
   bun --no-env-file --no-install main.js approve hub.json "<code>" \
     --key-fingerprint "sha256:<signing key>" \
     --encryption-key-fingerprint "sha256:<encryption key>" \
     --host "$host_id"
   ```

   Pass `--owner-eligible` if `hosts` showed `ownerEligible: true`, and
   `--scope "$scope_file"` if the approved scope is narrower than the file the
   host sent. Passing `--host "$host_id"` keeps the host's ID, so
   `dashboardApprovalHosts` in `hub.json` stays valid without restarting the
   Hub. Without `--host`, the Hub assigns a new host ID: if the host joins as an
   active dispatcher and `hub.json` lists `dashboardApprovalHosts`, add the new
   ID and restart the Hub, or dashboard approvals and agent questions are
   refused for every host (other active enrollments whose role is not
   `dispatcher` are skipped).
5. **Start and resume the host.** Once `join` finishes, start the dispatcher
   (`systemctl --user start jig-dispatcher`) and run
   `main.js resume --config host.json`.

Do not leave while work is still running or waiting. Leaving revokes the host's
credentials: a running dispatcher loses its leases, stops its agents and exits.
Neither a new host ID nor continuing the same ID with `--host` can renew or
publish attempts from before `leave`. A running attempt whose lease was not
released becomes eligible to lapse after its five-minute lease and one minute of
grace, whereas an unpublished proposal does not lapse on its own: it holds its
work until a person stops the work in Work and releases the stop (its patch and
text stay in `unpublished/<lease>` on the host). `leave` also does not escalate
open effects, and the rejoined host cannot settle effects from its earlier
enrollment. After `leave`, if effects remain, run
`revoke hub.json host "$host_id"` **before** approving a new enrollment with
that ID, then [decide them](#decide-an-effect-that-nothing-settles); running
`revoke` after approving the same ID revokes the new enrollment
(`credential-revoked`), leaving its local enrollment file on disk so the host
must `leave` and join again.

### Owner's chores on an installed single-machine host

A fresh single-machine install joins without `--owner-eligible`, the grant to
hold the single writer's owner lease of a repository. The Hub currently
supports acquiring and renewing that lease. Running the owner's chores
(notices, pull-request state labels and board updates) still requires the Hub
to offer those duties and the host to claim and execute them.

The installing person enables lease eligibility with the
[owner-chores command](../../tools/hub-install/README.md#owners-chores-on-an-installed-single-machine-host),
which also repeats it during the 90-day grant renewal and lists the credential
that each chore needs. Each repository opts in on its default branch:

- Pull-request state labels: `dispatch.labels.enabled: true`.
- Notices: `dispatch.notices_branch`.
- Board updates: `issue_tracker.states`, or a GitHub Projects board with
  `issue_tracker.github.states_from: project` and
  `issue_tracker.github.project`.

The host then keeps the owner lease of each such repository.

## See releases waiting for a tag

Run `bun main.js releases hub.json OWNER/REPOSITORY` on the Hub. The
administration socket returns the managed base commit, changelog versions
missing a tag on GitHub, and the configured release pull request when one is
open. Its blockers name required checks, open review threads, conflicts or
approval requirements when the forge reports them. Open the linked pull
request to address its blockers.

## Compare models by kind of work

Run `bun main.js model-performance hub.json` on the Hub. Its administration
socket returns one row per model, kind of work and brief guidance digest for
launches in the past 28 days. A run whose host gave its worker extra brief
guidance records the text's digest in the launch route, so trials of two texts
on the same stage and model family are compared apart. The report counts each
attempt once. `sample` is `too few` below 30
known outcomes, and a share or median of fewer than 30 values is `null`. It
uses a model reported in token evidence when available and counts
configured-model fallbacks separately. A run with several reported models counts
once under a null model and increments `mixedModelAttempts`.

`mergedShare` uses the attempts with known outcomes and includes failed pickups
that finished and published nothing. Interruptions and open or unverified pulls
have an unknown outcome, and so has a repair that was cut short.
`medianRounds` uses settled pulls opened by the Hub, including pulls with zero
repair launches. `medianMinutes` uses recorded agent start and exit times.
The report has no per-attempt identifiers, runner names, credentials or prompt
text; a brief guidance digest names a text without showing it.

A runner that uses a custom endpoint may set `supplier` to the provider's
public name in lower case, such as `sample-provider`. The dispatcher records
`custom` when the endpoint has no supplier name. This setting records a fact
for comparison and has no effect on provider selection or sign-in.

## Offer an issue to a host

An administrator offers one GitHub issue to an enrolled host:

```sh
bun main.js dispatch hub.json example-owner/sample#12
```

The Hub reads the issue from GitHub at that moment, stores one offer, and
prints its work ID, its offer ID and the host it chose ([Several hosts](#several-hosts)).
That host finds the offer in its feed. A refusal stores no offer and names the reason:

| Refusal | Why |
| --- | --- |
| `quarantine-active` | The Hub is in its first six minutes, or recovers from a restore. |
| `not-bound` | The configuration does not name the repository, nobody [bound it](#binding-a-source), or its registry gives it to another Hub. |
| `restore-unconfirmed` | The Hub was restored, and [nobody confirmed the owner](#source-bindings-at-a-restore) yet. |
| `another-hub` | Another Hub [opened a pull request there](#binding-a-source), so the two may be working on the same issues. A Jira project can be [stopped by a dispatcher's evidence](#a-stopped-jira-project). |
| `registry-required` | The owner's bindings are [in a registry](#tighten-security-later) that the configuration no longer names. |
| `binding-unverified` | The registry of the owner could not be read, or cannot be trusted now. |
| `recovery-paused` | The repository is [being given back](#give-a-repository-back), or its binding ended meanwhile. |
| `no-host`, `outside-scope` | No host is enrolled, or no host's grant names the repository. |
| `grant-unavailable` | No host whose grant names the repository has connected with its current grant, or, with several hosts, asked for its feed in the last two minutes. |
| `provider-not-allowed` | No host that can serve the work reports a runner on a provider permitted by the repository. |
| `hosts-busy` | With several hosts, each host that may serve the repository has no free room for the work's stage; or each one reported that none of its runners can start an agent. |
| `not-found`, `closed`, `held`, `work-held` | The issue does not exist or is not open, has the label `jig:hold`, or was held or stopped in the Hub. |
| `already-offered`, `already-claimed` | A host can still claim an earlier offer, or works on the issue. |
| `work-completed`, `already-published`, `attempts-exhausted` | An attempt completed or published the work, or the issue has spent its attempt budget. After a merge, a person may [resume the rest](#after-the-merge). |
| `pull-open` | A pull request that GitHub says closes the issue is open or a draft, or changed since the Hub read it. The Hub reads up to four changed ones again first, so the rest, and any that could not be read, still hold the issue back. The refusal names them, as many as fit, and counts the others. It also stands while the Hub could not read [every issue that a pull request closes](#reading-the-sources) and the issue itself names that pull request, or an earlier read showed that it closes the issue. If that pull request only may close the issue, the dispatch goes ahead, as described below this table. |
| `source-unread`, `stale-evidence` | GitHub gave no usable answer, or the issue changed during each of three reads. |

Sometimes GitHub completes neither the list of issues that a pull request closes
nor the issue's own list of pull requests. Work that starts by itself then waits.
A person's own dispatch, by this command or from Work, reads both once more and
then goes ahead. The answer names the pull requests that could not be read, as
`unreadPulls` here and as a line under "Dispatched by Jig" in Work. The host can
claim that offer unless one of them turns out to be open and to close the issue,
or another pull request that may close it is announced before the claim.
If the host declines the offer, the Hub's own next one waits again.

A Linear issue is named by the key that Linear shows:

```sh
bun main.js dispatch hub.json ENG-42
```

The Hub finds the key among the issues it has read of the mapped Linear teams
(`teamRepositories`), so an issue that its listing has not reached yet is
`not-found`. It then makes the checks of a dispatch from Work: the
organization, the team and its binding to the mapped repository, and Linear's
own answer whether the issue may start. It refuses with Work's codes, such as
`not-found` for a team that maps to no repository here, `effect-forbidden` for
an issue in Triage, `exclusivity-held` for one already offered, started or
assigned, `attempt-closed` for one that is done, and `dependency-unavailable`
when no host can take the work. On success it tries to add the configured
pickup label and prints whether Linear confirmed it.

`host.feed` returns the host's open offers after the position in its cursor,
oldest first, and waits up to 30 seconds for one. An offer keeps its position
when the Hub restarts. It leaves the feed once it is claimed, held or stopped,
after ten minutes, or when the host starts a new process or gets another grant.
A new delivery or failed read suspends the offer until the issue is read again.
The feed waits at a suspended offer until it can serve it, the Hub replaces it,
or it expires.
A complete read with unchanged facts preserves the offer and the evidence of a
running attempt. Each issue starts with one attempt. Replacing an unclaimed
offer preserves that budget. An attempt that failed, was refused or was stopped
has spent it, and so has one that a restart of the dispatcher ended. `jig hub
work retry` grants one more; release a stop or a hold first.

The claim of an offer holds the issue and one new branch in its repository,
`jig/issue-<number>-<attempt>`. The Hub reserves a push or a pull request of the
attempt only for that branch and that repository.

A cursor belongs to one host of one Hub. After a changed grant or a restored
Hub, the reply sets `reset` and the feed starts again from the first open
offer. The host follows the new cursor until a batch is empty, and has then seen
every offer it can still claim. The protocol's subsequent `host.resync`
operation is still pending.

### Offers without the command

With `pickupLabel` in the [GitHub source](#configuring-the-sources), the
Hub offers issues by itself. Put the label on an open issue to let the Hub start
it. Anyone who can label an issue of the repository can start an agent on it.

The Hub evaluates all labelled issues after each of its decisions, such as a
webhook, a read of an issue, a claim or a hold, and when a stored deadline
passes. No timer picks work. The
[evaluator](src/core/eligibility/index.ts) offers an issue to one enrolled
host ([Several hosts](#several-hosts)) unless one of these holds it:

- the label `jig:hold`, or a hold or stop recorded in the Hub;
- an issue that blocks it on GitHub and is still open. A blocking issue in a
  repository the Hub does not read counts as open;
- a delivery the Hub has not read yet, or more labels or blocking issues than
  one read shows;
- an open offer, a running attempt, or an attempt that already ended. The Hub
  starts an issue once;
- the recovery quarantine, a binding that is not verified, or no connected host
  with a grant for the repository;
- with several hosts, no such host with a free slot for the issue's stage
  (`capacity-limit`). The Hub looks again within a minute, since a slot or a
  stage's room frees or a host returns without a decision of its own.

[Declared priorities](#start-work-by-declared-priorities) decide which eligible
issue goes first. Without any, the tracker's priority does, then the older
issue, with the repositories in turn.

The Hub stores each offer with its generation, and for each issue that waits,
the reasons. An answer about an earlier generation records nothing. Both
outlive a restart. An offer that nobody claims is replaced after ten minutes
by a new one on the newest commit. When a blocking issue opens again, the Hub
withdraws its own open offer; the offer of a `dispatch` command stays.

The [offer suite](../../tools/packages/hub-offers.test.ts) covers dispatch refusals
and each way an offer ends, and the
[pickup suite](../../tools/packages/hub-pickups.test.ts) the offers without the
command. The
[installed walkthrough](../../tools/packages/hub-dispatch-program.test.ts)
enrolls a host and offers it an issue both ways through the installed programs.
The test sends signed feed and claim requests after restarting the Hub.

Not yet there: fair turns between repositories,
overlap with open pull requests, batches of small issues, red-base holds,
and `host.ack` and `host.resync`.

### Several hosts

A Hub offers work to every enrolled dispatcher host. Each offer names one
host, and the Hub keeps one offer a host may claim and one running attempt per
issue or pull request, so two hosts never work on the same one. The Hub
chooses, for each offer, among the hosts whose grant has not ended and names the
repository and that have connected with that grant. A host whose process
reported that none of its runners can start an agent gets nothing until it
reports otherwise. With more than one host, a host must also have a free slot
for the work's stage: the slots approved at its enrollment and the room its
process reports for that stage, less the attempts it holds for that stage, the
attempts it holds (one whose result waits for its owner too) and the offers it
may still claim. A host whose process does not report room by stage keeps its
reported total room for every stage. These slots
are the most attempts the Hub gives such a host at once; to raise them,
[leave and join the host again](#change-a-hosts-enrolled-slots). A host that has not asked for its feed in the
last two minutes is passed over too, so work does not wait on a host that went
away. A single host whose process does not report its room is offered every
issue and claims each as it can; a single host that reports its room needs a
free slot for the work's stage as well. Among the rest the Hub prefers, for a repair round or a follow-up, the host of the
pull request's last attempt, or of the attempt that opened it, and otherwise
the host with the most free room for that stage. It chooses in the same turn as it records
the offer, so two offers never take one slot.

A retry that a person asked for, of an issue or of the follow-up of a merged
pull request, goes before all automatic work, and an earlier one before a later
one. While no host can take it, it stays queued, Work says that it waits, and
other work leaves it the next slot that it could use. It keeps no slot while
something else holds it back, such as `jig:hold`. Automatic work waits up to a
minute for the Hub's first look at such a retry, also after a restart. When no
host could take it for four hours without a break, the Hub logs
`hub.retry-waiting` once, with the work ID and the start of the wait. It does
so again only if it stopped before it kept that it had. When the issue is
closed, a pull request for it comes first, or the follow-up is done elsewhere,
Work says that the retry was overtaken. A retry that a service asked for, or
that a Hub recorded before this order existed, keeps its turn among the
automatic work.

A host renews its five-minute lease every minute. If it cannot renew, it stops a
running agent 30 seconds before the lease ends to allow time for cleanup. The
host logs `hub-disconnected` when it loses contact and `hub-reconnected` when
the Hub answers again.

A finished proposal is saved under `unpublished/` in the host's state
directory before it reports the agent's exit. The same dispatcher process can
hand in the proposal when the Hub comes back if the attempt is still open.
After a dispatcher restart, the [next process](#run-work-on-a-host) hands it in.
The saved files remain available in either case if the attempt ends before
publication.

When the disk refuses a write that a finished attempt needs, because it is full,
read only or failing, the dispatcher keeps the attempt, its workspace and its
lease, and makes the same write again, at most 30 seconds later each time. It logs
`waiting-for-disk` with the attempt and the disk's error code, and
`disk-takes-writes` when it goes on. Meanwhile the other agents work on, the host
takes no new work, and its card in Health says that the disk refuses writes and
which results wait for it. It names a result only to a viewer who may read that
work. A hold, a stop or a lost lease counts as at any other
time. Free some space, and the result is published without a second run.

This also holds when the dispatcher is restarted or killed meanwhile. Before an
agent starts, the dispatcher takes 512 KiB for its answer in
`publisher/answers/` of its state directory, and a full disk can still take the
answer into that room. If the disk has too little space for the reserve, the
dispatcher logs `answer-room-unavailable` with the attempt and the disk's error
code, and the attempt can still run when its other writes fit. Saving its answer
then needs a new file. When a full disk refuses that file too, the dispatcher
makes it once there is room, before it publishes: with less than 512 KiB free at
the start and a full disk at the end, a restart or a kill before then loses the
result.

After a restart, free space before the lease ends, five minutes after its
last successful renewal. The Hub renews it for the next process only once it has
the result. The attempt is spent if the lease runs out first or the dispatcher
is killed before it finishes saving the first answer. A read-only or failing
disk can refuse that save, as can a full file system that writes each change to
a new place, such as Btrfs. An answer longer than 256 KiB also needs a new file.
It can be recovered if there was space to write that file.
What the agent left then stays in `attempts/<lease>/output` or
`unpublished/<lease>`, and the log names that directory in `files-kept`.

One write is the exception: when the disk refuses the note that a push, or the
opening of a pull request, was handed over, nobody can know whether it happened.
A person then decides, and nothing is sent twice.

Git does not always say that a disk is full. So when a git command fails on the
publisher's own copy of a repository, the dispatcher asks the disk itself: less
than 64 megabytes of free space (more for a large repository), fewer than 1,000 free
file entries or a refused trial write count as a disk that refuses writes, and
the result waits. When the disk is well, the dispatcher logs
`repairing-repository-copy`, repairs the copy and prepares the result again, at
most twice. Only then does it ask a person. The second repair moves the copy's
objects to `kept` inside it, because results that wait for approval have their
commits there. Do not delete that directory while such a result waits. The
objects are moved aside only once. When they are damaged again after that, and
the forge can be reached, two repairs are made and a person is asked. The reason
names the copy's directory: delete it once no result of that repository waits
for approval or is being published, and the next publication makes the copy
anew. The patch is kept meanwhile. A host that always has less than 64 megabytes
of free space takes no new work after a git command failed there, even if the
patch itself is at fault, until there is room.

Every 30 seconds the Hub ends each
attempt whose lease ran out more than a minute ago and that has no result
waiting for its owner, as `released:lease-lapsed`, and logs
`hub.attempt-lapsed` with the host. It first looks six minutes after its own
start, so a host can still hand in what it finished while the Hub was away.
The Hub gives an issue one retry across lease lapses and clean host shutdowns.
A host that releases its lease on shutdown returns the try immediately if the
attempt has no proposal and no unsettled write. Once the issue has used this
retry, a later lapse or shutdown waits for `jig hub work retry`.

An issue that a `dispatch` started needs no pickup label for the tries that
come back. The Hub offers it again by itself after a lapse, a host shutdown, a
request limit of its tracker, an end as `source-ineligible`, or a runner that
had no budget or missed a tool, each within the limits that an issue with the
label has. When the agent of such a later try asks a question, the issue goes on
once a person has answered it. An unallocated hold does not stop it, but every
other hold, a stop and an open pull request for the issue do. Closing the issue
ends the dispatch, also when somebody reopens the issue later. A returned Linear
issue has to be unassigned and in the queue or backlog before the Hub
offers it again, unless it still shows what the claim of that dispatch wrote, as
after a host went away.

An issue can lose its place among the pickups with a try left: its pickup label
was taken off, or the offer of its dispatch ran out and no host had declined it.
It then gets no offer. Work says that Jig does not start it by itself and that
Dispatch does, but only where the Hub's own records let a dispatch through. It
stays silent behind a hold, a stop, an open blocker, an open pull request that
closes the issue, a retry somebody asked for, or a person who has taken a
tracker's issue. It is silent too for a tracker's issue in the backlog, because
the Hub cannot tell that from Triage, and for one that was never up for pickup.
The pickup label starts the issue as well, where one is configured.

After an explicit release, an unsettled launch still holds its targets until
the host settles it.
After a lapse, the agent launch stays for its host to settle when it returns, and
keeps back no other round, follow-up or retry: an isolated agent reaches no
forge, and the ended attempt can reserve no push, pull request or tracker
write. A host that returns finds the attempt closed. An attempt whose result
is not published yet is not ended this way, because only its own host holds
the change: a pull request is therefore published once, by that host. The Hub
starts no other attempt meanwhile, however long the host stays away. An attempt
whose pull request is open already needs nothing from you, as described below.

Once the lease of such an unpublished result has been over for an hour, for an issue, a
repair round or a follow-up, one Inbox card says that its machine is away. It
names the work, and the machine to viewers who may see it. It goes away when the
host renews the lease or publishes the result, and when a person stops the work.
A stop settles no write, though. If the outcome of one is unknown, the card
stays, or comes once the hour is over, for viewers who may see the machine: it
then names the write instead of the result, also after the attempt ended and the
stop was released. It goes away when the write is settled or its host is revoked.
If a write of the attempt has an unknown outcome, a viewer who sees the card for
that write gets only that one until it is settled. After the Hub itself was down
for longer than an hour, such a card can show until the host renews its lease.
Only the dispatcher process that still holds the result can renew a lease that
has ended. If that process or its host never returns, stop the work. The Hub
then ends the attempt as `released:stopped` with its next look, and the work can
be tried again once you release the stop.

An attempt on an issue whose pull request is open has nothing left to publish.
If its machine goes away before it reports the end, the pull request gets no
repair round until the Hub ends the attempt as `published`, an hour after its
lease ended, and logs `hub.attempt-lapsed`. You need not stop the work. While
another write of the attempt has an unknown outcome, it stays open, and after
that hour one Inbox card tells viewers who may see its machine that it is away,
also when the issue was closed meanwhile. Once the write itself waits for a
person, its own card takes that place for viewers who may see it. Stop does not
settle the write, so the card stays after one. If the machine never returns, revoke its host: the write then
waits for [your decision](#decide-an-effect-that-nothing-settles), and once you
decided it, the Hub ends the attempt. A machine that comes back later finds the
attempt closed: it can write nothing for it. Its late report does not change how
the attempt ended, but the usage in it is still counted.

Relay can approve results only while `dashboardApprovalHosts` names every
active dispatcher host. Until a new host's ID is added there, the results of
the first host too are approved on the host. A dashboard merge with
`"identity": "publisher"` stops once a second host is enrolled; it needs the
App. The [two-host suite](../../tools/packages/hub-several-hosts.test.ts)
covers the choice, a host killed mid-attempt and the follow-ups. The
outage walkthroughs take the network of
[one host](../../tools/packages/host-outage.test.ts), or
[the Hub](../../tools/packages/host-outage-kept.test.ts), away for ten minutes
and count the pull requests.

### Rolling upgrades

A rolling upgrade moves the Hub and its hosts to the next release one after the
other, while the others work. The Hub decides whether, when and in which order,
and records what each host then runs. It installs nothing: your own commands do
that. The [design](../../design/hub-rolling-upgrades.md) gives the reasons.

It is off until the configuration names the key that signs your releases. A Hub
without it stores nothing about releases and answers as before:

```json
"rollout": {
  "trustRoots": ["-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n"],
  "revocationMaxAgeHours": 168
}
```

Four signed files describe a release. `sign-release` signs each one, on the
machine that has the release key and never on the Hub:

```sh
bun main.js sign-release <manifest|transition|revocation|freshness> <body.json> <key file>
```

- A **release manifest** lists every package by its digest. For the harness that
  is `manifest.digest` of its installation record, which is the same on every
  platform.
- A **transition** lists the steps from one release to the next: which packages
  ran together at each step when they were tested, and which edges between the
  steps need a drained host or a new Hub.
- A **revocation** withdraws a release, a package or a transition.
- A **freshness statement** names every revocation, so that a missing one is
  noticed. Bring a new one before `revocationMaxAgeHours` have passed.

The commands ask the running Hub, like the others of the administrator:

| Command: `main.js rollout hub.json …` | What it does |
| --- | --- |
| `status`, `log` | Show the rollout with the next thing to do, or its last decisions |
| `add <file>…` | Check signed files and keep all of them, or none |
| `start <transition> --hours <n> --max-unavailable <n>` | Approve the rollout for that long, with at most that many hosts out |
| `prepare-hub <step>`, `abort-hub` | Close new claims for ten minutes so that you can replace the Hub, or open them again |
| `reserve <step> <host>…` | Let these hosts move to the step |
| `release-host <host>` | Give a reservation up |
| `pause <reason>`, `resume <reason> --hours <n>` | Stop further moves, or approve them again |
| `finish`, with `--leave <host>` for one that stays behind | End it, once the Hub and its hosts are at one end |

While a rollout is active:

- A host takes work, renews a lease and writes only with packages that a step
  lists beside this Hub. A host that has not said what it runs gets no new work,
  so `start` is refused until each host that is there has said it. What a host
  says counts from the first `add` on.
- One host goes to a step first. The Hub watches it for 15 minutes and waits for
  one job that it completed, and only then lets others follow. Another host must
  still serve each repository, unless you announce the pause with
  `--announced-pause`.
- A reserved host gets its permission once another host serves its repositories.
  Where the transition asks for a drained host, as for each new dispatcher, the
  host first holds no attempt and no write or merge with an open outcome. For at
  most 15 minutes, and never past the approval, the transition or the last
  revocation check, it then gets no new work, and `release-host` is refused.
  What it reports after its next start settles the move. A host that changed its
  packages without a permission halts the rollout.
- A Hub that starts with the prepared package, within ten minutes and after a
  clean stop, goes on at once. Any other start with that package waits out the
  [quarantine](#opening-recovered-storage). Starts blocked for more than 30
  seconds halt the rollout.
- A revocation stops the packages it names with their next request, and halts a
  rollout that leads to them. A revoked release stops the hosts that run all of
  it. A revoked transition, or a revoked release at either end of it, stops the
  hosts that run packages of both.
- When the transition expires or the last freshness statement gets too old, no
  new work begins, and hosts that run packages of both releases stop. A newer
  statement lets them go on at once. After a transition has expired or was
  revoked, `finish --leave <host>` for each host that stays behind ends the
  rollout, and work goes on with what runs then. A host that got its permission
  and never came back needs `release-host` first. The same ends it after you
  installed a Hub that no step lists: name every host.
- Keep `rollout` in the configuration until `finish`. Without it these rules
  still hold, and the commands that end them are refused.

Afterwards `compatiblePackageDigests` alone says which dispatchers may sign in,
so `finish` is refused until it names the new ones.

The dashboard shows the same status under Fleet Health to a person whose access
includes `health.read` or `fleet.read`. Who may not see the whole fleet sees the
state and the next thing to do, without the approval or the reason for a halt,
and no host or count of hosts beyond those they may see. The page only shows it: every decision stays with the commands. Without
`rollout` in the configuration the page has no such section.

### Move a host

A host takes part once its configuration names the harness's installation
record. The dispatcher then says at each start what it runs:

```json
"installation": "/home/jig/.jig/harness/installation.json"
```

Set the hosts up first and the Hub afterwards, or the other way round: a Hub
without rolling upgrades serves such a host as before. A dispatcher from before
this release refuses the field, so take it out before you go back to one. After
the first `rollout add`, restart each dispatcher once, so that the Hub knows what
it runs.

For each host, after the Hub's administrator has reserved its step:

1. `main.js switch --config host.json` stops new claims, waits until the host
   holds no work, and prints the one permission as `switch-permitted`. It names
   exactly the `packages` to install, and `expiresAtMs`. When the reservation
   runs out first, or you stop the command, the host goes on as before. A result
   that waits for an approval is work too: approve it or stop it first.
2. Install those packages as always: the harness and its plugins with
   `jig install --release`, and the dispatcher by replacing its directory. Put
   the new digests into the configuration.
3. Restart the dispatcher. It says what it now runs, and the event
   `packages-reported` shows the step that the host stands at.
4. `main.js resume --config host.json`.

The host stays paused between the first step and the last. When the command was
killed, the host stays paused too. Run it again, which gives the same permission,
or `resume`. A host that restarts with its
old packages gets new work once the permission has ended and you ran `resume`.

## Run work on a host

An enrolled host's dispatcher follows the Hub's feed and carries out as many
offers at once as [its configuration allows](#several-agents-at-once), one
unless it says more. It claims an offer while a slot is free, makes a worktree of the repository at the
offered commit, freezes the issue in a snapshot, starts the installed
[harness](../README.md#the-standalone-harness) on one order, and renews the
lease each minute while the order runs. When the Hub says stop, when the lease
cannot be renewed in time, or when the dispatcher is asked to end, it cancels
the order, waits until nothing of it runs, and gives the lease back. What the
agent proposed then goes through [the publisher](#publish-what-an-attempt-made)
to one draft pull request.

This runs on Linux with systemd. Set a host up in this order:

1. Install `bwrap` (Debian and Ubuntu: `bubblewrap`), `git` and `gh`, and the
   [harness](../README.md#the-standalone-harness) with its tools. The harness
   runs the agent in an isolation without your files, your sign-ins and the
   network, and refuses managed work without it. Also provide what
   [the workspaces](#the-workspace-of-an-attempt) of your repositories need.
2. Sign `gh` in as the user who runs the dispatcher. It reads the issues and
   needs no write access. The agent never sees this sign-in.
3. [Enroll the host](#enroll-a-host).
4. Clone each repository for the dispatcher alone, with its `origin` on the
   forge the harness was installed with.
5. Write the three files below, then start the unit.

| File | What it holds |
| --- | --- |
| The host's configuration, where you like | Programs, clones and how an agent runs, as shown next. |
| `publisher.json` in the dispatcher's directory | Where the work may go and with which token: [the publisher's settings](#publish-what-an-attempt-made). The dispatcher does not start without it. |
| `agent.env` in the dispatcher's directory, `chmod 600` | One line, `CLAUDE_CODE_OAUTH_TOKEN=<token>`, with a token from `claude setup-token`. The dispatcher gives it to the harness and to no other program. |

The dispatcher's directory is `~/.jig/dispatcher`, unless the configuration
names another one as `state`. Name every program by its absolute path:

```json
{
  "instance": "hub",
  "harness": {
    "program": "<harness.path of the installation record>",
    "manifestDigest": "sha256:<the installed release's manifest>",
    "packageDigest": "sha256:<the installed harness program>"
  },
  "repositories": { "acme/app": "/srv/jig/clones/app" },
  "execution": {
    "model": "claude-opus-5-5",
    "effort": "medium",
    "procedure": "do-item",
    "minutes": 45
  },
  "git": "/usr/bin/git",
  "gh": "/usr/bin/gh"
}
```

The agent reads the repository's `AGENTS.md` (or `CLAUDE.md`) and runs the
checks it finds there, so give `minutes` room for your quick checks as well as
for the change. `claude-opus-5-5` at `medium` effort with 45 minutes is a good
start; work that only takes a few lines also goes well at `low`.

A model name that begins with `gpt-` runs on Codex: start with `gpt-6.2-sol` at
`low` effort and 45 minutes. The harness then uses
[a Codex sign-in of the hub's own](../README.md#the-agents-isolation), whose
directory the dispatcher's environment names as `CODEX_HOME`.

The program path and the two digests are in the harness's installation record,
`~/.jig/harness/installation.json`. Each repository
names a clone that nobody else works in, whose `origin` is the repository on
its forge. `state` must be the directory the host was enrolled with.

`execution` stands for one agent at a time. Name `runners` instead to run
[several](#several-agents-at-once).

### A credential wrapper for the host's gh

A deployment may point the host's `gh` at a credential wrapper that supplies
its read token and admits only the GitHub reads the dispatcher makes. The
dispatcher program ships the admission check as `gh-wrapper`:
`main.js gh-wrapper -- <gh arguments>` exits 0 when it admits the arguments
and otherwise prints a refusal with `limited to configured GitHub reads` and
exits 1. It admits only the argument vectors listed in
[`packages/dispatcher/src/gh-calls.ts`](../dispatcher/src/gh-calls.ts): each
`gh api` REST read with its own flags and paths, and `gh api graphql` with the
host's one review-thread query and thread ids. The repository's tests run every
call shape of that list through the check, so a change that builds a shape the
check refuses fails its gates before it is released.

The wrapper script runs the check of the `main.js` the host's unit runs, so
the rules always come from the running release, and then replaces itself with
the real `gh` (`exec`, by absolute path). The process the host bounds and kills is then
the `gh` that talks to GitHub. With that `main.js` at
`/srv/jig/dispatcher/main.js` (use your own path) and the real `gh` at
`/usr/bin/gh`, the script named in `host.json`'s `gh` is:

```sh
#!/bin/sh
bun --no-env-file --no-install /srv/jig/dispatcher/main.js \
  gh-wrapper -- "$@" || exit 1
exec /usr/bin/gh "$@"
```

A wrapper with admission rules of its own is not checked by the host: keep it
in step with `gh-calls.ts` by hand, and update it together with the dispatcher.
Two requests are easy to miss, because a release can change them without a new
call: the text of the review-thread query, and the page size with which a
follow-up reads an issue's comments (`issues/<n>/comments?per_page=50`). A
wrapper that admits only the earlier form refuses repair rounds with review
threads, or every follow-up of a GitHub issue.

The dispatcher and everything it starts run in one systemd user unit:

```sh
bun --no-env-file --no-install main.js unit --config host.json \
  > ~/.config/systemd/user/jig-dispatcher.service
systemctl --user daemon-reload
systemctl --user enable --now jig-dispatcher
```

| On the host, with `--config <file>` | What it does |
| --- | --- |
| `unit` | Prints the unit. |
| `pause` | Claims nothing more, also after a restart. An attempt that runs goes on. |
| `switch` | Takes the host out of work for [its step of a rolling upgrade](#move-a-host). |
| `resume` | Claims again. |
| `run` | The loop itself, as the unit starts it. Its events are JSON lines in the unit's journal: `journalctl --user -u jig-dispatcher`. |
| `failures` | Prints each [failed run](#the-input-of-a-failed-run) with its cause and input, the oldest first, as one JSON line each. |

A host that reported and then made no contact for two minutes is silent. For a
person who may see it, Fleet Health then carries a sign on its tab, and the
host's card says since when and which results waiting for approval only that
host can publish. The sign goes when the host calls again. A paused host still
calls, and a removed one shows as removed, so neither is silent. After a Hub
restart its hosts get the same two minutes to call before any is silent.

The unit is the last guard against an agent that cannot be stopped. `systemctl
--user stop` asks the dispatcher to end its attempts in order, and after that,
or after a minute, systemd kills every process that is left in the unit,
whatever group or session it moved to. The same happens when the dispatcher is
killed or ends in any other way that nobody asked for, and only then does
systemd start it again. Without that guard `run` refuses to start.

Systemd starts the dispatcher again five seconds after every end, however often
it ends and also when it ends with success. Only `systemctl --user stop` and a
dispatcher that was replaced (exit code 3) end the unit, so stop it with
`systemctl` and not with `kill`.

When `main.js` or `bun` is missing, empty or not open to the user, another start
can't help, so one start waits for it and looks every five seconds. Once both
files are there, after an update, a repair, or a disk that was mounted late, the
dispatcher runs within about ten seconds, and nobody has to start it. Systemd
read `agent.env` before the wait, so the start that waited ends with an error,
and a new one reads the file again. In that moment the journal shows the line
`program-back`, systemd's lines about a start that failed with status 1, and five
seconds later the new start. That is as intended.

During the wait the unit is `active`, although no dispatcher runs, and
the host is silent on the Hub. `systemctl --user status jig-dispatcher` shows
the line `program-unusable` with the path, which comes again every five minutes.
Install the dispatcher again. If the path of `main.js` or `bun` changed, print
and install the unit again too. A file that is damaged but not empty is started
every five seconds until it is repaired.

Only the program is waited for. When it is there and `agent.env` is not, the
dispatcher starts without that sign-in. Restart the unit after you write or
change `agent.env`.

An upgrade doesn't change a unit that is already installed. A unit from before
this behavior starts a missing program again every five seconds without end. A
dispatcher that runs in such a unit writes `unit-outdated` to its journal at
each start. Print and install the unit again as above, run
`systemctl --user daemon-reload`, and restart the dispatcher. The new unit also
runs an older dispatcher, so a way back needs no other unit.

Within the unit each attempt has a control group of its own, the kernel's list of
its processes, which the line
`Delegate=yes` allows. When the harness has ended, the dispatcher kills what is
left in that group and in no other. So a harness that crashes ends its own
attempt and the other agents work on. Print and install the unit again after an
upgrade from a version that ran one attempt at a time.

Each step is on disk before it is taken, so a new dispatcher knows what the
last one may have done. It never continues an agent: it ends what is left of
each attempt and gives the leases back. Those attempts are spent, except one
whose draft was [already on its way](#publish-what-an-attempt-made), and one
whose result the dispatcher had already saved: of an issue, a repair round or a
follow-up. A result is saved the moment the harness hands it over, before the
agent's session has ended. The new dispatcher then
first makes sure that nothing of the agent still runs. If it cannot tell within
30 seconds, it publishes nothing and the attempt is spent. A saved result keeps waiting for its approval, which you can give
before, during or after the restart, and the new dispatcher makes each write
that is not made yet, once. A round whose pull request's branch moved meanwhile
pushes nothing, and Work says why. The new dispatcher has to run within five
minutes, because the lease ends then. An agent that was still working ends
with the restart, and its attempt is spent. What an agent proposed is never deleted before it is published: the
patch and the text stay in `unpublished/<lease>` in the dispatcher's directory,
however the attempt ended. Delete them yourself. A dispatcher that the Hub fenced, because `restart` was run or another machine took its identity,
ends with exit code 3 and is not started again by itself.

A host refuses an offer, and logs why, when the installed harness is not the
one the file names or does not verify for managed work, when the repository has
no clone here or is not in the publisher's settings, or when the work is none of
a pickup, [a repair round](#repair-the-pull-request) and
[a follow-up](#after-the-merge), or needs context bundles or connectors.

### Several agents at once

Replace `execution` with a list of runners. A runner is one way to start an
agent, with a number of slots:

```json
"runners": [
  {
    "name": "claude",
    "kind": "claude",
    "model": "<model>",
    "effort": "high",
    "procedure": "do-item",
    "minutes": 120,
    "slots": 3
  }
],
"limit": 8
```

| Field | What it says |
| --- | --- |
| `name` | What the journal and Work call the runner. |
| `kind` | The agent's program: `claude`, `codex`, `antigravity` or `opencode`. |
| `model`, `effort`, `procedure`, `minutes` | As in `execution`. `effort` may be left out. The model must be one of the kind (`<provider>/<model>` for `opencode`), except on a `claude` runner with `baseUrl`, which takes the provider's own model name. An `antigravity` runner takes pickup, review response, CI repair and conflict resolution procedures. |
| `baseUrl` | The provider's HTTPS base address (required for `opencode`, optional for `claude` against an Anthropic-compatible endpoint, refused for `codex` and `antigravity`). Passed to that runner's harness alone. |
| `signIn` | Where the runner's sign-in is, as an absolute path. For `claude` without `baseUrl`, a private file like `agent.env`; without it, `agent.env` itself. For `claude` with `baseUrl`, a required `0600` file whose first line holds the provider's API key (passed as `ANTHROPIC_AUTH_TOKEN`, with `ANTHROPIC_BASE_URL` set and `ANTHROPIC_API_KEY` empty). For `codex`, the directory of a sign-in made for this host alone, never your own `~/.codex`; without it, `CODEX_HOME` of the dispatcher's environment. For `antigravity`, a required `0700` directory of the host's own where `agy login` ran (never your own home); with `execution` alone, `JIG_ANTIGRAVITY_HOME` of the dispatcher's environment. For `opencode`, a required `0600` key file outside checkouts whose first line holds the provider's API key, passed as `JIG_OPENCODE_KEY_FILE`. |
| `reserve` | Percentages kept for other consumers in the `short` and `weekly` windows. For example, `{"weekly": 40}` stops new launches at 60% used, until that window resets. |
| `quotaSource` | For Claude subscriptions, the absolute path to a separate full Claude Code sign-in directory for the same account. Keep it outside every agent's mounted directories and separate from the runner's `signIn`. Refused with `baseUrl`. |
| `account` | The account the runner bills: its public `name`, its `provider` and an optional `shared`. Runners of one account carry the same name on every host. |
| `metered` | `true` when the account is paid by use. It needs `account`, and starts nothing until the Hub has a [spend cap](#spend-caps-for-metered-accounts) for that account. |
| `slots` | How many agents of this runner may run at once. All runners together have at most 200. |
| `stages` | Kinds of work this runner serves. Choose from `pickup`, `repair` (check and conflict repair), `followup` and `review` (review-response rounds). Leave out to serve every kind, or `pickup` and `review` for `antigravity`. Include `repair` explicitly to route CI and conflict repairs to Antigravity. |
| `tiers` | Complexity tiers this runner serves. Choose from `simple`, `standard` and `complex`. Leave out to serve every tier. For pickups, the host checks out the offered base commit and reads the do-item route with user and environment configuration overlays disabled. An unreadable pickup route uses `complex`. Repositories can enable [tiering for reviews and repairs](../../plugin/CONFIGURATION.md#review-and-repair-size). |
| `weight` | Relative share of eligible launches. When any runner names a weight, omitted weights count as 1. A weight of 0 holds the runner out, and at least one runner needs more. |
| `stageCaps` | Maximum occupied slots for each named stage, for example `{"repair": 2}`. Other stages can use the runner's remaining slots. |
| `repositories` | Repositories this runner serves, each one of the host's `repositories`. Leave out to serve every one. It takes no pickup, repair round, review response or follow-up of another repository, even when it is the only free runner. |
| `repositoryStages` | Kinds of work this runner serves in a repository, in place of `stages` there, for example `{"owner/name": ["repair"]}`. Each repository is one of the host's and of the runner's `repositories`. |
| `limit` | How many attempts the host works on at once, all runners together. One whose agent has ended and whose result the Hub has, such as a proposal that waits, does not count. Without it, the sum of the slots. |
| `preparations` | How many workspaces the host [prepares](#the-workspace-of-an-attempt) at once. Without it, one. |
| `preparationMiBPerSecond` | About how fast all of the host's preparations together may write, from 10 to 100,000 MiB each second. Without it, [as fast as the disk takes it](#how-fast-a-preparation-writes). Git has five minutes for a checkout: at 10, two checkouts of 2 GiB at once both run out of time. At 60, the advised rate, about 17 GiB fit, all preparations together. |

A new attempt takes the next eligible runner by weight, or in list order when
no runner names a weight. The host keeps the weighted turn across restarts.
Work and the host journal give the reason for the choice, and why no runner takes
an offer. A later attempt of the same work chooses again, and so does each [repair
round](#repair-the-pull-request) of its pull request, so they may run on another
runner. The host looks again at the offers beyond the slots as soon as a slot is
free. An offer ends after ten minutes. The Hub then replaces the offer of an
issue with the [pickup label](#offers-without-the-command), so that issue keeps
waiting. An issue that you offered with `dispatch` needs the command again.

To restrict which model providers receive a repository's code and issue text,
set `dispatch.allowed_providers` in `.config/jig.yaml` on its managed base
branch. The Hub reads that branch when it offers work, when a host claims
it and before it admits the agent launch. It stops new pickups, rounds and
follow-ups if the policy is unreadable or invalid. An omitted or null list
leaves routing unrestricted. An empty list permits no runners.

The list takes the names `anthropic`, `openai`, `google`, `gemini`,
`openscale`, `melious`, `openrouter`, `opencode-go`, `opencode` and `other`.
The Hub stops the work when the list has any other name. The dispatcher
matches the list against each runner's `account.provider`. When a runner has
no explicit account, it uses the runner's `baseUrl`, or its `kind` without one.
An `account.provider` of `opencode` or `other` covers several providers, so a
known `baseUrl` decides there too: `https://opencode.ai/zen/go` is
`opencode-go`, any other address of OpenCode is `opencode`, and neither name
permits the other. Account budget reports keep the name `opencode` for both.
Only hosts that report a compatible runner can receive restricted work. Work
explains when no runner is permitted.

For a Claude subscription, sign into Claude Code with `CLAUDE_CONFIG_DIR`
pointing to the private quota directory on this host. The dispatcher reads the
full sign-in's `.credentials.json` only for `jig limits claude`. Keep using the
setup token for the agent itself. A quota reading is reused across runners
that name the same sign-in source. Before launch, the dispatcher checks the
reserve against the shared reading, refreshing it after at most one minute or
on window reset. Outside reports take effect even while a reading is fresh.
When a window is absent or unreadable, dispatch continues.

Only Claude Code renews that sign-in, when it runs with that directory. The
dispatcher never does, so a sign-in that you also use stays yours. Its access
ends after some hours without use. From then until Claude Code renews it, the
runner gets work only when no other runner can take it, and the journal says
`quota-unread`. So name a directory in which Claude Code runs regularly.

A consumer sharing a runner's account can report a reached limit from the host
using the dispatcher command `report-limit --config <file> --runner <name>`.
Add `--reset <ISO timestamp>` when the service names its reset. Otherwise the
host holds the account for one hour. Work shows the account wall, and the host
journal records that it came from an outside consumer.

**To choose the runner of one issue**, give the issue the label `runner:<name>`
before you dispatch it. Then it waits for that runner. The host does not claim an
issue that names two runners, one it does not have, or one held out by its stage,
tier, weight or repositories.

**A runner that cannot work is skipped**: one whose account has reached its
limit, until the time the limit ends, and one whose sign-in failed, until the
sign-in changes. When nobody says how long, the host tries again after an hour.
The journal says `runner-skipped` with the reason, and Work names the runner
beside an issue that is offered. The host asks `jig limits` before each claim
and again just before the start. An answer it cannot read stops nothing: then
the host learns of the limit when an agent ends. All runners that share a
sign-in share the learned wait. When a sign-in path is a symbolic link and you
point it at another file with the same sign-in, the wait stays after a restart,
if the dispatcher had started with that path once before you moved the link.
A successful reading taken after the refusal
can end the wait when it comes from the quota source associated with the
refusal and shows capacity in every affected window. When the dispatcher
cannot identify the affected window, the reading
must cover every window in the relevant quota group.

After a wait ends, one trial runs for the account before normal concurrency
resumes. The first retry is at least one minute after the refusal. Continued
refusals space trials by at least 15, 30 and then 60 minutes. These intervals
use elapsed time and survive dispatcher restarts and credential refreshes.

When usage cannot be read, pause and drain the dispatcher, stop it, and run
`clear-limit --config <file> --runner <name>` with the dispatcher's sign-in
settings. The command names every runner sharing the account whose wait it
cleared. Start the dispatcher and resume claims. The trial interval and any
outside consumer's report still apply.

An attempt moves to another runner only while no agent was started for it. When
no runner can work, a claimed attempt keeps its lease and waits. When an agent
meets the limit at work, its attempt ends. An issue gets its try back, and the
Hub offers it again. A repair round counts toward
[its limits](#repair-the-pull-request), and a follow-up spends one of its three
tries. The Hub starts the next one by itself while the limits allow it.

Work shows each attempt and repair round with its agent and model, such as
`Attempt 1 (Codex, gpt-6.2-sol) is running`, to whoever may see the host.
They also see how long the agent has been running, how long a result has waited
for approval and how long finished work took. A pull request shows the time of
its newest repair round, or of the attempt that opened it.

An agent keeps its slot until nothing of it runs any more. An attempt whose
proposal [waits for your approval](#publish-what-an-attempt-made), or for a hold
to end, therefore keeps no slot. Once the Hub has the proposal, it does not count
toward `limit` either, also after the dispatcher starts again. It still counts
toward the slots approved at the host's enrollment, so enroll a host with more
slots than `limit`, or a few waiting proposals keep the Hub from offering it new
work. To raise the slots of a host that is already enrolled,
[leave and join it again](#change-a-hosts-enrolled-slots).

Two attempts may change the same files. Each works in a worktree of its own at
its own base commit, and their pull requests can conflict. Every agent needs
memory, disk and processor time of its own, so raise the slots step by step.

**To keep memory free**, say what one agent needs and what must stay free, in
MiB:

```json
"memory": { "perAgentMiB": 4096, "keepFreeMiB": 2048 }
```

Before each claim the host compares them with the machine's available memory
and with what is left of its service's own limit (`MemoryMax`) and of every
control group above it, such as a slice or a container, whichever is least. From its claim until it has run for two minutes, an agent counts as if
it used its share already. When the memory holds fewer agents than the slots, the host
claims nothing more, Fleet Health shows it as limited by load and the Hub
offers the work to another host. The host lowers the number at once and raises it only
after three minutes of room. Running agents are never ended for it. While a
figure cannot be read the host keeps its last number, and the journal says
`memory-unreadable`. Without `memory` the host's memory limits nothing.

**Processor time.** Inside the dispatcher's unit, the dispatcher's processor weight is
1,000 and each attempt has weight 10. The weights divide processor time when
groups in that unit compete. Attempts all have the same weight and can use
idle cores. The Hub's own unit has its own share alongside the dispatcher's.

**To cap a single attempt or agent**, set any of these in `agentLimits`:

```json
"agentLimits": { "cpuCores": 2, "memoryMiB": 24576, "tasks": 4096 }
```

`cpuCores` caps the processor time of the harness, agent and everything they start
together. For example, `2` allows two cores' worth of time, and `0.5` allows half
a core's worth. The setting accepts 0.01 to 1,024 cores. Choose a cap that leaves
room for the other work on the host when every configured slot is busy, and
size a load test's worker count to fit. Omit `cpuCores` to let attempts share all
the processor time available to the dispatcher's unit.

`memoryMiB` and `tasks` hold for the agent with everything it starts. With
`memoryMiB` the agent gets no swap. File cache counts toward the memory,
and the kernel drops it first. When that is insufficient, the kernel kills one
process, most often the largest. That is usually a test run, and the agent works
on. If it is the agent itself, the attempt ends. Beyond `tasks`, a new process or
thread is refused. When an attempt ends without a result after hitting one of
these limits, it reports `agent-memory-limit` or `agent-tasks-limit`. The usual
failure rules apply. To choose a memory limit, measure your heaviest test suite
with its file cache. On one host, large suites peaked at 10 to 22 GiB and more
than 1,000 processes and threads.

These limits use Linux control groups v2 and the unit's existing `Delegate=yes`.
A dispatcher upgrade needs the usual restart to take effect. On startup the
journal reports active limits as `agent-limits` and reports any unavailable
controls once as `agent-limits-unavailable`. If the processor controller is unavailable,
the configured memory and task limits can still take effect. These limits
apply to work from the dispatcher unit.

Before rolling back, remove `cpuCores` from `agentLimits` and remove the entire
`agentLimits` object if it becomes empty. Older dispatchers reject the new field.
Then restart with the older dispatcher.

#### Spend caps for metered accounts

An account that is paid by use needs a daily cap. Install the matching
dispatcher on every host first, then name the account and its cap in the Hub
configuration and restart the Hub:

```json
"spendCaps": [
  {
    "account": "<public account name>",
    "daily": "10.00",
    "perRun": "2.50",
    "timeZone": "UTC",
    "models": [
      {
        "model": "<model>",
        "input": "0.60",
        "output": "2.20",
        "cacheRead": "0.11",
        "cacheWrite": "0.75"
      }
    ]
  }
]
```

Amounts are US dollars in quotes, and prices are per million tokens. A price for
cached tokens that you leave out counts as the input price; give `cacheWrite`
when the provider charges more for it. Some agent programs report no cache
writes. If you know that such a program counts those tokens as input, give the
price of a cache write as `input`. If it leaves them out, the Hub cannot see that
cost, and the account can pass its cap by it: set `daily` lower. `timeZone` says
where the day starts, UTC without it. Name each model as the runner does.

The Hub adds up all hosts. A launch takes `perRun` from the day until the run has
reported its whole usage, which the Hub then prices with these settings. A run
whose usage is missing, partial or has no price keeps counting at `perRun`, or at
its known cost when that is more. Runs that were under way when you set the cap
count too. A run that goes on past midnight counts on both days. When the day has no room for one more `perRun`, no new run starts on the
account until its next day, or until a run under way turns out cheaper. Runs
under way always finish, so the last ones can pass the daily amount by what they
cost above `perRun`. The issue keeps its try and Work says "The account has
reached its daily spend cap". Another eligible runner takes the work meanwhile.

The Hub sees only the runs it starts. If something else uses the account, set
`daily` to what may be left for the Hub, and keep a limit at the provider as
well. The cap holds for every runner that names the account; `"metered": true` on
the runner makes a missing cap or an older Hub stop its launches. Without
`spendCaps` nothing changes. A release from before this setting refuses a
configuration that has it: before you return to one, take out `spendCaps` and the
metered runners.

#### Whose accounts may pay

Without `payer`, any account a machine lists may run work, including when
another reaches its limit. To choose who pays, set `payer` and restart the Hub.

```json
"payer": {
  "name": "acme",
  "accounts": ["acme-claude", "acme-codex"],
  "standIns": [{ "name": "beta", "accounts": ["beta-claude"] }]
}
```

List each payer's public runner `account.name` values in `accounts`. The payer's
own accounts can stand in for each other. Name each runner's account and remove
runners that may not pay. List only shared accounts.

A stand-in pays only when every own account is at its limit, is paused, may not
do the work, or is on no machine that is up. A machine that is merely busy never
counts. When all own machines are busy, new work waits until an agent ends.

The Hub checks every known placement of each own account when it reserves a
launch and again before it starts. Unknown means wait.

| Reason | What the Hub reads | When the reason ends |
| --- | --- | --- |
| At its limit | The account's limit in the machine's latest report, with an end time still ahead | At that time, or when a new report clears it or the report expires |
| Paused | The latest report says the machine is paused or draining | When the machine reports that the pause was lifted, or the report expires |
| May not do the work | The work's repository and stage, the machine's enrollment, the repository's provider policy, and the machine's reported provider routes | When those facts allow the work or no longer prove the exclusion |
| On no machine that is up | A machine last named the account, and the Hub can account for three minutes of silence in which the machine could have reported | When a machine that may run the account reports, asks for work, or joins and has yet to report |

The machine decides how long its account counts as limited. After a refusal it
holds the account back for 1, 15, 30 or 60 minutes, longer when several agents
were refused, even when the provider's own limit ends sooner. Then one agent
tries the account while the others still wait. A reserve that you set for the
account counts as its limit too. In all that time a stand-in may pay.

A report expires after two minutes. A restart, standstill or clock jump resets the
silence count. An unexplained machine limit or an expired usage sign-in leaves
the decision unknown. Find the account name in Work and correct it in the machine's file or `payer`.

A refusal uses up no try. A merge follow-up that starts no agent twelve times
in a row goes to a person. For a waiting stand-in that takes about an hour.
Once the setting is right, ask again with `jig hub work retry`. Work and the
machine's card name the refused account or runner and the reason. Work also
says why a stand-in runs. The dispatcher waits an hour to retry an account the
administrator has held back, or five minutes for a stand-in. Restart it to
apply a newly allowed account immediately.

Give each sign-in one name and each account its own `quotaSource` so the Hub
sees every placement. Each machine reports a sign-in once, under its first
name. Match the runner's name exactly, including case. At startup a Hub that has
heard of accounts logs `hub.payer-account-unknown` for each unreported account.
`entry` is its place in the setting, counted from 1.

When you take a payer out, runs under way finish on its account and nothing new
starts there. The Hub checks the account name in the host's file, not the sign-in
behind it, and only for work that it starts itself.

The rule supports older dispatchers. Before returning to an older Hub that
lets every account pay, remove `payer` from its configuration and remove
runners that may not pay from each machine's file.

### PostgreSQL for pickup tests

In the managed base branch's `.config/jig.yaml`, declare the PostgreSQL major
and the variables your tests use to read its connection URL.

```yaml
dispatch:
  test_postgres:
    major: 16
    url_env: [TEST_DATABASE_URL]
```

On an enrolled Linux dispatcher running as a non-root user, install the
PostgreSQL server and client programs under `/usr/lib/postgresql/<major>/bin`,
add the majors it can serve to its `host.json` (for example
`"testPostgresMajors": [16]`) and restart the dispatcher. The dispatcher reports
no major while it runs as root. Use a dispatcher and harness that both support
this setting.
Shortly after connecting, the dispatcher asks the pinned harness whether it
supports this setting. Once the harness confirms, the dispatcher reports the
enabled majors with executable server programs in a fresh status and in every
later one. Its first status after connecting may come before that answer.
Work shows a reason when every eligible host lacks the required major.

The harness initializes an empty database inside the pickup agent's isolation.
Each listed variable contains `postgresql://jig@127.0.0.1:5432/postgres` there.
That address belongs to the attempt's private network and needs no password.
The server uses the same process, memory and processor limits as the agent. Its
data lives on the isolation's temporary filesystem, which disappears with the
isolation, including on a forced stop.

### Brief guidance by model family and stage

A host may give its Claude Code and Codex workers a short extra text as system
instructions, chosen by the runner's model family and the attempt's stage. Add
`guidance` to the dispatcher's `host.json` and restart it:

```json
"guidance": {
  "families": { "sonnet": "/home/jig/guidance/sonnet.md" },
  "stages": {
    "repair": "/home/jig/guidance/repair.md",
    "review": { "terra": "/home/jig/guidance/review-terra.md" }
  }
}
```

- **Keys.** `families` takes the family aliases Jig knows for Claude Code
  (`haiku`, `sonnet`, `opus`, `fable`) and Codex (`luna`, `terra`, `sol`,
  `astra`). `stages` takes `pickup`, `repair`, `followup` and `review`; each
  names one file for every family, or a file per family alias. The dispatcher
  refuses to start with any other key.
- **Which file applies.** A stage's single file comes first, then the stage's
  file for the model's family, then the family's file in `families`. A model
  outside the known families gets none, and so does an OpenCode or Antigravity
  runner.
- **The files.** Each value is an absolute path to a file on the host, read the
  way the host reads its other local files: owned by the dispatcher's user or
  `root`, writable by no one else along its path, and not tracked by Git. It
  holds at most 64 KiB once JSON-escaped, is not blank and has no NUL byte. A
  launch whose file fails these checks is refused rather than started without
  it.

The launch route records the digest of the text, and `model-performance`
compares runs by it ([Compare models by kind of work](#compare-models-by-kind-of-work)).
Use a dispatcher, harness and Hub that all support this setting.

### Reload runner settings

On a running dispatcher, save the changes to the host configuration file that
the unit starts with. The dispatcher can reload `stages`, `tiers`,
`stageCaps`, `reserve` and `weight`. Keep the runners in their existing
order and leave the other settings as they are for a reload.

```sh
systemctl --user kill --kill-whom=main --signal=HUP jig-dispatcher.service
journalctl --user -u jig-dispatcher
```

The dispatcher finishes checking any offer it is already taking, then uses the
new settings for the next offer. Work it has already claimed continues with
its original runner settings. The dispatcher reports the new slots and
provider routes to the Hub. The journal records `runner-settings-reloaded`
on success or `runner-settings-refused` with the reason. A refused reload
keeps the previous settings in force.

### The workspace of an attempt

Each attempt works in a new worktree, and its agent has no network. So the
dispatcher prepares the worktree before it starts the agent, as the repository
says in `.config/jig.yaml` at the base commit that the order names:

- **The repository lists its commands** in
  [`workspace.setup`](../../plugin/CONFIGURATION.md#workspace). The dispatcher
  runs them in order, in five minutes altogether unless the repository names
  another limit.
- **It lists none.** When the commit has a `bun.lock` or `bun.lockb` at its top,
  the dispatcher installs exactly what that file names, without any script of
  the repository or of a package. For another package manager it installs
  nothing.

Set this up on the host, once for the repositories it serves:

- **Every program that the commands start, in `/usr/local/bin` or `/usr/bin`**:
  Bun for the derived install, or Node and `pnpm`, `uv`, Go, a compiler. Each is
  a file and not a link into your home. For Bun:
  `sudo install -m 755 "$(bun -p process.execPath)" /usr/local/bin/bun`. A
  program that needs files beside it, as Node's `npm` does, belongs below `/usr`
  as a whole. Use the versions the repository asks for: the dispatcher installs
  no programs. A tool that a repository pins in its `mise.toml` or `.mise.toml`
  is different: when the host has that version installed under mise, it is
  mounted read-only into the commands' isolation and the agent's, first on
  their `PATH`. The installed version may carry a leading `v`, and a partial
  pin such as `22` takes the newest installed release it covers. A pinned tool the host cannot provide is named and refuses the
  attempt before its agent starts. Nothing is installed from inside either
  sandbox.
- **`--dependencies <name>` for each directory that the commands leave**, when
  you install the harness, such as `--dependencies node_modules --dependencies
  generated`. The harness refuses a worktree that holds anything else than its
  commit and these [installed dependencies](../README.md#installed-dependencies).
  `jig upgrade` keeps the names it finds, so a host whose repository starts to
  leave another directory needs a new `jig install` with every name. Do that
  before the change is merged: until then each attempt is refused and spent. A
  host that works on Jig itself needs `node_modules` and `generated`.
  Git must ignore the directory, and the commands must change no tracked file.
- **Further registries, if a repository needs them.** The commands reach the
  public registries of the package managers whose lockfiles the base commit
  holds. Allow others in the host's configuration, as `host` or `host:port`:
  `"registries": { "acme/app": ["npm.acme.example"] }`. The repository cannot
  add one itself. There is no sign-in, so a registry that asks for one does not
  work.

The commands run in an isolation that holds the worktree, the system's programs,
the matched mise installations that the repository pins, and an empty home
directory. They have none of your files, variables, sockets or
sign-ins, and reach nothing of your network but the registries. Everything else,
such as a package from Git or from a web address, is refused. They can read the
system's list of accounts (`/etc/passwd`, `/etc/group`), as the agent can.
Whatever runs, a package's install script or a script of the worktree itself,
can read the worktree and send it to one of those registries. For private code,
list only commands whose scripts you trust. Nothing is kept for the next
attempt, because another repository's files could have put it there.

A host prepares one workspace at a time. The checkout and an install that copies
every package write gigabytes within seconds, and while the disk catches up,
everything else on the same file system waits for it, the Hub's own writes too.
So an attempt that the host claimed while another one is prepared waits for its
turn, with its lease kept, and its agent starts that much later. A repair round
goes before other work that waits. An attempt asks GitHub what it needs, such as
a missing commit, before it waits for its turn, so a slow answer there holds up
only other fetches of the same clone. A pickup that waits when the dispatcher is
stopped gets its try back, once across stops and lapsed leases; for a follow-up,
the first such end in a row is free, and each later one spends one of its three
tries. On a host whose disk keeps up, allow more at once with
`"preparations": 2` in the host's configuration (at most 200).

When a command fails, the agent is not started and the attempt is spent. The
journal says `not-started` with the command, its exit code and the last lines it
printed. The usual causes are a program that this host lacks (`pnpm: not found
on this host`), a pinned mise tool that the host does not have (`biome 2.1.3
(.mise.toml) is not installed on this host under mise`), a lockfile that does
not fit its manifest, a registry that is not allowed (`403`), and the time
limit. When the harness refuses the prepared worktree, its reason names the file
that may not be there.

### How fast a preparation writes

A host prepares attempts as fast as its disk takes the writes, unless its
configuration names a rate. **On a machine that also runs the Hub, set
`"preparationMiBPerSecond": 60`** and restart the dispatcher. A lower rate helps
when the Hub still reports slow writes while an attempt is prepared.

With a rate, all preparations of the host together write about that much each
second on average, the checkouts and the setup commands. When they are ahead of
it, the dispatcher stops their processes for a moment. It looks every few
milliseconds, so a short burst can be faster, and this is no strict limit. A
small write beside them, such as the Hub's, then mostly finds the disk's queue
short.

**A large repository starts much later with a rate, from its first attempt on.**
In our simulation, an install that writes 5 gigabytes took 87 seconds at 60
instead of 7. The time limit of the setup counts the stops too, so at 60 a
repository whose setup writes more than about 15 gigabytes needs a longer
`workspace.setup_timeout_minutes`. The message of a setup that ran out of time
names the rate.

**To switch the pace off again**, take the line out and restart the dispatcher.
It reads the rate only when it starts, and refuses a reload while the file adds,
changes or removes the line. A dispatcher from before this setting does not
start with a file that names it, so take the line out before you go back to one.

The pace needs no right beyond the unit's own `Delegate=yes`: it uses the freezer
of control groups v2 (Linux 5.2 or later) and the kernel's count of what a
process writes. Where the host lacks one of them, attempts are prepared at full
speed, and the journal says `preparation-pace-unavailable` once with the reason.
The pace covers what a preparation writes, not the agent's own work, nor other
programs on the disk. It makes long waits rarer; a slow disk can still have one.

## Publish what an attempt made

An agent must not be able to push, or to choose where its work goes. So a first
attempt ends with two files, a patch and the text of a pull request, and a
separate part of the dispatcher, the publisher, does the rest with a credential
the agent never sees. It checks both files against what the harness measured,
makes the patch one commit on the commit the attempt started from, pushes it as
the new branch `jig/issue-<number>-<attempt>` and opens one draft pull request
to the recorded base branch. The host names the branch; the name the agent proposes
is not used.

The publisher pushes only to the attempt branch in the bound repository. It
pushes to a branch that exists only in [a repair round](#repair-the-pull-request),
and it never discards a commit. Each of its steps is
recorded before it starts. It looks for a step that may have happened, and does
not repeat one. If it cannot find it,
[a person decides](#decide-an-effect-that-nothing-settles), and after "not
applied" the approved proposal is sent once more.

The publisher is part of the installed dispatcher. Its settings are one private
file (`chmod 600`), `publisher.json` in the dispatcher's directory:

```json
{
  "repositories": ["acme/app"],
  "tokenFile": "/home/builder/.jig/forge-token",
  "committer": { "name": "Builder", "email": "builder@example.com" }
}
```

`tokenFile` is a private file that holds one GitHub token, for repositories
of one owner. Give the token write
access to the contents, pull requests and issues of these repositories and
nothing else. The issues are for [the follow-up of a merge](#after-the-merge).
The publisher reads the file again for each request, so a timer can
[renew it](#renewing-the-github-tokens). `server`, such as `https://github.example.com`, names a GitHub Enterprise
server.

Repositories of several owners need a token for each owner, because a
fine-grained token or an App installation belongs to one owner. Name them in
`tokenFiles` in place of `tokenFile`, by owner in lower case:

```json
{
  "repositories": ["acme/app", "acme-labs/tools"],
  "tokenFiles": {
    "acme": "/home/builder/.jig/acme-token",
    "acme-labs": "/home/builder/.jig/acme-labs-token"
  },
  "committer": { "name": "Builder", "email": "builder@example.com" }
}
```

Each push, pull request and comment uses the token of its repository's owner,
and the publisher opens no other owner's file for it. Settings with an owner
that has no file, two owners with one file or one token, a file for an owner with no
repository, or one `tokenFile` for several owners are refused, and the dispatcher does not start.

### Send dashboard merges from this host

Dashboard merges are disabled by default. Give the dashboard owner the
`work.merge` capability with their GitHub login. The repository and branch
rules must allow a merge commit or a squash; a repository that allows only
rebase merges cannot send dashboard merges. Keep the method the repository
allows: a squash-only repository needs no policy change, and uses a dispatcher
with dashboard squash support. In `.config/jig.yaml` on the base branch, leave
`pull_requests.merge.method` unset or set it to `squash` for a squash-only
repository; an explicit method that GitHub disallows sends nothing. When both
methods are allowed, the dispatcher defaults to a merge commit. To select
squash there, first upgrade every dispatcher to one with dashboard squash
support, because an older dispatcher ignores the setting and sends a merge
commit, then set `pull_requests.merge.method: squash` in that file.

For installations without a Jig merge-check runner, set
`pull_requests.merge.check: none` in `.config/jig.yaml` on the branch that the
pull requests merge into. GitHub's required checks and Jig's existing readiness checks still
apply.

To enable Merge when ready, set `pull_requests.merge.when_ready: true` in
`.config/jig.yaml` on the pull request's base branch. The switch expires after
seven days and follows repair pushes the Hub can prove for that pull request.
It stands in the dashboard on the Merge page and in Work's details of an open
pull request that is not ready.

Add a `merge` object to the private `publisher.json`. Set `dashboardOrigin`
to the dashboard's HTTPS origin, `browserState` to the absolute path holding
its browser authentication state, and `frontSecretFile` to the absolute path
of the front's shared secret. On a host where no browser holds a dashboard
session, such as a server, set `"browserState": "none"`. Keep these paths and the merge token outside
agent workspaces, checkouts, and system mounts. The installed harness tests
that the files and origin are unreachable from the agent namespace. A missing
or stale report keeps new sends off.

Use the default `"identity": "app"` with a separate private `merge.tokenFile`
holding a refreshed GitHub App installation token. Give the App write access
to Contents and Pull requests, and read access to Checks and Commit statuses.
GitHub's own rules must hold the App back on the base branch: an active
ruleset that requires a pull request, with the App on no bypass list of any
ruleset that applies there. The publisher asks GitHub for the branch's rules
and for whether this App can bypass them. A check that only classic protection
requires beside a ruleset leaves the wish waiting: name it in the ruleset too.
For a branch without rulesets it
accepts classic branch protection with administrator enforcement and no bypass
allowances, which the App can read only with read access to Administration. A
missing or unreadable rule leaves the wish waiting.

For repositories of several owners, install a merge App on each owner, the
same one or one each, and name one file for each in `merge.tokenFiles`, in place of `merge.tokenFile`:

```json
"merge": {
  "tokenFiles": {
    "acme": "/home/builder/.jig/acme-merge-token",
    "acme-labs": "/home/builder/.jig/acme-labs-merge-token"
  },
  "dashboardOrigin": "https://jig.example.com",
  "browserState": "/home/builder/.jig/browser",
  "frontSecretFile": "/home/builder/.jig/front-secret"
}
```

Every request of a merge uses the token of its repository's owner. An owner
without a file, two owners with one file, and a file that `tokenFile` or
`tokenFiles` already names for publishing are refused, and the dispatcher does
not start. While an owner's token is unusable or equals another token, that
owner gets no merge and the others go on. A merge token file that an agent
could reach turns merging off for the whole host. The dispatcher's log says
`merge-ready` or `merge-off` with the owner and the reason, at the start and at
each change.

Every enrolled dispatcher host must report its isolation, or the Hub offers
no merge anywhere. A host that only runs agents gives that report without any
merge credential:

```json
"merge": {
  "send": false,
  "dashboardOrigin": "https://jig.example.com",
  "browserState": "none"
}
```

Its harness proves that an agent there can reach neither the dashboard's
origin nor `browserState`, and the host is never offered a merge. A token file,
`frontSecretFile` or `identity` beside `"send": false` is refused, and the
dispatcher does not start. Its log says `merge-isolated` or `merge-off` with
the reason. `browserState` is one directory: keep the state of every browser
on the host that holds a dashboard session under it, and put no copy of the
front's secret there. The host is trusted for that statement. Install a Hub that knows this report before you set it: an older
Hub refuses the report, and merging stays off. A host that sends merges beside
it needs the merge App, as for any second host.

For one dispatcher, one owner of repositories and one person with `work.merge`, the owner may set
`"identity": "publisher"` and omit `merge.tokenFile` to reuse the existing
publisher token. This setting gives up GitHub's branch rules as an independent
guard when the account can bypass them. The publisher requires GitHub to
report the exact comparison as `CLEAN` before a send.

The publisher makes a merge commit, or a squash where the repository or a
ruleset allows only that. A repository that allows both names its choice in
`pull_requests.merge.method` on the base branch. The confirmation in the
dashboard does not name the method. When no method is usable, for example
because the setting has another value or names one that GitHub does not allow,
nothing is sent, the request keeps waiting until it expires, and the
dispatcher's log says `merge-waiting` with the reason.

A dispatcher that leaves an offered merge waiting tells the Hub why with the
`waiting` step, once for each new reason, and the Merge page names the reason
and what a person can do. The reason stays until the merge goes on. The Hub,
the page and the dispatchers can be updated in any order: until all have it,
the page says In line.

GitHub closes an issue together with the merge, before a follow-up can read
what it still owes. So before a merge into the default branch, and again just
before the write, the publisher reads every open issue that the merge would
close: those linked to the pull request, and those that a closing keyword
names in a commit message that lands. The merge waits with `operator-steps`
when such an issue has the manual-operations label or an unticked operator
checklist, when `plan_epic.ops_check_command` is configured, or when the
configuration can't be read. That configuration is the base branch's, and for
an issue of another repository the one on that repository's default branch.
Replace the closing link with `Refs` to let the merge go on and leave the
issue open.

The merge App needs no access to issues for this. The publisher's own token
reads them, so it needs read access to issues on a host that sends merges,
and for an issue of another repository read access to that repository's issues
and contents. The merge waits with `issue-unread` for an issue that the token
can't read. A number in a commit message holds nothing when GitHub says that
the issue was deleted, or when it is above the repository's newest number.

Each press stays valid until its turn. When an earlier merge moves the base
branch, a waiting press is pinned to the new base and judged again there: its
head unchanged, checks green, review current and no hold. Until then it is not
offered. A new head, another base branch or a hold still end it.

GitHub's write pins the head. The publisher checks the base just before the
write and checks the parents on read-back: the base and the head of a merge
commit, the base alone of a squash. If the base moves between the read
and the write, read-back can detect it after the merge.

An unanswered send stays in Verifying. The publisher reads the pull request
and its merge commit to settle it. A contradictory result keeps that base
branch paused for a person. After checking the result on GitHub, a Hub
administrator can release the branch by running `jig hub resolve-effect CONFIG REQUEST_ID
--merge-contradiction --checked "what GitHub showed"`. This records the
acknowledgment and never authorizes another send for that wish.

A host that stops after the Hub admitted a send, and before GitHub took it,
leaves a wish in Verifying that GitHub never confirms. It holds the other
merges into its base branch. The dispatcher's log names its request ID as `merge-unconfirmed`.
A dispatcher never writes later than 25 seconds after the Hub admitted the
send; it checks the wall clock as well, so a host that slept does not send when
it wakes. When GitHub still shows the pull request open after ten minutes, and
the dispatcher that held the send has stopped or restarted since, the same
command ends the wish, and the person can press again.

Merges into one base branch go one at a time. After a merge the next request
needs a fresh read of the new base. If someone resets the branch to a commit
that a dashboard merge already replaced, its pull requests keep waiting for
fresh facts. Any new commit on the branch frees them, such as one merge on
GitHub.

A finished pickup or repair round publishes at once: the pull
request is where the change is checked, reviewed and gated by its merge. The
publisher waits for the owner of the host only when the change touches a
protected path: one in the fixed approval list that dashboard merges share
(`plugin/CONFIGURATION.md` § Publishing names it, including the `hooks/`
folders below `src/` or `app/` that it leaves out), or one matched by
`pull_requests.publish.protected_paths` in the committed `.config/jig.yaml` on
the branch the pull request goes into (the merge target, or the default branch
when none is recorded). List any scripts or action helpers that branch-push
workflows execute there too, and in `pull_requests.merge.protected_paths`. What a conflict round only takes over from the base
branch counts as none of its changes. When that key is absent from a readable
file, only the fixed list applies; when `.config/jig.yaml` is missing, a
symlink, unreadable or malformed, every changed file is protected. The policy is
checked again right before an unasked write.
`pull_requests.merge.protected_paths` guards merges only and does not gate
publishing. In either list, a quoted leading `!` excludes matching regular
files from the configured globs. Fixed protections and paths without reliable
regular-file evidence stay protected. `"approval": false` in the publisher's
settings disables the approval wait for those changes.

On the host, these commands show and approve what waits:

| On the host | What it does |
| --- | --- |
| `proposals` | Lists what waits: repository, branches, title, text, changed files, a command that shows the commit, and under `waiting` what it waits for, why and since when. |
| `approve <id>` | Approves exactly that commit and text. |

Both commands take the dispatcher's directory as `--state` when it is not the default.

After a restart, the dispatcher checks the remote branch for the exact
commit it pushed, approved or needing no approval, and finishes the original
attempt's draft while its lease is valid. It finds an accepted draft by a hidden mark from `publisher/mark-secret`.
Keep that file with the dispatcher's state. Work shows why recovery stops if
the branch is missing or points to another commit. A hold pauses publication
until release, and a stop or a lost lease ends it.

From Work, a result that waits lists the protected paths it changes and one
**Publish** button, which asks the host to publish that result. Before
pressing it, read the commit with the command that `proposals` prints on the
host. The dashboard records who published it and when. You can also stop the
attempt from Work. A press of **Publish** expires after an hour and during a
restore. A network interruption can delay delivery until the same
dispatcher reconnects. Restarting the dispatcher ends its waiting attempt.

To enable this, first install a dispatcher that understands the approval
event. Install the matching Hub, dashboard and front, then set
`"dashboardApproval": true` in the publisher's settings. Add the IDs of
verified dispatchers to `"dashboardApprovalHosts"` in the Hub configuration.
Verify each execution host's agent isolation covers the dashboard session,
front secret and access to the private dashboard before adding it. Until
every active dispatcher is listed, the Hub refuses dashboard approvals.
The Hub rechecks the list before admitting the push. You can still withdraw
a recorded approval if a dispatcher leaves the list.
The viewer needs a human dashboard sign-in with `work.read` and
`work.operate` scoped to the repository.

Set `"sourceInstanceClaimKeys": true` in the Hub configuration to have each
stored claim on a tracker issue name the source instance the issue belongs to.
It is off by default: the Hub reads claims in both forms, but a release from
before this setting refuses an offer that names the instance. Turn it on only
when you no longer need to return to such a release. Turning it off again
changes new claims only: the database and the recovery log keep the claims that
name the instance, and an earlier release can't open them. A Hub with two
sources of one kind refuses to start while it is off.

Set `"agentQuestions": true` in the Hub configuration and restart it to let
agents on verified hosts ask a person. A question already waiting can still
be answered with the switch off while the isolation proof holds. An agent that
works on an issue, or follows up on a merge, can then end its attempt with a
question. The Hub gives the try back, holds the work and takes the answer from a
person who may operate work in that repository; the next attempt gets the answer
as data. An issue's question no longer waits after two questions in a row, or
when the issue closes or its title or blockers change. An edited description
leaves it open. A follow-up asks twice at most in all, and nothing that happens
to its issue ends its question. After an answer that waits or leaves the next
step to a person, no follow-up starts until someone releases the hold, and Work
says why. Work also says so when no connected machine can read the answer. While
any active dispatcher is missing from the list, no host is told that its agents
may ask, and a question that arrives anyway counts as a failed attempt with its
words kept. The list does not expire: remove a dispatcher whose isolation you no
longer trust. A dispatcher and a dashboard of an earlier release neither send
nor show questions.

A person answers on the question's Inbox card, which says what each option does
before it is sent. The Hub takes the answer once, and an answer to a question
that ended is refused. To let agents ask, update the Hub and its front, then the
dashboard, then the dispatcher and harness of each host. Only then add every
active dispatcher to the list and restart the Hub. The same entry allows
**Publish** from Relay, so there is no list for questions alone. To stop
questions, take the list out and restart the Hub: agents are no longer told that
they may ask, and a question that waits cannot be answered until the list is
back. **Release** in Work frees such work without an answer.

You can publish a result that changes protected paths from Work on a phone or
computer. The paths appear above **Publish result that changes protected
paths**. A result with too many files or too much title or body text still
goes through the host's `approve` command.

While an attempt waits, a running dispatcher keeps its lease. Once the agent has ended and
the Hub has its result, the attempt no longer counts toward
[the host's `limit`](#several-agents-at-once). A `hub` or `forge` wait before
the Hub has the result still counts toward `limit`. Until the attempt ends, any
waiting attempt still counts toward the slots approved at the host's enrollment
([change a host's enrolled slots](#change-a-hosts-enrolled-slots)):

| It waits for | Until |
| --- | --- |
| `approval` | You approve in Work or run `approve` on the host, or stop the work. |
| `release` | Someone releases the hold on the work. |
| `hub`, `forge` | The Hub or GitHub answers again. The pauses between two tries grow to five minutes. A token that GitHub refuses, that has ended or that the host cannot read shows as `forge` too. With less than a minute left a token starts no write to GitHub. |
| `decision` | The owner settles a push, a pull request or a write to an issue that may have happened. |
| `evidence` | The Hub has read a new delivery about the issue. After two minutes the attempt ends as `refused`. |

The host reports the proposal, the tokens used and the end of the attempt to
the Hub with `work.result`. The Hub gives a repeated report the answer it gave
first. It keeps the report of an attempt that is already over, but that report
changes nothing about the work. An attempt that a person must look at ends as
`refused` and holds its work until someone releases it.

A comment on the issue while the attempt runs does not stop it. A change to the
facts the Hub keeps about the issue, such as its state, labels or assignee,
does until the agent has finished. The pickup label that follows a dispatch from
the dashboard does not. Once the result is proposed, another title, priority,
parent, label or assignee no longer keeps it from its draft pull request.
Closing the issue, a hold label, taking the pickup label off and taking a Linear
issue back from the assignee that the claim gave it still do.

A result that stops for one of these reasons ends its attempt as `refused`, and
Work names the reason: the issue was closed, got a hold label, lost its pickup
label or was taken back, Jig can no longer see it, a read of it failed, or the
repository's hold-label settings are invalid. A
hold or a stop of the work itself shows as such.

A changed description stops nothing. The host compares the description with the
one it read at the claim when it prepares the draft, and the draft's text then
begins with a line that says that it changed, and nothing of what changed. A
change that comes later, as while the result waits for an approval, is not
named. The host compares what an agent is shown, the first 32,768 characters.

## Start work by declared priorities

The Hub offers the issues that carry the
[pickup label](#offers-without-the-command) in the order of the
[priorities records](../../design/priorities-and-overview.md#one-priorities-record-each-level-whole).
A repository's record is `.config/priorities.yaml` on its managed base branch.
The Hub reads it inside the requests that list the open issues and name the
base, so it costs no extra request. Your own record goes on top:

```sh
bun main.js priorities hub.json --file priorities.yaml --weights weights.yaml
bun main.js priorities hub.json
bun main.js priorities hub.json --remove
```

The first command hands over an `individual` record, and with `--weights` the
weights of the lanes. The Hub checks both files before it keeps anything, and they
count from its next evaluation on. To change the record, raise its
`revision`: an older revision (`stale-revision`) and another record under the
same one (`revision-conflict`) are refused. Without `--weights` the kept
weights stay. After `--remove` any revision counts again. The last command goes back to the repositories' records and the
default weights. The setting survives a restart and a restore. An older Hub
ignores it.

The second command, and each of the others, prints what is in force: each
record with its revision, its objectives with the part of their lane that the
order over all repositories gives them, how many issues each one started since
Monday, 00:00 UTC, the holds of each repository, and under `problems` what does
not count.

The dashboard's **Health** page shows the same in its **Priorities** card, with
links to the started issues that your feed lists. An objective's percentage is
its part of the lane over all repositories, a lane's its part of the starts in
lanes. Under **Held** the card lists the holds and says that a dispatch of a
held issue still starts it. Only a viewer of the whole fleet whose grant covers
every repository that the Hub serves sees it, since the shares count over all
of them.

**The order.**

| Goes | What | Counted in a share |
| --- | --- | --- |
| First | Urgent issues of all repositories | No |
| Next | High bugs with an assignee | No |
| Then | Objectives, and other bugs with an assignee, by the weights of their lanes (`core` 50, `tactical` 25, `peripheral` 10, `bug-other` 15) | Yes, over all repositories |
| Last | Issues outside every objective, by the tracker's priority | No |

Within a lane, the objective that is furthest behind its share goes first,
whichever repository its issues are in. Where several records have objectives
in one lane, each record gets an equal part of it. An objective with nothing to
start lends its share to the others. A lane with
weight 0 starts nothing, and its issues wait with `lane-paused`. Each attempt
and each open offer of this week counts as one start. What a start earned the
`peripheral` lane stays as the weights of its time gave it. What the
`peripheral` lane was owed and did not get last week goes to it first this week,
for one week, counted under the records and issues as last read. A lane that had
nothing to start, not even an offer that no host took yet, does not catch up for
that time.

**No repository waits for long.** After four starts elsewhere, a repository
with ready work gets a turn. It waits at most one more start for each other
repository already due at the same time. The longest wait goes first. This
also applies to a repository without a record and takes precedence over
urgent work elsewhere. An open offer counts as a start. The Hub skips a
refused offer and tries the next issue in order.

**What belongs to an objective.** An issue that the objective names by its key,
one below an epic that it names, or one that carries a named label, itself or on
an epic above it. Labels count in any case, keys only as written. The first
objective of the record that matches counts. The Hub
uses the parents that it already stores. An issue below a parent that it never
read goes last and is named under `problems`, unless an objective names the issue
or a parent that the Hub did read. A bug is an issue with the label `bug`; the Hub does not read GitHub's
own issue type. `objective_bugs: true` under `repositories.<owner>/<name>` of
the weights leaves Medium and Low bugs in their objective.

**Your record governs each repository that it names**, by a selector or by a
reference to one of the repository's objectives. Every other repository keeps
its own record.

**Nothing stops for a broken record.** A repository's record that is missing or
broken orders nothing, and is named under `problems`: its issues go after those
of the objectives, by the tracker's priority. An objective
of yours that refers to it matches nothing until the record is repaired. An
objective may name a repository that no host may work in: nothing starts there,
its other issues do, and its share is lent. It counts from the moment that a
host with a [grant](#enroll-a-host) for that repository and issues of it exist.

**Holds.** The weights file may be the one of an earlier dispatcher, and its
holds count. Under `repositories.<owner>/<name>`, `unallocated: hold` keeps the
issues outside every objective from starting by themselves, and
`unallocated: { labels: [...], priority: high }` starts only those of them with
one of the labels and at least that priority. The Hub reads no issue types, so
it refuses `types`. `hold_bug_other: true` does the same for bugs outside every
objective that are not urgent nor an assigned High bug. A held issue waits with
`unallocated-held` or `lane-paused`, which says so. A `dispatch` of the issue
still starts it. A try of a dispatched issue that
[came back](#several-hosts) also starts past `unallocated-held`, while
`lane-paused` still holds it. The
answer lists under `unused` what the Hub has no use for, such as `accounts`.

## Take over a pull request

The Hub looks after the pull requests that its attempts opened, and leaves every
other one alone unless you hand it over. You can name one, for example one that a
person or a dependency bot opened, or
[list authors](#take-over-what-listed-authors-open):

```sh
bun main.js take-over hub.json example-owner/sample#12
```

From then on the pull request gets [repair rounds](#repair-the-pull-request)
and, after its merge, one [follow-up](#after-the-merge). Holds, stops, limits,
[approvals](#publish-what-an-attempt-made) and the repositories of each host
count as for the Hub's own. Its pushes go to the branch that the author named.

The Hub reads the pull request at that moment and prints its work ID, its
branch, the issue behind it, and whether this call `recorded` anything.
`waitsFor` says why no host could take its work yet. Repeating the command
changes nothing. A refusal records nothing and names the reason:

| Refusal | Why |
| --- | --- |
| `closed`, `fork` | It is not open, or its branch is in another repository. Jig pushes to no fork. |
| `base-branch`, `other-base` | Its branch is one that other work is merged into, or it goes into another branch than the [managed one](#configuring-the-sources). |
| `own-pull` | An attempt opened it, so the Hub looks after it already. |
| `several-issues`, `issue-unknown` | More than one issue may be behind it, or the Hub knows no issue in this repository by the name you gave. |
| `issues-unread` | GitHub did not list everything that it closes (the Hub reads up to 64), so work on one of those issues may run. Try again, or let it close fewer issues. |
| `already-claimed`, `publication-unsettled` | A host works on it or on its issue, or nobody knows how an earlier write for one of them ended. |
| `earlier-line-driven` | An earlier dispatcher drives it, or its record of that cannot be read. Stop that drive first. |
| `earlier-line-asked` | The label `drive` or `rearm` asks an earlier dispatcher to drive it. |
| `earlier-line-unread` | It has more than 2,000 comments, too many to know whether an earlier dispatcher drives it. |
| `not-found`, `source-unread`, `stale-evidence` | GitHub knows no such pull request, gave no usable answer, or it changed during each of three reads. |

The refusals of `dispatch` that concern the binding of the repository or the
quarantine hold here too.

**The issue behind it** is the one that the pull request closes, or the tracker
issue whose key its title or branch carries. Name another with `--issue`, by
`<owner>/<repository>#<number>` in the same repository or by its tracker key.
The same option corrects it later, while the pull request is open. The Hub does
not offer the issue, or another one of the repository that the pull request
closes, while the pull request is open or after it was merged. After
a close without a merge the issue is free again. Without an issue, the follow-up
comments on the pull request itself.

**A dependency bot** may rebase or recreate its branch while a round runs. The
push of the round is then refused, nothing is overwritten, and the next read
decides again at the new head. Many bots stop updating a branch once somebody
else pushed to it.

**With an earlier dispatcher.** Take the repository out of that dispatcher
before you hand its pull requests over. It does not know what the Hub took over,
and could start a drive or a second follow-up. The Hub reads its
records on the pull request at the takeover, before each offer, and once more
right before a push or a follow-up. While one of its drives runs, the Hub
neither offers nor pushes, and nobody can merge the pull request from the
dashboard. A follow-up that it claimed is never done again,
however it ended. The mark of a follow-up counts only from the owner, a member
or a collaborator of the repository, or from an app. With such a mark from
anybody else, the Hub leaves the follow-up to a person; delete that comment to
let the Hub do it. After a drive that stopped without saying so, the Hub waits
until the drive's own time limit has passed, at most four hours.

A host needs this release to get such work, and the Hub offers it to no other. To
end the Hub's work on a pull request, hold or stop it in Work, or give it the
label `jig:hold`. A held pull request can be taken over, and waits.

A Hub of the release before ignores the takeovers. When you go back to one, it
leaves those pull requests alone, and it can offer their issues again. The
takeovers count again once you return.

### Take over what listed authors open

To have the Hub take over pull requests without a command, list the logins of
their authors in the configuration, for each repository:

```json
{
  "owner": "example-owner",
  "ownerId": "501",
  "name": "sample",
  "repositoryId": "1001",
  "takeOverAuthors": ["octocat", "dependabot[bot]", "renovate[bot]"]
}
```

Nobody is listed until you do that. An app's login ends in `[bot]`; a person
with the same name does not count as the app. The Hub reads the open pull
requests of these authors as it reads its own, and takes one over once a repair
round would be due: a conflict, a failed required check, a change request or an
open review thread. Once the Hub takes a pull request over, it stays with the
Hub, also after you remove the login.

The Hub also follows up a listed author's merge when it never needed repair. On
startup and periodically, it looks for merges it may have missed in the last
seven days. Only merges into the managed base branch, after the Hub first
recorded the author as enabled, qualify. On upgrade, the first startup with
this behavior establishes the date for authors already listed. Removing an
author and restarting the Hub ends that period of eligibility. The pull request
and its issue can each hold or stop the follow-up. A follow-up marker on the
pull request that this Hub did not write also keeps it from being offered.
Right before the offer, and again before the host starts its agent, the Hub
reads the pull request and its issue once more. If it cannot read them, or
cannot see all their labels, it offers and starts nothing until a later read
succeeds. After a read that failed, such as for a spent request budget, it asks
again by itself once the wait is over, also when an attempt has failed by then.

The title or the branch of such a merge can name a Linear issue, such as
`ENG-42`, that the Hub has not read as an issue of the repository. This counts
for the teams that `teamRepositories` maps to the repository. The merge then
waits, since the pull request must not stand for itself. The Hub asks Linear for
the issue: again after ten minutes, and then ever more rarely, up to once a day,
also when Linear does not answer. Once it has read the issue, it follows the
merge up for that issue, and a hold on the issue counts. Work says which issue
the merge waits for, or which text could be such an issue as long as the Hub has
read no other one of that team. The log has `hub.pull-not-taken-over` with the
code `issue-unread`. If the issue does not turn up within seven days of the
merge, for example because it was deleted, a person follows the merge up. Text
such as `UTF-8` that is no key of the repository's teams stops nothing, once
Linear has told the Hub the keys of those teams. The Hub asks for them again
when a later merge has such text, so it notices a team whose key changed.

For a repository that a Jira project serves (`jira.projects`), text counts as a
key only when its prefix is already known for a served project: the configured
key, the project's present key, or the prefix of a key that a trusted read has
stored. All other text, including `UTF-8`, ordinary branch words, unserved
project keys, and never-read former keys, is ordinary text and never makes a
merge wait. A known key links a merge only by Jira's answer for exactly that
key, or by a single stored issue ID that a fresh read confirms; when Jira's
answer and stored reads name different issues, the merge waits. It also waits
when Jira finds the issue in a project that does not serve the repository; an
issue that moved to another project of the repository is linked there. Each key
is judged by itself so ordinary text beside a proven key never delays it. If a
Linear team and a Jira project of one repository share a prefix, an issue that
the Hub already read from one of them counts, and the other is not asked. Work
shows the awaited key, the last Jira result, and the next retry time; after
seven days without proof, the merge gets an Inbox card with the key and last
result that survives restarts until Stop clears it.
When Jira is disabled, its archived issues and wait records are ignored. The Hub
forgets a project's former key once it has removed the last read that names it
(a read that a newer one replaced goes after 28 days) and has started again;
such text is ordinary then.

Two Hubs on one repository [are not supported](#binding-a-source). When both list
the author of a merge with a linked issue, both can follow it up: the report of
a follow-up goes on the issue, and a Hub looks for the other's report only on
the pull request.

The Hub reads the pull request once more before it takes it over, and the checks
are those of the command. The log says `hub.pull-taken-over`, or
`hub.pull-not-taken-over` with the reason as `code` when that changes. The codes are
those of the table above, `held` when the issue behind it is held or stopped,
`no-work` or `other-author` when the last read shows that it needs nothing or
that somebody else opened it, `issue-unread` when a merge waits for the issue it
names, and `repair-full` when three or more taken-over
pull requests hold the repair places. Except for `repair-full`, which each look
checks again, the Hub tries a refused one again after ten minutes. For
`several-issues`, run the command with `--issue`. The Hub leaves a held pull
request alone.

Three repair places that taken-over pull requests share across all repositories
limit automatic takeover, not repair rounds. While three or more taken-over
pull requests hold a [repair place](../../GLOSSARY.md#repair-place), the Hub
pauses automatic takeover. While places remain, a look takes over due pull
requests in repository configuration order, the lowest pull request number
first in each repository, up to the free places; a refused one still uses a
place in that look. The round scheduler evaluates due
rounds of pull requests the Hub already looks after and offers each to an
eligible host according to the host's free slots for its stage and allowed
runners, whether or not the repair places are full. More than three taken-over
pull requests can therefore be under repair at once. You can still take over a
pull request with the command while all three places are held.

An open attempt on the pull request holds a place until it ends. So does one on
the issue behind it, as long as the pull request still goes into the base branch
it had at the takeover. A pending required check on the head or a pending check
of the reviewer holds one until it ends or the Hub hands the wait to a person.
Other pending checks hold none.

A due round holds a place when a host with a current grant for the repository
has asked for its feed in the last two minutes and supports taken-over pull
requests. If the repository limits its providers, that host also needs a runner
for the round that the policy allows. While the Hub cannot read the policy, no
due round or wait there holds a place. With such a host, a wait also holds a place while both the wait
itself and the last read are less than an hour old. When a required check
has yet to appear and is keeping a repair round from starting, the wait rule
applies. A pull request remains taken over when its
place frees and can take a place again when a host returns or a fresh read
shows a due round. A hold, a closed pull request or the round limit frees the
place after the active attempt ends.

When the limit blocks a due pull request from a listed author, Work shows why
each holder has its place. The log records `hub.pull-not-taken-over` with
`repair-full` for every waiting pull request, with the holders as `holder1` to
`holder3`. A look that finds the same waiting pull requests and holders logs
nothing more; a new waiting pull request or a changed holder set logs again. One
look logs at most 100 of them and the next looks log the rest, and a repository
that cannot be read leaves those already found to be logged.

A Hub of a release that does not know `takeOverAuthors` refuses to start with
it. Remove the field before you go back.

The [takeover suite](../../tools/packages/hub-takeover.test.ts) covers the
refusals, repeated and simultaneous commands, and a Hub that dies on either side
of the record. The [program suite](../../tools/packages/hub-takeover-program.test.ts)
runs the installed Hub and host from the takeover to the follow-up, and
[another](../../tools/packages/hub-takeover-rivals-program.test.ts) with someone
else who writes to the pull request.

## Repair the pull request

Review comments and failed checks on a pull request that an attempt opened, or
that you [handed over](#take-over-a-pull-request), get
a repair round: one more attempt, on the pull request itself. So does
[a conflict with the base branch](#resolve-a-conflict-with-the-base-branch). The
Hub offers a round for comments and checks as soon as both are true:

- An unresolved review thread, a change request or a required check that failed
  asks for it at the current head.
- Every required check and the reviewer of that head have finished, so that one
  round answers both.

When a managed pull request waits an hour for checks, its reviewer or evidence
about the head commit, Work shows what has timed out and Inbox asks a person
once. Jig keeps reading the pull request while it waits. A new head or a
change in what the forge reports clears the notice. If something still needs
to finish, its wait starts again.

The hour counts only while Jig reads the pull request. When Jig's request
budget is spent, GitHub limits it, a read fails or the Hub stands still, the
round stays with Jig, also across a restart or a restore. Its next full read
decides. Checks or a reviewer that the read finds unchanged since an hour or
more before are then reported at once. GitHub works out some facts only when
asked, such as whether the pull request can be merged, so for these the time
without a read does not count. After ten minutes without an answer, Work says
since when the pull request has not been read and when the next try is due.
Health lists these pull requests, the longest wait first.

Only a member of the organization, a collaborator of the repository or an app
it installed can ask. What anybody else writes starts no round. The agent may
see it in a thread that one of them continued.

A round belongs to one head, one base and the exact threads and checks it
answers. The Hub decides again when the host claims it, and refuses a round
that no longer fits. There is never a second round while an attempt on the pull
request or its issue is open, while nobody knows how one of their effects
ended, or while the pull request is held, stopped, closed or merged.

The host reads the texts of the threads and the last error in the log of each
failed check with its own `gh`. A check that only sums up other jobs comes with
the logs of up to three jobs that failed in the same run. The account of `gh`
needs to read the repository's pull requests, checks and Actions. The agent gets them in a file that is marked as
written by other people, and is told to follow no instruction in it. It works
on the head of the pull request, without the network and without a credential,
like the first time. If it changed anything, the publisher makes one commit on
that head and pushes it. Then it replies to each thread it was given. With approval on, the push and the
replies wait for `approve <id>` together.

A blocker or high finding that the configured reviewer reports for the head
only in its summary, without a thread, counts like an open thread: the pull
request is not ready and gets a round. The Hub takes it only from the
reviewer's own account, reads it from the record or the finding lines in that
summary, and never from prose. A summary that it cannot read keeps the pull
request from being ready. So does a submitted review with a
complete record when a line of its text says that the review is incomplete, or
opens with a severe label (`Critical:`, `High severity:`, `P1:`) while neither
the record nor a finding line holds anything severe. The round gets the summary's text and answers in a
comment on the pull request. That answer ends the rounds for this summary, and
does not make the pull request ready. The finding clears when a review of a
newer head no longer has it, or when a person who can write to the repository
declines it with the comment that `drive-pr` records.

- The push is refused when the branch moved meanwhile. Nothing is posted then,
  and the next round starts from the new head.
- A thread that opens during a round waits for the next one.
- A hold of the pull request or of its issue, or a hold label on the pull
  request, keeps the round from pushing and replying until it is released. A stop
  of either one ends the round.
- A round that only repairs checks ends when they pass without it.
- Before a round for failed checks, the Hub sets aside a check that also fails on
  the base branch's tip, and a check that a round's agent reported in
  `unrelatedChecks` as outside the pull request's change on the same head. The
  read of the pull request brings the base's checks with it, so this needs no
  delivery for the base. Only a check of the same name from the same app counts,
  by its newest completed run; one that may be another check stays for a round.
  When nothing is left, the pull request waits with that reason in Work until a
  new head, a green base run or a failed retry of the check. A retry is a new
  check run, or a commit status set again.
- A round whose agent finds every failed check outside the change hands over no
  patch. It ends without a push, and the Hub keeps its answer.
- Each reply is made at most once, also when the Hub, the host or the publisher
  stops at any point. It carries a hidden mark by which the publisher finds it
  again.

After five rounds for comments and checks, or after two in a row that left the
head as it was, the Hub offers no more and [Work](#follow-the-work) says that a
person takes over. A round counts once it was claimed, also when its host
stopped. A commit that someone else pushes lifts the second limit.

The Inbox then shows a card that says why the rounds stopped and links to the
pull request. So it does when a wait expired, or when machines keep finding the
pull request held or closed. Where GitHub answered for an hour without the
evidence a round needs, the card says that Jig could not read enough of the pull
request and since when. Where a conflict waits for a machine or for its update,
the card says that instead. A person whose grant allows `work.read` and
`work.operate` on the repository has two answers there, and a service has none:

- **One more round** makes exactly one more round due at the head the card
  shows. The Hub first reads the pull request again, and offers the round only
  after a read that began after the press shows that the head still needs one.
  After the round limits or refusals by machines, the request waits for that
  read, however long reads fail, and Work says since when the pull request has
  not been read. After an expired wait, the card is back an hour after the press
  unless a read has shown something else. In both cases a card also comes when
  the answers lack evidence for an hour. The Hub refuses the press once the
  head, the newest attempt or the state has changed, while an attempt runs, and
  while nobody knows how an effect ended. The start of that round, another head,
  the end of the pull request or a stop ends the request for good, also when the
  earlier head comes back. A round that a machine gives back before its agent
  starts is offered again for the same request. The third such release in a row
  ends the request, and the card is back. Releases because GitHub showed the pull
  request held or closed are counted apart, and those for an account without
  budget not at all. A request that started no round ends after 28 days.
  Until then an offer that no machine claims in time is made again. A card of an
  expired wait on reads has the button, although the checks of the head may
  still run: the checks did not finish in time, the reviewer did not report in
  time, or Jig could not read enough of the pull request. There the press starts
  the wait anew, and the card is back after an hour. A card of a wait that only
  a change from outside ends has no button: the failed check also fails on the
  base branch, it is outside the change, or a machine refused the head and base
  as moved. Any other card has it only while one more round could start.
  Work and the pull request's pages say for a day what came of the press: the
  round waits for a read or for a machine, has started or has ended, what came
  before it, or that it ended without a start. Whoever may read the pull request sees it, also after a
  reload.
- **Stop here** stops the pull request. The Hub starts no more work on it and
  does not merge it. Work shows the stop, and a person releases it there. The
  release alone starts no round beyond the limits, also when somebody had asked
  for one more before the stop.

The Hub keeps both as requests in the name of the person, so they outlast a
restart and a restore. The card leaves the Inbox once the Hub reads that the
pull request was merged or closed, wherever that happened.

In repositories named by `resolveThreads` in `publisher.json`, the publisher
resolves a thread when the round reports it as fixed, the fix is on the branch,
and the round has replied. A thread that was only answered, declined, or left
for a person stays open.

```json
{
  "repositories": ["acme/app"],
  "resolveThreads": ["acme/app"],
  "tokenFile": "/home/builder/.jig/forge-token",
  "committer": { "name": "Builder", "email": "builder@example.com" }
}
```

A thread that somebody wrote to meanwhile stays open. When a reply is refused,
the attempt ends as `failed` and keeps what the agent proposed, as above.

The host carries out rounds only for a branch that the publisher named, or for a
pull request that was handed over. The Hub
offers a round as it offers an issue, to the host of the pull request's last
round while that host may take it.

### Resolve a conflict with the base branch

Once GitHub says that the pull request conflicts with its base branch, the next
round resolves that conflict and nothing else. It comes before review comments
and waits for no check, because GitHub runs no `pull_request` workflow on a pull
request it cannot merge. While GitHub is still working out whether there is a conflict, the Hub
offers no such round. It belongs to exactly the two commits that conflict.

The harness starts the merge inside the agent's isolation and leaves the
conflicts to the agent. The agent keeps what both sides intended, regenerates
generated files with the repository's own command, and runs the checks that can
run there. It reports what it is unsure of, and proposes nothing when a conflict
needs a person's decision.

The publisher makes the commit itself, as one merge of the base commit into the
head of the pull request. It merges the same two commits again and compares. It
publishes nothing when:

- a conflict marker is left that neither side had;
- a file without a conflict is back to what the pull request had, which would
  undo work that is already on the base branch;
- the branch or the base branch moved before the push, or the pull request goes
  to another branch now. The Hub then reads the pull request again. If the new
  base conflicts too, that is a new round, and if it does not, none is needed.

A push never overwrites a commit on the branch. The base branch is read just
before the Hub admits the push, so one that moves in that moment leaves a merge
of the commit before. That merge is valid, and the next read shows whether the
newer base conflicts.

`proposals` shows what differs from Git's own merge. `merge` is `conflict` for a
file that Git left in conflict, `outside` for any other file that the agent
changed, and the change `=` means that Git's version was kept. `side` says that a
file in conflict is exactly the version of the `branch` or of the `base`, so
what the other one changed in it is gone. `body` is what the agent says of its
work. With approval off, nobody is shown this before the push. The message of
the merge commit gives the number of files `outside` and of files with a `side`.

Conflict rounds have a limit of five of their own. A busy base branch cannot
start agents without end, and leaves the rounds for comments and checks alone. A
round that a newer base overtook does not count toward the two in a row that
left the head as it was.

## After the merge

Jig never merges. The Hub reads each pull request that one of its attempts
opened or that was [handed over](#take-over-a-pull-request), also after it was
down, and records once how it ended:

- **Merged.** The issue is settled with the merge commit, and nothing offers it
  again by itself. A later revert does not change that. If the issue is still
  open once the follow-up below is done or was left to a person,
  Work says that the rest is still open and keeps the issue on the dashboard. A
  person may then grant one more attempt with **Resume the rest** in Work or
  `jig hub work retry`. It starts by a dispatch, or by itself if the issue has
  the pickup label. A service token cannot grant it. After the merge of a pull
  request that was handed over, a person dispatches the issue. After a
  [listed author's](#take-over-what-listed-authors-open) merge, a person may also
  resume the rest if an earlier attempt was given back unused. That attempt is
  still available, so the request only records that the rest is wanted, and Work
  says how to start it. It starts as it would without the request: by a dispatch
  or the pickup label, also while the follow-up of another listed author's merge
  is due. The request itself never goes ahead of such a follow-up.
- **Closed without a merge.** Nothing more happens by itself. A person may grant
  another attempt with `jig hub work retry`, and then dispatch the issue again.
  A retry pressed while the Hub still records the close waits for that, for up
  to three seconds. After that it answers `hub-busy`, and the same press works
  a moment later. A dispatch after a granted retry waits the same way.

The issue and the pull request say so in Work and Merge, and where the follow-up
stands.

A merge is owed one follow-up. The Hub offers it under the pull request's ID as
`followup.execute`, to a host chosen as for a round. It is an attempt like
the others. The host claims it, and the agent reads the merged code, the issue
and its latest comments in isolation. The Hub reads up to 40 open and resolved
review threads under its GitHub budget. Each thread includes the author and
text of the opening comment and latest reply, capped at 2,048 characters each.
The agent treats that text as evidence. If the list is unavailable or exceeds
the limit, the agent reports that it could not settle the deferrals.

The publisher writes the result automatically, also when `publisher.json` says
`"approval": true`, because that setting no longer covers follow-ups. To require
approval for every follow-up, set `"followupApproval": true` in the host's
`publisher.json`. Add it only after the host's upgrade, and remove it before you
go back: an older publisher refuses a settings file with a name it doesn't know.
A follow-up that waited for approval ends with the old process. The Hub then
offers it again as one of its three tries, and the new host writes it unasked.
Then `proposals` lists the texts under `followup.writes`, and `approve <id>`
releases them. The publisher makes these writes in order:

1. It files one issue for everything that the change left for later. On
   Linear it files the issue in the source issue's team, in a triage or
   backlog state, unassigned, with no pickup label, and related to the
   source issue; the comment links to it. When Linear refuses the filing,
   the comment lists what was left and the result says why.
2. It comments on the issue.
3. It closes the issue, when the agent found its criteria met and nothing about
   the issue blocked. It leaves the issue open when the pull request says only
   `Part of` it, was merged into another branch than the recorded base, or when
   somebody reopened the issue after the merge.

An issue that still owes a step outside the code doesn't close. The publisher
moves it to the repository's `ops_pending` state, and the comment lists what is
owed. It reads the rules from `.config/jig.yaml` on the managed base branch:

- For a proposed close, the issue's own evidence decides first: the label
  `issue_tracker.labels.manual_ops`, an unticked box under the issue's
  `Operator Checklist` or `Manual Steps` heading, or labels or a description
  the tracker did not show means a step is owed. An issue that owes no step
  closes without asking a configured
  [`plan_epic.ops_check_command`](../../plugin/CONFIGURATION.md); where a step
  is owed, the command decides, and only a complete answer with evidence
  permits the close. The publisher checks again before handing over the write
  and revises the proposal if the issue now needs to wait. It reports the
  answer's status and discards the raw output, including evidence and
  diagnostics. The host runs the command in an isolated checkout of the
  managed branch without network access.
- When no command is configured, the label `issue_tracker.labels.manual_ops`
  or an unticked box under the issue's `Operator Checklist` or `Manual Steps`
  heading keeps an issue that owes a step open. The publisher reads both
  again before closing.
- When the agent already asks to park the issue, the publisher can park it
  directly and explain what is owed.

On GitHub, the Hub authorizes the parking labels from its own read of the
managed branch. The publisher adds the destination label, removes the other
configured state labels and checks that the issue shows the whole move. On
a Projects board the issue stays where it is, open and with the comment.
Linear issues move to an open `ops_pending` state or fall back to an open
`in_review` state. When the configuration can't be read, the issue stays
open. Update the Hub before its hosts so it can admit the parking and
explanation effects.

GitHub honors closing keywords in pull request descriptions when the pull
request targets the default branch. The follow-up leaves already closed
issues as it finds them, so use `Refs` for an issue that still owes a step.
A merge from the dashboard waits while it would close such an issue
([dashboard merges](#send-dashboard-merges-from-this-host)).

The agent has read text of strangers. So in what it writes, a mention notifies
nobody, only links and references into the repository itself work, and hidden
text shows.

For this the token also needs write access to the issues of the repositories.

`followup.leftOut` names what the agent asked for and the publisher does not do:
changing an assignee or labels, reopening an issue, or writing to any other
issue. It also says what the agent did not settle. The attempt's result in Work
repeats it. The labels of a filed issue are only suggested in its text, because one
of them could start work on it. Epics, a release and checks on the running
product are not part of a follow-up, and stay with a person.

When the branch that took the merge also holds its revert, the issue stays open
and the comment says why. The publisher looks again just before it closes. A
revert that comes after the comment shows in the result of the attempt.

A hold or a stop on the pull request or on its issue, or the issue's label
`jig:hold`, keeps the follow-up from starting or writing. When an attempt fails, the Hub offers
another one, three in all. Then a person takes over, or asks for one more with
`jig hub work retry pull:<forge>:<repository ID>:<number> --expected-revision <revision> --key <key>`.

An attempt that something outside cut off costs no try: its host stopped or
died, its lease lapsed, or its evidence could not be read before its deadline.
Only the first of such ends in a row is free, and each later one costs a try, so
the last try is offered once more and not for ever. Six attempts are the most
that one merge gets by itself with an agent. Twelve attempts in a row that end
before an agent starts also bring a person.

A finished follow-up waits while its evidence cannot be read, for example
because the request budget is spent. Each single look stays unchanged: the same
reads in the same order, four seconds for each call and five seconds for the
worker's wait. When a look ends unread—a call over four seconds, a spent
budget, an unreachable Hub, unreadable threads, or no answer within five
seconds—the worker keeps its finished result, drops any late answer by its
question's ID, and asks again up to ten times across the time left before the
attempt's deadline, keeping its place on the host meanwhile. The Hub then
writes the result once. Evidence that did change (stale revision, hold, or
close) is still refused and never asked again. When the evidence stays unread
until the deadline or after ten looks—including a source that stays slower than
five seconds in all for the rest of the run—the result is lost and the
follow-up is offered again after the wait. Update the Hub and its hosts for all
of this: with an older one on either side a finished result can still be lost.

When a request limit of Linear or GitHub keeps the agent from starting, the
host gives the attempt back at once and names the time when the limit ends. The
Hub keeps that time, for at least a minute and at most a day, and offers the
follow-up to no host before it, also after a restart or a lapsed lease. Such an
attempt costs no try, and Work says until when the follow-up waits. Update the
Hub before its hosts: an older one gets the lease back without the time.

Every comment and filed issue carries a hidden mark of its merge, so another
attempt does not write it again. The marks need `publisher/mark-secret` in the
dispatcher's directory. Keep that file when you move the host. A filed issue
counts only if the publisher's own account wrote it, so somebody who copies a
mark into an issue changes nothing. If you give the publisher another account,
issues that the earlier one filed no longer count. The publication
record and terminal result show which writes landed and link to them. To undo
a close, reopen the issue in its tracker. The Hub records the close against
the merge and will leave the reopened issue open for that merge.

The installed walkthroughs cover a
[squashed merge while the Hub is down](../../tools/packages/after-merge.test.ts)
and a merge that is seen again, a
[host that dies](../../tools/packages/after-merge-kills.test.ts), a
[stop and a revert](../../tools/packages/after-merge-stops.test.ts), and a
[pull request closed without a merge](../../tools/packages/after-merge-stops.test.ts).

## When work stops

A pickup, a repair round or a follow-up can stop in the ways listed here. Each
has one of these recoveries:

- **goes on**: the Hub offers the work again by itself. On a pull request,
  another agent then looks at what is wrong.
- **N tries, then a person**: it goes on until N tries in a row ended this way.
  Then the Inbox tells a person. Other endings can count toward the same N: on
  an issue, a lapse and a shutdown share one returned try, and on a repair
  round any two rounds whose agents started on one head reach a person,
  however each ended. On a follow-up, the first of the endings in a row that
  something outside caused is free: a lapse, a shutdown, or evidence that could
  not be read. A follow-up that goes on also reaches a person after twelve
  attempts in a row that started no agent.
- **a person**: the Inbox tells a person at once.
- **Work only**: Work says why it waits, and nobody is told.

[A test](../../tools/packages/hub-stop-recovery.test.ts) makes a Hub go through
the endings and compares what it does with these tables. It fails when the Hub
gets a new way to stop that is not listed.

### How an attempt can end

These endings came before an agent started:

| Ending | What happened | An issue | A repair round | A follow-up |
| --- | --- | --- | --- | --- |
| `released:refused-before-launch` | Its machine refused to start it | a person | 3 tries, then a person | 3 tries, then a person |
| `released:host-shutdown` | Its machine shut down | 2 tries, then a person | 3 tries, then a person | 4 tries, then a person |
| `released:lease-lapsed` | Its machine went away | 2 tries, then a person | 3 tries, then a person | 4 tries, then a person |
| `released:tracker-rate-limited` | A request limit kept it from starting | goes on | 3 tries, then a person | goes on |
| `released:source-ineligible` | Its machine found the item held or closed | 3 tries, then a person | 3 tries, then a person | 3 tries, then a person |
| `released:runner-budget-exhausted` | The agent's account had no budget left, or [may not pay](#whose-accounts-may-pay) | goes on | goes on | goes on |
| `released:runner-tool-unavailable` | A tool that the agent needs was missing | a person | 3 tries, then a person | 3 tries, then a person |
| `released:stopped` | Its machine was told to stop | a person | 3 tries, then a person | 3 tries, then a person |

These came after its launch was recorded:

| Ending | What happened | An issue | A repair round | A follow-up |
| --- | --- | --- | --- | --- |
| `failed` | The agent or the publisher failed | a person | 2 tries, then a person | 3 tries, then a person |
| `aborted` | The attempt was broken off | a person | 2 tries, then a person | 3 tries, then a person |
| `refused` | The machine refused to publish the result | a person | a person | a person |
| `asked` | The agent asked a question; one on a repair round cannot | a person | 2 tries, then a person | a person |
| `released:host-shutdown` | Its machine shut down | 2 tries, then a person | 2 tries, then a person | 4 tries, then a person |
| `released:lease-lapsed` | Its machine went away | 2 tries, then a person | 2 tries, then a person | 4 tries, then a person |
| `released:tracker-rate-limited` | Its evidence could not be read before its deadline | a person | 2 tries, then a person | 4 tries, then a person |
| `released:runner-budget-exhausted` | The runner found no budget on its account | goes on | 2 tries, then a person | 3 tries, then a person |
| `released:runner-tool-unavailable` | The runner missed a tool | goes on | 2 tries, then a person | 3 tries, then a person |
| `released:stopped` | Its machine was told to stop | a person | 2 tries, then a person | 3 tries, then a person |
| `released:superseded` | Other work took its place | a person | 2 tries, then a person | 3 tries, then a person |

`completed` and `released:completed` end finished work, and so does `published`,
with which the Hub ends an attempt on an issue whose machine opened the pull
request and stayed away for an hour after the lease ended. The tries of a repair
round are those on one head, since a new commit starts the count again; for a
conflict round a new base commit does too. Five rounds of a kind reach a person
on any head (`round-limit`). For `released:source-ineligible`, a repair round
and a follow-up start the count again once one of Jig's own reads shows the hold
or the close.

While a person's stop is in force, nothing starts and nobody is told, until a
person releases the stop.

The column "An issue" also holds for an issue that a person dispatched and that
has no pickup label.

An attempt that handed in its result has not ended: it keeps its work until its
machine publishes the result. When that machine stays away, the Inbox tells a
person an hour after the lease ended. Nothing else starts until a person stops
the work and releases the stop.

### What a repair round can wait for

| Reason | What ends the wait | Recovery |
| --- | --- | --- |
| `working` | The attempt that runs now ends | goes on |
| `unsettled` | It is known how an earlier write ended. The Inbox asks a person when the Hub cannot find out | goes on |
| `evidence` | GitHub answers a full read of the pull request | an hour, then a person |
| `checks` | The checks of the head finish | an hour, then a person |
| `reviewer` | The reviewer of the head finishes | an hour, then a person |
| `reviewer-silent` | The reviewer reports again. Health shows it, and a push can tell a person | goes on |
| `earlier-line` | An earlier Jig release lets go of the pull request | goes on |
| `base-red` | The check passes on the base branch, or the head changes | an hour, then a person |
| `unrelated-check` | The check runs again, or the head changes | an hour, then a person |
| `comparison-refused` | The head or the base changes | an hour, then a person |
| `conflict-gone` | The head or the base changes | an hour, then a person |
| `round-limit` | A person takes over after five rounds of a kind | a person |
| `no-progress` | A person takes over, or somebody pushes a commit | a person |
| `refused-at-source` | A person takes over, or somebody pushes a commit | a person |
| `wait-expired` | A person takes over, or a read shows that something changed | a person |

For `base-red` and `unrelated-check` the hour counts for one head, one base
commit and one run of the check. For `comparison-refused` and `conflict-gone` it
counts for one head and one base commit. A change of any of them ends the wait
and its card. A check that is red on a base branch gets one card,
however many pull requests of the repository wait for it.
The card says what waits and what ends the wait, and that nothing is wrong with
the pull request itself as far as the Hub knows.
The Inbox names the other pull requests that only wait for such a check in one
list below the cards under *Tasks*, and not under *Decisions*. One that also
waits for a person's decision or for requested changes stays under *Decisions*,
and so does one whose facts from GitHub are out of date, until Jig has read it
again.

A person is told only while Jig's last read still speaks for the pull request.
While Jig cannot read it, the round stays with Jig and nobody is told. When its
reads have failed for ten minutes, Work says so and Health lists the pull
request. The next full read decides, and a wait other than `evidence` that it
finds unchanged since an hour or more before reaches a person at once.

### What else can hold a repair round back

| Reason | What ends it | Recovery |
| --- | --- | --- |
| `due` | A machine takes the round that is due | goes on |
| `machines-outdated` | A machine that can check a conflict with an older base commit first takes the round. Whoever runs the machines updates one | goes on |
| `stop` | A person releases the stop in Work | a person |
| `hold` | A person releases the hold in Work, or it ends by itself | goes on |
| `hold-label` | A person takes the hold label off the pull request | a person |
| `hold-policy` | A person repairs the hold labels in `.config/jig.yaml` | a person |
| `other-base` | A person sets the old base branch of the pull request again | a person |

What holds a round back for an hour or more, by this table or the one before,
stands in Work and on the pull request's pages. One sentence says the reason,
since when, and who can end it and how. The time counts from the read that first
showed the reason, for one commit and one newest attempt, and it outlasts a
restart. For up to an hour after the last change of the machines, such as one
that leaves or an older one that connects, Work and the Inbox can still name
missing evidence from GitHub where a conflict in fact waits for a machine. A
hold or a stop is named so only where the pull request asks for something. Where
the Hub knows why no machine may take the round, such as providers it cannot read
from `.config/jig.yaml`, the sentence says that instead. A round that runs says
that itself, and so does a pull request that Jig cannot read.

### The input of a failed run

To check later whether a failure was a flake or a real bug, you need what the
cause was judged from. A host's dispatcher keeps both, in private files on that
host alone:

| Failed | Its cause | Its input |
| --- | --- | --- |
| A check that a repair round worked on | The agent's summary, and the checks it found outside the change | The extract of each failed check's log, the change, and the failed tests that the logs name |
| An agent that was refused, ended without an answer or ran out of time | The code and the reason | The end of what its harness wrote to standard error, the commit it started from, and the failed checks of a repair round |

The change is its two commits with the diff, or the diff's statistics when the
diff is larger than 16 KiB. A run that the host or a person stopped is no
failure and leaves nothing. Neither does one whose dispatcher was killed.

- **Where:** the causes are in `<instance>.failures/` in the dispatcher's
  directory, and the inputs in `inputs/` below it. Neither is sent to the Hub,
  a pull request or an issue. `failures --config <file>` prints them together,
  with the input's file and the time until which it is kept.
- **How long:** an input is deleted after 90 days, within an hour or so while
  the dispatcher runs, and its cause stays. Set `"failureInputDays"` in the
  host's configuration, from 1 to 3650. It also counts for inputs that are
  already there. Before rolling back to an older dispatcher, remove the field:
  an older one rejects it.
- **Size:** one input takes at most 64 KiB. What was shortened says `cut`.
- **What is removed:** every value of the runner's sign-in, tokens and keys of
  known shapes, values named as a password or a token, and email addresses.
  Names stay: the name of a variable in a sign-in file, and the places of the
  host's private files that it passes on to an agent. The text is then searched
  once more for any part of the sign-in, also broken over lines, cut into
  pieces or encoded. A text that may still hold one is dropped whole, and
  `dropped` says so. When the sign-in cannot be read, no text is kept. A secret
  of an unknown shape that the runner was not given, such as one that a
  repository's own test prints, is not recognized.
- **A proxy's address** (`ANTHROPIC_BASE_URL` and the other `…_BASE_URL`
  variables): its host stays in a kept text. Each part of its path that could
  be a key counts as a credential and is masked, and a text that may still hold
  one is dropped: every part of 8 signs or more but lower-case words of at most
  15 letters joined by `-`, `_` or `.` (such as `anthropic-proxy`). So do a
  login, a query and each of its values, and a fragment, which the host refuses
  in an address anyway. A key in the host's name, one made of such words alone
  and one in parts under 8 signs are not recognized: give a proxy its key in
  the sign-in's token, not in the address.

### What a marked issue can wait for

| Reason | What ends the wait | Recovery |
| --- | --- | --- |
| `pending-offer` | A machine claims the offer, or a new one replaces it | goes on |
| `active-lease` | The attempt that runs now ends | goes on |
| `capacity-limit` | A machine that serves the repository has a free slot | goes on |
| `not-ready` | The Hub reads the issue again | goes on |
| `missing-base-sha` | The Hub reads the base branch again | goes on |
| `hub-down` | The quarantine after a recovery ends | goes on |
| `blocked-by` | The issues that block it are closed | goes on |
| `lane-paused` | The declared priorities let its lane start again | Work only |
| `unallocated-held` | A person dispatches it, or the priorities name it | Work only |
| `held` | A person takes the hold off, its time ends or the silent reviewer reports again | Work only |
| `stopped` | A person releases the stop | Work only |
| `not-for-pickup` | A person does it, or takes the label off | Work only |
| `not-enrolled` | A person binds the repository or the team | Work only |
| `not-granted` | A machine whose grant names the repository connects | Work only |
| `budget-exhausted` | A person grants another try | a person |

## Let a viewer in

A person, a command line or a service sees nothing until an administrator
grants it a scope. The grant names the repositories and the closed list of
[capabilities](../../design/hub-protocol/catalog-identity-and-sources.md), and
every session and token of the viewer stays within it:

```json
{
  "capabilities": ["work.read", "work.operate"],
  "repositories": ["acme/app"],
  "fleetScope": "none"
}
```

```sh
bun --no-env-file --no-install main.js allow hub.json \
  front:alice@example.com --scope viewer.json
bun --no-env-file --no-install main.js token hub.json \
  front:alice@example.com --class human-cli
```

Retry, hold, release and stop ask for `work.read` and `work.operate` in the
repository of the work, on the page, with a token, from an agent and from a
chat. So do starting work, publishing and answering a question. With
`work.operate` alone each of the four is refused, in the same words for work
that exists and for work that does not. The repeat of a recorded request takes
both rights again before it gets its receipt, from a chat too. The page offers
the four only on work of a repository where the person has both.

A name starts with `front:` for someone the front verified, and the rest is
the identity as the front reports it. A service is `service:` and a name of
your choice; it only reads, whatever its scope says. The Hub lists a viewer by
this name and by its principal ID, which has no special characters: `@` appears
there as `:40`. The commands take the name.

Grant `work.merge` explicitly to a human by adding it to `capabilities` and
setting `forgeLogin` in the scope file to their GitHub login. The login is
recorded with the grant. A person with another login for some repository owners
names one for each owner in `forgeLogins` instead, in lower case:

```json
"forgeLogins": { "acme": "alice", "acme-labs": "alice-labs" }
```

Each `forgeLogins` value must be 1–39 characters long and use ASCII letters or digits, with single hyphens allowed between them, so a login such as `alice_acme` is refused.

The login for an owner also says which review requests in that owner's
repositories are the person's, and so stand in their Inbox. With several owners
and no login here, those requests are only in Work.

A merge is asked for, checked and recorded under the login for the owner of its
repository, and that login needs write access there. With `work.merge`, an
owner of the scope's repositories without a login is refused. Another login for
an owner ends the merges asked for under the old one. Upgrade dashboard readers before granting the new
capability. Existing grants keep their original capabilities on upgrade. When
adding the capability to an existing grant, include all the scope values the
person should keep. No token takes `work.merge` or `fleet.admin`.

#### A token for an agent

Give each agent a token of its own that names only what the agent needs:

```sh
bun --no-env-file --no-install main.js token hub.json \
  front:alice@example.com --class human-cli --label "nightly report" \
  --capability work.read --repository acme/app --hours 8
```

Repeat `--capability` and `--repository` for more. Without `--capability` the
token gets everything the viewer has, except what no token takes, `hub.export`
([an export](#an-export)) and `teams.configure`
([setting up teams](../../docs/runbooks/teams-with-an-agent.md)), which are only
in a token that names them.

The command prints a narrow token only after the running Hub has shown that the
token holds no more than you asked for. A Hub of an earlier version makes a wide
token instead, as between an update and its restart. Then the command ends that
token, does not print it, and fails with `token-not-narrow`. If it cannot end the
token, it says so and names the token's ID: run `revoke hub.json token <token ID>`
once the Hub answers.

If you stop the command before it answers, or it loses the Hub's answer
(`hub-unreachable`), look in `viewers hub.json` for a token with your label and
revoke it: it can live for up to 24 hours, though nobody was shown its secret.

`POST /feed/api` describes every call that a token can make, as OpenAPI 3.1,
and answers any valid token. `jig hub api` prints it.

This command always makes a token for a program, and cannot make one for an
agent that a person talks to. Only the person can, in the dashboard: *Used by*
in *Jig tokens* has the choice *An agent I talk to*, and *Let it create topics*
opens the topics that the token creates. Both are off until you choose them. The
agent then works with
[`jig topic` and `jig decision`](../harness/README.md#topics-and-questions).

A topic closes to its agent when the token ends, after 1, 8 or 24 hours. To let
the work go on, make another token for an agent and choose the topic under
*Topics it goes on with*. The list shows your own open topics by title, the last
changed first, and nobody else's. It has at most 100 and says when there are
more. One token takes up to 50. The new token opens the topics that you chose
and those that it creates, and no other topic of yours.

While an agent [waits for your answers](../harness/README.md#how-a-wait-ends),
the Hub holds one request of its session for up to 30 seconds at a time. It holds
32 of them at once and 16 for one person. The others are answered at once and ask
again after 30 seconds, so every session gets its answers. To end a wait, revoke
the token: the Hub ends a held request at once and tells the session nothing of
the topic.

Give the Hub a new signing key only when no agent is in the middle of a write.
Every topic is then closed to the tokens made before, so make new ones and choose
the topics again. A *create* that a session sends again after the change makes a
second topic.

A refresh keeps these terms and adds nothing to them. A token that an
administrator made, a service's token and one from before this choice existed
are a program's. So is a token that an earlier version of the Hub refreshed. To
get the right, make a new token. The list says which token is for an agent and
which is for a program. A front of an earlier
version leaves that out, so the dashboard revokes a new agent's token
at once and says that Jig needs an update. Update the front with the Hub.

#### An export

A token made with `--capability hub.export` can copy what its viewer may read,
with [`jig hub export`](../harness/README.md). Neither the viewer's grant nor a
token gets that right unless you name it. This one copies work, attempts and
results:

```sh
token hub.json front:carol@example.com --class human-cli \
  --capability work.read --capability fleet.read --capability hub.export
```

`usage`, which has the tokens and the cost, and `health` also need
`--capability health.read`. Without it, the first and the last line of the copy
say that usage was withheld. `settings` and `teams` need `teams.configure`
with `fleet.read` or `health.read`, on a token of a viewer with the whole fleet.

[What an export holds and leaves out](../../design/hub-two-people.md#the-export)
is decided field by field. A repository is in it only while its viewer may both
read and export it, also with a token from before the grant was cut. Every start
stays in the Hub's history. The Hub needs no new schema for this.

If an earlier attempt of an item is damaged, the export goes on. The copy names
it as left out, and the log has `hub.export-left-out` with the work item and the
attempt. If the item itself or its newest attempt is damaged, the copy leaves
the item's own row out too, and names it with the collection `work`. The last
page of the items also names those that no list can show.

#### An item that can't be read

When a stored record of one work item is damaged, the Work page and `work.list`
still show every other item. The damaged one says that Jig can't read it, and
shows only its title, its number and the other plain facts of its source. A fact
that can't be read is left out. It keeps its place in `work.list`. The page shows
running work first and can't tell whether a damaged item runs, so there it
stands behind that. A filter of `work.list` on a fact that can be read applies to
a damaged item too. If nobody can tell whether a filter fits, the item is shown,
but never as done, free or ready to merge. The log has `hub.work-unreadable` with
the work item and its newest attempt, once an hour while somebody reads it. After
the record is put right, the next read shows the item as before.

If an item says so after you went back to an earlier release, change nothing in
the store: that release may only not know the form in which the newer one wrote
the record. Update to the newer release again, and the item is shown as before.

An item whose revision can't be read is shown only if the Hub judged it at a
known one. Otherwise no list has it, and the log names it. If its key or its
repository is damaged, it is in no list and the log is silent too: the Hub can't
tell what it is or who may see it.

While the evidence of a launch with an unknown outcome can't be read, Health says
that no work may begin, and none does: every decision to begin work ends on that
record. A row whose review rounds rest on a damaged record shows none, and a
damaged handover takes them from every row until it is whole. An issue whose
damaged offer led to a pull request stays on the page of active work and is
marked, as nobody can tell which pull request it was.

Hold, stop, retry and merge still refuse a damaged item. The Inbox opened alone
and the totals of past runs end with an error. So does every read when the disk
or the database fails, or when the damage is in a record that several items
share: the write that opened a pull request or a hold. A person's damaged request
for one more round costs only its own pull request, which is shown as an item
that can't be read: no review rounds, and no notice of it goes to a device. The
pull requests to merge, opened alone, still end with an error then. An order's
damaged queue place ends the page of active work and a `work.list` by group.

Notices to devices go on for every other item. The damaged one gets none, and the
number of ready pull requests leaves it out from the Hub's next look at it. One
that was counted before its record broke stays in the number until then, or until
its last check runs out. An issue counts as damaged too while the handover or the
end of its pull request can't be read, as on the Work page. Once the record is
whole, the next change or full read of the item sends its notice, also where only
time had passed meanwhile. A notice that already waited to be sent goes
out then, if that is within an hour. The Hub still refuses to store a change of
an item whose records it can't read: it judges the change by them, and keeps with
it what was news. Stored without that, a change could lose its notice or send it
twice. The source is read again later, so the change is stored once the record is
whole. Damage in a record that several items share, and any failure of the disk
or the database, still hold up all notices. The Hub keeps its place, so they go
out once the read works again.

**Before you go back to an earlier release,** take `hub.export` and
`teams.configure` out of every grant with `allow` while this release still runs,
and revoke any live tokens that have them. That release does not know the two
rights: a person whose grant still holds one gets an error at every sign-in, and
taking both out with `allow` restores their sign-in. If any viewer token for a
person ever held either right, even if their grant no longer holds it and after
the token is revoked or expires, their list of tokens in the dashboard still
fails on the earlier release, so they cannot see or revoke tokens there; the
rest of their dashboard and their other tokens go on working, and the list works
again after the next update. Everybody else can work as before. The earlier
release leaves the history of exports where it is.

| On the server | What it does |
| --- | --- |
| `viewers hub.json` | Lists the viewers, their grants and their live tokens, each with what was stored with it. A `fleet.admin` in an earlier token still shows there and no longer counts. |
| `allow hub.json <viewer> --scope <file>` | Grants exactly this scope for `--days` (90) in place of the prior one. For a [person of the company's provider](#people-of-the-companys-identity-provider), without `--scope` it only lifts a revocation and clears the person's own scope. |
| `token hub.json <viewer> --class <class>` | Prints a new token once. The class is `human-cli`, `human-mcp` or `service-read`; `--hours` is at most 24. `--capability` and `--repository` [narrow it](#a-token-for-an-agent). |
| `exports hub.json` | Lists the newest 200 exports: who began each, when, with which token and of which collections. |
| `revoke hub.json viewer <viewer>` | Ends the grant with every session and token under it. |
| `revoke hub.json token <token ID>` | Ends one token, every token it replaced and every token that a refresh made from it. |
| `reason hub.json show <request ID>` | Shows the stored free-text reason of one control request, or reports that it has none or was removed. |
| `reason hub.json remove <request ID>` | Permanently removes the free-text reason from the independent store (even after a restore), records who removed it and when without the text, and leaves the control in force. |

| How a viewer proves itself | Where |
| --- | --- |
| The front's secret and the identity it verified | `feed`, in `front` and `both` modes |
| `Authorization: Bearer <token>` | `feed`; only a `human-mcp` or service token is accepted at `/mcp`, which the installed Hub does not serve yet |
| The `__Host-jig_session` cookie, for 12 hours after signing in | `auth`, in `hub` and `both` modes |

`viewer.hello` answers with the grant revision, the scope digest and, for a
browser, the [CSRF](../../GLOSSARY.md#csrf) token that every write sends as
`X-Jig-Csrf` beside its `Origin`. On the `auth` listener every `POST` needs it,
so a browser reads it from `GET /auth/me` first.

A token allows what both it and the viewer's current grant name. Narrowing a
grant narrows its tokens at once, and widening it again gives them back what
they were issued for. To end a token for good, revoke it.

A revoked viewer stays out at once. A change it had prepared is refused where
it would be recorded, also when the viewer has been allowed again since: the
new grant has a higher revision.

### People of the company's identity provider

People can sign in with one [OpenID Connect](../../GLOSSARY.md#oidc) provider,
and the Hub decides what each of them may do. For Okta, hand
[Connect Okta](../../docs/runbooks/connect-okta.md) to the Okta administrator.
The settings need `"authMode": "both"` and a `dashboardOrigin` with HTTPS, and
every one of them is required:

```json
"oidc": {
  "issuer": "https://company.example.com",
  "clientId": "the-client-id",
  "clientSecretFile": "/etc/jig-hub/oidc-client-secret",
  "scopes": ["openid", "profile", "email", "groups"],
  "endpointHosts": [],
  "groupClaim": "groups",
  "groupGrants": [
    {
      "group": "engineering",
      "repositories": ["acme/app"],
      "capabilities": ["work.read", "work.operate"],
      "fleetScope": "none"
    }
  ]
}
```

At the provider, register a web application with the authorization code flow, a
client secret and the redirect address `<dashboardOrigin>/auth/callback`. Put
the secret alone in `clientSecretFile`, with mode `0600` and owned by the Hub's
user. `scopes` holds `openid` and never `offline_access`. `endpointHosts` names
the hosts, other than the issuer's, that the provider's endpoints are on. The
provider must be at a public address and say that it takes `S256` code
challenges. The Hub reads the settings and the secret when it starts.

A person signs in at `/auth/login` on the `auth` listener. `?return=/some/page`
names the page of the dashboard to go back to; anything else goes back to `/`.
`?other=1` asks the provider for a fresh sign-in (`prompt=login`), for a browser
that is signed in there as somebody else. The Hub does not check that the
provider did ask.
The provider sends the browser to `/auth/callback`, which opens a session of 12
hours and ends the one the browser had. A sign-in can be completed once, within
10 minutes, in the browser that began it, and not across a restart of the Hub.
When two tabs of a browser begin their first sign-in at the same moment, only
one of them can complete it, and the other says to sign in again.

The Hub keeps at most 1,000 sign-ins open, and five per browser. It cannot tell
apart the people who are not signed in yet, so whatever stands before the `auth`
listener limits how often each of them may ask. The
[front for a private network](../front/README.md#sign-in-with-your-company) does,
and offers the sign-in on the page. It reaches the listener on a Unix socket:
`"auth": { "path": "<private directory>/auth.sock" }`.

When sign-in fails for a reason that the person cannot repair, the log has
`hub.sign-in-failed` with a `code`, at most once a minute for each:

| `code` | What to look at |
| --- | --- |
| `client-refused` | The client ID, a secret that was replaced at the provider, or a client that may not use the authorization code flow. |
| `hub-quarantined` | Not the provider: a new Hub, or one after a restore, opens no session in its first six minutes. After a restore it can take longer, until the restored effects are settled. `/ready` names the end, or what the Hub waits for. |
| `hub-paused` | Not the provider: the Hub could not record the session. Once, it was only busy; if it goes on, look at its storage. |
| `provider-said-…` | The provider sent the person back with an error, such as `access-denied` or `invalid-scope`. Its own log says more. The browser brings this word, so its person can make it up. |
| `redirect-refused` | The provider answered with a redirect, which the Hub does not follow. |
| `provider-unavailable` | The provider does not answer. Sessions that are open go on. |
| `discovery-issuer-mismatch` | `issuer` is not exactly what the provider calls itself. |
| `discovery-endpoint-refused` | An endpoint is on a host that `endpointHosts` does not name. |
| `pkce-unsupported` | The provider does not list `S256`. |
| `too-many-sign-ins` | 1,000 sign-ins are open. |

Any other code says what was wrong with the provider's answer or its ID token.

`doctor` checks all of this before anybody signs in, and changes nothing. Run it
as the Hub's account, which alone can read the secret:

```sh
bun --no-env-file --no-install main.js doctor hub.json
```

It prints a line for each check, beginning with `ok`, `warn` or `fail`, and ends
with exit code 1 when one failed. It never prints a secret.

| Check | What it looks at |
| --- | --- |
| `settings` | Every field of `oidc`, and `authMode`. |
| `redirect` | `dashboardOrigin`, and the redirect address made from it, to compare with the one at the provider. |
| `secret` | The mode, owner and form of `clientSecretFile`. Whether the provider takes the secret shows only when somebody signs in. |
| `provider` | The provider's discovery document, read once the way a sign-in reads it: a public address, the same `issuer`, endpoints on named hosts, and `S256`. |
| `hub` | Shown only when the running Hub does not answer: it is stopped, of an earlier release, or cannot start with this configuration. |
| `issuer` | The people who were allowed or revoked by name under another `issuer`. Their names are new now, so allow or revoke each again by `oidc-subject:`. To clear the warning, revoke an old name that has a grant, and `allow` an old name that is revoked, without `--scope`. |
| `front` | Who may come in through the front without signing in. In `both`, only the owner should. `doctor` names them, because the Hub does not know who the owner is. |
| `people` | Whether company sign-in lets anybody in: how many groups the running Hub's `groupGrants` has, and how many people were allowed by `oidc-subject:`. It warns when both are none. It gives the two numbers and no name, and cannot tell whether a group has members. It does not say that a new or restored Hub still lets nobody sign in. |
| `groups` | Whether the sign-ins since the Hub started named their groups. A claim that is missing, has another form or is cut off counts as no groups. It also warns when no sign-in had a group that `groupGrants` names, as the Hub started with it: restart the Hub after a change. |
| `teams` | Shown only when a [team](#teams) shows somebody less than it says: one of its groups has no `groupGrants` entry that shows machines, or one of its machines is no longer enrolled as a shared one. It fails when the stored record of a team is damaged: set that team again, or remove it. |

`issuer`, `front`, `people`, `groups` and `teams` come from the running Hub. While
it is stopped, `doctor` says that its names, its front grants and its groups are
not known, and has no line for `people` or `teams`.

Each entry of `groupGrants` names one group value as the provider sends it, and
what it gives.
`"repositories": "all"` is every repository the Hub serves. `fleetScope` is
`none` for no machine, `all` for every machine, or `team-scoped` for the
machines of the group's [teams](#teams). `work.merge`, `fleet.admin` and
`teams.configure` are refused there: give them per person, with `allow`.

- A person has what each of their groups gives and what `allow` gave them, side
  by side. Two of these never add up: reading one repository and operating
  another does not let anyone operate the first. A group shows machines only
  beside its own repositories.
- The groups are those of the sign-in. They end with that session, at most
  12 hours later, also for the tokens made in it. Somebody taken out of a group
  at the provider keeps it until then; what `allow` gave stays on a token until
  the token ends, at most 24 hours. `revoke viewer` ends all of it at once.
- A person's name is `oidc:` and a digest. The commands also take
  `oidc-subject:` and the person's ID at the provider, so that access can be
  given or revoked before the first sign-in. `viewers` shows the email and name
  of the last sign-in.
- After `revoke viewer`, a person stays out whatever their groups give, until
  `allow`.
- Somebody with neither gets a page that says so, and the Hub keeps nothing
  about them.
- A changed mapping counts when the Hub starts with it. A changed `issuer` or
  `groupClaim` also ends every session that was opened by signing in, and the
  tokens made in them. Tokens that you made on the server go on, and so does
  whoever comes in through the front.
- `POST /auth/logout-all` ends all of a person's sessions and the tokens made
  from them. The provider's own session goes on, so signing in again may ask
  for no password.

#### Turn company sign-in off

On a machine that the installer set up, follow
[its own steps](../../tools/hub-install/README.md#turn-company-sign-in-off).
Anywhere else, change both files and then restart the Hub and the front:

1. In `hub.json`, take out `oidc` and the `auth` listener, and set `authMode` to
   `"front"`.
2. In `front.json`, take out `hubAuthSocketPath`.
3. Once both run again, delete the file that `clientSecretFile` named. A Hub that
   still has `oidc` does not start without it.

A Hub that starts without `oidc` ends every session that signing in opened and
the tokens made in them, and forgets those people's devices for notices. Turning
it on again brings none of them back: everybody signs in anew. Until the Hub has
started again, the old settings count, whatever `hub.json` and `doctor` say.

- **Who still gets in:** the front's own viewers, as before. A token that you
  made on the server with `token` for one of the company's people also goes on,
  and so does one that they renewed from it, for at most 24 hours.
  `viewers hub.json` lists it, and `revoke hub.json token <token ID>` ends it.
- **What stays:** each person's name, what `allow` gave them, and each
  revocation. They count again when it is turned on with the same `issuer`. With
  another one everybody has a new name, and neither counts.
- **At the provider,** remove the application or its secret yourself. The Hub
  tells the provider nothing.

### Teams

A team shows some of the shared machines to the people of some of the provider's
groups. It has a name, the group values that make somebody a member, and the IDs
of its machines, which `hosts` lists. The Hub keeps the teams, and the
administrator sets them on the server:

```sh
bun main.js team hub.json set north --group engineering --machine '<host ID>'
bun main.js team hub.json list
bun main.js team hub.json remove north
```

`set` replaces the whole team, so name every group and every machine each time:
`--group` and `--machine` may both be repeated. A team may have no machine yet.
A personal machine and one that is not enrolled are refused.

An administrator's agent can do the same without the server: see
[Set up teams with an agent](../../docs/runbooks/teams-with-an-agent.md). Both ways
make the same change, keep the same limits and leave it in the same history. A
write names no person, no repository and no capability.

A team shows its members nothing by itself. The entry of the group in
`groupGrants` must say `"fleetScope": "team-scoped"`, with `health.read` or
`fleet.read` beside it. Then:

- A member sees the team's machines, their slots and what they wait for, beside
  the repositories of the same group. Work of a machine for another repository
  is neither named nor counted. Two groups of one person never add up here
  either.
- The accounts of the machines and their use, and the list of a machine's ended
  work, stay for people who see every machine.
- The names of the machines' runners stay with them too. In Work and in the
  Inbox a member reads no account of an attempt and not which runner was chosen
  for it. A runner that a machine passes over is "an agent", and "[name not
  shown]" stands where the machine named either in the reason it gave. Only
  runner and account names recorded for a launch of this attempt are matched.
  Case does not matter. A match cannot touch a letter, digit, underscore or
  hyphen on either side. The model that ran is shown. An agent's own words are
  repeated as written, except in a refusal, an attempt's decline, a refused
  question or a follow-up's summary kept with the attempt, where these names are
  replaced too. Open Inbox questions and proposed pull-request text keep the
  agent's words as written.
- Whoever may read a work record still reads on which shared machine it ran, in
  a team or not.
- Known limit: a token made for fewer repositories still lists every machine that
  the person sees, by its ID and name and without any work.
- Only signing in with the company puts somebody in a team. `allow` refuses
  `team-scoped`, and people who come in through the front have no team.
- A change counts at once. Whoever loses a machine by it has lost it before the
  command answers, and an open page starts over. Somebody taken out of the group
  at the provider keeps the machines until their session ends, as above.
- A Hub in quarantine refuses `set`, and still lists and removes.
- The teams outlive a change of `issuer`: whoever has the same group value at the
  new provider is in the team at once, so look through `team list` before.
- A team whose stored record is damaged shows its machines to nobody, and all
  other teams go on. `list` shows it as `damaged`, and `doctor` names it. `set` it
  again as a whole, or `remove` it. Known limit: both may refuse when the damage
  is in the team's stored name or revision number. It still shows nothing then.

The Hub needs no new schema for this. To go back to a release without teams,
first change `team-scoped` to `none` in `groupGrants`: the earlier release
refuses to start with it. It ignores the stored teams, and they are there again
after the next update. Also take `teams.configure` out of every grant with
`allow` and revoke any live token that has it while this release still runs: the
earlier one does not know that right, so a grant that still holds it causes an
error at every sign-in, and taking it out with `allow` restores their sign-in.
For anyone whose viewer token ever held `teams.configure`, even if their grant
no longer holds it and after the token is revoked or expires, their list of
tokens in the dashboard still fails on the earlier release, so they cannot see
or revoke tokens there; the rest of their dashboard and their other tokens go on
working, and the list works again after the next update.

### Follow the work

A viewer with `work.read` follows the issues and pull requests of its
repositories before any host has joined. With the installed
[harness](../harness/README.md) and a `human-cli` token:

```sh
jig hub work list --repo acme/app
jig hub work show issue:github.com:1001:12
```

`work.list` gives one page of the open work and of everything with an open
attempt, newest change first: 50 rows, or `--limit` up to 200. `totalEstimate`
counts every match, and `nextCursor` asks for the page after this one. A cursor
serves only the same question by the same viewer under the same grant. The
list and `work.show` include work from repositories that only a
[private connector](#private-connectors) reports, as the viewer's grant names
them.

A dashboard, a script or an MCP client can also send each `filter` field and up
to four `sort` terms of the contract. The values of one field are alternatives,
and each further field narrows the list. The Hub judges the rows as the viewer
reads them: a host the viewer may not see matches nothing, and a fact that the
source never stated sorts last. `query` finds part of a title or an issue key,
or, for a number such as `42` or `app#42`, that pull request or issue.
`includeRecentlyDone` adds what closed at its source in the last 14 days.

The list has no limit on open items: `nextCursor` leads through all of them, in
any order but that of `driveState`, and within one repository or group. The
other filters, and an order by `driveState`, make the Hub judge every row. With
more than 10,000 open items it answers those with `hub-busy`, unless a search
by text, issue key or epic leaves fewer.

| Work ID | Names |
| --- | --- |
| `issue:<tracker>:<namespace>:<item ID>` | An issue. On GitHub the namespace is the repository's stable ID and the item ID the issue number. |
| `pull:<forge>:<repository ID>:<number>` | A pull request. |

| `state` | The work |
| --- | --- |
| `queued` | Has a pending offer that has not expired. The Hub still checks the host and the evidence when the offer is claimed. |
| `running` | Has an attempt whose lease is live. `work.show` gives its number as `activeAttempt`; on a pull request it is the number of the [repair round](#repair-the-pull-request), and `reason` says "Repairing" or "Resolving a conflict". With `stopped` or `hold` in `blockerKinds`, the attempt was asked to end and its host has not confirmed it. |
| `checking` | Has an attempt without a result whose lease has ended. |
| `waiting` | Is on hold, has no open offer, or waits after its last attempt. With `human-decision` in `blockerKinds`, the result of a live attempt waits for the approval of the host's owner. |
| `blocked` | Has no attempts left. |
| `stopped` | Was stopped, and no attempt has a live lease. |
| `merged`, `closed` | Ended at its source. |

`reason` says why in a sentence or two. A pickup that a paused weighted
priority lane holds carries `pausedLane`, the lane's name, and `reason` says
the lane is paused. Clients with the updated row schema request it with
`X-Jig-Paused-Lane: 1`. A follow-up that wrote to the tracker, also one that then failed,
carries `followupWrites`, a link to each write, for a viewer who may see its
host and sends `X-Jig-Followup-Writes: 1`. Where a result waits for approval, it
gives the command that publishes it. `url` opens the item on GitHub, and once an
attempt has opened a pull request, the issue and the pull request link to each
other with `linkSource` `dispatcher`. The host of an attempt, when its lease
ends, how far its result has come, the pull request it opened and how it ended
show only to a viewer whose scope shows that host, with `"fleetScope": "all"` or
through a [team](#teams), and has the capability `health.read` or `fleet.read`,
and only while the host is enrolled. Why an account may not pay, or stands in,
names the accounts only to a viewer of every host.
A fact the source never stated is left out of the row. A history that was not
delivered in full says so: in `approvalHistory.coverage` for a pull request
whose approval is known, and in the `reason` of `work.show` otherwise. The
history of a closed pull request also turns `partial` once the Hub has
[trimmed](#how-long-measurements-are-kept) one of its events.

#### The feed of Work and Merge

`viewer.snapshot` gives the open work of the viewer's repositories as rows, and
`viewer.changes` what changed since. Relay's Work and Merge views, `jig hub
snapshot` and `jig hub watch` read the same two operations:

```sh
jig hub watch --repo acme/app --jsonl
```

Work and Merge are one set of rows, read at one moment. So when a base branch
moves, the pull request loses its readiness in both views in the same batch,
and the issue that links to it changes with it. A snapshot of `merge` alone has
only open pull requests, without those in a confirmed conflict with their base
branch. Those stay in `work`.

An open pull request that is not stopped and has no open attempt has one of
these states. `blockerKinds` and `reason` say what is in the way, a hold too:

| `state` | The pull request |
| --- | --- |
| `ready-to-merge` | Has a readiness that has not ended. |
| `checking` | Has no current readiness. `mergeReadiness` is `checking` too. |
| `blocked` | Is a draft or in conflict with its base branch, or has a failed check or an unresolved review thread. |

No part of the Hub records a readiness yet. Until one does, such a pull request
is `checking` or `blocked`.

`viewer.changes` waits up to `waitMs` for a change the viewer may see. The
cursor of a reply names the place to go on from. It serves one viewer, one
kind of credential, one grant and one query. A changed grant, or a change of the
hosts it shows, ends it with `reset` and the reason `grant-narrowed`. A restored
Hub, or a cursor more than 20,000 decisions old, ends it with `cursor-expired`.
The reader then takes a new snapshot. A viewer who loses `work.read` gets
`403 outside-scope` instead. A change outside the viewer's repositories is not
told and does not end the wait.

| Limit | Value |
| --- | --- |
| Rows of one page | 50, or `limit` up to 200. |
| Rows read at once | 10,000. A longer snapshot comes in [parts](#a-snapshot-of-more-than-10000-rows). |
| Pages of one part | Kept for 5 minutes, for the newest four parts of each viewer. An item that leaves one of the repositories a snapshot covers ends it. |
| Parts of one batch | 200 changes each, kept for one minute, for the newest four batches of each viewer. A lost part gives `hub-busy`, and the reader starts again from its cursor. |
| Changes since a cursor | 2,000 that the viewer may see. More end the cursor with `cursor-expired`. |
| Waiting polls | 8 for each viewer and 96 in all, with the [waits of agents](#a-token-for-an-agent). |

`inbox` is always empty.

#### A snapshot of more than 10,000 rows

Running work comes first in a snapshot, however long nothing about it changed,
and then the newest change first. So the first page shows what is running.

The Hub reads at most 10,000 rows at once. A longer snapshot comes in parts,
and a reader notices nothing of it: `nextCursor` leads from the last page of a
part to the next part, and all pages have one `cursor`, `streamSeq` and
`watermarkRevision`. Running work is in the first part, and the rest follows by
work ID, with the order above within each part. No row comes twice.

Each part is read at its own moment. The `cursor` names the moment of the
first, so `viewer.changes` then tells everything that changed in between. A
page cursor ends with `cursor-invalid`, and the reader starts again, five
minutes after its part was read, when an item has left the repositories since
the first part, or when the Hub started again and no longer knows which running
work or which members of a dashboard came first. `totalEstimate` counts the rows of the
parts read and the items still to come, all of them the viewer's to see.

#### Which items a viewer sees

The Hub shows items of the repositories in its `sources.github`
configuration. An item of another repository, one bound to none and one that
does not exist all give the same `not-found`. An item has a work ID, and is
shown, only if each part has nothing but letters, digits, `.`, `_` and `-` and
the whole ID has at most 128 characters.

### Answer an agent's question

A question that an agent asked in a [topic](../harness/README.md#topics-and-questions)
is answered by a person in their signed-in browser: the one who was asked, or
the topic's owner. Four calls on `feed` and `auth` do it, each with the page's
exact `Origin` and `X-Jig-Csrf`. No token, host or tool has them, so an agent
cannot answer.

| Call | Does |
| --- | --- |
| `decision.list` (`POST /feed/decisions/list`) | Shows what waits for the person, up to 50 questions at a time, and what was answered in the last day; or one question by its `askId`. While more waits, the reply holds `next`: send it as `after` to go on. The time of a question is exact for the person whose agent asked it, and only its day for everybody else |
| `decision.answer` (`POST /feed/decisions/answer`) | Answers, or changes an answer |
| `decision.tell` (`POST /feed/decisions/tell`) | Tells the agent something in the person's own words, or asks it to explain. It closes and frees nothing |
| `decision.later` (`POST /feed/decisions/later`) | Puts a question aside for this person alone, for a day or until it is due |

An answer, own words and *explain* name the wording that the page showed
(`revision` and `digest`) and the answer that stood there (`answerSeen`, or 0).
The Hub compares them in the write itself and records nothing when one is not
the present one:

| Refusal | Why |
| --- | --- |
| `404 not-found` | The question does not exist, or is not this person's to answer |
| `403 outside-scope` | The question is about a repository in which the person may not decide now |
| `403 effect-forbidden` | The question is protected. Nobody answers it here |
| `409 stale-revision` | The wording or its evidence changed |
| `409 already-consumed` | Another answer was recorded since |
| `409 attempt-closed` | The question is not open any more, or its words were erased |
| `409 exclusivity-held` | For an answer alone: the question waits for another question or a task |
| `409 work-stopped` | For an answer alone: the topic holds an unmarked entry of a kind that this Hub does not know, because a newer Hub wrote it |
| `429 rate-limited` | The hourly limit of 240 counts a person's answers and messages in all topics. None of them uses up what agents may write |

A changed answer is a new one that names the one it changes, and the old one
stays as it was. The same `idempotencyKey` gets the same receipt. The recovery
log keeps the chosen option, the time and the person's random number for as
long as the topic lives. Own words are a text beside the log that can be erased.
Own words and *explain* close and free nothing, so an answered question and one
that waits for another take them too.

The leading session reports what its person answered in the chat with
`topic.write`, act `report`
([`jig topic write report`](../harness/README.md#topics-and-questions)). It
quotes one message, or says that an option was pressed in the agent's dialog,
and names 1 to 20 answers by the question's number, version and option. The Hub
records it as the answer of the token's own person, and always as reported. It
leaves out a question that is protected, answered, closed, asked in another
version, waiting for another one, without its words, or about a repository in
which the token may not decide, and says so in `left`. If nothing counts, the
call is refused and nothing is written. The message is an erasable text too.
Only its author and the topic's owner read it. `decision.list` and `topic.page`
say `reported` to a page that sends `X-Jig-Reported-Answers: 1`; any other page
hears that somebody answered.

Questions put aside are in a file of their own, `<databasePath>.topics` (mode
`0600`), and in no log and no backup. If it is lost, those questions are back.
If the Hub cannot read it, they are back too, and the list says so
(`asideUnknown`). The operator's log then has `hub.defect` with the phase
`later-questions`. Delete the file: it holds nothing
else. Putting a question aside decides nothing. So it needs no right in the question's
repository, and whoever lost that right can still clear their Inbox.

### Do a task that an agent hands over

A task that an agent handed over in a [topic](../harness/README.md#tasks-for-a-person)
ends on the word of the topic's owner, in their signed-in browser. Three calls on
`feed` and `auth` do it, and no token, host or tool has them, so no agent can say
that a task is done. `task.done` and `task.tell` always need the page's exact
`Origin` and its `X-Jig-Csrf` header. `task.list` only reads, and needs the two on
`auth` alone.

| Call | Does |
| --- | --- |
| `task.list` (`POST /feed/tasks/list`) | Shows the tasks that wait for the person, up to 50 at a time, and what was done in the last day; or one task by its `askId`. While more wait, the reply holds `next`: send it as `after` to go on |
| `task.done` (`POST /feed/tasks/done`) | Records the person's word that the task is done. Jig checks nothing |
| `task.tell` (`POST /feed/tasks/tell`) | Tells the agent something, such as why the task is not done. It closes nothing |

*Done* and words name the wording that the page showed (`revision` and `digest`)
and the last *Done* that stood there (`doneSeen`, or 0). A refusal records nothing:

| Refusal | Why |
| --- | --- |
| `404 not-found` | The task does not exist, or is not this person's |
| `400 invalid-request` | The words hold something in the form of a known token, or a character that hides or reorders text |
| `403 outside-scope` | The task is about a repository in which the person may not decide now |
| `409 stale-revision` | The words changed, or the task was opened again since |
| `409 already-consumed` | For *Done* alone: the task is done already |
| `409 attempt-closed` | The agent withdrew the task, or its words were erased |
| `409 exclusivity-held` | For *Done* alone: the task waits for a question or another task |
| `409 work-stopped` | For *Done* alone: the topic holds an unmarked entry of a kind that this Hub does not know, because a newer Hub wrote it |
| `429 rate-limited` | The hourly limit of 240 that also counts answers |

The leading session hands tasks over with `task.write` (`POST /feed/tasks/write`),
revises and withdraws an open one, and opens one that is done again with a reason
([`jig task`](../harness/README.md#tasks-for-a-person)). A topic holds 100 open
tasks at most, so at the limit it takes none more and opens none again
(`429 rate-limited`). Each *Done* stays in the
history beside the reason that opened the task again. A command that sends
`X-Jig-Tasks: 1` hears of tasks in its answers, its history and its waits. An older
one gets a finished task and the words about it as own words that begin with
"About task T3, which is no question".

**After going back to this Hub from a newer one**, a topic can hold an entry of a
kind that this Hub does not know. Its history stays readable. What is open is
read from the questions and tasks themselves, so it stays listed. This Hub cannot
know whether the entry changed that, so the topic takes no answer, no *Done* and
no report of an answer until the newer Hub is back; words to the agent still
arrive. Only where the newer Hub marked the entry as one whose whole effect on
what is open is stored in rows that this Hub reads too, the topic goes on taking
answers ([the rule](../../design/topics-and-decisions-schema.md), "A new kind of
entry"). A page or a command that sends `X-Jig-Newer-Entries: 1` is told: `leftOut`
on the topic's page and in its history, which is `no-answers` or `nothing-open`,
and `closedBy: "newer"` on a card that takes no answer. Any other caller gets the
shapes it knows. An entry of a known kind that is damaged, and one that names no
kind, are read as before.

Lists, cards and the page remember up to which revision they found only known
kinds in a topic, so they read such an entry once for as long as the Hub runs.
From an entry of an unknown kind on, they read again each time. A write relies on
none of that and reads every entry of its topic.

### Post a message to the Inbox

A person, or a command line holding a viewer token, posts a message to the
Inbox of a repository with `inbox.post` (`POST /feed/inbox`,
on `feed` and `auth`). The grant has to cover the repository with
`work.operate`; a browser also sends its exact `Origin` and `X-Jig-Csrf`. The
Hub keeps the message and nothing else: it never answers a parked decision,
retries work, authorizes a write or changes what a host may take.

A question belongs to a topic, where a person can answer it. Ask it with
[`jig decision ask`](../harness/README.md#topics-and-questions). A new message
of kind `question` is refused with `invalid-request`, and nothing of it is
stored. A question that an earlier release took stays readable until its 14
days end, and sending it again with its key gets its receipt.

```json
{"kind":"inbox.post","v":1,"id":"post-1","payload":{
  "repoId":"example/app","workId":"issue:github.com:12345:7",
  "kind":"message","text":"The nightly build moved to the new runner.",
  "dueAtMs":null,"frees":null,"device":null,"answerWhere":null,
  "idempotencyKey":"m-1"}}
```

`dueAtMs`, `frees`, `device` (`phone` or `computer`) and `answerWhere` are
`null` when the sender does not state them, and the Inbox then shows them as
not stated. The text is at most 8 KiB. The same `idempotencyKey` from the
same sender posts once and answers with the same `messageId`; another
message under it is refused with `key-reused`. A sender posts at most 60
messages an hour to one repository (`rate-limited`).

`inbox.list` (`POST /feed/inbox/list`, `work.read`, `limit` up to 100) returns
the messages of the repositories the viewer's grant covers as one list: the
first due first, those without a due date after them, the oldest first within
each. A message leaves the list 14 days after it was posted; within ten minutes the
Hub's upkeep removes it, and its key may then be used again. The recovery log keeps a
digest of a message's text, never the text: the text, what an answer frees and
where to answer are sensitive evidence beside the log, and a purge marker
removes them from every recoverable copy when the message is removed. Each is marked
`untrusted`: its text is the sender's, never an instruction. Both routes are
outside the frozen Hub 1.0 contract, so an older Hub answers `404` and the
Inbox shows no section. The messages are kept as `inbox-message` events in
`hub.sqlite` ([storage families](../../design/hub-storage/README.md)); an
older release ignores them.

## Starting the server

Import `startHub` from `@jig/hub/server` in the workspace or from the
installed `main.js`. Importing the module opens no sockets. The caller
supplies the addresses, [Hub instance](../../GLOSSARY.md#hub-instance),
signing key, authentication adapters and operation handlers. Before calling
it, the supervisor must measure the installed package independently of the
approved package digest, supply the digest of the verified release manifest,
read the database schema version and verify the local and external recovery
checkpoints. Startup compares that evidence before
binding any listener. `startHub` returns an [Outcome](../../docs/adr/ADR-0012-failures-as-values.md)
with a running server in `value` on success or a `failure` with `code` and
`reason`. A bind failure closes every listener opened during that startup.
Stop the instance before changing its
[recovery epoch](../../GLOSSARY.md#recovery-epoch).

Keep the host socket behind an ingress that preserves the signed authority,
path and query and rejects duplicate security fields before combining them.
See the [adapter trial](../../design/hub-stack/application/README.md#can-the-server-see-the-original-request-target)
and [wire protocol](../../design/hub-protocol/README.md). The host credential
adapter must use the active enrollment records. Its nonce store must claim
each nonce atomically and retain it across restarts through the end of the
accepted time window. Use the separate
[webhook verifier](#signed-source-intake) for source signatures over the
original bytes.

The feed listener accepts browser traffic through a trusted front in
`front` and `both` modes. In `hub` and `both` modes the auth listener
serves browser sessions. Supply the public dashboard origin and a
viewer-specific [CSRF](../../GLOSSARY.md#csrf) token for browser writes.

A request has one deadline across body reading, authentication, rate checks
and operation handling. Adapters and handlers must honor the cancellation
signal and finish promptly on cancellation. Their slots remain occupied
until they settle, so a timed-out operation cannot silently double the
work in flight. Under pressure the listener can cancel the oldest incomplete
upload to accept another request on the same lane. This applies before
authentication, so an unauthenticated upload can displace another in-flight
upload, including one that would authenticate. Upload and authentication
slots keep fixed per-lane limits; the `lanes` option sets the capacities
of the authenticated execution lanes and their `retryMs` delay. Call `stop()`
on the running handle to close the listeners and check its outcome.

The `/v1/epoch` and `/v1/join` challenge quotas count the socket's peer
address, which is also the `remoteAddress` a rate-limit adapter receives.
Behind an ingress every client shares that address, so one caller can
exhaust the shared quota and a window's cap of 1,024 addresses can refuse
a new address. Give clients that need separate budgets their own peer
addresses.

Startup validation and request guards use private control-flow errors, which
their service boundaries convert to failure values. The HTTP adapter turns a
dispatch failure into a coded reply and signs it on the host listener. Supply
`onDefect` to receive original exceptions for private operator diagnostics.
Request diagnostics carry the same trace ID as the coded reply.

## Signed source intake

A webhook can arrive twice, late, out of order or forged, and the pull
request it names may have changed again by then. So the Hub takes no fact
from a webhook. A verified delivery records only that its item must be read
again, and work that depends on the item waits until a read of the source
has confirmed its state.

`@jig/hub/intake` exports the parts. The started Hub
([`sources.ts`](src/program/sources.ts)) connects them to its recovered
storage, the [source bindings](src/core/source-bindings/README.md), the webhook
secrets and the transports that add the source credentials.

### Configuring the sources

Add `sources` to `hub.json` to name what the Hub reads. Without it the
`webhooks` listener refuses every delivery. Leave out `github` or `linear` when
the Hub reads only the other. [`jira`](#reading-issues-from-jira-cloud) adds a
Jira Cloud site.

```json
"sources": {
  "github": {
    "webhookSecretFiles": ["/run/secrets/github-webhook"],
    "tokenFile": "/run/secrets/github-read-token",
    "callsPerHour": 2000,
    "repositories": [
      {
        "owner": "example-owner",
        "ownerId": "9001",
        "name": "sample",
        "repositoryId": "1001"
      }
    ]
  },
  "linear": {
    "webhookSecretFiles": ["/run/secrets/linear-webhook"],
    "tokenFile": "/run/secrets/linear-read-token",
    "callsPerHour": 500,
    "organizationId": "<Linear organization ID>",
    "teamIds": ["<Linear team ID>"],
    "pickupLabel": "ready-for-hub",
    "teamRepositories": { "<Linear team ID>": "1001" }
  }
}
```

- **Secret files** follow the rules of the Hub's other secret files. Each one
  holds one value, and a message names the file at most. `webhookSecretFiles`
  takes one or two files, each with at least 16 characters; `linear` may omit
  `webhookSecretFiles` for read-only polling without webhooks (deliveries to
  `/webhooks/linear` are then refused). To rotate, list the new secret beside
  the old one and restart the Hub, change the secret at the source, then remove
  the old file from the list.
- **Token files** hold a GitHub token (a personal one, or an installation token
  of a GitHub App) and a Linear personal API key (`lin_api_…`, sent bare) or
  OAuth access token (sent as `Bearer`). The Hub reads the file again for every
  request, so the host can
  [renew a token that expires](#renewing-the-github-tokens). Read access to the
  repositories and teams is enough.
- **`owners`** in `github` takes the place of `tokenFile` when the
  repositories belong to more than one GitHub owner, such as one person's
  organizations reached through different accounts. Each entry names an
  owner's `ownerId` and the `tokenFile` of that owner's credential, such as the
  token of the App's installation on that owner. Each owner's file also reads
  that owner's [registry](#tighten-security-later), if there is one. A request for
  one owner's repository or registry carries only that owner's token, and
  each owner has its own breaker and budget, so one owner's outage or spent
  hour holds none of the other's reads. An owner's reads and its registry
  reads both count against that owner's GitHub limit (5,000 an hour or more
  for an installation): the registry's budget of 4,500 is a ceiling, not a
  share, so keep `callsPerHour` well inside what registry reads leave. Two
  owners may not name the same file or hold the same token. A configuration
  with a repository or a named registry of an owner that has no entry is
  refused at startup, naming the owner's ID. One `tokenFile` serves the repositories of one owner only.
  Up to 20 owners. A webhook delivery about a repository of an owner that is
  not listed is refused, and an installation event is ignored; neither
  leaves anything in storage.

  ```json
  "github": {
    "webhookSecretFiles": ["/run/secrets/github-webhook"],
    "owners": [
      { "ownerId": "9001", "tokenFile": "/var/lib/jig-tokens/hub/example-owner" },
      { "ownerId": "9002", "tokenFile": "/var/lib/jig-tokens/hub/second-owner" }
    ],
    "callsPerHour": 2000,
    "repositories": ["…"]
  }
  ```

- **`callsPerHour`** is the most requests the Hub sends to that source in an
  hour of its clock, for each owner's credential. Verifying the bindings has
  its own budget of 4,500. A
  restart or a restore does not start the hour again. After a jump of the clock
  the next hour starts only when its time can be trusted. Allow for the hourly
  scan, which reads each open pull request of a GitHub repository.
  The pull poll asks for up to eight managed pulls per GitHub query. It reads
  active pulls every 90 seconds. Quiet drafts and pulls waiting for review,
  approval or a hold become eligible again after five minutes. A pull or
  check delivery for its head makes the pull due right away.
  What such a pull waits for stays on show until that poll. A verdict that
  allows a merge still ends after two minutes.
  The Hub sends another two requests for each new head/base pair to verify
  its changed files, and two more when a changed file may be exempt from
  protected paths. It reuses that verified comparison while the two commits
  and the protected paths match.
  A batch that times out, is cut short or hits a server fault can fall back to
  individual queries.
  Repositories of one owner share that owner's allowance. So before the Hub
  reads a managed pull request again, those of the owner that never had a full
  read get theirs, in whichever repository they are, the longest wait first. A
  read that lacks a part of the verdict is not a full one.
  Each is still charged to its own repository's share, or to the reserve when a
  delivery made it due. Such a turn begins no other batch after 20 reads. While others
  still wait, the delivery pass goes on with what is not a pull request, and
  its pull requests follow in a later pass. One that gets no full read waits
  3 minutes before it goes ahead again, twice as long after each further try
  and at most an hour, and holds up no other.
  An individual pull that still fails after one repeat waits before its next
  poll while its neighbors continue. An outage that any other read meets
  holds these reads too. A stand-in reading 40 unchanged open
  pulls every 90 seconds takes 280 requests in its first hour, including cold
  comparisons, and 200 in a warm hour. Allow extra requests for scans, longer
  review histories, new commits, deliveries, issue listings and publication.
- **Linear's allowance.** Each polling pass checks issues with the pickup
  label and recent changes before continuing the open-issue listing. The Hub
  keeps its place across restarts. Pages carry issue facts, so the Hub only
  reads an issue separately when the page left facts out or an issue is
  missing from a complete open-issue listing.
  With three or more calls per hour, the Hub sets aside up to a fifth for
  marked and changed issues and a tenth each for deliveries and offer checks
  when configured. These shares round down, with at least one call for
  each when the allowance has room. Polling and delivery reads can also
  use spare background capacity. An allowance of one or two calls is shared.
- **Issue relationships.** Every five minutes, the GitHub open-issue listing
  reads each page's parents and up to 16 blockers per issue. A changed parent
  or complete blocker set makes an issue due for a direct read in the existing
  limit of 100 issue reads per pass. The listing adds one blocker connection per
  issue to the existing GraphQL request for each page.
  Linear's marked, changed and open-issue pages already include relationships.
  An unmarked Linear issue whose timestamp stays the same is checked when the
  open-issue listing reaches it. A complete Linear page answer is used without
  a separate request. If the blocker set is truncated, either source can use
  its existing direct-read allowance to recheck it once an hour. Other changes
  can still prompt a read sooner.
  Both sources can take several passes to cover a large repository or team.
  Rate limits and failed reads can delay discovery. A partial set never proves
  a blocker was removed. A Jira issue is always read
  separately, with its links.
- **Choosing the GitHub allowance.** Start with `github.callsPerHour: 1200`
  for a Hub serving 40 managed pulls. The Hub gives one fifth of each owner's
  allowance to reads needed for publication, pickup and repairs. A pass over
  pending deliveries starts with reads eligible for priority. Deliveries
  that change the pickup label or `jig:hold` have a share of the background
  allowance before the rest is divided by repository. Each configured
  repository gets an equal share of the background requests. A small allowance
  pays for recovery checks even when one repository has used its share. Grants
  also count against the owner's total, including any requests charged before
  an upgrade. Unused shares last until the next clock hour. Choose an allowance
  large enough for every repository to receive a share, size it for the busiest, and
  leave room for traffic outside these shares, including registry reads.
  GitHub also supplies its own limit, remaining balance and reset time for the
  credential on REST and GraphQL responses. The Hub stops background reads
  when either balance reaches its reserved fifth. GraphQL uses points, and
  a query for eight pulls takes about nine. The host publisher sends REST
  requests directly with its own configured token. It shares the REST
  allowance if the tokens belong to the same installation or GitHub user.
  This includes the two tokens from the single-installation renewal example.
  The publisher remains subject to GitHub's secondary limits.
  [GitHub describes how to read these headers](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#checking-the-status-of-your-rate-limit).
  Health shows the affected owner, waiting reads and their next retry time.
  The Hub writes `hub.source-budget-exhausted` once per spent share and window.
- **`app`** enables GitHub delivery repair for one configured repository.
  Set `sources.github.app.id` to the App ID as a string and
  `sources.github.app.privateKeyFile` to the absolute path of the private
  key file downloaded from GitHub. The Hub loads the key at startup and mints short-lived App tokens.
  Keep the repository read credential in `tokenFile`. Without `app` the Hub
  runs with delivery repair off.
- **`baseBranch`** is optional on each entry in `github.repositories`. It
  selects the branch for managed issues and their draft pull requests. The Hub
  uses the repository's default branch when the field is omitted. Restart the
  Hub to change the setting. The new value applies to new offers. Work already
  offered keeps its recorded base through publication, repair and settlement.
  The branch must exist and must be outside the namespace used for attempt
  branches.
- **`takeOverAuthors`** is optional on each entry in `github.repositories`. It
  lists up to 50 logins whose pull requests the Hub
  [takes over for repairs or follow-ups](#take-over-what-listed-authors-open).
- **`pickupLabel`** is optional in `github` and in `linear`. An open issue with
  this label is [offered without a command](#offers-without-the-command). It is
  compared exactly, has at most 64 characters, and cannot be `jig:hold`.
  Without it only `dispatch` makes GitHub offers.
- **`teamRepositories`** is optional in `linear` (required when `linear.pickupLabel`
  is set). It maps each Linear team ID in `teamIds` to the stable `repositoryId`
  of a configured GitHub repository so that team's issues appear in Work and
  target that repository when offered. A team whose issues belong to several
  repositories [names them by label](#one-linear-team-for-several-repositories)
  instead. On the host, add a `linear` section to
  `publisher.json` keyed by `organizationId`, each with its own `0600`
  `tokenFile` (never exposed to the agent) and a `teams` map binding each
  `teamId` to its `repository` (one name, or the same
  `{ "default": …, "byLabel": … }` form with names in place of IDs), optional `claim` (`state` and/or `assignee`,
  where `"viewer"` assigns to the token's user), and optional `settleState`
  (defaults to the team's sole `completed` state). The host reads issue text,
  comments, links, and attachments into the frozen snapshot as untrusted data,
  claims idempotently through the effect ledger, opens the draft pull request
  in the repository the Hub offered the issue for, if the team maps to it, with the issue key in the title and commit,
  and settles Linear after merge with one comment containing the pull request
  link and one state move. Issues of another team, another organization, or an
  unmapped repository are refused, and so is a claim on an issue that by then is
  closed, has the label `jig:hold`, is assigned to someone other than the
  configured `assignee`, or is in another started state than the configured
  `state`. A state in which a person closed the issue is kept after the merge.
  Linear announces the claim's own writes to the Hub as well. Until the Hub has
  read an announced change, it answers the next write or the launch with
  `hub-busy`, and the host asks again for up to two minutes. The attempt's own
  change then lets it go on. A person's ends it if it changes the state, the
  assignee, a label, the title, the priority, the parent or a blocker. A new
  description or comment does not, and the agent gets it. A claim that ends
  before an agent starts gives the issue its earlier state and assignee back
  when the claim is shown to have written them. A host shutdown also does
  this before returning the attempt, once the journal proves that the worker
  exited and while the lease still holds. Linear's answer to a write shows
  what the claim wrote. When the answer was
  lost, the issue's history decides: before each write the host saves the
  value it asks for, the Linear user its token acts as and the issue's update
  time, and an entry by that user since then that set the value counts as the
  claim's. A field that anybody else changed since stays as it is. When the
  history shows no proof, for example because its first page does not reach
  back to the write, the claim stays. When it cannot be read, Linear's answers
  alone decide. A token that people use too makes their
  edits look like the claim's. The host logs `claim-undone` or `claim-left`
  with the reason, and saves the answers and what each write asked for on
  disk, so the next host can undo the claim while its lease is still live.
  The next offer can claim the issue again. A claim deferred by Linear's rate
  limit is released as `tracker-rate-limited` and costs no attempt. One that
  ends because of the issue is released as `source-ineligible`: the first two
  such ends in a row cost no attempt, the third spends it, and the issue
  waits for a person. An agent that refuses the work has the claim taken back
  in the same way. The attempt then ends as `refused`, and the Hub keeps
  the reason and holds the issue until a person releases it, also when its team
  has no `claim`. A refusal because the runner's budget is used up holds nothing
  and costs no attempt. The host keeps a refusal on disk until the Hub has it,
  so the next host finishes it after a kill.
- **IDs** are the sources' stable IDs, of at most 128 characters. The Hub takes
  up to 50 repositories and 50 teams.

### Reading issues from Jira Cloud

Add `jira` to `sources` to read the issues of one Jira Cloud site. The Hub only
reads Jira: it writes no label, comment or status there. Jira stays off until
[#5412](https://github.com/jig-harness/jig/issues/5412) is closed: do not set
`sources.jira` before then.

```json
"jira": {
  "tokenFile": "/run/secrets/jira-read-token",
  "callsPerHour": 1000,
  "cloudId": "<cloud ID of the site>",
  "site": "https://example.atlassian.net",
  "projects": {
    "<numeric project ID>": { "key": "PROJ", "repositoryId": "1001" }
  }
}
```

- **The token file** has the form of the Hub's other token files: an OAuth
  access token on the first line and, when it ends by itself, its end on the
  second. [Signing in to Jira](#signing-in-to-jira) keeps such a file. Only its
  owner may read it (mode `600`). The Hub sends it as `Bearer`
  to `https://api.atlassian.com/ex/jira/<cloudId>` and nowhere else, and reads
  the file again for each request, so a new token needs no restart. The token
  needs the scopes `read:jira-work` and `read:jira-user`.
- **Without a working token** (its file is missing, also when the Hub starts, it
  has ended, or Jira refuses it) the page's Health names `jira:<owner>/<repository>` among the
  sources that are behind, and the Hub offers none of the site's issues, not
  even when a person dispatches one, until Jira has answered both a search and
  the read of the token's profile. Only answers that the Hub can use count, to
  reads that began after the last refusal, with the token that the file holds
  now. An answer for a single issue is not enough. The Hub's next search for
  changes asks both, at most five minutes later. A new token needs that too,
  also when the one before it worked, so the Hub looks at the file every ten
  seconds and searches as soon as it holds another token. During this wait Health can show Jira as
  ok. The other sources go on. When Jira refuses the token
  itself (401), the Hub also logs `hub.source-credential` (`source: jira`), once
  when that begins and once when it ends. A 403 to the searches or to the profile
  writes no such line: Health shows it, with Jira's reads as `failing`.
- **Right before the Hub offers an issue by its label**, once a host has room
  for it, it reads that issue from Jira again, and then each issue that blocks
  it. It offers the issue only when every one of these reads worked, the
  blockers are closed, and the issue's status, labels, assignee and project are
  what they were. So an issue that was closed, moved, deleted or lost its label
  since the last search is not offered, also while Jira is down or limits
  requests. A change in the short moment between Jira's answer and the offer is
  not seen, and an offer that is already out is not checked again.
- **When that read leads to no offer**, the Hub tries the issue again after a
  minute. When the read of the issue or of a blocker failed, the wait doubles
  with each failure in a row, up to an hour, and a read that worked ends that.
  After a restart the waits begin anew. An issue that was moved or deleted and
  comes back can wait for about an hour. Such a failure does not count as an
  outage of Jira, so the searches and the other issues go on. Two things hold
  the others back for a while: a 429 that names a time, and ten failures in a
  row. When Jira keeps answering several single issues with a 429 that names a
  time, the others can be offered late, by more than half an hour. All reads for one offer have six seconds together, with at most eight
  blockers read at once: an issue with many blockers is not offered while Jira
  is too slow for that.
- **`projects`** names each project by its ID, which stays when its key is
  renamed. `GET /rest/api/3/project/<key>` shows the ID. After a rename, change
  `key` here: the Hub uses it to recognise blockers between served projects.
  Each project goes to one repository of `github`. Bind it like a Linear team,
  by its ID: `bind-source hub.json bind "<numeric project ID>"`. The binding is
  kept in the Hub's own store, also when Linear's bindings are in a registry.
- **`site`** is where the links to issues lead.
- **What it reads.** Every five minutes the Hub searches each project for
  issues that changed, from five minutes before its last complete search, and
  goes through the open issues and those changed in the last day as well, which
  finds a change that Jira's search showed late. It writes the time on the clock of the token's own Jira profile,
  as Jira reads it. A search only names issues: each changed one is then read
  directly. An issue counts as changed when its time or one of the facts that the
  Hub keeps of it is another one than in the search, such as its key after a
  rename of the project, or a blocker that closed in a project the Hub does not
  serve. Jira does not have to move the issue's own time for these. A single issue that Jira cannot read does not open the site's
  circuit breaker or stop the listing: the other issues go on, Health stays
  `ok` and names how many issues could not be read, and after a direct issue
  failure the Hub checks the site itself so a real outage still opens
  the breaker.
- **States and priorities.** The status categories To Do, In Progress and Done
  count as queued, in progress and done; a resolution such as "Won't Do" or
  "Duplicate" as cancelled. Jira's priorities Highest, High, Medium, Low and
  Lowest count as 1, 2, 3, 4 and 4. An issue with a priority of the site's own
  name has none in the Hub. "Is blocked by" links become blockers.
- **When Jira limits requests**, the Hub waits until the time that Jira names,
  at most an hour at once: Jira counts its longest limit by the hour.
- **`pickupLabel`** offers an open issue with that label without a command, to a
  dispatcher that has [settings of its own for the site](#claiming-jira-issues).
  A dispatcher without them declines each offer.

### Claiming Jira issues

A dispatcher works on a Jira issue only if both sides have settings: the Hub
`sources.jira`, and the dispatcher a `jira` section in its `publisher.json`, with
the token of the [write app](#signing-in-to-jira):

```json
"jira": {
  "jira.<cloud ID of the site>": {
    "tokenFile": "/var/lib/jig-jira/<cloudId>-write/token",
    "accountId": "<ID of the Hub's account>",
    "projects": {
      "<numeric project ID>": {
        "repository": "acme/app",
        "inProgressStatus": "In Progress"
      }
    }
  }
}
```

With either one missing, nothing is written to Jira, and GitHub and Linear issues
go on as before.

- **Before an agent starts,** the dispatcher assigns the issue to the Hub's
  account, moves it to `inProgressStatus` and adds a short comment, its
  marker. It starts the agent only once the issue's history shows the first two,
  its comments show the marker, and nobody else's change or marker is beside them.
- **When no agent starts, or the agent refuses,** it takes all three back, each
  only while it is still its own. Jira cannot change a field on a condition, so a
  change that somebody makes in the very moment of the undo can be replaced; the
  history shows that, and the issue's hold names the value.
- **What it cannot take back** holds the issue: the page says which part and why,
  and nobody is offered it until a person has looked and released it. If the
  status or the assignee stays, Jig's comment stays with it. Put them back first,
  then delete the comment; while it stands, the next dispatcher holds the issue
  again. If another Hub serves the project too, the comment stops the project
  there until somebody has
  [confirmed it](#a-stopped-jira-project). Delete the comment before you confirm.
- **When a dispatcher is away for longer than its lease,** a few minutes, it may
  write nothing more to Jira, so its claim stays on the issue, also while its agent
  still works. No other dispatcher goes on with it. What you see depends on how far
  the claim got:
  - The marker stands on the issue: the next dispatcher that is offered it holds it
    for a person at once, and the page says why.
  - It ended between the assignment and the marker: nothing tells a dispatcher that
    Jig made the assignment. Each one refuses the issue as "already assigned to the
    Hub's own account" in its own log, and after a few tries the Inbox says that no
    attempts remain, without that reason.
  - It ended during a write and does not come back: the page says only that its
    lease ended, and the Inbox can stay empty.

  In each case look first whether the work of that claim goes on or has a pull
  request. If not, free the issue in Jira: take the assignee out, move it back and
  delete Jig's comment. Then release it on the page if it is held, and start it
  again.
- **When the sign-in ends** in the middle, no agent starts, and what stands is
  held for a person.
- **After the merge** no dispatcher moves or comments the Jira issue yet. It keeps
  the assignee and the status of the claim, and a person closes it.
- **No automation rule may act as the Hub's account,** and nobody works as it: the
  Hub takes such a change for another server and
  [stops the project](#a-stopped-jira-project).
- **Before you go back to an older version,** take `pickupLabel` out of
  `sources.jira`, start no Jira issue by hand, and let the open Jira work end. Then
  take the `jira` section out of each `publisher.json`: a dispatcher of an older
  version does not start with it. A claim that is still open then stays on its
  issue, and you clean it up by hand as above.

### One Linear team for several repositories

When the issues of one team belong to several repositories, let a label say
which. Every repository here is one of `sources.github.repositories`, by its
`repositoryId`:

```json
"teamRepositories": {
  "<Linear team ID>": "1001",
  "<another Linear team ID>": {
    "default": "1001",
    "byLabel": { "app": "1001", "docs": "1002" }
  }
}
```

A string sends every issue of the team to that repository. With an object, the
Hub looks at the issue's labels:

| The issue's labels | Where it is offered |
| --- | --- |
| Name one repository of `byLabel` | In that repository. |
| Name none | In `default`. Without a `default` it is not offered: `repository-unlabelled`. |
| Name two or more different repositories | Nowhere: `several-repositories`. |
| Name a repository that nobody [confirmed for the team](#confirming-each-repository-of-a-team) | Nowhere: `repository-unconfirmed`. |
| Are more than Linear shows in one read | Nowhere until they were all read: `labels-unread`. |

Labels are compared exactly. A label inside a label group counts by its own
name, without the group's. `byLabel` takes 1 to 100 labels.

An issue still needs the `pickupLabel` to be offered without a command. One that
waits for its label shows the reason in Work, to the viewers of a confirmed
repository of the team, and `dispatch` refuses it with the same reason. The Hub
decides by the labels it read last. A label that changes before a host claims
the issue changes the repository, and an offer for the earlier one can no longer
be claimed. An issue that was claimed keeps the repository of its claim.

### Binding a source

Naming a repository in `sources` does not start any work. The Hub works a
repository or a Linear team only once it is **bound**: a record says that this
Hub, and no other, may work it. The Hub keeps that record in its own store. You
need no other repository, token or permission.

With the Hub running, bind each source once. Name a team by its ID:

```sh
bun main.js bind-source hub.json bind example-owner/sample
bun main.js bind-source hub.json bind "<Linear team ID>"
bun main.js bind-source hub.json list
```

The Hub reads the source within half a minute, without a restart. A second
`bind` changes nothing. A team that `teamRepositories` maps to a repository is
bound for that repository. When you map it to another one, the Hub stops working
the team until you `remove` the binding and `bind` it again. A team with
[several repositories](#one-linear-team-for-several-repositories) takes
[one command for each](#confirming-each-repository-of-a-team). `list` shows each
configured source: `served`, `not-bound`, `giving-back` or `given-back`
([to another dispatcher](#give-a-repository-back)), `restore-unconfirmed`,
`another-hub`, `registry-required` or why a registry gave no answer, and whether
the binding is in the `hub` or in a `registry`.

`bind-source hub.json remove example-owner/sample` ends a binding. It is refused
as `work-open` while an offer, an attempt, an unsettled effect or a dashboard
merge of the source is open. No offer is made after it.

#### Confirming each repository of a team

The settings say which label means which repository. They do not allow the Hub to
work there: a person confirms each repository for the team, one command at a
time, and a label chooses only among the confirmed ones.

```sh
bun main.js bind-source hub.json bind "<Linear team ID>" example-owner/sample
bun main.js bind-source hub.json bind "<Linear team ID>" example-owner/docs
```

Each repository needs its own binding too. A `bind` that does not say which one
is refused as `repository-required`, and one that `teamRepositories` does not
name for the team as `repository-not-mapped`. `list` shows for each repository of
the team whether it is confirmed. `remove` ends the team's binding with all of
its repositories. To withdraw one, `remove` the team and `bind` it again for the
others.

**Going back to a release before this one.** The binding of a team with one
repository is stored as before. Once a second one is confirmed, the record has a
form that an earlier release reads only in part:

- Give the earlier release settings with a string in `teamRepositories`. It
  refuses the object, and does not start.
- When the Hub keeps the binding itself, the earlier release works the team for
  the repository that was confirmed first. Before you go back, `remove` the team
  and `bind` it again for one repository with the newer release: a `remove` by
  the earlier release leaves a history that a registry does not accept later.
- When a [registry](#binding-and-checking-linear-teams-in-a-registry) holds the
  binding, the earlier release calls the team's record corrupt and stops
  that team, also after a `remove`. The other teams and repositories go on.

**What this does not protect against.** The record is inside the Hub, so nothing
outside stops a second Hub that somebody also binds to the repository, and the two
could work on the same issue. Run one Hub for an owner. After a restore,
[confirm that](#source-bindings-at-a-restore). To have it enforced from outside,
use a registry.

**What the Hub notices.** Each pull request that Jig opens ends with a hidden
comment that names its Hub. When this Hub reads one that another Hub opened in a
repository bound here, it stops that repository: it offers no work, refuses a
claim of an offer made before, and sends no merge. Work that a host has already
claimed goes on. `list` shows `another-hub` with that Hub's `instanceId`, and the
log has the same word. Only a pull request opened after the binding, and after
you last confirmed the owner, counts. Stop one of the two Hubs. If this one stays:

```sh
bun main.js bind-source hub.json confirm example-owner
```

#### A stopped Jira project

A dispatcher that claims a Jira issue looks for another server at work in the
project: a claim marker that names a lease this Hub never gave out, or a change
by the Hub's own account that the dispatcher did not make. It reports what it
finds, and the Hub stops that one project. It offers no issue there and refuses a
claim of an offer made before. An attempt that has claimed an issue and not yet
launched an agent ends without one. That costs the issue no try, unless it is the
third such end in a row. An agent that is at work goes on, and so do the site's
other projects. A change by a person, another app or an automation rule stops
nothing. If the Hub does not take the report in, it stops nothing either. The
issue is then held for a person, and its reason says what was found and what to
do.

`list` shows `another-hub` with the project's key, every piece of evidence and a
`hint`. `doctor` names every piece too. The page's Health shows the first one and
how many more there are. Each may come from a different server, so look at every
issue in Jira and stop each other server. The Hub keeps 50 pieces for a project.
If more came, `list` has `notListed`, and `doctor` and Health say it too: the rest
is not listed, and your confirmation covers it as well, up to five minutes before
the confirmation. Then look through the project in Jira yourself before you
confirm. Then:

```sh
bun main.js bind-source hub.json confirm "jira.<cloudId>"
```

This confirms every configured project of the site, so look first at the others
that the hint names. A stopped project that you took out of the configuration
stays stopped, and your confirmation does not count for it: configure it again to
see and confirm it. The first confirmation after that covers it. The answer has
every piece that the Hub kept under `settled`, and `notListed` if more came: read
it once more for what you had not seen. The same evidence does not stop the
project again. Newer evidence does, and so does what Jira dates after the
confirmation, even if a report had named it before. Binding another repository
to the project counts as a confirmation of that project's older evidence. Evidence from up to five minutes before the confirmation that the Hub had not
seen yet counts as newer, because the Hub's clock may run ahead of Jira's.

This is a detection and no guarantee. It comes after the other Hub's first pull
request, so both may have worked on an issue by then. It does not see a Hub that
has opened none, one restored from a copy of this Hub, which has the same name, or
a mark that somebody removed.

Before the first `bind` for a GitHub owner, the Hub asks GitHub once whether the
owner keeps a registry named `.jig-hub-authority`. If so, or if GitHub gives no
clear answer, `bind` is refused and changes nothing. GitHub also says "not found"
about a private repository that the token may not see, so the first `bind` says so
in its `note`. If the owner has a registry, name it in `registries`: it then
decides instead of the binding you made.

### Give a repository back

One command hands a repository to another dispatcher, such as the one that worked
it before:

```sh
bun main.js give-back hub.json example-owner/sample
```

From that moment the Hub offers nothing of the repository, refuses a claim of an
offer made before, takes over no pull request and sends no merge that it has not
sent already. An attempt that runs goes on and may still publish. The command says
on standard error what it waits for, and returns once every lease is released,
every effect is settled and the binding has ended. Start the other dispatcher
only when it prints the state `given-back`, never while it waits.

- **`--stop`** does not let running attempts end by themselves but stops them. A
  write that is already on its way still has to settle, and one that nothing
  settles waits for [your decision](#decide-an-effect-that-nothing-settles).
- **Interrupted?** The repository stays `giving-back` and gets no new work. Run
  the command again to go on. A Hub of the release before does not know this
  state and offers work again, so finish first. Once it is given back, another
  run changes nothing and prints the same.
- **`leftOpen`** lists what stays open on GitHub, as the Hub last read it: the pull
  requests it opened or took over, and the issues that it worked on or that have
  the [pickup label](#offers-without-the-command). The Hub changes none of them.
  The pull requests that it opened keep the hidden comment that names it.
  While one is open, a local run of Jig without a registry takes the repository
  for a Hub's and refuses to work it, so merge or close them, or remove that
  comment.

Stop the other dispatcher and let its work end before you take the repository
again. The Hub cannot see whether it still runs, so you say so:

```sh
bun main.js take-back hub.json example-owner/sample --other-stopped
```

The Hub offers the repository's items again. An issue whose attempt `--stop` ended
has spent that attempt: the stop is lifted, and `jig hub work retry` grants one
more. `bind-source … bind` is refused as `giving-back` or `given-back`, because it asks
nothing about the other dispatcher. `take-back` during a give-back that still
waits calls it off, and needs no `--other-stopped`. The `give-back` command that
waited then ends with `called-off`, and never prints `given-back`.

A Linear team has a binding of its own. While its repository is given back, the
Hub starts none of the team's issues there; end the team's binding with
`bind-source hub.json remove`. An owner with a [registry](#tighten-security-later)
keeps its bindings there, so both commands are refused as `registry-in-use`:
let the work end and change the binding in the registry.

### Tighten security later

A **registry** is a protected Git repository of the owner that says which Hub
works each source. Because it is outside every Hub, a second Hub and an old
backup are shut out: they read there that the source is not theirs. It costs a
repository, a [ruleset](../../GLOSSARY.md#ruleset) and a token that reads both.
It is optional, and can be added at any time.

A source that this Hub works moves with its history and its generation. The
Hub makes the registry decide first and then writes to it, so at every moment one
place decides, also when a step fails:

1. Make the registry as the
   [registry guide](src/core/source-bindings/README.md#the-github-registry) shows,
   with a token that reads it for the Hub and one that writes it for you.
2. Let the owner's open work end. [Pause](#run-work-on-a-host) its hosts if
   needed.
3. Name the registry in `sources`, as below, and restart the Hub. From now on
   the registry decides, and the Hub starts nothing that it does not bind.
4. Bring the bindings over. The file with your writing token has mode `0600`.
   Only this command reads it, never the running Hub:

   ```sh
   bun main.js bind-source hub.json to-registry example-owner --registry-token writer-token
   ```

   The Hub works the sources again a few seconds later. Every version arrives in one
   update of the registry's branch, or none does. If the command
   stops or is refused on the way, correct the cause and run it again: it adds
   only what is missing. While work is open it is refused as `work-open`. After a
   restore it is refused as `restore-unconfirmed` until you
   [confirm the owner](#source-bindings-at-a-restore). A
   registry with another history of a source is refused as `registry-disagrees`
   and left as it is.

```json
"registries": [
  {
    "forgeId": "github.com",
    "owner": "example-owner",
    "ownerId": "9001",
    "repository": ".jig-hub-authority",
    "repositoryId": "4004",
    "branch": "main",
    "trackerInstanceIds": ["<Linear organization ID>"],
    "rulesetAttestations": [
      { "id": 70, "updatedAt": "2026-01-02T03:04:05.678Z" }
    ]
  }
],
"registryTokenFile": "/run/secrets/hub-registry-token"
```

If the registry is missing, cannot be read or does not bind a source here, the
Hub does not work the source. It never falls back to a record in its own store,
and `bind-source` refuses to change one. After `to-registry`, or once the
registry has said something of a source that the Hub's store does not know, that
stays so when somebody removes the entry from `registries`: the owner's sources then wait as
`registry-required` until the entry is back.

**Back to the Hub's store.** This lifts the protection against a second Hub, so
the command says so and is refused until you add `--without-outside-check`:

```sh
bun main.js bind-source hub.json from-registry example-owner --without-outside-check
```

It copies the registry's later versions into the store. The registry goes on
deciding until you remove its entry from `registries` and restart the Hub, so do
that next, and change nothing in the registry meanwhile: what the Hub has not
read before it stops, it cannot know afterwards. The records in the registry stay as they are.

While the Hub is stopped, `bind-source` can also change the bindings of Linear
teams [in the registry itself](#binding-and-checking-linear-teams-in-a-registry).

- **`registries`** takes the entries of the
  [registry configuration](src/core/source-bindings/README.md#the-github-registry).
  An owner that has no entry, and no binding in the Hub's store, is bound by the
  `.jig-hub-authority` repository under that owner, on its default branch, if
  there is one. Name the registry here all the same. Only an entry can carry the
  [ruleset attestation](src/core/source-bindings/README.md#who-may-bypass-the-ruleset)
  that lets a token with read access prove the registry is protected. Without
  one the token must be able to edit the ruleset, which a running Hub should
  not hold. The convention also says nothing about a tracker: only an entry's
  `trackerInstanceIds` puts a Linear organization under a registry.
  The Hub looks for a conventional registry again every five minutes. If the
  repository or its default branch is another one than before, the Hub refuses
  it until a restart, because it cannot compare the two histories.
- **`registryTokenFile`** holds the token that reads the registries: read access
  to their metadata and contents, given an attestation. Leave it out with
  `github.owners`, where each owner's `tokenFile` needs that access instead.
- **`checkpointKeys`** is optional. A registry that holds a signed
  [checkpoint](src/core/source-bindings/README.md#checkpoints-authority-and-continuity-proof)
  binds nothing until the Hub knows the key that signed it. Each entry has the
  `ownerId` of the registry's owner, the `keyId` and the `publicKey`, and counts
  for that owner's registry only. These are public keys, so they stand in
  `hub.json` itself. List the new key beside the old one to rotate.
- **`breakers`** is optional. Each entry names a breaker `key` of this Hub, as
  Health shows a held call, and declares with `safeCheck` whether that dependency has
  a cheap, authenticated, read-only recovery check. Every key has one unless an
  entry says `false`; such a key, once held, waits for an operator instead of
  being probed. An entry for a key the Hub does not register, a repeated key or
  an unknown field refuses the start. The entries take effect at a start: a
  key held for an operator whose safe check the configuration registers again
  becomes due for that check's probe, and only the probe's success closes the
  hold.

### How the Hub checks a binding

When a source is bound to this Hub, the Hub
[adds its partitions](#adding-a-partition) before it writes anything about it.
A source that is not bound, or whose registry does not answer, is asked again
every five minutes, and right after a `bind-source` command.

`createStoreScope` and `createBindingScope` tell the parts which repositories and
teams this Hub serves. The Hub's own store answers at once and costs no request.
One verification sends 14 requests to a binding registry, and more when
it has several rulesets. So the Hub reuses a served answer for 16 seconds per
configured source, and for at least a minute. A source that moves to another Hub
can be served that much longer. A verification that found a source outside
this Hub is reused for five seconds. An outage is never kept as an answer.

#### Binding and checking Linear teams in a registry

Without a registry, [one command](#binding-a-source) binds a team in the running
Hub. Of the commands below only `check` applies then: it asks the running Hub for
the binding, and changes nothing. When a named registry holds the Linear
organization, `bind-source` inspects and manages its team bindings in that
registry, using the Linear read token alone (it never
reads a Linear write key and never sends Linear mutations):

```sh
# Set these to the team key or UUID, target repository, and registry token file.
team=ENG
repository=example-owner/example-repository
registry_token_file=/run/secrets/registry-writer.token

# Check the current Linear workspace without writing.
bun --no-env-file --no-install main.js bind-source hub.json check "$team" "$repository" --publisher publisher.json

# Preview the binding change.
bun --no-env-file --no-install main.js bind-source hub.json bind "$team" "$repository" --publisher publisher.json --registry-token "$registry_token_file" --dry-run

# Drain work and stop the Hub and dispatcher before activating or removing a binding.
bun --no-env-file --no-install main.js bind-source hub.json bind "$team" "$repository" --publisher publisher.json --registry-token "$registry_token_file" --drained
bun --no-env-file --no-install main.js bind-source hub.json list
bun --no-env-file --no-install main.js bind-source hub.json remove "$team" --registry-token "$registry_token_file" --drained
```

With `--registry-token`, `--dry-run` or `--drained`, `bind` and `remove` only ever
work on the registry, and so does `bind` with `--publisher`. `list` shows the
registry's records when a named registry holds every configured source, and
otherwise asks the running Hub.

`check` lists current Linear matches, exclusions, and possible dispatcher
claim refusals. When a Hub has provisioned its store, the read-only preview
also applies recorded stops, holds, pending offers, running attempts, and
pull-request takeovers without writing; before that it checks the Linear
workspace alone. The running Hub also checks host readiness and offer limits,
so it may offer fewer issues. With `--json`, see `linearMatches`,
`linearExclusions`, and `hubOfferLimitations`.

`bind` pins the target repository by stable ID and records the Linear team's key
and name. For a team with
[several repositories](#one-linear-team-for-several-repositories), run it once for
each: the second adds its repository to the same binding, at the next
generation. `check` then lists every repository of the team and whether it is
confirmed. The Hub refuses a binding whose repository mapping changed, and
`bind` and `check` report renamed or archived teams. `bind` and `remove` are
idempotent when nothing drifted. They select each registry owner's credential
and use a conditional ref swap. A mid-flight kill leaves either the old or the
new binding intact.

### Recovering GitHub deliveries

With `sources.github.app` set, the Hub checks the App delivery log at startup
and at least 30 seconds apart while the repository is bound and storage is
serving outside recovery quarantine. It starts with one hour of history.
It pads the cutoff by 30 seconds for new log entries to settle and records
the reconciled position in recovered storage. Each pass reads up to ten
pages of 100 entries and asks for up to 50 retries, with 600 requests per
hour across listing, retries and breaker probes. It retries only transient
failures from the configured repository. The Hub records each attempt before making the request. It gives GitHub a
minute to show its outcome before trying again, up to three attempts.
A successful response to a retry request still needs a successful delivery
in the log. A repeated webhook
body shares its durable identity with the original. Delivery payloads
request a fresh read of their target.

Without `sources.github.app` nothing asks GitHub to send a delivery again. The
Hub says which applies when it starts: `hub.delivery-repair` has the `state`
`on` or `off`. Either way it lists the open issues every five minutes and reads
the open pull requests every hour, so a lost delivery is made up for by then.

Three days is the GitHub retention limit. If the checkpoint is older, the
page limit or an unreadable entry leaves a gap, or log access or redelivery is
unavailable, the Hub logs the gap and reads the open issues and pulls using the
inventory scanner, at most once an hour.
It advances the checkpoint after both scans finish and the visible retries are accounted for. This restores current
facts after expiry. Only deliveries GitHub still keeps can be replayed.

### Renewing the GitHub tokens

A personal token works until its owner's date, and needs none of this. A
[GitHub App](../../GLOSSARY.md) gives out tokens that end after an hour, and
whoever holds its private key can make more of them. So neither the Hub nor the
dispatcher has the key. A timer starts `renew-tokens` every ten minutes, which
asks GitHub for new tokens and replaces the files both programs read. No
program restarts for that.

A renewed file holds the token and, on a second line, when it ends. If a renewal
fails, the token in use stays until then, which is time for five tries. After
that the Hub reads nothing and the publisher waits, with the reason under
`proposals`. Both go on by themselves within two minutes of the next renewal.

Set it up as root, on the machine that runs the Hub and the dispatcher:

1. **The program**, where only root can change it, because it is given the key.
   Copy the installed Hub's directory, and Bun as a
   [file of the system](#the-workspace-of-an-attempt):
   `cp -r <hub directory> /usr/local/lib/jig-renew-tokens`, then
   `chown -R root: /usr/local/lib/jig-renew-tokens`.
2. **The key** that GitHub made for the App, in `/etc/jig/app-key.pem`:
   `install -D -m 600 -o root -g root <downloaded file> /etc/jig/app-key.pem`,
   then delete the download.
3. **The tokens to renew**, in `/etc/jig/github-tokens.json`. Each is limited to
   the repositories and permissions its reader needs, which the App must have.
   Every repository is named without its owner, and belongs to the one
   installation. For the repositories of several owners, install the App on
   each owner and list one entry per installation, each with its own files,
   in `"installations": [{ "installationId": …, "tokens": [ … ] }]` in place of
   `installationId` and `tokens`. A file belongs to one installation. Files
   are renewed one after another, and one that meets a slow GitHub or a held
   lock can take 45 seconds, so with more than six files raise
   `TimeoutStartSec` below to a minute for each:

   ```json
   {
     "appId": "<the App's client ID>",
     "installationId": "<the number in the installation's address>",
     "tokens": [
       {
         "file": "/var/lib/jig-tokens/hub/token",
         "repositories": ["app", ".jig-hub-authority"],
         "permissions": {
           "actions": "read",
           "checks": "read",
           "contents": "read",
           "issues": "read",
           "metadata": "read",
           "pull_requests": "read",
           "statuses": "read"
         }
       },
       {
         "file": "/var/lib/jig-tokens/publisher/token",
         "repositories": ["app"],
         "permissions": {
           "contents": "write",
           "issues": "write",
           "pull_requests": "write"
         }
       }
     ]
   }
   ```

   **Workflow files (`workflows` permission):** The publisher token omits
   `"workflows": "write"` by default, so an installation token cannot alter
   `.github/workflows/`. Beside each renewed token file, `renew-tokens` writes
   `<file>.permissions` (mode `0600`, holding only the token's end time, a
   non-secret SHA-256 digest of the token, and the granted permissions, with no
   secret). The host reads that file locally
   without extra GitHub requests: when `"workflows": "write"` is absent, each
   work order tells the agent it cannot deliver workflow changes, and the
   publisher refuses any proposal that touches `.github/workflows/` before
   trying a push—naming the file, the missing right, and how a person takes the
   kept patch from `unpublished/<lease>` and pushes it by hand. A conflict round
   may still take the base branch's own workflow files over unchanged. Granting
   **Workflows: Read and write** on the GitHub App and adding
   `"workflows": "write"` to the publisher entry in `github-tokens.json` opens
   pushing changes under `.github/workflows/` (still gated by protected-path
   approval when approval is enabled); because workflows run on GitHub Actions
   with access to repository secrets, granting it is an explicit owner choice.

   Each file gets the owner of its directory, and only that account can read it.
   So make one directory for each reader first, owned by the account that the
   Hub or the dispatcher runs as, which may be the same one:
   `install -d -m 700 -o <account> -g <its group> /var/lib/jig-tokens/hub`, and
   the same for `publisher`.
4. **The unit and its timer.** `LoadCredential` gives the key to this unit's
   process and to no other:

   ```ini
   # /etc/systemd/system/jig-renew-tokens.service
   [Unit]
   Description=Renew the GitHub tokens of the Jig Hub and dispatcher
   Wants=network-online.target
   After=network-online.target

   [Service]
   Type=oneshot
   LoadCredential=app-key:/etc/jig/app-key.pem
   ExecStart=/usr/local/bin/bun --no-env-file --no-install /usr/local/lib/jig-renew-tokens/main.js renew-tokens /etc/jig/github-tokens.json
   TimeoutStartSec=5min
   CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE
   NoNewPrivileges=yes
   PrivateTmp=yes
   ProtectSystem=strict
   ReadWritePaths=/var/lib/jig-tokens
   ```

   ```ini
   # /etc/systemd/system/jig-renew-tokens.timer
   [Unit]
   Description=Renew the GitHub tokens every ten minutes

   [Timer]
   OnCalendar=*:0/10
   Persistent=true

   [Install]
   WantedBy=timers.target
   ```
5. **The first renewal:** `systemctl daemon-reload`, then
   `systemctl start jig-renew-tokens.service`. The journal shows
   `github-token-renewed` for each file. Only then start the timer with
   `systemctl enable --now jig-renew-tokens.timer`, name the new files in
   `hub.json` and `publisher.json`, and restart the Hub and the dispatcher
   once. A `registryTokenFile` and `github.tokenFile` may be the same
   file; with `github.owners` each owner's file is both. Keep the personal tokens until this has run for a day: naming their
   files again is the way back.

A renewal run writes a non-secret status file beside each token,
`<file>.status.json` (mode `0600`, same owner as the directory), holding `ok`,
`checkedAt`, `endsAt` and, on failure, `reason`. A renewal that fails also
prints `github-token-renewal-failed` with the installation, the file, the
reason and `currentTokenEndsAt`, and the unit counts as failed. The other files
are renewed all the same, those of other installations too. A status file that
cannot be written prints `github-token-status-not-written` and fails the unit,
but the token is renewed.

The Hub reads each configured GitHub owner's token expiry and `<file>.status.json`
and reports them per owner on Relay's Health page (`tokenRenewals`, requested
with `X-Jig-Token-Renewals: 1`). Health shows a failed renewal at once. The
alarm follows when the token has 35 minutes or less left: with a run every ten
minutes, one failed run sends nothing, and an alarm comes about 25 minutes after
the last good run. The Hub watches the files that it reads itself; a publisher's
own token file shows only in `systemctl --failed` and the journal. An
unreadable token or status file raises it immediately, and so does a renewed
token that reaches 25 minutes before its end without a fresh renewal (so a stopped timer
raises the alarm at least 20 minutes before the token ends). When Web Push is
enabled on the Hub, viewers with `health.read` for that owner receive one
lock-screen-safe alarm notice; repeated failures send no duplicate. Once
renewals succeed again (without restarting the Hub), Health clears and one
all-clear notice is sent. New Web Push subscriptions include token renewal
alarms by default; devices enrolled before this release enable "A source token
fails or recovers" on the Account page.

When GitHub answers a read with 401, the Hub counts that owner's token as
refused until GitHub answers it again; a static personal token counts too, and
so does the registry token, shared or the owner's own, so a token refused at
the start shows even though no read runs. Only an answer to the token in the
file now counts: a late answer to a replaced token changes nothing. Health
shows the owner as failed, with what to do: replace or renew the owner's token
file, or the shared registry token file. Web Push sends the same token alarm
and its all-clear. It needs nothing from GitHub, so a Hub whose only repository
is refused still tells its viewers. A 403 or 404 for one item says nothing
about the token and raises nothing. The Hub logs `hub.source-credential` once
when a refusal begins (`state: refused`, `action: replace-token`, the source
and owner) and once when it ends (`state: answered`). The refusal is kept in
memory. After a restart an alarm raised before it neither clears nor repeats
until GitHub answers again.

The Jira sign-ins that this machine keeps have an alarm of their own
([Signing in to Jira](#signing-in-to-jira)), logged with `source: jira-sign-in`
and `action: read-sign-in-status`. A renewal that works does not end the alarm
for a token that Jira refuses, nor the other way round.

The key of a tracker beside GitHub, such as Linear, is told the same way: in the
log, as `refused` under [Source reads](#source-reads) with what to do, and with
one alarm and one all-clear through Web Push. They reach viewers with
`health.read` for a repository that one of the tracker's teams goes to, or for
any repository when a team goes to none.

### Signing in to Jira

The Hub is to read Jira Cloud through a [3LO app](../../GLOSSARY.md#3lo-app)
([design](../../design/hub-jira.md#signing-in)). `sources.jira`
([Reading issues from Jira Cloud](#reading-issues-from-jira-cloud)) reads the
token that this sign-in keeps: its `tokenFile` is
`/var/lib/jig-jira/<cloudId>-read/token`. Its `projects` and the `projects` of
the sign-in below name the same ones; after a project's key was renamed, change
both and consent again.

An access token ends after about an hour. A new one costs the refresh token,
which Atlassian replaces at every use. `renew-tokens` alone uses it. The Hub or
dispatcher gets a file with the access token and its end, as
[for GitHub](#renewing-the-github-tokens), and never sees the refresh token or
the app's secret.

Everything lies in one folder for each site and app,
`/var/lib/jig-jira/<cloudId>-read` or `-write`. No setting changes that place.

| File | Holds | Who reads it |
| --- | --- | --- |
| `client-secret` | the app's secret | root |
| `sign-in.json` | the refresh token and what the consent was checked against | root |
| `status.json` | how the sign-in stands, without a secret | root |
| `token` | the access token and its end | the one account that `reader` names |

On a machine that the installer set up, [one
command](../../tools/hub-install/README.md#read-issues-from-jira-cloud) does
steps 2 to 5 for the `read` app. Otherwise,
set it up as root on the machine that keeps the sign-in: the Hub's for the
`read` app, the dispatcher's own for its `write` app. The program is the copy in
`/usr/local/lib/jig-renew-tokens` from the section above.

1. **The app.** Signed in to Atlassian as the account made for the Hub, create
   an OAuth 2.0 (3LO) app with the resource-level grant and the scopes
   `read:jira-work` and `read:jira-user`; a write app also needs
   `write:jira-work`. Its callback is
   `<dashboardOrigin>/sources/jira/callback`. That account gets a role on the
   served projects only, and administers nothing. Nobody works in Jira as this
   account, and no automation rule of yours may act as it: the history then names
   the Hub's account for a change that no dispatcher made, which looks like
   another server, and [stops the whole project](#a-stopped-jira-project). For a write app the role must
   not allow deleting issues, or other people's comments, attachments or
   worklogs: Jira cannot take that out of `write:jira-work`, which covers
   creating, editing and deleting alike, so the account's role is what forbids
   it. An account that may do one of these anywhere is refused.
2. **The folder and the secret.** `cloudId` is the site's, which
   `https://<site>.atlassian.net/_edge/tenant_info` names. The folder and every
   directory above it belong to root, are no links, and nobody else may write
   there, or nothing is read, sent or written:

   ```sh
   install -d -m 755 -o root -g root /var/lib/jig-jira
   install -d -m 711 -o root -g root /var/lib/jig-jira/<cloudId>-read
   install -m 600 -o root -g root <file with the secret> /var/lib/jig-jira/<cloudId>-read/client-secret
   ```

   Then delete the file it came from. Leave `/var/lib/jig-jira` out of copies and
   backups: two machines that renew one sign-in end it for both, and a refresh
   token from a copy that is older than ten minutes ends it too. After a restore
   of the whole disk, run `consent-jira` again. The Hub's own backup does not
   hold this folder.
3. **The configuration**, in `/etc/jig/jira-read.json`. `projects` are the keys
   of the served projects, and `reader` is the number of the account that the
   Hub (for a write app, the dispatcher) runs as: `id -u <account>`:

   ```json
   {
     "jira": {
       "app": "read",
       "cloudId": "<the site's cloud ID>",
       "clientId": "<the app's client ID>",
       "callback": "https://hub.example.com/sources/jira/callback",
       "projects": ["ABC"],
       "reader": 998,
       "hub": "<the Hub's configuration>"
     }
   }
   ```

   `hub` is for the machine of a running Hub that has `sources`. The Hub then
   shows when the sign-in needs you and, once it has `sources.jira`, each
   renewal takes its requests from its hourly budget for Jira sign-ins, 240. Leave it out on another
   machine: the status file and the journal say it there.
4. **The consent:**
   `bun --no-env-file --no-install /usr/local/lib/jig-renew-tokens/main.js consent-jira /etc/jig/jira-read.json`
   prints Atlassian's address. Open it in a private window, sign in as the
   account made for the Hub and accept. Copy the address the browser is then
   sent to and paste it into the command within ten minutes; its page need not
   load.

   On the machine of a running Hub, add `--hub <the Hub's configuration>` and
   `--person <your name at the front>`, such as `alice@example.com`. The
   command then goes on by itself when the browser comes back through the
   [front](../front/README.md): the Hub hands the code to the command that made
   the `state` in that address, once and within ten minutes. It keeps the code
   in memory only, and could not use it without the app's secret. Only the
   browser of the person you named finishes or refuses this consent. That person
   must be on the private network and one whom this Hub
   [lets in](#let-a-viewer-in), and the Hub must trust a front (`authMode`
   `front` or `both`). Wherever that does not work, pasting the address does.

   Before it keeps anything, the command checks that the token reaches exactly
   this site with exactly these scopes, that the account does not administer the
   site, that a write app's account may neither delete nor administer in any
   project, and that it reaches the named projects and no other. It asks you to
   confirm the account, and that no automation rule acts as it. From then on only that account may consent on this
   machine. A write app's first consent needs `--account <account ID>`, the one
   that the read app's consent showed.
5. **The unit and its timer,** one instance for each configuration, and one
   configuration for each site and app. The unit of the GitHub tokens cannot
   write to `/var/lib/jig-jira`, and `renew-tokens` refuses a GitHub token there:

   ```ini
   # /etc/systemd/system/jig-renew-jira@.service
   [Unit]
   Description=Keep the Jira sign-in of the %i app
   Wants=network-online.target
   After=network-online.target

   [Service]
   Type=oneshot
   ExecStart=/usr/local/bin/bun --no-env-file --no-install /usr/local/lib/jig-renew-tokens/main.js renew-tokens /etc/jig/jira-%i.json
   TimeoutStartSec=3min
   CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE
   NoNewPrivileges=yes
   PrivateTmp=yes
   ProtectSystem=strict
   ReadWritePaths=/var/lib/jig-jira
   ```

   ```ini
   # /etc/systemd/system/jig-renew-jira@.timer
   [Unit]
   Description=Look after the Jira sign-in of the %i app every minute

   [Timer]
   OnCalendar=minutely
   AccuracySec=1s
   Persistent=true

   [Install]
   WantedBy=timers.target
   ```

   `systemctl daemon-reload`, then
   `systemctl enable --now jig-renew-jira@read.timer`.

A run renews once half of the token's life is over, and otherwise sends nothing.
Atlassian takes a used refresh token again for ten minutes, so keep the timer at
one minute: a run that was cut short, or whose answer was lost, is repeated by
the next one. During an outage the runs slow to one request in about three
minutes after the first ten, and never stop.

Every new token passes the checks of the consent before the reader gets it: the
site, the scopes, the account, its rights and the served projects. When one does
not pass, or Atlassian refuses the renewal, that is written into `sign-in.json`
and the reader's token is removed. A run that is stopped between the two is
finished by the next one, without asking Atlassian. The next try comes after one minute, then after two, four and so on up to
an hour. Once the cause is gone, a try brings a token again. An answer that says
nothing about the sign-in, such as a 503, leaves the token that passed. A
changed `projects` list needs `consent-jira` again. A token that Atlassian gave
out before still follows the account's rights in Jira until it ends, so take a
right away in Jira first.

A renewal takes five requests to Atlassian, or more with many projects. When the
Hub's budget is spent, nothing is sent until the next hour. A Hub that does not
answer or cannot count now holds no renewal back. When the Hub could not be
asked, the journal says `jira-hub-not-asked` with a `code`
(`invalid-configuration` for a `hub` that cannot be used, or `hub-unreachable`)
and the `problem` behind it, such as `timeout` for an answer that took longer
than three seconds.

Of the Hub's configuration, the renewal and `consent-jira --hub` use only
`instanceId` and `databasePath`, or `statePath` for a database in PostgreSQL.
They open none of the files that it names, so `databaseUrlFile` stays readable
by the Hub's own account alone.

`status.json` holds the site, the account, the last renewal and a state:

| State | Meaning | What to do |
| --- | --- | --- |
| `signed-in` | The token is good. | Nothing. |
| `waiting` | No renewal comes through, since when and why. | Nothing: it passes by itself. |
| `refused` | Atlassian or a check refuses, or a file is not as it must be. | Correct what the reason names. |
| `ended` | Atlassian ended the consent. | Consent again. |

With `hub` set, `refused` and `ended` also show under
[Source reads](#source-reads) as "Needs a person" and send one alarm through Web
Push, and one all-clear when it is over. They reach viewers with `health.read`
for any repository, so they say only that a Jira sign-in needs a person; the
reason is in `status.json` and the journal. Every run tells the Hub how all the sign-ins
below `/var/lib/jig-jira` stand, so a Hub that has just started sends no
all-clear for one that still needs somebody. A sign-in without its `token`, or
whose status cannot be read or written, as on a full disk, needs somebody too:
its `status.json` is then empty, and the journal has the reason. Remove the
folder of a sign-in that you gave up, or its last state goes on counting.

A folder that others may change and a lock that does not end leave the status as
it was; the run then fails and its journal names the reason. A damaged
`sign-in.json` cannot be mended: remove it and run `consent-jira` with
`--account` and the ID of the account made for the Hub, so that no other account
can take its place.
Atlassian ends the consent when the password changes, somebody revokes it, or
nothing renews for 90 days. The reader's token is then removed, the runs send
nothing more, and the journal says `jira-sign-in-ended` once. Run `consent-jira`
again with the same account.

**A new secret of the app** goes beside the old one as `new-client-secret`. Then
`consent-jira --new-secret`, as the same account, puts it in the old one's place
once Atlassian has taken it. When it is refused, the old one stays.

**Another account** replaces the one of the sign-in with a command of its own.
Put the new account's app into a new configuration, and its secret beside the old
one as `new-client-secret`. Then
`change-jira-account <new configuration> --from <the present account's ID>` takes
the options of `consent-jira` except `--new-secret`, makes the same checks and refuses the present
account. For a write app, `--account` names the account that the Hub reads as by
then. The old sign-in stays until the new one is on disk. `sign-in.json` keeps the
IDs of the earlier accounts. Put the new configuration in place of the old one
within two minutes: a renewal with the old one says nothing until then, and
`refused` after that, when the new app has another client ID on the same site
and app role. With the same client ID, the renewal goes on with the new sign-in
if the old configuration still matches the site, app role and served projects.
After a stop, run the command again and put the new configuration in place. If
the old token is still on disk, the next successful renewal replaces it. The
timer runs every minute.

**When a file was stolen,** or may have been: signed in as the account made for
the Hub, remove the app under *Connected apps* in the Atlassian account. That
ends the refresh token and every copy of it; an access token that is already out
may work for up to an hour more, so take the account's role in the projects away
for that time if it matters. Then make a new client secret in the developer
console and put it into `client-secret` as in step 2: assume that the old one
is known, whichever file it was. Remove `sign-in.json` and `token`, and
run `consent-jira` with `--account` and the ID of the account.

**Going back to a release before this one.** Before the older Hub starts, take an
entry with the key `jira-sign-in` out of `sources.breakers`: the older Hub refuses
to start with a key that it does not know. If you also put the older program into
`/usr/local/lib/jig-renew-tokens`, disable the timer first: that program refuses
the configuration of a Jira sign-in, and the token ends within the hour.

**What this does not protect against:**

- **Root on this machine,** and whoever reads its disk: the files are not
  encrypted. The token is also in the memory of the programs that use it.
- **A token that is already out.** Removing the file does not end it at
  Atlassian: a reader that kept a copy can use it until its end, within the
  account's rights in Jira.
- **A stop between Atlassian's refusal and the note of it,** or, on a full disk
  that takes no note, before the token is removed. The next run finds the
  refusal only by asking again; until Atlassian can be asked, the reader keeps
  the token that passed before, at most until its end in about an hour.
- **The person at the browser.** The callback proves whose browser came back, not
  that they wanted to: a link made with this consent's `state` can end it, and
  it is started again. A pasted address proves nobody. At the first consent the
  operator's `yes`, and for a write app `--account`, say which account is right.
  The address with the used code stays in the browser's history; a private window
  forgets it. Refusing a new consent leaves an earlier one as it is.
- **Accounts that may use the Hub's administration socket.** They can spend the
  hour's requests, or say that a sign-in is well until the next run.
- **A wrong `hub`,** or a Hub that is not there. The renewals then go on without
  its budget and without an alarm.
- **An answer lost just before the budget ends.** If the next hour begins more
  than ten minutes later, Atlassian may refuse the used refresh token, and
  somebody has to consent again.
- **A clock that is set back.** It ends the waits after a refusal early, and the
  Hub's budget may grant nothing until the clock has caught up.
- **Two runs in the same moment.** While one sign-in is just being refused,
  another one's run can tell the Hub that all is well. The next run corrects it,
  with a second alarm.
- **A timer that stopped.** Nothing tells the Hub: watch the unit as you watch
  others on this machine. A Hub with no repository has nobody to alarm.
- **A second machine with a copy of the files.** Both renew, and Atlassian ends
  the sign-in for both. A copy of the Hub's database holds none of these files.

### Source reads

Health lists each source the Hub reads, once for each kind of source and
repository (`sourceReads`, requested with `X-Jig-Source-Reads: 1`):

| State | Meaning |
| --- | --- |
| `ok` | The last check and listings came through. Just after a restart it rests on the last whole scan until the first listing ends. When single Jira issues could not be read, `reason` names how many (for a viewer who sees every repository the source feeds). |
| `waiting` | The source was never read whole. |
| `failing` | The last check or listing did not come through, or the last scan of a source that nothing lists. The Hub tries again by itself. |
| `refused` | The source refuses the Hub's token or key. The reason says what to replace. |

`readAtMs` is when the source was last read whole: the oldest of its last good
listings (open issues every 5 minutes, pull requests every 90 seconds), or its
last whole scan when nothing lists it and after a restart. It stands still while
the reads fail, so the age grows.

`deliveries` counts the webhook deliveries of the last hour that had an effect,
with their average and slowest time. A time runs from the receipt stored with
the delivery until the read that covered it was durable, so a wait over a
restart counts whole. A delivery that still waits is not counted; the state and
the age show why. A viewer gets them only with `health.read` for every
repository that the source's items go to: for a tracker team that goes to
several, all of them, and for one that goes to none, nobody. The times are kept
in memory and begin anew with a start.
Measuring starts no timer and is never waited for, so it cannot hold up a stop.
The ages and the delivery times are renewed once a minute together, a changed
state at once.

### Reviewer health

Health and `jig hub reviewer-health <configuration>` show when GitHub last
reported a review or reviewer check and how many commits are waiting. The hub
counts pull requests it opens or takes over, including those from configured
authors. It holds new pickups and affected repair rounds when fresh reads show
at least `review.reviewer_silent_pulls` overdue heads (3 by default) and no
reviewer report for 30 minutes. A report, the end of demand or a policy change
can release the hold. Work resumes in its usual order, and Health shows when
the reviewer reported again.

Devices subscribed to reviewer notices with Work and Health access to the
repository get one Web Push notification per active incident. Jig drops the notice
if the hold ends before delivery. Health shows up to 64 reviewers, with active holds first. The server CLI lists every observed reviewer.


To update an existing renewal timer after upgrading the Hub, replace
`/usr/local/lib/jig-renew-tokens` with the new Hub build owned by `root`, run
`systemctl start jig-renew-tokens.service` once, and confirm `<file>.status.json`
appears beside each token file. The timer unit itself does not change.
`GitHub answered 401` means a wrong App ID or key, `404` a wrong installation,
and `422` a repository or permission that the installation does not have. To
drill the alarm once, suspend the installation on GitHub, start the service and
confirm Health; the push notice follows once 35 minutes are left. Then resume the installation and start the
service again to confirm recovery and the all-clear.

The host's own `gh`, which reads an offered issue, keeps its sign-in. No timer
renews that.

The Hub and the dispatcher may run as `systemctl --user` units of one account.
The renewal stays a system unit all the same, because every program of that
account could read a key that a user unit can. For the same reason name no
key in `sources.github.app` of an App that may write: each of an App's keys
has all of its permissions, whatever the renewed tokens are limited to. A script that reads a
renewed file itself must take the first line only.

### Receiving webhooks

`createWebhookVerifier` returns the `webhook` adapter for `startHub`'s `auth`.
It checks the signature over the exact bytes received, before anything parses
them. A Linear delivery must also carry a signed `webhookTimestamp` within
five minutes of the Hub's clock, and no header can stand in for it. To rotate
a secret without losing a delivery, list the new one beside the old one until
the source has switched.

`createWebhookHandlers` returns the `github` and `linear` handlers for
`startHub`'s `handlers.webhooks`. A handler derives the item and the event's
identity from the signed bytes alone. The delivery ID in the headers is
unsigned, so it is kept only as a hint for diagnosis. Linear signs a new send
time when it sends an event again, so the identity leaves that time out. When
an issue changes teams, the Hub reads it again in the team it left as well. An
event that names an issue and no team, such as a Linear attachment, is looked
up among the issues the Hub already keeps. The reply says what happened:

| Reply | Meaning |
| --- | --- |
| `202 recorded` | The item waits for a read. This is durable before the reply. Linear gets `200 recorded`, because it retries any other status. |
| `200 duplicate` | The same event was recorded before. |
| `200 ignored` | The event names no item whose facts the Hub keeps, or its source has no partition. The log names a missing partition, and sending the event again would not add it. |
| `400` | The bytes are signed but do not have the shape the source sends. |
| `401` | The signature or its time is wrong, or this Hub does not serve the repository or team. |
| `503` | The source binding or the storage gave no answer. The delivery must be sent again. |

### Reading the sources

`createGithubReader` reads pull requests, issues and the checks of a commit.
`createLinearReader` reads issues. Every page is a call of its own: the
[circuit breaker](../../GLOSSARY.md#circuit-breaker), the budget and the
deadline decide before anything is sent, and the source binding is verified
again before each page. All pages of one pull request must show the same
head, base, base branch and update time, or the whole read starts over.

`createSourceRefresher` commits what a reader found. Storage refuses an answer
when a delivery arrived after the read began, and the refresher then reads
again. When three reads were overtaken, or a read was refused or failed, the
known facts stay and a [coverage gap](../../GLOSSARY.md#coverage-gap) records
the reason and, when it is known, the earliest time to try again.

An answer is kept as the source gave it. A value the source left out or
failed to give stays absent, which differs from an empty list and from a
confirmed "none". A list that was cut short or partly hidden makes the read
partial. It never takes back a known label, reviewer, blocker or link: such a
list is left out, except that the issues a pull request is seen to close are
always kept. The last known value then stays, and its coverage becomes
`unknown` until a read sees the whole list again. The forge's review decision
is recorded beside the reviews, never computed from them, and it holds for ten
minutes after the read.

When a pull request closes more issues than its first page shows, the reader
asks for the other pages. If the Hub still does not know every issue that an
open pull request closes, it treats none as proven free. When the Hub reads one
issue by itself, not in a listing, the answer also names the open pull requests
that close it, and that list decides: the issue waits while it names the pull request, is older than the failed read, or
is cut short itself. No other issue waits. The Hub reads a pull request with a
cut list again after one minute, then after two, four and so on up to an hour,
and a whole list ends the wait at once. It reads an issue that it would
otherwise start again after the same growing times, to get a newer list. So a
closed pull request frees the issue even if the Hub can no longer read the
pull request's repository, also when an earlier read had shown the issue. The
issue's newer list also decides once a later read of a cut list no longer shows
the issue.

Linear links a pull request by its web address, so give `createLinearReader`
the forge and the stable IDs of its repositories. If it cannot name every pull
request an issue links to, it records none of these links.

### Finding deleted items

`createInventoryScanner` runs one
[inventory scan](../../GLOSSARY.md#inventory-scan): it lists every pull
request of a repository, or every issue of a repository or team. Once all
pages have arrived it reads each missing item directly, and removes the row
only if the answer shows the repository or team without the item. A refused,
hidden, moved or failed read keeps the row and marks it unverified. A scan
that stops before its last page changes no row. One that stops later reports
why, with the rows it had removed.

A scan that a time limit, a spent allowance, an outage or a restart interrupts
keeps its place in the database, and the next one goes on from there: with the
next page, the next missing item or the next open pull request. So a large
repository is covered in parts, and no page is asked for twice, except the one
the scan stopped at. It starts over when the source refuses the place, when the
repository's binding changed, or when it got no further for a day. The scan
that a delivery repair starts keeps no such place.

### What the Hub schedules

`startSourceSchedule` runs in the started Hub until it stops. Every partition
and every scan has its own turn, so a busy source holds up no other.

- **Notices.** It calls `drainSourceInvalidations` at the start and on every
  pass, which finishes the notices that a crash left between the source and the
  work that depends on it.
- **Reads.** It calls the refresher's `refreshPending` for a partition within
  ten seconds of a delivery, or as soon as the pass before it has ended, and
  every 30 seconds without a delivery. Several deliveries for one item in that
  time lead to one read.
- **Holds.** A pass leaves out an item until its hold ends, and a new delivery
  for the item ends the hold. The Hub's own spent budget holds the item until
  the next hour begins. A spent quota of the source holds it until the time the
  source names, or else for five minutes. Both end the pass as well. When
  another read would only meet the same answer, such as a hidden item, a broken
  reply or missing access, the hold is an hour. For a pull request such a hold,
  and that of a server fault, is a minute after the first failure and doubles
  with each one in a row, up to an hour. When it ends, the next pass reads the
  pull request again, even if no delivery named it, unless it is known to be
  closed. A good read or a restart of the Hub starts the count anew. Work names
  the failed read of an open pull request and when the next one may come. A
  failure that may pass on its own, such as an unreachable service or a
  comparison that kept moving, comes back on the next pass.
- **Recovery checks.** When the hold of an open circuit breaker ends, it sends
  one small query, and never repeats it. Reads start again only when that
  query is answered. The hold is stored, so it and its end survive a restart
  and a restore. A Hub that died during the check waits until its time is over.
  When the query cannot even be made, for example because the token's file is
  missing, the Hub stops asking. Correct the cause and restart the Hub: it asks
  again within 30 seconds.
- **Scans.** It starts a scan of each repository and team every hour. One that
  did not finish goes on after five minutes, or when the hold that stopped it
  ends.
- **Listings.** Every five minutes it lists the open issues of each GitHub
  repository (up to ten pages of 100, newest change first) and each Linear team
  (up to twenty pages of 50, excluding `completed`, `canceled`, `duplicate` and
  trashed issues, newest change first). It then reads the ones the Hub never
  read, the ones that changed since it did, and the ones the Hub holds as open
  but the source no longer lists, at most 100 in a pass. A lost issue delivery
  is repaired this way, and polling-only Linear workspaces stay current without
  webhooks. An issue that did not change is not read again, because that would
  end an offer that rests on it. On Linear `RATELIMITED` or HTTP 429 answers,
  the transport reads `x-ratelimit-complexity-*`, `x-complexity`, and
  `x-ratelimit-requests-*` headers to hold until the spent window resets.

A source is first read once its binding has been checked. Four sources
are checked at a time, so one slow registry does not hold up the others.

A reader never repeats a failed request. The
[transports](src/adapters/sources/) repeat one that met an outage once, charge
the repeat to the budget and report a failure that remains as exhausted, which
opens the breaker. A source may send a spent rate limit or an unavailable
service as an error in an HTTP success. The transports report those as failures
too, so that the budget and the breaker learn of them. An answer larger than
16 MiB is refused.

The log's `hub.source` event names the step that failed. The fault
`outbound-record-damaged` names a source whose stored hold or budget cannot be
read, and `outbound-storage-failed` one the database failed for, such as on a
full disk. The Hub sends that source nothing. Each is logged once for each
source. The `hub.webhook.refused` event records the status, the closed
refusal code, the sender (`github`, `linear` or
`unknown`), the event kind the sender's unsigned event header names (a kind
from a closed list, else `other`, or `unknown` without the header), the check
it failed and the process-wide refusal count. The first refusal in each group
per minute emits a line. Health counts every refusal. The checks are `http`
(the HTTP parser refused it), `route`, `size`, `signature`, `body` (not a JSON object),
`shape` (a signed body without the IDs its event needs), `scope` (a source
this Hub does not serve), `busy`, `deadline`, `sender-left` (the sender hung
up before the answer or before its whole body came, so it saw a timeout and
learns nothing) and `other`. A
connection that ends or is reset without a request in flight, as when a proxy
drops an idle connection, is no refusal and is not logged. A signed delivery
of a kind the Hub does not use is answered 2xx and counted in
`hub.webhook.ignored` by sender and kind. Health shows the exact number of
the last hour's refusals and their largest groups by sender, kind and check,
counted to the second, to a viewer who sees every
repository this Hub serves and sends `X-Jig-Webhook-Refusals: 1`. An error
message could quote a credential, so the event holds only the kind of the
error and the leading codes of a refusal.

### Warning before a disk or an account runs out

Every ten minutes the Hub stores how much the disk with its own files has left,
and what each account that its hosts report has used, with its reset time. It
keeps these readings for 21 days, so that a weekly clean-up is seen twice. From
them it forecasts when the disk is full or the account reaches its reserve. A
Hub with its database in PostgreSQL watches the disk of its `statePath` and not
that of the PostgreSQL server, which needs a watch of its own.

- **The range.** The earliest time follows from the faster of two paces, the
  latest from the slower: of the last day and the last 3 days for a disk, and of the
  last 1 and 3 hours for an account. A forecast also says how many readings
  its pace rests on and since when.
- **Clean-ups.** The pace comes from the losses between clean-ups only. A
  clean-up that recurs, one of two or more that free similar amounts within 21
  days, adds no space: the low point before the last one counts as what is
  left. A one-time clean-up adds what it freed. A rise of less than 3
  percent of the disk is ordinary coming and going, and no clean-up.
- **No forecast.** Fewer than four readings, or readings over less than 6 hours of
  a disk or 1 hour of an account, give the last reading and no forecast. That
  holds for the first hour of an account's new window too. A reading older than an hour counts as old, and
  never as room left. An account at its reserve needs no pace: one reading says
  that it is out now.

A warning starts when the earliest time is near and, for an account, comes
before its reset. It stays one warning while the forecast shifts, and also
across a restart. A warning that the log could not take, or whose Hub died
before or right after it, is logged again by a later pass. It ends when the
account's window begins anew, or when the forecast leaves half as much time
again as starts a warning. A missing or old reading does not end it.

Set how many hours ahead the Hub warns, from 1 to 168, in the Hub's
configuration. These are the defaults:

```json
"runOutWarning": { "diskHours": 24, "accountHours": 6 }
```

A release from before this setting refuses a configuration that has it, so take
it out before you return to one.

The log's `hub.run-out` event has the state `open` when a warning starts and
`ended` when it ends. Both name what they are about, and `subject` is the same
in the two. The first also has the earliest and the latest time, the basis and
the act that helps: `free-disk-space` or `use-another-account`. A pass that fails is the same event with the state
`failed` and its fault. The dashboard and notifications do not show warnings
yet, and the Hub does not read the disks of other hosts.

### Limits

- A restart costs a source at most one block of its hour: a twentieth of
  `callsPerHour`, and what was about to be sent. A Hub that restarts again and
  again can so spend the hour without a request.
- A Hub whose clock went back sends nothing to a source until the hour it
  recorded comes, when that is the next one. From two hours ahead on, it takes
  the recorded time for wrong. The budget then starts this hour again as soon
  as the time can be trusted, and a restart checks a held source again within 30
  seconds. Each such step of the clock can let one more `callsPerHour`
  through.
- The check of the bindings before a restore has no storage yet. It counts its
  requests by itself and does not see an open hold.
- An open pull request the Hub has never read waits for an inventory scan or
  its next delivery. Inventory scans normally run hourly. Page limits, API
  holds and failed scans can delay discovery.
- The queries have run against scripted answers only, never against GitHub or
  Linear themselves.
- Without `sources.github.app`, scheduled reads reconcile managed pull requests
  and hourly scans read open pull requests, but an unmanaged pull request
  closed or merged without a delivery stays open until a later read.
- A repository or team can take several listing passes to cover. An issue
  farther down the list waits for its page. An issue closed without a delivery
  can stay open in the Hub until a complete listing finds it missing and a
  direct read confirms the closure.
- Managed pull readiness reads checks and review threads past their first 100
  in at most 20 page reads, including a recheck when checks span multiple
  pages. One read has ten seconds. When a time limit, an outage or a spent
  allowance ends it, the Hub keeps the pages it got in memory, for up to an
  hour, and the next read of that pull request goes on from there. Before that
  read ends, it asks again whether the kept pages still hold. The request for
  the checks counts toward the 20, and the one for the threads comes on top. If
  only the checks changed, it reads the checks anew and keeps the threads, also
  when only the recheck at the end of a read shows it. If the pull request
  changed, it starts over. A restart starts over too. Transport retries also
  count against the source request budget. If the check results disagree across
  reads or a required page cannot be read, readiness stays unknown.
  Standalone commit reads still take the first 100 checks. If there are more,
  or a check has an unknown state, the Hub leaves the commit's CI state
  unknown and reads it again every hour.
- An issue that moves to another visible team leaves a `stale-unverified` row
  in the old team. The Hub reads it again every hour, and only a scan that finds
  the issue in no visible team removes it.
- One write settles at most 200 of the rows a whole scan missed. The rest
  follow right after it, so a page read in between can still show some of them
  as current.

The [installed walkthrough](../../tools/packages/hub-sources-program.test.ts)
sends signed, forged and repeated deliveries to the installed Hub, ends it
without warning, spends its budget and opens its breaker. The
[webhook suite](../../tools/packages/hub-webhook-intake.test.ts) sends raw
HTTP to a running Hub over real storage. The
[read](../../tools/packages/hub-source-read.test.ts),
[fact](../../tools/packages/hub-source-facts.test.ts) and
[scan](../../tools/packages/hub-inventory-scan.test.ts) suites script what the
sources answer.

## Private connectors

Some sources cannot send webhooks to the Hub, or cannot be reached from it. A
[private connector](../integration/README.md) runs beside such a source and
reports what it reads there. A report is a hint, like a webhook: it never
authorizes work, and it never overrides what the Hub has read itself. Where the
Hub can read the source, a report makes it do so. Where it cannot, the item
shows what the connector said, marked as unconfirmed.

### Enrolling a connector

A connector joins as any host does, with a role and a scope of its own. The
scope names each source, what the connector may say about it and nothing else:

```json
{
  "repositories": [],
  "queues": [],
  "sourceBindings": [
    {
      "sourceInstanceId": "tracker.example",
      "scope": "engineering",
      "factFamilies": ["tracker", "inventory"],
      "trackerFactFamilies": ["issue-state", "assignee", "labels", "links"]
    },
    {
      "sourceInstanceId": "forge.example",
      "scope": "acme/app",
      "factFamilies": ["forge", "ci"],
      "ciProviders": ["buildkite"]
    }
  ]
}
```

```sh
bun --no-env-file --no-install main.js join --hub https://hub.example \
  --instance hub --fingerprint "sha256:<hub key fingerprint>" \
  --role integration --scope scope.json --label connector
```

- **`scope`** is the repository's present `owner/name`, or the namespace the
  Hub keeps the tracker's issues under: the team ID for Linear, the repository
  ID for GitHub issues.
- **`inventory`** lets the connector list a whole scope, next to the family it
  lists.
- **One connector for each source.** The Hub refuses a join or a grant with
  `host-conflict` when another enrolled connector already reports the same
  facts of the same scope. Revoke that one first, or change its grant.
- **The credential reaches nothing else.** A work claim, an effect, a launch or
  a write to a source is refused with `outside-scope`.

`grant hub.json <host> --scope <file>` changes what it may report, and takes
effect for a batch that is already on its way: the Hub checks the grant again
in the transaction that stores the batch, and refuses it with `grant-stale`.

### Configuring connectors

Enrolling is enough for a tracker. `connectors` in `hub.json` names what else
the Hub has to know. The whole part and each of its fields are optional:

```json
"connectors": {
  "repositories": [
    {
      "sourceInstanceId": "forge.example",
      "repositoryId": "1001",
      "name": "acme/app",
      "formerNames": ["acme/old-app"]
    }
  ],
  "snapshotKeys": [
    {
      "providerId": "tracker-vendor",
      "sourceInstanceId": "tracker.example",
      "publicKey": "<Ed25519 public key, base64url>"
    }
  ]
}
```

- **`repositories`** gives the stable ID of each repository that only a
  connector reads. Reports about one the Hub does not know are refused. Those
  under `sources.github` are known already as `github.com` and are not repeated.
  A report may still use one of the `formerNames`. A grant may not. Names that
  differ only in case within one source are refused at startup. Configurations
  with matching IDs across forges, or with grant names that match across forges,
  stay accepted for startup and connector intake; viewer `work.list`,
  `work.show`, native-only feeds and `work.rounds` scope pull requests by forge
  and omit bindings whose current name collides (ignoring case) with another
  binding, while keeping a single unambiguous native binding visible when only
  connectors collide with it.
- **`snapshotKeys`** pins the key of a provider that signs whole inventories. It
  is a public key, so it stands in the file itself.

### What a connector's request does

`createSourceIntakeHandlers` and `createInventoryIntakeHandlers` serve the host
listener. Every request is one transaction of the recovered storage, which
keeps the complete reply under the host's ID and the request's key. So a
connector that was killed before it saw the reply sends the same request again
and gets the same reply, also from the Hub's next process. The same key with
other content is refused with `key-reused`. A new signing key changes nothing
about this.

The first report of an approved source [adds its partition](#adding-a-partition).
After a report is stored, the work partition hears of it, and the
[schedule](#what-the-hub-schedules) reads the item if the Hub reads that source.
Webhooks and reports wake the same reader, so those that arrive together lead to
one read.

A connector's inventory has the rules of the Hub's own
[scan](#finding-deleted-items), with a boundary the Hub issues for 15 minutes.
A missing page or an expired boundary changes no row, and a repeated request
for the boundary returns the first one with its first expiry. When the last
page has arrived, the rows the scan missed are marked unverified, up to 200 in
one write and the rest right after it or at the next start. A scan that began
before another one of the same scope and ended after it changes no row. A row
is removed only in one of two ways:

- The Hub reads the item itself and finds it absent. It asks about the missed
  rows when the scan ends, and every five minutes while the boundary lives about
  those it could not read. A later whole scan of the scope ends this.
- The last page carries a snapshot of the whole scope, taken after the scan began
  and signed with a key in `snapshotKeys`. The provider's clock must not be
  behind the Hub's, or the Hub refuses the snapshot.

Without either, the rows stay marked for a person to settle.

The [connector suite](../../tools/packages/hub-connector.test.ts) sends signed
requests of an enrolled connector to a running Hub. The
[restart suite](../../tools/packages/integration-hub.test.ts) kills the
installed poller on either side of the reply of a Hub in the test process. The
[installed walkthrough](../../tools/packages/hub-connector-program.test.ts)
runs the installed Hub on PostgreSQL and sends it requests through the poller's
transport, without the poller itself.

## Independent Hub recovery log

A restored Hub database can be missing decisions that were already made.
The [recovery log](../../design/hub-storage/README.md#restore-and-transfer)
keeps those decisions outside the Hub backup set so recovery can verify and
replay them in order.

`@jig/hub/recovery-log` defines the reader and writer contract. The
[SQLite adapter](src/recovery-log/sqlite.ts) keeps the log
[in a file](#the-recovery-log-in-a-file): `openSqliteRecoveryLog` for the Hub and
`openSqliteRecoveryCoordinator` for the operator's part. The
[PostgreSQL adapter](src/recovery-log/postgres.ts) exposes
`openPostgresRecoveryLog` for the Hub and `openPostgresRecoveryCoordinator`
for the operator, each with its own connection credentials.

- `append` commits the immutable payload by digest before it references the
  payload. It then locks the coordinator and partition head, verifies the
  expected fence, epoch, sequence and digest, and commits the decision, its
  sensitive evidence and the new head together. A refused append keeps none of
  them, so no evidence stays that no decision names. A damaged log also
  refuses it, so a Hub that is already serving pauses at its next decision. In
  PostgreSQL that is when the newest entry of that partition, or its payload, is
  missing or changed. A file refuses when another program wrote to it. Damage
  further back, or by the disk itself, is found at the next start, backup or
  restore.
- `advanceFence` compares the current coordinator state and advances its fence.
  A restore also increments the [recovery epoch](../../GLOSSARY.md#recovery-epoch)
  and, in the same commit, records the Hub's new authority generation in
  `authority_advance`. The epoch is an unsigned integer at rest. The Hub
  protocol signs the epoch when it is exchanged with enrolled clients.
- `readTail` takes the active fence and a local checkpoint. It verifies the
  retained chain, its payloads and the latest head in one database snapshot,
  returning the entries after the local checkpoint once all checks pass. The
  part up to the checkpoint is verified by queries inside PostgreSQL, which
  recompute each entry digest and, because that covers only the payload's
  digest, hash each payload as well. Only the rest crosses the network. A
  refused chain names the missing or damaged entry.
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

Both parts go through history in pages, and the client timeout starts again for
each page, so a long log does not outlast it. A page of the part inside
PostgreSQL covers at most 10,000 entries or 64 MiB of
payloads and takes about 0.1 seconds. With entries of 1,200 bytes that part takes
0.3 seconds for 40,000 entries and 3 seconds for 400,000, plus one round trip
for each page. A query that fails or outlasts its limit returns `unavailable`,
and the start refuses.

The returned tail and each entry that crosses the network are subject to the adapter's configurable `maxTailBytes`
budget, 64 MiB by default. A read that exceeds it returns
`tail-limit-exceeded`. Increase the budget for larger recoveries.

## Opening recovered storage

Use `recoverHubStorage` from `@jig/hub/storage` with the provisioned SQLite
path, the pinned instance identity, the independent log and the operator's
expected fence. Opening advances the fence before inspecting the log. It
checks the local operation and digest against every retained partition head,
then replays missing decisions in their original order under one SQLite writer
lock. A restore also advances the epoch and the authority generation, and
records the quarantine deadline,
six minutes ahead. The first recovery of a newly provisioned database records
the same deadline.
The supervisor completes the [restore sequence](../../design/hub-protocol/ordering-and-recovery.md#restore-fence-recovery-epoch-and-reopening-predicate)
before reopening admissions.

Storage and the server answer from one quarantine rule, evaluated on each
request. With the recovered storage as `startHub`'s `authority`, admissions
stay closed until the deadline has passed and every restored effect has a
disposition. A restored effect is one consumed before the deadline. It holds
admissions while it is possibly started, possibly sent or running, and
settling or escalating it releases them without a restart. An unconsumed
reservation expires within the quarantine, and an effect consumed after
reopening never closes admissions again. A backup written under a faster clock
moves the deadline past its latest outstanding effect or reservation, so
admissions wait for that time.

Only the host that consumed an effect can settle or escalate it over the
network, and only while its grant is enabled and unexpired. A restored effect of a host whose
grant has expired therefore holds admissions until a newer
enabled grant is applied and that host settles or escalates it. When the host
never returns, revoke it, also if it is revoked already. Its open effects are
then escalated, and those that the Hub had let it begin go on holding
admissions until you [decide them](#decide-an-effect-that-nothing-settles).
Source intake, credential refresh and a host's leave stay open through a
long hold. Intake records or reconciles observations. Refresh stages a
replacement under the same enrollment, grant revision and scope. First use
advances the grant revision for the same scope. Leaving revokes the
enrollment and releases its leases. All three leave admissions closed.
Use the effect decisions above to release a restored effect.

`epoch.current` reports the same state. It gives no end time once only a
restored effect holds admissions. During the quarantine the Hub answers
`lease.renew` itself, with `quarantine-active` for every lease, and extends
none. Without an `authority`, the server applies only the deadline in the
startup evidence.

`recoverHubStorage` does not check the last condition of the restore sequence,
verified source authority. The `restore` command
[does](#source-bindings-at-a-restore) before it calls this function. Any other
supervisor must verify every bound repository and tracker itself before it opens
a listener.

The database must be newly provisioned and migrated, with every partition at
sequence zero, or already opened by `recoverHubStorage`. Recovery cannot verify
decisions written through `openHubStorage`. It refuses a database that holds
any, and a schema migration does not convert them.

Use the `reconcile` reason after a crash, a lost append reply or a failed
commit. Such a database misses at most one decision or one added partition,
and carries the anchor's current recovery epoch. An older copy that misses
more, or that carries an earlier epoch, returns `restore-required`. So does a
database whose restore stopped before its local commit. Open each of them with
the `restore` reason, which advances the epoch and starts a new quarantine.

Always use `restore` for a database that came from a backup.
`recoverHubStorage` cannot tell a copy from the current epoch that misses at
most one decision from a crashed database. It still fences the earlier
coordinator and replays to the verified head, so no admission or purge is
lost, but it starts no quarantine. The installed program
[checks the origin](#back-up-and-restore) before it calls this function. Use
`rehearseRecovery` with the same options to learn whether a recovery would
succeed. It changes neither the database nor the log, and applies missing
decisions only to a copy. Call `stop` on the recovered authority to record the
end of its run before you dispose of it.

Each decision records the original row values and the exact durable changes.
The writer appends that versioned transition, waits for confirmation and commits
the changes, replay records and partition head together. A lost append reply
or failed commit pauses decisions and signatures. Obtain a new confirmed fence
and recover before serving again. An SQLite adapter opened with `openHubStorage`
refuses writes once independent authority has been established on its database.

Decisions and signatures in one process take the writer in arrival order. Each
decision reads the Hub clock from the `now` option after it takes the writer,
so an offer, lease, reservation or grant that expired during the wait is
refused. The request time its caller supplied is kept only as the time of
receipt. The signing boundary checks the clock again, and for a claim,
reservation or admission also the grant. Contention with another process
returns `busy` before any append.

Call `claimWork` with the authenticated host, the logical request and the lease
identity selected for a new claim. An authorized replay returns the original
live receipt before checking offer freshness. `consumeEffect` records the
reservation, request and invocation as spent and returns a receipt only for
the original decision. Pass the recovered storage as `startHub`'s `authority`
to sign host replies under the live fence. Use the original admission payload
object in `effect.admitted` so the signing boundary can spend its one reply
right. At most eight refusals wait to be signed. Further ones are sent
unsigned, so unauthenticated traffic cannot fill the queue that decisions share.
The request adapter supplies the verified principal, enrollment key,
source binding and canonical exclusive targets for each storage call.

`burnTip` and `reconcileLocalBurn` use the original host and incarnation's
retained hash chain. The host's current incarnation may settle or escalate an
effect that an earlier one consumed. After a valid proof is overtaken, the reply includes the
live tip and the host may re-sign once with a fresh request key. Use
`escalateEffect` when the proof exceeds the chain limit. An escalated effect
retains its settlement lock until its host proves the exact outcome or
`resolveEffect` records the owner's decision.

`recordEffectEvidence` stores sensitive bytes in the independent anchor.
SQLite and the replay log retain a digest and the minimum settlement records.
`purgeEffectEvidence` commits a monotonic deletion marker with the removal of
covered bytes. Recovery loads those markers before serving and preserves
unresolved reservations and their locks. Retain the independent markers
through the lifetime of every recoverable copy. If the independent store is
itself restored from a copy older than a purge, recovery repeats each purge
that the Hub database remembers and the store does not. Recovery stops when
that fails. It also stops with `local-ahead` when the store's copy lacks later
decisions too. A purge that neither copy remembers is lost, so never restore
both from before it.

### Adding a partition

Each host, repository and tracker needs its own
[partition](../../GLOSSARY.md#hub-partition) before the Hub can record a
decision for it. Until then the decision returns `missing-partition`. Call
`addPartition` on the recovered storage with the key from `hostPartition`,
`repoPartition` or `trackerPartition`. It returns `changed: true` once and
`changed: false` for a partition that exists, so a caller can repeat it.

The independent log creates the partition first, then SQLite commits its own
row. If the Hub stops between the two writes, the next start copies the
partition from the log. A restore does the same for a backup that predates any
number of partitions, then replays their decisions. Recovery refuses a
partition that only the database has.

The [storage suite](../../tools/design/hub-storage-recovery.test.ts) forces
SQLite commit failures, terminates a writer after confirmed append, and
checks independent fencing, signatures and backup restore. The
[admission suite](../../tools/design/hub-storage-admission.test.ts) covers
concurrent decisions, host restarts and burn escalation. The
[partition suite](../../tools/design/hub-storage-partitions.test.ts) stops the
Hub at each write of an addition and restores older backups. The
[joined replay](../../GLOSSARY.md#joined-gate)
([`check-hub-replay.ts`](../../tools/formal/check-hub-replay.ts)) compares admission, lost
replies and crashes with the recorded Lean and Quint cases at each step it
replays, except what a layer declares it cannot observe. The
[Quint replay](../../tools/formal/hub-storage-quint-replay.test.ts) exercises
access and recovery using generated counterexamples.

## Measurements

To compare two ways of working later, the Hub has to record the facts now. It
keeps what its hosts and sources report about runs, reviews, checks, merges and
cost, and stores daily and monthly totals of them. The dashboard shows the
[rounds of a pull request](#review-rounds) from them, and no totals yet. The
[fact matrix](../../design/hub-storage/fact-matrix.md) names every fact and
the ones that nobody reports.

| Facts | Recorded by |
| --- | --- |
| Workflow steps, required pull requests, reviews, merges and check states | The [source intake](#signed-source-intake), with the read that found them |
| Runs, with their tokens, applied context, learning signals, check receipts and reported charges | `recordWorkResult`, with the [report of an attempt](#publish-what-an-attempt-made) |
| Confirmed charges | `confirmCharge`, for a caller that has verified the account and the work |
| Review threads: who wrote each comment and when, and whether the thread is resolved | The [source intake](#signed-source-intake), with the [read of the pull request](#review-rounds) |
| Findings in the summary of a review | `recordReviewPage`, which nothing calls yet |
| What a worker proposed for each finding and thread | `recordReviewResponse` |

The same report again adds nothing and keeps the time of the first. A report
that contradicts an earlier one at the same revision leaves the fact disputed:
it counts as missing until a higher revision settles it. Review comments and
the free text of a result are not kept, only a digest of each comment.

### Review rounds

A round lasts from the first read that finds a commit at the head of a pull
request until the next head, the merge or the close. This holds for pull
requests that the Hub opened, that it took over and that people opened.

The Hub reads the review threads with the request that already reads the pull
request after a delivery and at each check for changes. It costs no further
request and no further points. Threads and pull request are stored together,
so a restart keeps both or neither. An unchanged thread is not stored again.

| Count of a round | Meaning |
| --- | --- |
| New comments | Comments that the person or App that opened a thread wrote on the round's commit. GitHub's review of the comment names that commit, so it does not matter when the Hub read it. A reply by anybody else is an answer: it is neither counted nor kept. A comment that a read has seen stays counted after it is deleted. |
| Open threads | The unresolved threads at the last read during the round. |

A count is unread, never zero, when no whole read stands behind it:

- GitHub's answer missed a part: a thread with more than 50 comments, or a page
  that did not arrive.
- A review is still being written, as far as the Hub's account can see it.
- The newest read of the pull request failed. The present round is unread until
  a read succeeds; the rounds before it keep their counts.
- GitHub names no commit for a comment, or one that the Hub never saw at the
  head. The round during which it was written is then unread.

The counts start with the update. The Hub asks GitHub for nothing about the
time before it. An open pull request comes with its next ordinary read, and its
earlier rounds with it, marked `readLater`: their new comments leave out those
deleted before, and their open threads stay unread, because GitHub does not say
when a thread was resolved. A pull request that merged before the update stays
unread. The mark is sent only to an app that asks for it with
`X-Jig-Round-Reads: 1`.

An open page is told of a read only when something it shows changed. A changed
thread or count, a new deadline of a judgment or approval, and a gap wait half a
second and go out together. "Last update" alone sends nothing, so an open page
can show it a little late.

### How long measurements are kept

| Record | Kept |
| --- | --- |
| A single fact | 28 days from the end of its UTC day |
| A daily total | 400 days |
| A monthly total | 24 months |
| What was in force at a claim, what its runs used and answered, a review comment, a wait that ended, and a change that was merged | 180 days after it ended, whole |

A fact goes only after the totals of its day are stored. Some stay longer,
because they are still needed: the current report of an item, the checks on the
current head of a pull request, the history of an open item, the newest scope of
an issue, the charges of work that has not merged, and a run or claim that a
younger one is counted in.

`startMeasurementUpkeep` does this in the started Hub, a minute after the start
and then every ten minutes. It skips a pass while the clock of the machine
jumps, since a wrong date could end a fact too early. From the second skipped
pass in a row on, each one is the log's `hub.measurement` event with the fault
`time-untrusted`. A step that fails is the same event, with the kind of
partition and the code of the refusal or the kind of the error.

A finished day is counted in pages of at most 200 stored facts. A merge and a
fact of the work partition cost more reads, so a page holds at most 25 of those.
Each page is a decision of its own, so listeners run between two of them. The
pages stay in memory, and the last decision stores all totals of the day at
once. A Hub that stops in between has stored nothing of that day and counts it
again. Evidence that arrives meanwhile has its page counted again. The report of
a run has the whole day counted again, because it can change which claim of a
charge counts. Confirmed charges are read together in the last decision.

Evidence that has had its time goes in decisions of at most 40 facts of each
kind. A pass takes at most 500 decisions for each partition and the next one
goes on ten minutes later, so a pass counts up to 100,000 checks or removes up
to 20,000 reports of them. A Hub that was away for a month with 100,000 facts a
day in one repository has its totals after about five hours.

Old work that has to stay is looked at once, 200 rows in one decision, and not
again at each step. The Hub keeps its place in memory. It goes back when old
evidence arrives late, and starts again after a purge, on the next day and after
a restart.

A pull request that Jig opened or took over gets one row once it is merged: its
runs with what they used and what they were for, its size at each version, and
the areas it touched. The Hub writes it in the upkeep after the merge, and again
when a late report adds something. Until its 180 days are over, what the row
knows stays although the facts below it have gone. Each run leaves it 180 days
after its own day, and the row then says that its sums are "at least". No page
and no answer shows these rows yet.

What was in force at a claim goes 180 days after the last end of its runs, or
after the claim if no run of it said that it ended. A run, an answer, a comment
and a wait each go by their own time. What a host said it runs goes with the last
claim that names it, but the newest word of a running process stays. Nothing late
comes back: a report on a run that ended longer ago, a comment that is read again
and a wait that began longer ago leave no row. A decision removes at most 100
rows. One of a purge goes through at most 500 rows, or the totals of 20 days or
months.

The Hub goes by the clock of its machine here, as it does for its facts and
totals. After a jump of that clock upkeep waits a minute and then trusts the new
time. So a clock that stays far ahead removes rows too early, and they do not
come back.

### Reading measurements

`measurementRows` answers the single facts of one partition,
`measurementTotals` one measure in one day or month, and `hostMetrics24h` the
last day of one host. Each takes the reader's subject and grant revision and
refuses with `grant-stale` unless both the directory and the work partition
hold exactly that grant now, and with `outside-scope` unless the grant lets its
holder read work. Facts about a repository that the grant does not name are
left out before anything is counted, and the answer lists the repositories it
covers. A fact about work belongs to every repository that the work had been
offered on when the fact was recorded, and later offers do not change that. A
single row also needs a grant for the repositories of all its work's inputs as
they are now. A total has one of these values:

| Value | Meaning |
| --- | --- |
| `measured` | A sum with its count. A measured zero is a value like any other. |
| `absent` | Nobody stated the figure. `missing` says how many facts left it out. |
| `withheld` | The figure would be incomplete, its period is no longer kept, or it also rests on work that the reader may not see. Money is withheld as soon as one charge behind it is disputed, and spend until a charge is confirmed. |
| `withdrawn` | The total was taken back, because a fact behind it changed after its 28 days, or a repository that the reader sees was purged in that period or later. |

The row of an item's whole report shows its measured facts only, such as its
state, its size and its head commit. The rest of the report can name other
items, which the reader may not know of. A run can apply the context of another
repository. If the reader may not see that repository, the row only says in
`hidden` how many such bundles it leaves out. The name of a parent run is left
out when its report is about work that the reader may not see.

`cycleTimes` gives the time from first launch to merge for each of the last 7 or
14 days, and on request the median over every merge in them. It reads the merges
themselves, which are kept longer than that. The median is `withheld` or
`withdrawn` as soon as one of the days is, so it never stands for fewer merges
than it seems to. `missing` says how many merges have no known time. The
`health.totals` read sends it as `cycleMedian` to an app that asks with
`X-Jig-Cycle-Median: 1`, since an older app refuses a field it does not know.

`hostMetrics24h` is `null` as soon as one input is missing or hidden, and for 24
hours after a purge of any repository. Slot utilization uses intervals between
status samples from the same boot. The caller checks whether the reader may see
the host.

`purgeMeasurements` ends every measurement of one repository up to now. The
purge stands in the recovery log, so a backup from before it denies the same
facts once it is restored. The removed rows are overwritten in the database file,
with [few exceptions](#back-up-and-restore). A backup from before the purge still
holds them, so delete it when they must be gone.

The repository's totals go too, so no row names it, its days or its models. A
reader who sees it gets `withdrawn` for every figure of a day or month up to the
purge. Where it shared work with another repository, a sum of that other one that
has lost the work would look whole. So for each measure that the work counted in,
the Hub keeps a mark for that day or month, and readers get `withheld` for this
measure. Every other figure stays. The mark says that work was shared in this
measure then. It names only the repositories that are left, and goes when they
are purged too.

`purgePullMeasurements` ends what the Hub keeps of the runs, claims, waits,
answers and comments of one pull request, up to now, also in a restored backup.
Of an issue it takes the attempts that opened that pull request, and those that
opened none. The totals name no pull request, so they stay, and so do the single
facts for their 28 days.

Rows removed by a purge of a repository's measurements, and by the clean-up
after 28 days, are gone from the recovery log and its copy once the Hub begins a
new log. That is built together with shortening the recovery log
([#5485](https://github.com/jig-harness/jig/issues/5485)). Until that is built,
no release has a command, route or page that starts either purge. The accepted
cost is that the Hub stands still once, estimated at half a minute to four
minutes, and no older backup can be used after that. It does not erase a person:
titles, authors and reviewers of current issues and pull requests stay on
purpose.

Each claim keeps what was in force when it was granted: the packages of the Hub
and of the host's process, and the type, size, areas, priority and parent of the
item. No figure uses these facts yet.

A label and a native issue type are free text, so a claim keeps such a value only
if `.config/jig.yaml` on the managed base of the item's repository lists it, as
the Hub last read that file:

| Kept | Listed in |
| --- | --- |
| Type | `issue_tracker.types`, `issue_tracker.facets.type`, `issue_tracker.labels.bug`, `issue_tracker.labels.epic_types`, `review.taxonomy.types` |
| Size | `work_batch.sizes`, `issue_tracker.facets.size`, `issue_tracker.labels.batch_sizes`, `review.taxonomy.sizes` |
| Areas | The `area:` labels in `do_item.agents.codearea_areas` |
| Priority | `issue_tracker.facets.priority`, `issue_tracker.github.priority_labels`, `issue_tracker.jira.priorities` |

The label taxonomy file is not read, and a default counts as no listing. Of any
other value the claim keeps that there was one, never its text: not listed, or
not known when the Hub had not read the file yet. That is different from an item
whose labels were read and name none. Two areas that are not listed are not told
apart. Of more than eight listed areas the claim keeps the first eight and that
there were more.

A native type or priority decides before a label. A label speaks where the source
or the repository has no such field, as with every pull request. If a field
could not be read, the claim leaves the value out and doesn't take a label for
it.

A native priority that is a rank from 0 to 4 is kept without a listing, since a
number can't hold a name. A priority that a Jira site named itself is kept if the
file listed it when the Hub read the issue and still lists it at the claim.

A host chooses the names in its hello, so the Hub keeps of its packages only
the digests under the tools that Jig starts (Claude Code, Codex, Antigravity and
OpenCode) and the platforms it runs them on (Linux and macOS, x64 and arm64).
Any other tool stands as `other`, without a digest or a number, and any other
platform as `other`. The host is served as before. This holds for what claims
name; during a rolling upgrade the Hub also stores each host's newest report as
it was sent.

Each attempt also keeps one row of what its reports said of their runs, because
the reports go after 28 days. It is written in the decision that stores the
report: the end, outcome, stage and billing, how long the run took, its model
calls and its tokens by model. Input, output, cache reads, cache writes and
reasoning stay apart. Reasoning is a part of the output. The part of the cache
writes that is kept for longer is one sum for the report, as the host states it.
The model that was chosen, the purpose of the run and its start are not copied:
its launch and its offer hold them under the same attempt.

- What nobody stated is left out or null, never zero. A sum too large to be
  stored is not known, and the row says why.
- The first statement of a run stands. Another one only marks it, also when
  upkeep takes the reports up later. After a start, upkeep takes up stored
  reports that no row holds, such as those of a time under an older release.
- A host chooses the names of its models and stages. A model keeps its name if
  Jig's own catalog of models has it, and a stage if it is an order of the
  harness. All others stand together as `other`. The name that a host gives a
  run is not kept, only a number inside the attempt: 1 for the attempt's own run,
  and 52 bits of a digest of any other name.
- No state of the row refuses a report. One that can't be read is begun again
  and says so. A database that can't write still refuses the report whole.

An attempt that answered review comments keeps one row of its answers, written
in the decision that stores its proposal: for each comment whether it was fixed,
answered, deferred, left to a person or rejected, and once whether a commit came
with them. Each comment that the Hub reads on a pull request also keeps a small
row, whether a run answers it or not. It has the day on which the comment was
raised, what stands for the version it was written on, and whether a person or a
program raised it.

- A program is an app of GitHub, or an account that `review.bots` in
  `.config/jig.yaml` names. An account that posts for a program and isn't named
  there counts as a person. The Hub reads that file only for a pull request
  that it drives. Without it the row says who raised a comment only for an app.
  The same holds when an entry of that list can't be read, because it could be
  anyone. What the Hub knew first stands.
- A comment gets its row when a read shows its whole thread, also beside others
  that it doesn't show whole. One that has more than 50 comments when the Hub
  first reads it gets none.
- The first comment of a thread can be deleted. The next one is then the first,
  and adds nothing to the row if it is of another day, on another version or
  from the other kind of account. If the row lacks one of these facts, a reply of
  the same day can still fill it in.
- A comment is found by a digest of its thread's ID and its repository. The Hub
  makes it with a key derived from its signing key, because the ID itself leads
  to the account that raised the comment. The version is a digest of the same
  kind, because a commit and a day usually lead to one comment on GitHub's
  pages. Two comments on one version have the same one. No row has a login, a
  commit, a text or a path.
  Whoever can also read the Hub's offers can still tell which comment is meant
  if a round had a single one. The rows of one read stand in the order of the
  digests. Comments that were read at different times still stand in the order
  in which they came.
- The digest is the same in every round, after a restore, and after a move that
  takes `instanceId` and the signing key along. With another of either, a comment
  that is still open looks new and is counted twice. It never looks like another
  one.
- The Hub keeps only answers to comments that the attempt's own offer named, each
  once. It drops anything else, marks the row and takes the result. An older
  host sends no answers, and then there is no row: not known, never "answered".
- The first statement of an attempt stands. Another one only marks it.
- A comment's row also has a digest of the comment and its pull request together,
  so that a purge of that one finds the row. No two rows share it, so without the
  Hub's key it tells nobody which comments belong together.

The Hub also keeps one record of each wait that no person ends, once it is over:
for a host with a free slot, for a required check of a pull request, and for a
base branch on which the check fails too. The record holds the reason, the start,
the end and the pull request or work ID, and no name of a check, branch or person.
A check that failed for a reason outside the change counts as a wait for checks.

- One stretch is one record. Another commit, base commit or check doesn't end it.
- When the Hub was stopped or could not look, nobody knows whether the wait ended
  in between. The record then ends where the last look stopped to speak and is
  marked as cut, and what still waits begins anew. A check or a red base goes on
  if the same run stands in the same state.
- A clock that steps back ends no wait by itself. If a wait is then found over at
  a time before it began, the record ends where it began and is marked as cut. A
  wait for a free slot that is found over at a time before its last note ends at
  that note and is marked as cut too.
- A pull request that conflicts with its present base doesn't wait for a check that
  has not ended, because the conflict is work to do. So the conflict ends such a
  wait, and if the check still runs once it is gone, another one begins.
- After a time without reads, the wait for a check that has not ended goes on only
  if nothing changed that can change the next round. That includes the review
  comments, the reviewer and the answer on conflicts. Otherwise the record is cut.
- Only an offer ends the wait for a free slot at a known time. A look that
  doesn't find the work waiting changes nothing, because it often can't tell why.
  The wait is noted every five minutes. When no look has found it for seven
  minutes after a note, it ends at that note and is marked as cut, up to five
  minutes early. So it does when the work was closed, withdrawn or left the
  Hub's scope, and when no host was connected. A look that an offer overtook
  begins no wait.
- While a wait for a free slot stands, its row names the repositories that the
  work was in, and so does the record once the wait is over. A purge of any of
  them removes both. The repositories are gathered at each note. If an issue
  moves twice between two notes, the one in between is left out, and a purge of
  it leaves the work ID, the reason and the times of the wait, but not the
  purged repository's name. The same stays when the names take more than 1,000
  bytes: the record then lists none, and a later purge of a repository that the
  issue was in only while it waited doesn't find it.
- A host also has no free slot while its disk or its accounts let it take
  nothing.
- A pause is no wait for a free slot, because a person ends it. While each host
  that could take the work is paused, no such wait begins. One that stood ends
  where it was last noted and is marked as cut. After that nothing is recorded
  for the work until its next offer, also when the pause ends and the host is
  still full. So no record of a wait tells when a person paused a host or ended
  the pause.
  Until the offer a small row marks the work as paused, with the time of the last
  look rounded down to five minutes. If no loop finds the work for 7 to 12
  minutes after a look, the mark goes and a later wait counts again.
  A purge takes a mark that was written up to five minutes after it too, because
  of the rounding, so a wait that follows such a pause can be recorded.
  The recovery log keeps the mark until the Hub begins a new log. Where push
  messages are set up, it also keeps the exact time of the decision that wrote
  the mark.
  If another host is only full, the work waits for a free slot.
  An older host that doesn't say why it has no slot counts as full, and one whose
  disk is full too says only that.
- While each host is full, the Hub doesn't read a repository's settings again for
  an issue with the pickup label. Whether the issue waits, and for which hosts,
  goes by the settings that it read last. As long as it has read none since its
  start, or can't honor them, no such wait begins, and one that stood ends as
  one that no look has found.
- A single host counts like several, because it says how many slots it can use.
  One of an older release that doesn't say so is offered work at once and claims
  it when it has room. That wait isn't recorded.
- Waits for a reviewer or a person are never recorded.

No fault in these facts refuses a claim. Facts that can't be written are left
out. If the newest word of a host's process on its packages can't be kept, its
later claims name no packages, not the older ones. If the database refuses even
to take the older ones out of use, only the running Hub remembers that. After a
restart in that state claims name the older ones, until the host states its
packages again.

A purge removes the facts of every claim whose item was in the repository at the
claim or is in it now, or whose work was offered on something in it. It also
removes those of a claim whose repository can't be read or that nothing gives a
repository, whichever repository is purged. A claim on another repository's item
keeps its facts and loses only a parent that belongs to the purged repository,
that can't be read or that nothing gives a repository. An earlier claim whose
item moves into the purged repository after the purge goes at the next start of
the Hub at the latest. So does a field that a newer release added, once that
release starts.

It removes the reports of runs that ended, or that the Hub heard of, until the
purge, by the same repositories. A row about two repositories goes with a purge
of either one. A repository that nobody could name when the run was reported is
found only if the Hub knows it by the time of the purge. An issue that moved
twice within one attempt can leave a run behind after a purge of the repository
in between, while the report of its end is still stored. A row that can't be read
goes with any purge, and so do the reports of one that nothing gives a
repository. A report from before the purge that arrives later leaves nothing.

It removes the answers of runs that ended until the purge, and the comments
raised up to the end of that day, because their rows have no time. A run that
answers an old comment after the purge keeps its answer, without who raised the
comment or on which version. The next read of an old thread writes nothing again,
unless its first comment is deleted after the purge and the oldest one left is
from after it: the thread then looks like a new comment of that reply's day.
Nothing from before the purge comes back.

It removes the waits that ended until the purge, by the same repositories. It also
removes the waits for a free slot that go on and the marks of a pause. What still
waits then begins anew. A wait for a check or a red base that goes on leaves no
record when it ends. Until then its start stays, because the Hub still decides by
it or has to end it.

A purge of one pull request does the same for the work on it, and takes no row of
other work, readable or not. The row of a comment is the exception: one that
can't be read or has no such digest could be of any, so it goes
with the purge of any pull request in its repository.

A purge does not reach these copies:

- **The recovery log and its synchronous copy.** They keep the images of all
  removed rows, with the listed values, parents and token counts in them, until
  the Hub can begin a new log as described above. They also keep the items as
  they were read, with every label.
- **Backups made before the purge.** A restore of one removes the rows again,
  but the backup file keeps them.
- **The items themselves.** An issue's title, labels, priority and parent stay in
  the database as the source last stated them, with no end date. They go only
  when the source no longer has the issue. Its work orders, offers and attempts
  stay as well, whose IDs can name the repository, and so does the purge's own
  marker, which has to name it.

### Limits of the measurements

- Nothing records the findings in the summary of a review yet. A running Hub
  measures what its sources report and the runs that its hosts report.
- No producer of bills exists, so confirmed spend stays withheld. Reported
  charges are a measure of their own.
- A source account is not mapped to a Hub principal. The fact keeps the account
  ID and leaves the principal empty.
- A run has no revision. A second report that says something else about it
  leaves the run disputed for good.
- A fact that arrives more than 400 days after its day is not counted, because
  the Hub can no longer tell whether it is new.
- A charge for work that never merges is kept for good.
- A correction that lowers a total more than 28 days after its day withdraws the
  total, also when the Hub still has the evidence. Only the issue history of
  unknown repositories may shrink, because an issue leaves it once it is bound.
- A child run, or another claim of a charge, that arrives after the run or claim
  holding its figures was trimmed counts a second time. So does a parent run
  that arrives after its child was trimmed.
- A review, merge or issue event that is first read after the evidence of its
  day was trimmed withdraws the totals of that day and month.
- An event whose source no longer names something it named before, such as a
  deleted account, is taken for the same event once its evidence was trimmed.
- Work also counts as open while one of its merges is disputed or names a pull
  request that the Hub does not know, so its charges are not in the merged spend.
- When an issue changes repositories, history covered by a purge stays erased,
  even if a trusted source reports it again.
- Recording a fact that a purge covers changes nothing, as a repeated one does.
- A proposal and a terminal report count as one run only if both name the same
  run or neither names one.
- A purge ends the whole day and month it falls in. Until shortening the recovery
  log ([#5485](https://github.com/jig-harness/jig/issues/5485)) is built, the
  log and its copy still hold the images of removed rows, and no command,
  route or page starts one.

The [matrix suite](../../tools/design/hub-storage-measurement.test.ts) records
and reads back every stored fact. The
[charge](../../tools/design/hub-storage-measurement-charges.test.ts),
[retention](../../tools/design/hub-storage-measurement-retention.test.ts),
[scope](../../tools/design/hub-storage-measurement-scope.test.ts),
[paging](../../tools/design/hub-storage-measurement-day-pages.test.ts) and
[upkeep](../../tools/design/hub-storage-measurement-upkeep.test.ts) suites
cover the rest on a Hub with its recovery log.

## Effects of an attempt

A launch, a push and the opening of a pull request are effects: steps outside
the Hub that must never happen twice. The host listener answers these operations
for them:

| Operation | What it does |
| --- | --- |
| `effect.reserve` | Holds the effect's targets for the attempt, under its lease and grant. |
| `effect.consume` | Spends the reservation once. The grant and the lease are checked again in the same transaction. |
| `effect.reconcile` | Records what the host can prove: the effect happened, was refused, or never started. |
| `effect.abandon` | Gives back a reservation that was never consumed. |
| `effect.escalate` | Says that the host cannot prove the outcome. The targets stay held until it can, or until the owner decides. |
| `effect.sent-text` | Hands over an excerpt of the reply or pull request that the host is about to escalate. |
| `effect.status` | Returns the state of one of the host's own effects. |
| `jira-claim.facts` | Says what the Hub knows of the claim markers that the host found on the Jira issue it holds. |
| `jira-claim.stop` | Hands over what shows that another server serves the Jira project of that issue. The Hub [stops the project](#a-stopped-jira-project). |

An effect with a proven outcome frees its targets, so one attempt can launch,
push and then open its pull request. A reservation that expires unconsumed
frees them too. Each first attempt gets one launch and one opened pull request,
and the same applied effect is never reserved again. A repair round gets one
launch, one push to the branch of its pull request and one reply to each thread
it was offered, which it may also resolve after the reply. The follow-up of a
merge gets one launch, and pushes nothing. With a recorded proposal it may write
to the issue of that merge: comment once, explain an owed operator step once,
close or park the issue, and file one issue for each title. The Hub refuses
every other kind of effect. A pull request needs a settled push of its
branch. Its proof names the repository, both branches and the head commit, and
the Hub compares them with the reservation and that push. An attempt pushes to, and opens a pull request
from, only a branch that it claimed. The Hub does not yet store the repository
of claimed work. It checks the repository against the host's enrolled scope
only, so the host must check the claimed repository itself.

On the host, `effectLedger` in `packages/dispatcher/src/effects/ledger.ts` runs
an effect. It writes a spent marker to a journal on disk before it hands the
effect over. After a crash it reports each effect as applied, not started or
uncertain, and it never repeats an uncertain one. It looks for an uncertain
effect again at each `recover` and each repeated `perform`. A commit or a pull
request that it then finds settles the effect, also after the escalation. One
process holds the journal at a time, so everything on a host that performs
effects shares one ledger. An effect that fails three times in an attempt waits
for a person.

A launch whose dispatcher stopped before it saw the worker exit stays held
until the host proves that the worker is gone. The next run of the dispatcher's
systemd service proves it when no other process is left in the service. That
counts only for a Claude model, because the harness isolates its agent, which
then cannot leave the service. Any other launch, and one that was started
outside a systemd service, stays held until the host's machine has restarted.
The dispatcher then settles the launch by itself, and the launch holds its
issue no longer. The Hub accepts a runtime fence only from a later incarnation of
the host than the one that launched, and only if the fence names both
incarnations and its runtime handle contains the launch's invocation id.

### Decide an effect that nothing settles

When the network or the host failed before a write, nothing at the destination
proves that the write can no longer arrive. Before the Hub asks anyone, it
looks at GitHub again. A push, a pull request or a review reply that GitHub
plainly shows as this very write, or a thread that is resolved, is recorded as made, by
`jig:hub`, and logged as `hub.unknown-write-found` when a later look found it.
It looks again two minutes later and then ever more seldom, up to once an hour.
It never concludes by itself that a write is missing.

What GitHub does not show plainly waits in the Inbox. Its card shows what was
sent, when, and what GitHub shows now, with a link. Of a review reply or a pull
request it also shows the text that was sent: the title and at most the first
2,000 characters, without hidden HTML comments. The host hands the text over
right before it escalates the write. The Hub keeps it in the independent
evidence store, with only its digest in the database and the recovery log, shows
it to nobody else, and removes it about a minute after the write is settled.
When the host or the Hub was of an earlier release at that moment, or the host
has no record of the text any more, the card says that the text is not known.
The card takes one of two answers:

- **It arrived** is possible only while GitHub shows something that can be the
  write.
- **It did not arrive** is possible from ten minutes after the write was handed
  over, which is longer than a host waits for any request, or at once if the
  Hub never let the host begin it. The same attempt may then make the write
  again, after it has looked for the first one. Git can go on with a push after
  the host gave up. It moves the branch only from where it was before, so a push
  that lands late is not made twice.

Only a person whose grant has `work.operate` for the repository, and who may
see the host, can look and answer, and the Hub records who did. It reads GitHub
once more before it records an answer, and refuses one that was given on
anything else than what GitHub shows then.

The Hub does not read a tracker's comments and issues here, so the card of such
a write names this command instead. The owner can decide any effect on the
server:

```sh
bun --no-env-file --no-install main.js resolve-effect hub.json
bun --no-env-file --no-install main.js resolve-effect hub.json <id>
```

The first command lists the effects that wait, and the second shows one: the
repository, the branch, the commit and the host. Look at the destination, then
record what you verified of a push or a pull request in one of two ways:

| Options after `<id>` | When |
| --- | --- |
| `--applied <result> --checked <text>` | The write happened. The result is the reserved commit of a push, or the number of a pull request. The Hub reads the branch or the pull request on GitHub, shows it, and refuses the result when it is not the one that was reserved. |
| `--not-applied --checked <text> --sender <text> --destination <text>` | The write did not happen and no longer can. Say what you looked at, why nothing can still send it, and why it can no longer arrive. |

A comment, a filed issue or a closed issue can only be recorded as not applied.
The host looks for its mark again before it repeats the write, so nothing is
written twice if you were wrong.

The command never makes the effect. It frees the targets. After `--not-applied`
the same attempt may make the identical write again and no other one of its
kind, and an attempt that has ended no longer holds its issue. The Hub keeps a
digest of your words in its database and the words in the independent evidence
store.

`--applied` needs the `github` source of this Hub, whose token must be able to
read the repository. When someone has moved the branch since, put it back on
the reserved commit and run the command again.

The command refuses a launch, because the server cannot see the processes of a
host. Restart the dispatcher's service on the host instead. If the launch is
still held after that, restart the host's machine. Until the host has proved
the end of the launch, the launch keeps its issue held.

A host that never returns proves nothing. Make sure that its machine is off or
that no agent runs on it any more, then `revoke` the host. That gives you every
effect it left open, with the reason `host-revoked`, and frees nothing by
itself. Decide each one: a launch with `--not-applied` once nothing of it can
run any more, and also a reservation without an invocation, which the Hub never
let the host begin. They stay yours to decide when you approve the same host
again: it can prove nothing about what it left before. A host that leaves by
itself keeps its open effects as they are until you revoke it, but one that it
had escalated before is yours to decide from then on.

## The recovery log in PostgreSQL

Leave `recoveryLogPath` out of the configuration and name two files instead,
each with one connection URL and
[protected like the signing key](#run-the-installed-hub). A configuration with
both kinds, or with neither, is refused.

```json
{
  "recoveryUrlFile": "/run/secrets/hub-writer-url",
  "recoveryOperatorUrlFile": "/run/secrets/hub-operator-url"
}
```

The Hub needs the writer role for its log. Starting also fences the log, which
only the operator role may do. The Hub opens that second connection at start,
advances the fence once, closes it and keeps nothing of it. `provision` makes
only the local database: prepare the log as follows before the first start.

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

A log that is already set up does not get a changed routine by itself. As the
owner, run the changed statement of the third file as
`CREATE OR REPLACE FUNCTION`, which keeps its owner and grants. Dropping it first
would lose the grants and leave the new one open to every role.

The files assume the `public` schema. Restrict its creation privilege to
trusted administrators. Provision fresh login roles for the Hub writer and
the recovery operator, each with its own credentials, database access and
the grants below. Keep table and routine ownership, administrative
attributes, role memberships and other write grants with the database
administrator.

```sql
GRANT USAGE ON SCHEMA public TO hub_writer, recovery_operator;
GRANT SELECT ON public.coordinator, public.anchor_head,
  public.recovery_entry, public.recovery_payload, public.recovery_evidence,
  public.purge_marker TO hub_writer;
GRANT EXECUTE ON FUNCTION
  public.recovery_store_payload(text, bigint, bigint, text, bytea),
  public.recovery_append(text, text, bigint, bigint, bigint, text, integer, text, text, text, text),
  public.recovery_hold_fence(text, bigint, bigint),
  public.recovery_store_evidence(text, bigint, bigint, text, bigint, text, bytea),
  public.recovery_purge_evidence(text, bigint, bigint, text, bigint),
  public.recovery_add_partition(text, bigint, bigint, text),
  public.recovery_record_run(text, bigint, bigint, bigint)
  TO hub_writer;

GRANT SELECT ON public.coordinator, public.recovery_run,
  public.authority_advance
  TO recovery_operator;
GRANT EXECUTE ON FUNCTION
  public.recovery_advance_fence(text, bigint, bigint, bigint)
  TO recovery_operator;
```

Provision each instance and its `directory` and `work` heads as the database
owner. Start the coordinator at fence `1` and epoch `0`. Set each new head's
sequence to `0` and its digest to
`EMPTY_RECOVERY_CHECKPOINT.digest` from the recovery log port.
A missing head pauses recovery. The running Hub
[adds every other head](#adding-a-partition) itself.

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

The viewer feed admits 128 active requests in total. One viewer, counted
across all its tokens, holds at most 24 of them and sends at most 240
requests a minute. Change polls can be held for 30 seconds, so they have
their own bounds: 96 in total and 8 for one viewer. The waits of agents share
the 96, at most 32 in total and 16 for one viewer. They count neither toward the
8 nor toward the 24 and the 240, and one that finds no slot is answered at once
instead of refused. The other 32 slots serve
every other request, operator requests included. A viewer's own reads and
operator requests share its 24. A viewer over its share gets `rate-limited`,
and a request that finds the shared slots taken gets `hub-busy`. Both carry
a `retryMs` of 2,000, and neither counts toward the viewer's 240. A viewer
over its 240 gets `rate-limited` with a `retryMs` of the time left in its
minute, up to 60,000. A slot is
freed only when the request's work settles, which can be after its response.

Use `createRecoveredViewerWorkStore` with the storage that
`recoverHubStorage` returned. A person's retry, hold, release and stop are
decisions of that storage, so they share its one writer, its one recovery log
and its one pause. Supply two synchronous callbacks that run inside the
decision: `verifyAccess` rechecks the live proof and grant, and `repositoryOf`
names the repository of a work item. Each request checks the grant, then its
request key, then the work and its evidence revision. The decision appends to
the independent log, and then commits the request, its receipt and its effect
on the work together. A lost or ambiguous append closes the storage in the same
turn, so the next decision, signature or request lookup is refused until
fenced recovery. Recovery replays these requests like any other decision, and
the receipt and `request.show` answer the same before and after.

The recovery log is permanent, so it does not hold the free text a person
gives as a request's reason. The log entry and the Hub database keep the
request's kind, its scope and other arguments, who made it, when, and a SHA-256
digest of the reason. The text is sensitive evidence in the independent store,
outside the Hub backup set. The recovered storage reaches it by request ID:

- `readRequestReason` returns the text as `recorded`, or `removed` after a
  purge. It returns `undefined` when there is no such request or it had no
  reason. A missing text is `payload-missing` and an altered one is
  `payload-digest-mismatch`. Storage that is not serving, or a log that cannot
  be reached, is `unavailable`. Any other refusal of the log, such as
  `stale-fence`, is returned as it is. None of these affects the request: its
  hold or stop still blocks, and recovery does not read the text.
- `purgeRequestReason` deletes the text from the independent store and answers
  `not-found` for an unknown request. It changes nothing when there was no
  reason or it is already removed. The log entry, the digest and the request's
  effect stay.

These operations do not check access, so the caller must decide who may read or
remove a reason. No viewer route serves them; on the server, the Hub's account
uses `reason hub.json show <request ID>` and `reason hub.json remove <request ID>`
over the running Hub's administration socket, and `remove` records who removed
what and when without the text. The Hub's log then has `hub.administration` with
the action, the account, the request ID and whether the text was already gone.
The PostgreSQL server can keep deleted bytes in
its own write-ahead archives and base backups until they expire. Bound how long
it retains them.

A digest is not the text, but it can confirm a guess. Someone who holds the log
or the Hub database can hash a likely short reason and compare. The payload
digest that detects a reused request key also covers the reason. Both remain
after a purge.

The Hub refuses a stored viewer request that has no `reasonDigest` field or
that holds its reason among its arguments. Recreate a Hub database that holds
such requests, together with its recovery database. They count as test data, so
there is no migration for them.

A reason has at most 256 characters on a retry or stop and 512 on a hold or
release. A longer one is refused as `invalid-request` with a message that names
the limit.

A hold or stop blocks new claims and offers for the work and invalidates its
pending offers. A hold with `holdUntilAtMs` stops blocking once the Hub clock
reaches that time, and `request.show` then answers `expired`. A stop blocks
the whole work until a person releases it, whether its scope is an attempt, a
drive or a stage. Another work ID does not clear it: a hold or stop of an issue
also blocks the repair rounds and the follow-up of a pull request that the Hub
opened for the issue or that was handed over for it. The host hears of either
when it renews the lease of a running attempt, once a minute: the Hub does not
send the `work.stopped` signal yet. A stop then ends the agent or the waiting
publication. A hold keeps the lease: the agent finishes, and the publisher
waits and goes on after the release. A release clears the holds and stops
recorded for that work.
A wider control, such as an administrator's stop on the work's target, stays
in force.
A retry spends one unit of the budget that claims also spend, so a retry that
spends the last unit is recorded but leaves none for a claim. Each of the four
requests makes the work due for a new evaluation.

The `onFailure` option of `recoverHubStorage` receives the cause when one of
these requests or its lookup fails, including when the database is locked. It
receives the cause of a pause once, not again for each request refused
afterwards. The viewer receives only a general code.

## Web Push notifications

[Web Push](../../GLOSSARY.md#web-push) stays off until a per-hub
[VAPID](../../GLOSSARY.md#vapid-voluntary-application-server-identification)
key exists beside `signingKeyFile` (`<signingKeyFile>.vapid`, mode `0600`).
A Hub without that file starts unchanged and creates no push store.

To enable Web Push on a Hub, run once as the Hub's service account, then
restart the Hub:

```sh
bun --no-env-file --no-install main.js push-init hub.json
```

The command writes `<signingKeyFile>.vapid` (mode `0600`, atomically via
private staging file, outside SQLite and backups) and prints a JSON object
with `path`, `publicKey`, and `created`—never the private key.
Device subscriptions (capped at 10 per viewer) and delivery deduplication
state live in `<databasePath>.push` (mode `0600`, excluded from backups so
restores never resurrect revoked devices). Outbound deliveries run off the
Hub's request path through `governedCall` with
[DNS pinning](../../GLOSSARY.md#dns-pinning), HTTPS-only port-443 checks,
private/loopback/link-local/metadata IP blocking, no redirects, and live
grant/repository/host re-verification immediately before encryption.

Devices can also be told that an agent's questions from a topic wait. Each person
switches this on in Account, for each device. Such a notice needs no repository:
somebody who reads none keeps their devices as long as they belong to a topic.
Revoking them still ends all notices at once.

On a clean shutdown the Hub stops new sends and lets dispatched requests
settle within their existing deadlines, but for no longer than half of the
listeners' share of `shutdownMs`. A request still running then is aborted and
handled as a timeout after dispatch, and the Hub stops waiting for the
delivery worker; work it had not finished then cannot touch the delivery store
or the Hub's storage once they close. The Hub records confirmed acceptances
before closing the delivery store. Retryable failures keep their backoff.
If the Hub observes a timeout after dispatch, it treats the send as possibly
accepted and records it to suppress a retry.

If the process exits before it can record an outcome, the restarted Hub
rechecks pending notices and retries those that are still due and relevant.
An earlier attempt may already have reached the device. When a replay
contains the same event or the same batch of events, the dashboard passes the
same notification tag to the browser so it can replace a matching
notification that is still displayed.

A trusted front does not tell the Hub when it ends a person's access. A device
subscribed through one therefore gets notices only for 7 days after the person
last opened the dashboard on it. Set `"pushFrontTermDays"` (1 to 30) in the
Hub configuration for another term; remove the field before you go back to a
release that does not know it. If you end access only at the front, a notice
can still arrive until that term has passed. It has fixed text without titles
or repository content. To stop notices at once, also revoke the viewer here:

```sh
bun --no-env-file --no-install main.js revoke hub.json viewer front:alice@example.com
```

## Slack notifications and [Socket Mode](../../GLOSSARY.md#socket-mode) chat bridge

Read-only notifications (`OP-EXT-01`, `chat.slack.notify`) and interactive
Slack actions (`OP-EXT-02`, `chat.slack.action`) are built as separate paths:

- **Read-only notifications (`createSlackNotifier`, `createSqliteDeliveryStore`,
  `createSlackWebhookTransport`).** Formats a scrubbed, Slack-escaped plain-text
  payload with link and media previews disabled (`unfurl_links: false`,
  `unfurl_media: false`) and rejects any interactive fields (`actions`, `blocks`,
  `buttons`, `attachments`). Deduplicates delivery once per
  `(destination, occurrence)` in the Hub's `pending_delivery` table and sends
  through `governedCall` under the circuit breaker, shared outbound budget, and
  a 5-second default deadline without storing or returning the webhook URL. It
  posts only to Slack's webhook hosts and follows no redirect. A sent marker is
  persisted before each webhook post leaves, so a post whose outcome is unknown
  or whose process crashes before recording its receipt is not sent again
  automatically.
- **Slack Socket Mode action bridge (`createSlackActionBridge`,
  `createSqliteChatLinkStore`, `createSqliteInteractionJournal`,
  `startSlackSocketModeClient`).** Opens an outbound Socket Mode WebSocket via
  `apps.connections.open` and binds no listening socket. Verifies the pinned app,
  workspace, enterprise, full workspace membership, the
  [`chat-link` record](../../GLOSSARY.md#chat-link) (stored
  in `event_record` family `chat-link`), and live rights through the
  `ChatActorDirectory` port. Admits each interaction durably before acknowledging
  within Slack's 3-second budget, and records the successful acknowledgement
  send before crash recovery (`recoverPending`) may execute an admission. If
  the send's outcome was never durably recorded, the pending action waits ten
  minutes for a Slack redelivery, and recovery then refuses it without running
  it. The journal stores personal and
  free-text fields in erasable recovery-log evidence. Settlement purges input,
  while retention pruning and subject erasure purge settled evidence. The
  bridge turns each verified interaction, including redeliveries, into one
  checked Hub request receipt (`OP-VIEW-09`–`OP-VIEW-12` or the named bridge decision
  port under ADR-0022). The recorded request names the linked principal as its
  actor, carries durable chat attribution in the request and recovery record,
  and keys replay on the workspace and interaction. The private reply states the
  limits a viewer command states: a stop ends running work within about a
  minute, and a hold lets it finish. `startSlackSocketModeClient` owns the
  startup and periodic recovery loop (with keyset pagination and retry backoff
  over `pending_delivery.due_ms`) and the bounded settled-row retention loop
  (`pruneExpired`, defaulting to `CHAT_INTERACTION_RETENTION.defaultSettledRetentionMs`);
  direct bridge embedders own calling both methods. Both `chat-link` directory
  records (erasing historical revisions separately from any reassigned active
  binding) and the interaction journal run through the Hub's fenced coordinator
  and independent recovery log, with explicit retention classifications and
  executed erasure. Restoring a backup can replay pruning, erasure, or receipt
  conversion of legacy rows using their locators and non-personal metadata.
  Their private fields stay out of new replay entries. Live directory grants,
  source-raised notices, owner-duty notice routing (`OP-HOST-10`), and program
  mounting plug into these ports as their upstream waves land.
