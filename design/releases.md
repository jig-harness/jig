# Releases: versions, builds and upgrades

**What problem this solves.** Jig began as one [plugin](../GLOSSARY.md#plugin)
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
64](plan.md). The promise between a hub and its machines is
[ADR-0040](../docs/adr/ADR-0040-a-hub-works-with-older-machines.md)'s.
How a release is made is settled in
[ADR-0004](../docs/adr/ADR-0004-change-notes-released-after-the-merge.md) and
the plugin's channels in
[ADR-0002](../docs/adr/ADR-0002-the-plugin-is-its-directory.md).

[What exists today](#what-exists-today) is in the code. Everything after that
section is proposed. A sentence marked **Default** is a choice the owner has
not ruled on by itself; it holds until somebody changes it here.
[Open questions](#open-questions) have no answer yet.

## The rules

1. **On one machine the parts match exactly.** The plugin, `jig` and the
   dispatcher are tested as one set, checked as one set and replaced as one
   set.
2. **Between machines the protocol decides.** A hub works with machines up to
   8 weeks older than itself, the
   [compatibility period](../GLOSSARY.md#compatibility-period). The hub upgrades
   first. No machine has to match its hub.
3. **A part gets a new number only when it changed.** A signed list names the
   exact parts of each release.
4. **Everybody installs the same files.** An
   [early release](../GLOSSARY.md#early-release) that proves itself becomes the
   stable one without a new build. **Default:** the maintainers' hosts run the
   published builds too.
5. **A person decides what becomes public first and what becomes stable.** CI
   makes the early releases in between.
6. **A machine goes forward by itself only to a signed release, and back only
   to a copy it kept.** Nothing signed with the main key can lower its release
   number over the network.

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
  package says `0.0.0`. `jig version` prints that, `jig --version` is not
  understood, and the hub does not say which build it is.
- **The signed list covers one machine, in part.** The
  [release manifest](../GLOSSARY.md#release-manifest) names `jig`'s builds and
  the plugin for each agent tool. Its format is closed: it has no place for
  the hub, the dashboard, the front, the dispatcher or the source commit. An
  installation trusts one key, accepts a list signed with no other, and
  accepts only a higher release number, apart from a repair of the same
  release. So it can neither change its key nor go back.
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
  off unless configured, and have never run between two real releases. Their
  signed manifest does list every package, in another format than the one `jig`
  reads, and nothing produces it for a release.

## Versions

### Three version lines

| Line | Tag | What belongs to it |
| --- | --- | --- |
| Plugin | `v<version>` | Skills, prompts, adapters, hooks and the launcher in `plugin/`, as each agent tool installs them |
| `jig` | `harness-v<version>` | The `jig` program (the [standalone harness](../GLOSSARY.md#standalone-harness)) and the dispatcher with its publisher |
| Hub | `hub-v<version>` | The hub server and its commands, the dashboard, the [trusted front](../packages/front/README.md) and the [integration runtime](../GLOSSARY.md#integration-runtime) |

The dispatcher moves from the hub's line to `jig`'s. It starts `jig` for every
piece of work and has to match it exactly, while it reaches the hub through the
protocol. Parts that must match share a number, and parts that talk over the
network do not.

**Default:** the integration runtime stays on the hub's line. It usually runs
elsewhere, so the promise of this design covers it as it covers a machine.

`packages/protocol` has no number of its own. Each product carries the
contract it was built with.

### Numbers

- **The number is written in when a part is built.** The `package.json` files
  stay at `0.0.0`, so two pull requests never claim one number.
- **Every part says which release it is.** `jig --version` prints the version
  and the source commit. **Default:** the hub tells its version only to somebody
  signed in, since a public answer names the faults it still has.
- **A build from a checkout never shows a release number.** It shows its
  commit.
- **Default:** all three lines start at `0.500.0`, clear of every version that
  was ever published.
- **Before 1.0**, a change that asks a user to act raises the middle number, as
  it does for the plugin now. **Default:** 1.0 waits until a team outside the
  project runs the hub.

### Change notes name their product

A note names each product it changes and how much:

```yaml
release:
  hub: patch
  harness: minor
```

A repository with one product keeps the short form, `release: patch`. Each
product has a changelog of its own, so somebody who runs a hub does not read
the plugin's. A change to a product without a note for it fails the check, by
comparing the changed packages with the products the notes name. A note that
names no product goes under Unreleased, as now.

The notes that wait now are sorted once. The first changelog of each product
opens with a short summary that a person reviewed: what is new, what breaks and
what to do. The full list follows.

## A release

### One signed list

A release is a set of exact parts that were tested together. Its signed list
(the release manifest, in a new version of its format) says:

- the release's number, which only ever rises, and its date
- the source commit and the version of Bun that built it
- for every part: its version, the digest of each file, the platform, and the
  date of the release that first carried these exact files
- the operations `jig` offers and the plugin needs, and the protocol version

The number of a release is not a version. It orders releases, so a machine can
refuse an older one. What a person reads is the three versions.

A part that did not change keeps its version, and the new list names the same
files again. A release that changes only the hub leaves the plugin and `jig`
alone, byte for byte.

**Default:** the hub's commands read this list too, so the manifest format of
the [signed transitions](#what-stays-of-the-signed-transitions) goes.

The list may leave out the hub's parts. It never leaves out the plugin, `jig`
or the dispatcher. The first public lists name only those, and the hub's parts
join with the first public hub release. An installation made with today's format
can still be upgraded.

### Early releases every day, one stable release a week

1. **Once a day CI takes the newest commit on `main` whose checks passed.** A
   day without a note that asks for a release has no release.
2. It writes the waiting notes into the changelogs and raises the numbers of
   the products they name. That commit runs the full checks, like any push to
   `main`.
3. It builds the parts that changed, on two separate runners, and compares
   them. Files that differ stop the release.
4. It signs the list, publishes the files, downloads them again and checks
   them.
5. **It moves the `latest` [channel](../GLOSSARY.md#release-channel) last.** A
   run that stopped at any earlier step leaves everybody on the previous
   release, and the next run finishes it.
6. **Once a week a person promotes one early release to `stable`.** It is the
   same signed list and the same files. Today's
   [promotion rule](../plugin/README.md#release-channels) stays: 72 hours on
   `latest`, no open regression, and nothing that was withdrawn.

One release a day costs one full run of the checks. Releasing after every merge
cost about eleven a day in the weeks before the pause.

### Where the files live

**Default:** GitHub Releases is the one source.

- Each version of a product has its own GitHub Release under its tag, with the
  files of that version. The executables of `jig` and the dispatcher are under
  `harness-v<version>`, and the server, dashboard, front and integration
  runtime under `hub-v<version>`.
- The plugin is installed from the channel, a branch of this repository, as
  now. Its release under `v<version>` holds the same tree as an archive.
- The signed list lives in the channel's branch beside the plugin. One commit
  moves both, so nobody sees a new plugin with an old list. It is also attached
  to the releases it names first.
- A published release is locked: GitHub refuses to change its files
  afterwards. That is a setting of the repository which the owner turns on
  before the first publication.

Somebody without access to GitHub carries the same files in a folder.
`jig upgrade --release <folder>` stays and checks the folder the same way.

### Platforms

**Default:** `jig` comes for Linux and macOS, on x64 and arm64 each. Windows
follows later. The other parts are not bound to a platform but need Bun.

`jig` on macOS serves the skills in a person's session. Agents started by a hub
need the [isolation](../packages/README.md#the-agents-isolation) that exists on
Linux alone, and the hub's installer is for Linux too.

Bun can build all of these on one Linux machine. Whether a macOS program built
there starts on a Mac is not proven, since macOS runs only signed programs on
arm64. CI tests it on a real Mac. If it fails, the Mac builds move to a Mac
runner.

## Signing

### What the signature says

A machine checks the list with a public key it already trusts, without the
network. That proves who released the list and that every file in it is the one
released. Each file is checked when it is installed, and `jig`'s program again
before it starts.

The signature does not say that the code is good, or that the machine which
reports a build really runs it. It covers neither the agent tools (Claude Code,
Codex), nor Bun and the system's packages, nor what a marketplace puts on a
machine before `jig` has checked it. Apple's approval of downloaded programs
(notarization) is not part of this design, so macOS may warn about a copy
fetched with a browser.

**Default:** each file also carries GitHub's own
[build record](../GLOSSARY.md#provenance): which workflow built it from which
commit. That is a second, public proof from another party. `jig`'s check does
not depend on it and works offline.

### Two keys

- **The main key** signs every release. It is a secret of the protected
  `release` environment, which only `main` may use. The job that holds it
  checks nothing out and runs nothing from the repository. It receives finished
  files and signs the list.
- **The [spare key](../GLOSSARY.md#spare-signing-key)** signs nothing in normal
  times. The owner keeps it offline.

The owner makes both. Every installation trusts both public keys from its first
day, so replacing the main key needs no visit to any machine.

**If the main key leaks,** the owner signs a list with the spare. **Default:**
that list withdraws the main key, names a new main key and a new spare, and
says up to which number the releases of the old key still count. A higher
number reached with the stolen key no longer binds a machine. Only the spare
can do this; the main key cannot withdraw the spare. A machine that had already
installed a forged release is beyond this remedy and is set up anew.

**A single bad release** is withdrawn by a later list that names it. A machine
never installs a withdrawn release, and a hub gives new work to no machine that
runs one, whatever its age.

## One machine

### Install

One command downloads `jig` for the platform, checks the list and every file,
and installs the program. It then has the agent tool add the plugin from the
channel, and runs one skill to show that both work. It asks before it changes
anything that was there, and installs no scheduler by itself. This replaces
the clone that [the common setup](distribution.md) needs today.

`jig uninstall` removes everything `jig` put on the machine. Now it leaves the
program's folder.

### Upgrade

`jig upgrade` fetches the list of the channel that the machine follows, and
then:

1. checks the signature, refuses a withdrawn release and refuses a lower number
2. downloads what changed beside the running copy, and checks it
3. asks the agent tool to update the plugin
4. switches `jig` and the dispatcher in one step of the
   [installation record](../GLOSSARY.md#installation-record)
5. checks the whole set again and runs it once

An upgrade that is cut off leaves the previous set in use. Running work keeps
the program it started with, and the dispatcher is replaced only after it has
finished or handed in its work.

**The plugin can move by itself.** Claude Code and Codex own their plugin
copies, and a marketplace may update one without asking `jig`. Switching
everything together is therefore something `jig` arranges and cannot guarantee.
It does detect the mismatch: work from a hub is refused until the set matches,
and `jig doctor` and the refusal both name the one command that repairs it. The
files of a release are public before its channel moves, so that command can
always succeed.

### Going back

`jig` keeps the previous set on the machine, and one command returns to it,
offline. This is the only way to a lower release number. A person asks for it,
or the machine does it itself when a set it just installed does not start or is
refused by its hub. The release that was left is not installed again by itself;
the next one is.

**Default:** a whole channel goes back by a new release with a higher number
that names the earlier parts. Machines take it like any other upgrade. Releases
with a lower number can no longer be promoted after that, so the repair comes
as a new release too.

## A hub and its machines

### The promise

**A hub works with every machine whose release is at most 8 weeks older than
its own.** The machine's own release date is compared with the hub's, in whole
days. The calendar does not count. A hub that nobody upgrades for half a year
keeps every machine it had.

The hub upgrades first, always. Its operator then has 8 weeks of release dates
to bring the machines along, one by one.

The promise covers whoever talks to the hub over the network: the dispatcher,
the `jig hub` command and the integration runtime. A dashboard page left open
in a browser is covered too; when the hub no longer understands it, the page
loads itself again. `v0.442.6` is not covered. Its dispatcher belongs to an
earlier system and never signs in to this hub.

A later release may promise a longer time. Shortening it would break somebody's
plan, so it takes an amendment of the decision record and a notice as long as
the time it takes away.

### What the hub checks at sign-in

The machine sends its signed list with its greeting. The hub answers in this
order, and the first check that fails decides:

| Check | If it fails |
| --- | --- |
| The machine is enrolled and signed its request with its own key | Refused as today: the machine joins again |
| Both speak the same protocol version | Refused. The answer names the release to install |
| A trusted key signed the list, and the list names the dispatcher's build | Refused as an unknown build, unless the operator named that build |
| The release is not withdrawn | Refused. The answer names the release to install |
| The machine is not newer than the hub | **Default:** refused. The answer says to upgrade the hub first |
| The machine is at most 8 weeks older | Refused as too old. The answer names the release to install |

A machine whose dispatcher is the very build in the hub's own list passes the
last two checks at once. A dispatcher that did not change between two releases
is the same program in both, and carrying a newer list does not make it newer.

For the last check the date is that of the machine's list. For the one before
it, the date is the one on which the dispatcher's files were first released.

`compatiblePackageDigests` stays for builds that nobody released, such as a
hub and a dispatcher built from one clone. For released builds the signature
replaces it, and no operator keeps a list.

**This check prevents accidents, not fraud.** A machine reports its own build,
and a dishonest one can report any. What a machine may do rests on its
enrollment, its keys and its [grant](../GLOSSARY.md#grant), which this design
leaves as they are. Likewise a hub can name a release, but a machine installs
only what Jig's key signed.

### What happens to the machine's work

A machine that is refused gets no new work. What it already finished stays on
it, unsent, and is handed in after the upgrade under the same enrollment. The
hub holds an unpublished result for that machine, and gives an unfinished
attempt to another machine only under
[the rules for an owner that may still act](hosted-hub.md#who-may-publish).
Nothing is acknowledged that the hub could not read.

The dashboard shows each machine's release, which machines are too old or
refused, and how long the others have left. Today it says `compatible` for
every machine.

### How a machine catches up

1. The hub names the release its machines should run: the one its operator
   chose, never newer than the hub.
2. A machine takes no new work, finishes what runs and hands it in.
3. It downloads that release, checks it and switches, as `jig upgrade` does.
4. It signs in again. If the new set does not start or is refused, the machine
   returns to the set it kept and reports what failed. With that set it takes
   work only while the hub still accepts it.

**Default:** machines go one after another, so the others keep working.

A machine that was off for months is refused at first, installs the release the
hub names in one step, and then hands in what it still has. It does not walk
through the releases in between.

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
  would. They sign in, take work, renew a lease, obey a stop, hand in a result
  and live through a restart of the hub. **Default:** the oldest release still
  inside the 8 weeks, the one on `stable` and the newest. This finds what a
  comparison of shapes cannot, such as a field that kept its form and changed
  its meaning.

**No hub is published before the second check has passed with a real older
release.** The plugin and `jig` may be published before that.

Sometimes a break cannot be avoided, for example to close a security hole. Then
the affected releases are withdrawn, the changelog says what to do, and the
machines are upgraded in a planned pause or along a
[signed transition](#what-stays-of-the-signed-transitions).

## The hub itself

### Upgrade

One command on the hub's machine:

1. downloads and checks the release, and says what it will do to the database
   and whether there is a way back
2. stops giving out work and lets running requests end
3. takes a backup
4. stops the hub, brings the database forward and switches the programs
5. starts the new hub, and checks that it is ready and is the release it
   should be
6. gives out work again, or goes back when a check fails

Parts of this exist as private steps on the maintainers' hosts: backup, switch,
check and way back. **Default:** their general form moves into Jig, and those
hosts then use the command like everybody else.

### Going back, and where the database ends it

Whether a hub can return to its previous release depends on the database. Each
release that changes its form says "Way back after serving: yes" or "no" in its
notes.

- **SQLite, yes:** the newer release takes the database back with
  `provision --schema`, and nothing is lost. That way closes once the new form
  holds something the old one cannot express. For schema 13, for example,
  that is the first [topic](../packages/hub/README.md#go-back-to-a-release-with-schema-13).
- **SQLite, no, or the way has closed:** the backup from before the upgrade is
  the only way back. The older release replays later decisions from the recovery
  log as far as it understands them. Where it does not, the hub goes forward
  with a repaired release.
- **PostgreSQL:** `provision --schema` is refused. A `pg_dump` from before the
  upgrade is always the way back, under the same limit.

A restored hub first waits out a
[quarantine](../packages/hub/README.md#opening-recovered-storage) of at least
six minutes before it gives out work.

A hub that went back is older again than machines which already followed it. It
refuses them, and they return to the set they kept. A machine that has upgraded
twice since keeps no set that old, and a person installs one there. That is a
reason for the hub to wait before it names a new release
([open question](#open-questions)).

### Container

[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#trust-on-a-shared-machine)
asks for a container wherever
[ADR-0038](../docs/adr/ADR-0038-a-single-machine-hub-may-run-directly-under-proven-isolation.md)'s
proof does not hold, which includes every hub with several machines. The image
([#4651](https://github.com/jig-harness/jig/issues/4651)) is built from the
files of the hub's release and has its version. **Default:** it is published
after the files, and the first hub release does not wait for it. Until the image
is out, a published hub serves one machine, where that proof holds.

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

Work in progress on such a machine is not taken over by anything. A hub is set
up separately, and its installation still requires that no earlier dispatcher
writes to the same repository.

The maintainers' hosts trust keys made on those machines. They move to the
published builds by a new installation that trusts Jig's two keys, which a
person confirms.

## What stays of the signed transitions

Inside the 8 weeks an upgrade needs no signed file for the pair of releases it
joins. [ADR-0034](../docs/adr/ADR-0034-rolling-upgrades-after-hub-activation.md)
and its [design](hub-rolling-upgrades.md) remain for what the promise cannot
cover: a break that reaches releases still inside the 8 weeks, on an
installation that cannot afford a planned pause. Nothing more is built for it
until such a case exists.

## Build order

One pull request for each line. Nothing in the first list publishes anything;
the first publication is a decision of the owner after it.

**First: the plugin and `jig`, ready to publish**

1. The decision records and this design.
2. The changelog tool learns several products
   ([#233](https://github.com/jig-harness/jig/issues/233)), and the boundary
   map moves the dispatcher.
3. Every part says its version and commit. The signed list gets its new format,
   with all parts.
4. CI compares the hub's messages with those of released versions.
5. The waiting notes are sorted, and the summaries written.
6. CI builds and signs every part with a throwaway key, without publishing.
   Two runners have to give the same files.
7. `jig` downloads, upgrades and goes back, with both keys. The install command
   no longer needs a clone ([#626](https://github.com/jig-harness/jig/issues/626)).
8. The daily release and the weekly promotion, rehearsed on a test channel.

**Then: the hub**

1. CI runs real older releases against each new hub.
2. The hub accepts a machine by its signed list and its age.
3. The dashboard shows each machine's release.
4. Machines upgrade themselves to the release the hub names.
5. Upgrade, way back and removal of a hub, as commands.
6. The container image.
7. The first public hub release, once the first, second and fifth are proven.
8. The maintainers' hosts move to published builds.
9. Homebrew and Windows.

Issues [#3569](https://github.com/jig-harness/jig/issues/3569),
[#3572](https://github.com/jig-harness/jig/issues/3572) and
[#3573](https://github.com/jig-harness/jig/issues/3573) describe parts of this
for the hub's first activation. What they still ask for moves into these steps.

Done when a person on a clean machine installs `jig` with one command, upgrades
and goes back, and when a hub from a published release has taken an upgrade
while a machine of an older release worked on, without losing a result.

## Open questions

- **A machine that is too old, with finished work.** It upgrades first and
  hands in afterwards. May the hub accept the finished result before that, when
  the message still fits?
- **A marketplace that moved the plugin first.** May `jig` then fetch the
  matching set by itself, or does it always wait for the person's command?
- **Consent to automatic upgrades.** Does the owner of each machine allow them
  once, or does joining a hub imply it?
- **When the hub names a new release.** At once, or after a day without
  trouble, while going back is still simple?
- **An urgent fix.** The promotion rule asks for 72 hours on `latest`. May a
  person shorten that for a security fix, and what has to be shown instead?
- **News of a withdrawal.** A hub without access to the internet does not learn
  of it. Is the operator's own import enough, and how old may the last check
  be? The [revocation freshness](../GLOSSARY.md#revocation-freshness) of the
  signed transitions is one answer that exists.
- **How the signed list travels at sign-in:** in a new version of `host.hello`
  or in a message of its own.
- **Identical builds on two machines.** One machine gives the same files twice.
  Two machines have not been compared, above all for macOS.
- **The container image in the signed list:** named there by its digest, or
  signed beside it.

## Left out

- A promise for 1.0, maintained older releases, and hubs older than their
  machines.
- A promise for the time before the first public release.
- npm, winget, Scoop and the other channels that
  [the distribution design](distribution.md) weighs.
- Several hubs that serve one installation at once, and switching the database
  engine during an upgrade.
