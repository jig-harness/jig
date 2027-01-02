# Releases: versions, builds and upgrades

**What problem this solves.** Jig began as one [plugin](../GLOSSARY.md)
that Claude Code and Codex install. It is now several programs: the plugin, the
`jig` program its skills run on, a [dispatcher](../GLOSSARY.md) on each machine
that takes work, and a [hub](../GLOSSARY.md#hub) with its dashboard. Only the
plugin has ever had a version. Nobody can download the other programs, ask one
which release it is, or move a hub to a newer build and back. And because the
parts run on different machines, a team cannot replace them all at the same
moment, so "install the same version everywhere" is a rule that breaks at the
first upgrade.

This design says how the parts are numbered, built, signed, published,
installed, upgraded and taken back. It extends [plan items 21, 45 and
64](plan.md), under
[ADR-0040](../docs/adr/ADR-0040-a-hub-works-with-older-machines.md) (older
machines),
[ADR-0004](../docs/adr/ADR-0004-change-notes-released-after-the-merge.md) (how
a release is made) and
[ADR-0002](../docs/adr/ADR-0002-the-plugin-is-its-directory.md) (the channels).

[What exists today](#what-exists-today) is in the code. Everything after that
section is proposed. A sentence marked **Default** is a choice the owner has
not ruled on by itself; it holds until somebody changes it here.
[Open questions](#open-questions) have no answer yet.

## The rules

1. **On one machine the parts that do a hub's work match exactly.** The
   plugin, `jig` and the dispatcher are tested, checked and replaced as one set.
2. **Between machines the protocol decides.** A hub works with machines up to
   8 weeks older than itself, the
   [compatibility period](../GLOSSARY.md#compatibility-period). The hub upgrades
   first. No machine has to match its hub.
3. **A product gets a new number only when it changed.** A signed list names
   the exact parts of each release.
4. **Everybody installs the same files.** An
   [early release](../GLOSSARY.md#early-release) that proves itself becomes the
   stable one without a new build. **Default:** the maintainers' hosts run the
   published builds too.
5. **A person decides what becomes public first and what becomes stable.** CI
   makes the early releases in between.
6. **A machine goes forward by itself only to a signed release, and back only
   to a copy it kept.**

## What exists today

- **One product has releases.** The plugin's last version is `v0.442.6`, of
  2026-12-21. [Releases are paused](../CONTRIBUTING.md#releasing-the-plugin),
  and [change notes](../changes/README.md) wait under `changes/`. The
  [`latest` and `stable` channels](../plugin/README.md#release-channels) both
  carry that version: the full plugin, with the dispatcher and the other
  programs inside. The plugin on `main` is smaller and needs the separate
  `jig` program, which has no release.
- **The release lines are on paper.** The
  [boundary map](../GLOSSARY.md#boundary-map) gives the plugin `v`, the
  harness `harness-v`, and the hub, dashboard, dispatcher, front and
  integration runtime `hub-v`. The changelog tool knows one product, one tag
  prefix and one changelog ([item 21](plan.md),
  [#233](https://github.com/jig-harness/jig/issues/233)).
- **Builds come from a checkout.** The packages build into self-contained
  bundles, and `jig` into one executable for the machine that builds it. Every
  package says `0.0.0`. `jig version` prints that, and `jig --version` is not
  understood. The hub names the digest of its configured manifest in each
  sign-in answer, and no version.
- **The signed list covers one machine, in part.** The
  [release manifest](../GLOSSARY.md#release-manifest) names `jig`'s builds and
  the plugin for each agent tool. Its format is closed: it has no place for
  the hub, the dashboard, the front, the dispatcher or the source commit. An
  installation trusts one key, accepts a list signed with no other, and
  accepts only a higher release number, apart from a repair of the same
  release. So it can neither change its key nor go back.
- **Hub work runs from the plugin folder that the installation records.** `jig`
  compares that folder with the signed list each time it takes such work. The
  folder is the agent tool's own copy. When a marketplace changes it, work from
  the hub stops, and `jig upgrade` is refused too, so only a new installation
  repairs it. The copy that an agent tool loads in a person's own session is
  compared by `jig doctor` alone.
- **`jig upgrade` reads a local folder.** Nothing downloads a release. The
  [hub's installer](hub-install.md) builds from a clone, signs with a key made
  on that machine, and refuses to install over another commit.
- **The hub checks a dispatcher's build at sign-in.** Every message carries
  the version of its contract. At `host.hello` and `viewer.hello` the hub also
  compares the build the caller reports, when it reports one, with its own
  list: `compatiblePackageDigests` in the hub's configuration, kept by hand. A
  dispatcher outside that list is refused with `version-incompatible`. The
  dashboard and the `jig hub` command are held to the protocol version alone.
- **Nothing proves that an older machine still works.** The messages changed
  often since the hub arrived on `main`. No request gained a new required field,
  and that was the authors' own care. No check compares the hub's messages with
  a released hub, and no test runs a real older release.
- **Rolling upgrades are built and unproven.** The hub can follow
  [signed transitions](hub-rolling-upgrades.md) between two releases. They are
  off unless configured, have never run between two real releases, and use a
  manifest format of their own.

## Versions

### Three version lines

| Line | Tag | What belongs to it |
| --- | --- | --- |
| Plugin | `v<version>` | Skills, prompts, adapters, hooks and the launcher in `plugin/`, as each agent tool installs them |
| `jig` | `harness-v<version>` | The `jig` program (the [standalone harness](../GLOSSARY.md#standalone-harness)) and the dispatcher with its publisher |
| Hub | `hub-v<version>` | The hub server and its commands, the dashboard, the [trusted front](../packages/front/README.md) and the [integration runtime](../GLOSSARY.md#integration-runtime) |

The dispatcher moves from the hub's line to `jig`'s. It starts `jig` for every
piece of work and has to match it exactly, while it reaches the hub through the
protocol. **Default:** the integration runtime stays on the hub's line.
`packages/protocol` has no number of its own.

### Numbers

- **The number is written in when a part is built.** The `package.json` files
  stay at `0.0.0`, so two pull requests never claim one number.
- **Every part says its version and source commit,** `jig --version` for
  example. A build from a checkout shows its commit and never a version.
  **Default:** the hub tells its version only to somebody signed in, since a
  public answer names the faults it still has.
- **Default:** all three lines start at `0.500.0`, clear of every version that
  was ever published. The changelog tool gets that start as a rule of its own,
  since from the waiting notes it would count on to `0.443.0`.
- **Before 1.0**, a change that asks a user to act raises the middle number, as
  it does for the plugin now. **Default:** 1.0 waits until a team outside the
  project runs the hub.

### When a product has changed

What goes into a product decides, not who touched it:

- the source of its parts, and the shared code they bundle
- the locked dependencies they bundle
- Bun, and the options of the build

If any of these differs from the product's last release, the product gets a new
version. Tests and documents do not count.

**Default:** only the parts that differ are built again. The list names the file
of every other part once more, byte for byte, and that part goes on saying the
version it was built under. So a comparison of two lists shows what really
changed, and an upgrade [touches only that](#what-an-upgrade-interrupts).

### Change notes name their product

A note names each product it changes and how much:

```yaml
release:
  hub: patch
  harness: minor
```

A repository with one product keeps the short form, `release: patch`. Each
product has a changelog of its own. A changed input without a note for its
product fails the check, so a new version never comes without a word about it.
A note also has a field for a change that asks the user to act, and one for a
change that makes the hub write something an older release cannot read. The
signed list takes both from there.

The notes that wait now are sorted once. The first changelog of each product
opens with a short reviewed summary: what is new, what breaks and what to do.
The full list follows.

**Until the first publication no changelog gets a heading with a version.**
Today's `release` workflow still tags every new heading whose checks passed, and
then moves `latest` to it. **Default:** the summaries wait as one file for each
product in a folder below `changes/`, which the release step does not read. The
first daily release puts them into the changelogs.

**Default:** notes for the hub alone are held back until the first public hub
release, and the daily release leaves the hub out until then.

## A release

### One signed list

A release is a set of exact parts that were tested together. Its signed list
(the release manifest, in a new version of its format) says:

- the release's number, which only ever rises, and its date
- for every part: its version, the digest and address of each file, the
  platform, the source commit and the version of Bun that built it, and the
  date of the release that first carried these files
- the operations `jig` offers, and the protocol version
- whether it asks the user to act, and which form the hub's database has
- the oldest hub release that reads everything this one may write, which is as
  far as the hub [can go back](#changes-of-the-database)

**Default:** `jig` and a hub ignore a field of the list that they do not know,
since a release up to 8 weeks older has to read the newest list. A change that
none may ignore gets a new number of the format.

The number of a release is not a version. It orders releases, so a machine can
refuse an older one. What a person reads is the three versions. A hub-only
release leaves the plugin and `jig` alone.

The list always names the plugin, `jig` and the dispatcher. The hub's parts
join with the first public hub release. **Default:** the hub's commands read
this list too, and the other manifest format goes.

**A new installation, not an upgrade, leads from today's installations to the
first release.** They trust a key made on their own machine, know only today's
format and download nothing. The enrollment of a machine lies in another folder
and stays.

### Early releases every day, one stable release a week

1. **Once a day CI takes the newest commit on `main` whose checks passed.** A
   day without a note that asks for a release has no release.
2. It writes the waiting notes into the changelogs and raises the numbers of
   the products they name. That commit runs the full checks, like any push to
   `main`.
3. It builds the parts that changed, on two separate runners, and compares
   the files. A difference stops the release.
4. It signs the list, publishes the files, downloads them again and checks
   them.
5. **It moves the `latest` [channel](../GLOSSARY.md) last.** A
   run that stopped at any earlier step leaves everybody on the previous
   release, and the next run finishes it.
6. **Once a week a person promotes one early release to `stable`.** It is the
   same signed list and the same files. Today's
   [promotion rule](../plugin/README.md#release-channels) stays: 72 hours on
   `latest`, no open regression, and nothing that was withdrawn.

**Default:** the daily run is off until the owner turns it on. That is the
approval of the first publication, since the `release` environment asks nobody.
The hub joins the daily run in the same way.

### Where the files live

**Default:** GitHub Releases is the one source.

- **Files:** each version of a product has a GitHub Release under its tag, such
  as `harness-v<version>`. The plugin's holds the plugin as an archive.
- **Signed lists:** each release has one of its own, `release-<number>`, which
  holds its list. So a number is enough to find the list, and the list names
  the address of each file.
- **Channels:** a channel is a branch of this repository, as now. One commit
  moves the plugin and the newest list together. Beside them lie all
  [key changes](#two-keys) and [withdrawals](#withdrawing-a-release).

A published release is locked: GitHub refuses to change its files afterwards.
The owner turns that on in the repository's settings before the first
publication.

Somebody without access to GitHub carries the same files in a folder.
`jig upgrade --release <folder>` stays and checks them the same way.

### Platforms

**Default:** `jig` comes for Linux and macOS, on x64 and arm64 each. Windows
follows later. The other parts are not bound to a platform but need Bun.

On macOS `jig` serves the skills in a person's session. Agents started by a hub
need the [isolation](../packages/README.md#the-agents-isolation) that exists on
Linux alone.

Bun can build all of these on one Linux machine. Whether a macOS program built
there starts on a Mac is not proven. CI tests it on a real Mac, and if it fails,
those builds move to a Mac runner.

## Signing

### What the signature says

A machine checks the list with a public key it already trusts, without the
network. That proves who released the list and that every file in it is the one
released. Each file is checked when it is installed, and `jig`'s program again
before it starts.

The signature does not say that the code is good. It covers neither the agent
tools (Claude Code, Codex), nor Bun and the system's packages, nor the copy that
a marketplace installs. Apple's approval of downloaded programs (notarization)
is not part of this design, so macOS may warn about a copy fetched with a
browser.

Each file also carries GitHub's own [build record](../GLOSSARY.md#build-record):
which workflow built it from which commit. That is a second proof from another
party. `jig`'s own check does not need it, and only
[evergreen](#the-second-proof) demands it.

**The first download rests on GitHub and HTTPS.** Nobody can check a signature
with a key that came the same way as the file. Both public keys are in the
repository, on Jig's website and in the install command. Somebody who wants an
independent check first compares the download with its build record, using
GitHub's own command-line tool. From then on the installed keys decide.

### Two keys

- **The main key** signs every release. It is a secret of the protected
  `release` environment, which only `main` may use. The job that holds it
  checks nothing out and runs nothing from the repository. It receives finished
  files and signs the list. A [withdrawal](#withdrawing-a-release) is signed
  there too, after an approval.
- **The [spare key](../GLOSSARY.md#spare-signing-key)** signs nothing in normal
  times. The owner keeps it offline.

The owner makes both. Every installation trusts both public keys from its first
day, so replacing the main key needs no visit to any machine.

**A change of keys is a chain.** When the main key leaks or is retired, the
owner signs a [key change](../GLOSSARY.md#key-change) with the spare. **Default:** it withdraws the main
key, names a new main key and a new spare, and names by digest each release
signed with the old key that still counts. Nothing else signed with the old key
counts any more, its withdrawal notices included. A release number would not be
enough, since a thief can sign a forged list with a low one.

Key changes are numbered without gaps and stay published for good, each as
`key-change-<number>` and all of them in both channels. `jig` and a hub read
every key change they have not seen, in order, before they read the newest list.
A machine that missed several therefore still arrives at the right keys. Only
the spare can make a key change, so a thief of the main key cannot.

A release number that the thief pushed up no longer binds a machine. A machine
that already installed a forged release is beyond this remedy and is set up
anew.

### Withdrawing a release

A [withdrawal notice](../GLOSSARY.md#withdrawal-notice) is a small signed file of
its own. It names the releases and the reason. CI signs it with the main key
after a named person has approved it, or the owner signs it with the spare. It is
added to both channels at once, so a machine on `stable` learns of it without
waiting for a promotion.

**Default:** GitHub proves the approval. A job can wait until one of the
reviewers named for its
[environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)
approves it. That holds for every job of an environment, so in `release` the
daily release would wait as well. Withdrawals therefore use a second environment,
`withdrawal`. It holds no secret, only `main` may use it, and administrators
cannot bypass it. Three jobs follow one another:

1. The first shows the releases and the reason.
2. The second runs in `withdrawal` and does nothing but wait for the approval.
3. The third needs both. It runs in `release` with the main key and signs exactly
   what the first one showed.

Without the approval the third job does not start. Repeating it alone signs the
same approved text again.

This guards against a mistake and against somebody who may start the job but not
approve it. It does not guard against a changed workflow on `main`, which could
use the key without asking. Such a change is
[reserved](../GLOSSARY.md#reserved-change) for the owner's approval.

`jig` reads the notices at each `jig upgrade` and `jig doctor`, and a
dispatcher and a hub read them once a day. `jig` never installs a withdrawn
release. A hub gives no new work to a machine that runs one, whatever its age.

**What a notice cannot stop:** it does not reach a machine without a network. A
folder carried by hand, or an old copy of a channel, says only what was known
when it was made. **Default:** when the last successful check is more than
14 days old, `jig` and the hub's dashboard say so. They warn and block nothing.

## What an upgrade interrupts

**An upgrade stops only what it replaces. No upgrade stops all work for hours,
not even a rare one.** The commands compare the files and the form of the
database with what is installed, and leave out every step that nothing calls for:

| What changed | What is interrupted | For how long | What is skipped |
| --- | --- | --- | --- |
| Nothing that runs here | Nothing. The list alone is replaced | Not at all | Everything else |
| The plugin for hub work, or `jig` | Nothing. The next agent starts from the new folder, and a running one keeps its own | Not at all | The restart of the dispatcher |
| The dispatcher | One idle machine at a time. One that is [never idle](#how-a-machine-catches-up) takes no new work until its last agent ends | Seconds, or the rest of one run | The hub, and the other machines |
| The dashboard | The hub restarts, as below. [Later](#build-order) only the open pages load again | 2 minutes at most, later not at all | The database |
| The hub or its front | New work, approvals, webhooks and pages wait. Agents work on | 2 minutes at most | The database, and the machines |
| The hub, and the database with a way back | The same | The same 2 minutes, the change included | Waiting for machines |
| The hub, and the database with [no way back but a backup](#changes-of-the-database) | The same, and new work is held back before it | 10 minutes at most before the 2 | Waiting for every agent |

### While the hub is away

**Agents work on.** A lease lasts five minutes, a machine renews it every minute
and stops the agent 30 seconds before the end. So an agent outlives an absence of
about three minutes. A result that is finished meanwhile waits on the machine,
however long the hub is away. Approvals and answers wait for the hub. GitHub's
messages are fetched from its log afterwards, or the hub reads the issues and
pull requests again. Open pages connect again by themselves.

The new hub renews leases at once. The
[quarantine](../packages/hub/README.md#opening-recovered-storage) of six minutes,
which refuses that, belongs to a hub's very first start and to a restore. It also
follows an unproven handover in a
[signed transition](#what-stays-of-the-signed-transitions), but not a restart on
the same database and log.

Tests cover leases and finished results over a restart, and an open dashboard.
None covers an agent that works through the restart to its end.

**Today the absence is too long.** In one week of December six upgrades of the
maintainers' hub took it away for 57 to 140 seconds. Most of that is the start,
which checks the whole recovery log twice, and the log grows. Three changes keep
it short:

- **Default:** the new release [checks the log](#checking-the-log-before-the-stop)
  while the old hub still serves, and in the stop only what came since.
- **Default:** before a planned stop the hub renews the leases for 15 minutes
  instead of five. That takes a minute, and every dispatcher accepts it. The
  price: a machine that dies in that time holds its work that much longer.
- The change of the database is tried on a copy first, and timed.

**The limit is 2 minutes from the stop to a hub that is ready.** When the trial
on the copy and the last start say that it will take longer, the command does not
begin, and tells a person how long it would be. When it takes longer after all,
the command lets a start go on that makes progress, since a way back costs a
second start. **Default:** after 8 minutes, or as soon as a check fails, it goes
back. Both starts then still fit into the 15 minutes.

### Checking the log before the stop

Today each start checks the log in its own memory, and nothing carries the
result to another process. **Default:** the check before the stop writes it to a
file that only the hub's account can write. It names the log (the hub's identity
and recovery epoch), the last entry of each partition, and the digests that were
checked. The start uses it only when the log is the same one and still holds
those entries. Otherwise it checks everything, and takes as long as today.

- **A log in a file** can be read beside a serving hub. `backup` does that today.
- **A log in PostgreSQL** is checked by queries inside the server, and the new
  release runs them in a session that only reads. `backup` refuses PostgreSQL, so
  the upgrade calls `pg_dump`.
- **The full check runs again once the hub serves.** If it fails, the hub
  [pauses](../packages/hub/README.md#when-the-hub-pauses): it decides and signs
  nothing, and asks a person. It does not go back, since the older release would
  refuse the same log.

### Changes of the database

| Change | When it can run |
| --- | --- |
| Fill a new table or column from old rows | While the hub serves, after the upgrade, in small portions |
| Add a table, a column or an index | In the short stop |
| Remove or rename something, or give it another meaning | In the short stop of a later release, once nothing inside the way back reads it |

Today every change runs in the stop, and the last one that fills a table from
old rows does that there too.

**A way back must not need a backup.** Restoring one ends every attempt that
runs. So each signed list names the oldest hub release that reads everything the
new one may write: the database, the recovery log, the stored records and the
configuration. A new right in a grant or a new setting blocks a return today
just as a new table does.

- **Default:** a change comes in two steps. One release reads the new thing and
  never writes it, and a later one writes it and names the first as the oldest.
  The tables for topics came that way.
- **A hub older than the oldest named release first takes that release,** and
  then the new one. Each is a short restart of its own.
- **CI goes back.** It writes every new thing with the new hub, returns to the
  oldest release named, and lets that one start and sign people in.
- On PostgreSQL every way back over a change of the form is a backup today, so
  `provision --schema` has to work there as well.

**The exception** is a release that names no older one, for a break that cannot
wait, such as a security hole. A person starts such an upgrade. The command
first says how many agents and results a return would end. It then holds back
new work for at most 10 minutes, so that writes that are under way and agents
that are nearly done can finish, and goes on. It does not wait for the others: a
return would end everything done since the upgrade as well, so a longer wait
protects little. Their patches stay on the machines.

## One machine

### Install

One command downloads `jig` for the platform, checks the list and every file,
and installs the program. It then has the agent tool add the plugin from the
channel, and runs one skill to show that both work. It asks before it changes
anything that was there, and installs no scheduler by itself. This replaces
the clone that [the common setup](distribution.md) needs today. `jig uninstall`
removes all of it, and the program's folder too, which it leaves today.

### Two copies of the plugin

The agent tool owns the copy that a marketplace installed, and a channel offers
only its newest plugin. `jig` can neither hold that copy back nor bring an
older one back. So there are two copies with two purposes:

- **For hub work, `jig` keeps its own copy.** It downloads the release's plugin
  with the other files, keeps one folder for each release, and starts agents
  from there. Nothing but `jig` changes that folder. This copy, `jig` and the
  dispatcher are the set that matches exactly.
- **For a person's own sessions, the agent tool's copy serves.** It may be
  newer or older than `jig`. It works when `jig` offers the operations that
  this plugin asks for. Otherwise the skill stops and names the one command to
  run: `jig upgrade`, or the agent tool's own update. The plugin says which
  operations it needs, and the scripts its skills start count among them.
  Today's list of operations leaves those scripts out.

### Upgrade

`jig upgrade` takes the number of a release. Without one, a machine that is
enrolled at a hub takes the release [its hub names](#how-a-machine-catches-up),
never the channel's newest, which may be newer than the hub. Any other machine
takes the newest of the channel it follows. So does an enrolled one until hubs
can name a release, which is [built later](#build-order). The command reads the
key changes, the withdrawals and the list of that release, and then:

1. checks the signature, and refuses a withdrawn release or a lower number
2. downloads what changed beside the running copy, the plugin for hub work
   included, and checks it
3. checks that the new dispatcher can read the [work that waits](#work-that-waits-on-the-machine)
4. switches the set in one step of the
   [installation record](../GLOSSARY.md#installation-record), and checks it
   again
5. asks the agent tool to update its own copy, and says so when that fails

The command asks no question, so a program can run it. An option leaves out
step 5. Its result says whether it failed before the switch or after it.

Running work keeps the program it started with, so `jig` deletes no folder from
which something still runs. Today it keeps only the previous set, and a second
upgrade during one long run would delete the folder in use. The dispatcher is
replaced only when the release brings another one and nothing runs under it.

**An enrolled machine must not lose its work to the command.** The dispatcher
expects the digests that stand in its own configuration, so after an upgrade it
would refuse every order. It therefore reads them, and the program's path, from
the installation record whenever it starts an agent.

**An upgrade that is cut off is finished or taken back.** Before the switch `jig`
writes a record to the disk: the release, the kept set, the phase and a deadline.
Whoever comes next, `jig`, the dispatcher at its start or the
[updater](#how-a-machine-catches-up), goes on from there. A set that was
switched and not checked is checked first. If that fails, or takes longer than
the deadline, the kept set returns. **Default:** the deadline is 30 minutes. The
lock belongs to a process that lives. Today a file stays behind after a power
cut, and every later install refuses until a person deletes it.

### Going back

`jig` keeps the previous set on the machine, its plugin for hub work included,
and one command returns to it without a network. This is the only way to a lower
release number: a machine never downloads one. The agent tool's own copy stays
as it is, which the rule for sessions covers. The release that was left is not
installed again by itself; the next one is. A kept set more than 8 weeks older
may be unable to read [the work that waits](#work-that-waits-on-the-machine).

**Default:** a whole channel goes back by a new release with a higher number
that names the earlier parts. Releases with a lower number can no longer be
promoted after that.

### Work that waits on the machine

The dispatcher keeps a journal of what it has written and the results that wait
to be sent. Both outlive a switch of programs. They follow the same 8 weeks, in
both directions: a dispatcher reads what any release up to 8 weeks older wrote,
and writes nothing that one of those releases cannot read. CI tests this with
files that real releases wrote. Today nothing tests it, and the journal does not
say which form it has.

A machine that is further behind may hold work that the new dispatcher cannot
read. The check in step 3 finds that before anything is switched. `jig` then
keeps the old set and tells a person which release still reads that work.

**Until the journal says its form,** that check has nothing to compare.
**Default:** when the dispatchers differ, `jig` then neither switches nor goes
back while work waits in the journal. It shows what waits, and the person lets it
go out first. That includes results that wait for an approval, as in today's
switch.

The way back has the same limit. When the kept set is too old to read the
journal, `jig` does not switch to it and tells the person which newer release to
install. In both cases the waiting results stay on the disk.

## A hub and its machines

### The promise

**A hub works with every machine whose release is at most 8 weeks older than
its own.** The two release dates are compared, in whole days. The calendar does
not count. A hub that nobody upgrades for half a year keeps every machine it
had.

The hub upgrades first, always. Its operator then has 8 weeks of release dates
to bring the machines along.

**The promise starts with the first public hub release.** A machine on an
earlier release of `jig` upgrades once before it joins a published hub. Releases
before that one owe each other nothing. `v0.442.6` belongs to an earlier system
and never signs in to this hub.

It covers whoever talks to the hub over the network: the dispatcher, the
integration runtime and the `jig hub` command. A dashboard page left open in a
browser loads itself again when the hub no longer understands it.

A later release may promise a longer time. A shorter one takes an amendment of
the decision record and a notice as long as the time it takes away.

**The hub's date moves on with its list.** When a new release leaves the hub's
own parts unchanged, the hub takes the new list and keeps its programs running.
Machines with that release are then not newer than the hub. Before it takes a
list, the command names the machines that would fall out of the 8 weeks.

### What the hub checks at sign-in

Three callers sign in, and each can prove something else:

| Caller | What it proves | What is checked |
| --- | --- | --- |
| Dispatcher | Its enrolled key signs every request. It reports its own build. | Every check below |
| Integration runtime | The same, for an enrollment that may only report observations. Today it reports no build. | Every check below |
| `jig hub` | The token of a signed-in person. It reports no build. | The protocol version alone. An old or new `jig` is told which release fits, and a person is not locked out for it. |

The first two send their signed list in a new version of `host.hello`, the
greeting that exists. The hub still answers the earlier versions. The first
check that fails decides:

| Check | If it fails |
| --- | --- |
| The caller is enrolled, and its key is valid | Refused as today: it joins again |
| Both speak the same protocol version | Refused. The answer names the release to install |
| A trusted key signed the list, and the list names the caller's build | Refused as an unknown build, unless the operator named that build |
| The release is not withdrawn | Refused. The answer names the release to install |
| The caller is not newer than the hub | **Default:** refused. The answer says to upgrade the hub first |
| The caller is at most 8 weeks older | Refused as too old. The answer names the release to install |

A caller whose build is in the hub's own list passes the last two at once. For
"newer" the date counts on which its files were first released, so a newer list
with the same dispatcher does not make a machine newer. For "older" the date of
its list counts.

`compatiblePackageDigests` stays for builds that nobody released, such as a hub
and a dispatcher built from one clone. For released builds no operator keeps a
list any more.

**This check prevents accidents, not fraud.** A machine reports its own build,
and a dishonest one can report any. What a machine may do rests on its
enrollment, its keys and its [grant](../GLOSSARY.md). Likewise a hub can name a
release, but a machine installs only what Jig's key signed.

### What happens to the machine's work

**Default:** a machine that is refused for its release upgrades first and hands
in its finished work afterwards. No test covers messages older than 8 weeks, and
waiting costs only time. Until then the results stay on the machine, unsent. The
hub holds an unpublished result for that machine, and gives an unfinished attempt
to another only under
[the rules for an owner that may still act](hosted-hub.md#who-may-publish).

**The key has to outlive the wait.** A host's key is valid for 90 days and can
be replaced only in its last 14, by a command that somebody runs. So a machine
that was switched off for a few weeks can come back with an expired key.
**Default:** the dispatcher replaces its key by itself once it is 30 days old,
and the hub allows that from then on. A machine in regular use then always has
about 60 days left, more than the 8 weeks.

**Today a replacement ends the machine's open work.** The first use of the new
key writes a new revision of the grant, and the hub then refuses every attempt
that began under the old one. So another change comes first: when nothing but
the key changed, the grant and its work go on. The old key itself stops at once.

An expired key stays expired. Letting it renew itself would revive any old copy
of a key that nobody revoked. Such a machine joins again with a person's
approval, and the person
[decides what its open work did](../packages/hub/README.md#decide-an-effect-that-nothing-settles).

**Finished work does not survive everywhere:**

- **The machine lost the hub before it could report the result.** The attempt
  lapses about six minutes after the last contact and is done again, within its
  limit of tries. On the machine only the patch and its text stay. A result that
  the hub already knows of does not lapse.
- **The hub was restored from a backup.** That ends every earlier attempt. On
  PostgreSQL every way back over a change of the database's form is such a
  restore.

The dashboard shows each machine's release, which are refused and why, and how
long the others have left. Today it says `compatible` for every machine.

### How a machine catches up

The hub names the release its machines should run, which is never newer than the
hub. Its operator chooses it, or [evergreen](#evergreen) does. **Default:** after
an upgrade the hub names a new release only once it has run well for an hour.

**A person runs the command on the machine.** The dashboard, `jig doctor` and
every refusal show the release and the command. The dispatcher takes no new work,
finishes what runs and is then replaced. If the new set does not start or the hub
refuses it, the person goes back to the set that `jig` kept.

**Or an administrator starts the update from the hub,** for one machine or for
all in turn:

- **Each machine allows this once.** Joining a hub asks for it, and the question
  says that a person at the hub or evergreen may start an update. Without an
  explicit yes it is off. A command on the machine changes the answer later. The
  yes also covers the return to the kept set, which only undoes such an update.
- **Only an administrator of the hub starts it,** signed in as a person. A token
  cannot.
- **The machine fetches the request** with the events it asks the hub for anyway.
  The request holds the number of a release, never a program or a command. The
  machine checks the signature, the number and the withdrawals itself.
- **One machine goes at a time,** and the others take its new work. **Default:**
  the next one follows when the one before has been ready for 15 minutes. Ready
  means that it signed in, that every tool it starts agents with was verified,
  and that it can take work.
- **A machine is updated when it is idle.** **Default:** after a day without that
  it takes no new work, and is updated when its work ends. If it is the only
  machine for a repository, a person is asked instead. Results that wait for an
  approval do not count as work: they lie on the disk, and the new dispatcher
  goes on with them.
- **No machine holds up the round.** **Default:** one that is away, or does not
  answer a request within 30 minutes, is passed over and comes later. One that
  is not ready 30 minutes after its switch has failed.
- **The first failure stops the round,** and the dashboard tells a person.
- **An [updater](../GLOSSARY.md#updater) makes the switch.** It is a small
  service of its own, because systemd ends whatever the dispatcher started
  together with it. When the new set fails, the updater returns to the kept one
  and reports why. It reads the withdrawals once more just before the switch. It
  does not try that release again unless a person asks. A failure before the
  switch, such as a broken download, does not count.
- **The agent tool's own copy of the plugin stays as it is.**

This works on Linux alone as long as the dispatcher has no service on macOS. The
hub sends the request only to a machine that said it understands it, since a
dispatcher refuses a whole batch of events when it does not know one of them.

**An update costs a machine at most the time limit of one run.** A restart of the
dispatcher ends its agents, so they have to finish first. A release without a new
dispatcher needs no restart.

**There is no hurry.** The hub goes first and may be up to 8 weeks ahead, so the
machines can follow over days, each at a good moment.

**When a hub goes back, its machines follow.** A machine that is newer than its
hub is refused. So when the hub names exactly the release that a machine kept,
in a request or in a refusal, the updater returns to that set. It downloads
nothing, and never returns to a withdrawn one. On a machine that did not allow
updates from the hub, a person runs the command. A planned return goes the other
way round than an upgrade: first the machines, one at a time, and the hub last.

Two dispatchers side by side, the old one finishing its work while the new one
takes more, would avoid even the wait for an idle machine. Today the lock, the
leases, the journal and the systemd unit allow only one. It is large and helps
most where there is only one machine, so it comes [later](#build-order).

A machine that was off for months installs the named release in one step. It does
not walk through the releases in between, unless
[work that waits](#work-that-waits-on-the-machine) needs one of them.

### How the protocol stays compatible

The direction of a message decides what may change while an older release is
still inside the 8 weeks.

| | What a machine sends | What the hub sends |
| --- | --- | --- |
| Allowed | The hub accepts more: a new optional field, a new message | A new field or value, only to a machine that said it understands it |
| Not allowed | The hub demands more: a new required field, a narrower value | The hub drops a field that an older machine reads, makes it optional or gives it a new meaning |

Jig's messages are closed: a receiver refuses a field it does not know. So an
addition to a reply has to be declared. It goes out under a new version of that
message or a named capability which the machine announced when it signed in.
What nobody inside the 8 weeks needs any more may be removed.

Two checks in CI hold this:

- **Every pull request** compares the contract with a stored copy from each
  release still inside the 8 weeks. An undeclared change that an older release
  would refuse fails. The first copy is taken from the build that runs on the
  maintainers' hosts, until the first release replaces it. (The
  [release baseline](../GLOSSARY.md#release-baseline) of the parity cases is
  something else: the behaviour of the last full plugin.)
- **Every new hub runs against real older releases,** downloaded as anybody
  would. All three callers sign in. The dispatcher takes work, renews a lease,
  obeys a stop, hands in a result and lives through a restart of the hub.
  **Default:** the releases are the oldest one still inside the 8 weeks, the one
  on `stable` and the newest. This finds what a comparison of shapes cannot,
  such as a field that kept its form and changed its meaning.

**No hub is published before the second check has passed with a real older
release.** The plugin and `jig` may be published before that.

A break that cannot be avoided, for example to close a security hole, withdraws
the affected releases. The machines are then upgraded along a
[signed transition](#what-stays-of-the-signed-transitions) or in a planned pause.
Agents get [10 minutes](#changes-of-the-database) to finish before the pause, and
each machine works again as soon as it has the new release.

## The hub itself

### Upgrade

One command on the hub's machine does only the steps that the release
[calls for](#what-an-upgrade-interrupts):

1. While the hub serves, it downloads and checks the release, takes a backup and
   tries the change of the database and the start on a copy. It then says what
   will be interrupted, for how long, and whether there is a way back.
2. It lets the hub renew the leases for longer, and stops giving out work.
3. It reads the withdrawals once more, stops the hub, brings the database
   forward, switches programs and configuration in one step and starts the new
   hub.
4. It checks that the hub is ready and is the release it should be.
5. The hub gives out work again, or the command goes back when a check failed.

`backup` copies a database in a file while the hub serves. On PostgreSQL the
server's own tools do, and the command has to call them. What is written between
the backup and the switch is not lost: every decision also stands in the
recovery log, which a restore replays.

**The configuration belongs to the set.** It names the digests that the hub
expects of itself, and an older release refuses a setting it does not know. So
programs and configuration are kept, switched and taken back together.
**Default:** after a return the command shows the settings that a person changed
since the upgrade, and a person decides which to set again.

**An upgrade that is cut off** has the same record on the disk as
[on a machine](#upgrade), and the hub's service looks at it before it starts
anything. The change of the database is one transaction, so it has happened or
not. If it has not, the old hub starts. If it has, the switch is finished and the
new hub is checked. When that fails, the database, the programs and the
configuration go back together. An old hub never opens a newer database: it
refuses, as today.

Parts of this exist as private steps on the maintainers' hosts: backup, switch,
check and way back. **Default:** their general form moves into Jig, and those
hosts then use the command like everybody else.

### Evergreen

[Evergreen](../GLOSSARY.md#evergreen) keeps a hub and its machines on the newest
release of a channel, without anybody starting the updates. It comes after the
first public hub release.

- **One setting at the hub:** off, `stable` or `latest`. It is off unless
  somebody chooses, and we suggest `stable`.
- **The hub goes first,** and names a release to its machines only once it runs
  well. They follow the hub, never the channel, so none gets ahead of it.
- **The machines take the path of an update started by a person,** under the same
  consent. One that declined stays behind. The dashboard shows it with the
  command and what is left of its 8 weeks.
- **The hub takes a backup each time** and returns by itself when its check
  fails.
- **It stops and asks a person** when the way back needs a backup or the release
  asks the user to act. So evergreen itself never restores a backup.
- **A time window** can limit when updates start.

**Default,** for the rest:

- **A release waits for a day** after the hub first saw it, by the hub's own
  clock. Somebody can then still notice a bad one. A person may start it earlier.
- **It asks a person before it shuts a machine out.** When a release would put a
  machine that signed in within the last 30 days beyond the 8 weeks, because it
  declined, was away or was passed over, evergreen names the machine and waits.
- **A release that failed is skipped,** on the hub and on the machines. The next
  one is tried.
- **It never goes to a lower number by itself,** and it pauses during a
  [signed transition](#what-stays-of-the-signed-transitions).

#### The second proof

**Evergreen installs only files with a valid
[build record](../GLOSSARY.md#build-record).** The updater of the hub and that of
each machine check it themselves before every evergreen update, and the hub's word
does not replace it. The record has to name this repository, the release workflow
on `main`, and the commit that the signed list gives for that part. A part that a
list names again keeps the record of the run that built it, and the list still
gives that run's commit.

**When a record is missing, wrong or cannot be checked,** evergreen installs
nothing and waits, and the dashboard tells a person. A person can still start the
update by hand, under the normal signature check. Updates that a person starts,
and `jig`'s check without a network, need Jig's key alone.

GitHub documents the check
[with its command-line tool](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations),
for files and for container images, and
[without a network](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/verify-attestations-offline),
from a saved record and the public keys behind it. Those keys change a few times
a year. **Default:**

- The records lie beside the files of the release. A name can pass to another
  repository, so the updater compares the repository's ID as well.
- The signed list has a record too. Otherwise a thief of the key could name our
  own old files again under a higher number.

**A withdrawal of the running release** stops new work on every machine that has
it, as [always](#withdrawing-a-release), and the dashboard says so at the top.
So a replacement must not wait out the day:

- **Default:** when it holds only parts that this installation has already run,
  and the way back to them is open, evergreen takes it at once.
- **Default:** otherwise it alerts a person at once, who may start it immediately
  or go back to the kept set. Without an answer the day passes as usual.
- **Default:** the maintainers publish a withdrawal together with its
  replacement, which names earlier parts where that is possible.

**What evergreen makes worse:**

- **A hostile hub or administrator** can choose when a machine that allowed it
  updates, hold it back, make it restart once for each release, and send it back
  to the set it kept. It can also ignore the day. It cannot send a program, nor
  a release that is unsigned, lower or withdrawn. Since a hub gives out the work
  anyway, this adds little.
- **A bad release from our own workflow spreads by itself.** Without evergreen it
  waits for a person at each hub. With it, it reaches every evergreen hub and the
  machines that allow it within days, and runs with the accounts there. A copied
  signing key alone is not enough for that, since a forged file has no
  [record](#the-second-proof). Whoever can change what the release workflow on
  `main` runs still can. That includes a thief who also copied the key of the
  release App: it lies in the same `release` environment, and the App may push to
  `main` without a review. The day helps only if somebody looks, so the
  maintainers get a message for each release that appears. They then withdraw it,
  and a [key change](#two-keys) follows when a key was copied.

### Going back, and where the database ends it

Whether a hub can return to its previous release depends on the database. Each
release [names the oldest one](#changes-of-the-database) to which the way is open.
Until releases do that, these are the ways:

- **SQLite, yes:** the newer release takes the database back with
  `provision --schema`, and nothing is lost. That way closes once the new form
  holds something the old one cannot express. For schema 13, for example,
  that is the first [topic](../packages/hub/README.md#go-back-to-a-release-with-schema-13).
- **SQLite, no, or the way has closed:** the backup from before the upgrade is
  the only way back. The older release replays later decisions from the recovery
  log as far as it understands them. Where it does not, the hub goes forward
  with a repaired release.
- **PostgreSQL:** `provision --schema` is refused today. Until it works there, a
  `pg_dump` from before the upgrade is the way back over such a change, under the
  same limit.

Restoring a backup [ends all earlier attempts](#what-happens-to-the-machines-work).

A restored hub first waits out a
[quarantine](../packages/hub/README.md#opening-recovered-storage) of at least
six minutes before it gives out work.

A hub that goes back because its own check failed has named no release yet, so no
machine has followed it. The [hour](#how-a-machine-catches-up) before it names one
is there for that. When somebody takes a hub back
later, [the machines go first](#how-a-machine-catches-up).

### Container

[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#trust-on-a-shared-machine)
asks for a container wherever
[ADR-0038](../docs/adr/ADR-0038-a-single-machine-hub-may-run-directly-under-proven-isolation.md)'s
proof does not hold, which includes every hub with several machines. The image
([#4651](https://github.com/jig-harness/jig/issues/4651)) is built from the
files of the hub's release and has its version. **Default:** it is published
with every hub release, from the first public one on, and is upgraded and taken
back by the same commands. Without it a published hub could serve only one
machine, and the 8 weeks would have little use. The install from a clone on one
machine, which ADR-0038 allows, does not wait for the image.

**The hub never replaces itself, in a container or without one.** A right over
the container service is a right over the whole machine, and the installed
programs belong to root. So a person runs the command, and for evergreen an
updater on the hub's machine does, as a service outside the hub. It asks the hub
for nothing but the number of a release, and checks the signature, the number and
the withdrawals with its own copy of the keys. It is one more service with rights
over the machine, so it is installed only with evergreen.

Where somebody else runs the containers, as in a cluster, there is no updater.
The hub shows the release, the operator's own tool changes the image, and
evergreen covers the machines alone.

## How the pause ends

The smaller plugin goes out to the public channels, to machines nobody can
count. The order protects them:

1. `jig` can be downloaded and installed with one command.
2. `latest` moves to the smaller plugin.
3. Two weeks later a person moves `stable`.

**A machine that still runs the old dispatcher stops dispatching when it takes
the new plugin,** until somebody acts. The old `jig` command and timers start a
file inside the plugin, `jig.ts`, which the smaller plugin does not have. The
new plugin therefore ships a small one. It starts nothing. It says what
happened, the command that installs `jig`, and how to stay on `v0.442.6` by
[pinning](../plugin/README.md#update-pin-or-remove) it.

Nothing takes over the work in progress on such a machine. Setting up a hub
still requires that no earlier dispatcher writes to the same repository.

The maintainers' hosts move to the published builds by a new installation too,
which trusts Jig's two keys.

## What stays of the signed transitions

Inside the 8 weeks an upgrade needs no signed file for the pair of releases it
joins. [ADR-0034](../docs/adr/ADR-0034-rolling-upgrades-after-hub-activation.md)
and its [design](hub-rolling-upgrades.md) remain for what the promise cannot
cover: a break that reaches releases still inside the 8 weeks, on an
installation that cannot afford a planned pause. Nothing more is built for it
until such a case exists.

## Build order

One pull request for each line. Nothing in the first list publishes a release;
the first publication is a decision of the owner after it, made by
[turning on the daily run](#early-releases-every-day-one-stable-release-a-week).

**First: the plugin and `jig`, ready to publish**

1. The decision records and this design.
2. The changelog tool learns several products
   ([#233](https://github.com/jig-harness/jig/issues/233)), starts them at
   `0.500.0` and holds back the hub's notes. The boundary map moves the
   dispatcher.
3. Every part says its version and commit. The signed list gets its new format,
   the oldest readable hub release included. The inputs of each part are defined,
   and the plugin says which operations it needs.
4. CI compares the hub's messages with those of released versions.
5. The waiting notes are sorted, and the summaries written, outside the
   changelogs.
6. CI builds and signs every part with a throwaway key, without releasing them.
   Two runners have to give the same files. Anybody signed in to GitHub can
   fetch these builds, as with every public repository. No installation trusts
   the key, so none takes them for a release.
7. `jig` downloads, upgrades and goes back. It keeps its own plugin for hub
   work, takes a release number, follows key changes and reads withdrawals. An
   upgrade that was cut off is finished or taken back, by the next command or
   the start of the dispatcher. The lock belongs to a live process, no folder in
   use is deleted, and the dispatcher reads the digests from the installation
   record. The install command no longer needs a clone
   ([#626](https://github.com/jig-harness/jig/issues/626)).
8. People and teams without a hub can keep working on github.com and with Linear:
   the steps "before the first publication" of
   [working without a hub](work-without-a-hub.md#build-order). Until then `jig`
   refuses most of their writes, which the published plugin does not. One of these
   steps is no pull request: whoever operates a running hub puts the label
   `jig:managed` on every source it works in, and checks it. They do not depend on
   the steps above and can go first.
9. The daily release and the weekly promotion, rehearsed with a throwaway key on
   a test channel. Before the merge that covers a release, a promotion, a
   withdrawal without its approval, and a key change. The environments accept
   only `main`, so the real approval of a withdrawal is rehearsed after the
   merge, while the daily run is still off. Every file gets its build record from
   the first publication on. The record names the commit at which its run started,
   so the build runs in a run that starts at the release's commit.
   **This step waits for step 8**
   ([#5890](https://github.com/jig-harness/jig/issues/5890)), and the daily run
   stays off until the rehearsal and the security review in step 8 are done.

**Then: the first public hub release**

1. The greeting carries the signed list. The hub accepts a caller by it and by
   its age, follows key changes and withdrawals, and takes a newer list without
   new programs.
2. A change of the key alone continues a machine's grant and its work, tested
   with work that runs and work that waits.
3. Only then, host keys replace themselves after 30 days.
4. The dispatcher's journal says its form, and CI reads the files of releases
   inside the 8 weeks in both directions.
5. CI runs real older releases against each new hub.
6. The hub names a release, and `jig upgrade` takes it. The dashboard shows each
   machine's, and the command to run.
7. An administrator starts an update from the hub: the machine's consent, the
   request, the updater, which also finishes what was cut off and follows a hub
   that goes back, and the order of the machines.
8. A short restart: the log is checked before the stop and the result handed
   over, leases last longer over a planned one, and the database goes back on
   PostgreSQL too. CI returns to the oldest release that a list names.
9. The container image, built, signed and tested with several machines.
10. Upgrade, way back and removal of a hub, as commands, with and without the
    container. The configuration switches with the programs, and the hub's
    service finishes what was cut off. CI upgrades a hub while agents work on
    two machines, once with a check that fails and once cut off in each phase,
    on SQLite and on PostgreSQL. No attempt may end, and the hub is ready within
    2 minutes, with a recovery log as large as the largest we run.
11. A hub offers new work only from a repository or tracker project that carries its
    visible sign, so that `jig` stops a person's own session there
    ([how](work-without-a-hub.md#how-a-hub-shows-itself)).
12. The first public hub release, once all of these are proven.

**After it**

1. Evergreen, on the parts of an update that is started from the hub: the
   setting, the day's wait, the time window, the alerts to a person, the updater
   on the hub's machine, the check of the build records, and the message to the
   maintainers for each release that appears.
2. The maintainers' hosts move to published builds.
3. The dashboard changes without a restart of the hub.
4. Two dispatchers side by side.
5. Homebrew and Windows.

Issues [#3569](https://github.com/jig-harness/jig/issues/3569),
[#3572](https://github.com/jig-harness/jig/issues/3572) and
[#3573](https://github.com/jig-harness/jig/issues/3573) describe parts of this
for the hub's first activation. What they still ask for moves into these steps.

Done when a person on a clean machine installs `jig` with one command, works with
it without a hub, upgrades and goes back, and when a hub from a published release
has taken an upgrade within 2 minutes while the agents of an older release worked
on, without losing an attempt or a result.

## Open questions

- **An urgent fix.** The promotion rule asks for 72 hours on `latest`. May a
  person shorten that for a security fix, and what has to be shown instead?
- **Identical builds on two machines.** One machine gives the same files twice.
  Two have not been compared, above all for macOS.
- **The container image in the signed list:** named there by its digest, or
  signed beside it. The step that builds the image settles it.

## Left out

- A promise for 1.0, maintained older releases, and hubs older than their
  machines.
- npm, winget, Scoop and the other channels that
  [the distribution design](distribution.md) weighs.
- Several hubs that serve one installation at once, and switching the database
  engine during an upgrade.

## Review

Reviewed on 2027-01-02 by an independent reader with fresh context, apart from
updates that are started from the hub, evergreen, and what an upgrade interrupts.
Those need a review before they are built.

Not checked: whether two machines build identical files, whether a macOS program
built on Linux starts on a Mac, how the agent tools behave when a channel
changes its plugin's layout, and anything that needs a published release.
