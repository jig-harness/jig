# Workspace packages

This directory holds the packages for Jig's hosted hub work: the
[standalone harness](#the-standalone-harness), and stand-ins for the
programs that are not built yet. None of them is published. The
[package checks](../tools/packages/README.md) enforce the boundaries between
the shared contract, its consumers and their release lines, so the
stand-ins exist to give the build checks real boundaries to exercise: a
shared contract, the packages that consume it, handlers with proofs, and a
map of who releases what.

The harness includes the [Hub command line](harness/README.md).
The Hub exports the [viewer endpoints](hub/README.md#private-viewer-ingress),
the [independent recovery log](hub/README.md), the
[signed source intake](hub/README.md#signed-source-intake) and
[source bindings](hub/src/core/source-bindings/README.md). The workspace
also holds the hosted hub contract in `protocol` (below) and the hub's
portable core and adapters (both in `hub`). Each package can report its
protocol and exercise its own bindings in the install checks. The
[hosted hub design](../design/hosted-hub.md#what-each-installation-includes)
describes the complete installations.

| Package | Role | Release line |
| --- | --- | --- |
| `protocol` | The shared message contract: the hosted hub contract's declarations, and the stand-in messages the other packages print. Internal to the build; installs and releases nothing. | none |
| `harness` | The [standalone harness](#the-standalone-harness), the real program. | `harness-v` |
| `hub` | The hub server. | `hub-v` |
| `app` | The dashboard the hub serves. | `hub-v` |
| `dispatcher` | The dispatcher on each execution host. It [joins and leaves a hub](hub/README.md#enroll-a-host), contains the [host loop](hub/README.md#run-work-on-a-host) and the [publisher](hub/README.md#publish-what-an-attempt-made) that turns an attempt's patch into a draft pull request. Managed runs require the joined installation. | `hub-v` |
| `front` | The [trusted front](front/README.md) that lets a person on a Tailscale network open the dashboard. | `hub-v` |
| `integration` | The [private reporting poller](#private-reporting). | `hub-v` |

The dispatcher moves to `harness-v` when the changelog tool can release several
products ([releases](../design/releases.md#three-version-lines)).

The plugin keeps its own line (`v`) and lives in `plugin/`. Nothing in
`plugin/` refers to these packages, and the plugin's artifact is built without
`packages/` (tested in `tools/packages/plugin-independent.test.ts`).

## How a package is laid out

- `package.json` names the package, lists `@jig/protocol` as a `workspace:*`
  dependency (the consumers) and defines scripts that run directly under Bun:
  `bun run typecheck`, `bun run build`, `bun run install-test` (and
  `bun run replay` for the dispatcher). [Turborepo](../GLOSSARY.md#turborepo) only orders them and reuses
  results; no script needs it.
- `protocol` has a `generate` step that writes `generated/messages.ts` from
  `schema/messages.json`, and the hosted hub contract and its audience
  bindings (next sections) under `generated/contract/`. Under Turborepo, `dependsOn: ["generate", "^generate"]`
  runs it once before any package's `typecheck`, `build` or `replay`; when a
  package script runs on its own outside Turborepo, `tools/packages/task.ts`
  still runs the generator first, and removes any file in `generated/` it no
  longer produces.
- `packages/bunfig.toml` configures package tests without the root suite's
  legacy preloads; package replays run in parallel with `--no-isolate` through
  the package gate alone (`bunfig.toml` leaves `packages/*/replay/**` out of
  the root test run so CI executes each replay once).
- A package reads its own files and those of the workspace packages it depends
  on. The harness also lists `plugin/shared` in its `bundledSources`, the one
  declared way to bundle code the plugin keeps
  ([how it is checked](../tools/packages/README.md#inputs)).
- Each consumer builds a self-contained artifact in `dist/`: one bundle
  (`main.js`, with the protocol inlined) and a manifest (`package.json`) with
  no scripts and no dependencies. The app also builds `favicon.svg`,
  `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`,
  `icon-maskable-512.png`, `manifest.webmanifest`, `relay.html`, `relay.js`,
  `styles.css`, `sw.js`, its font (`manrope.ttf`) and the
  licences of the font and icons (`license.third-party.txt`) for the Hub to serve together on the viewer origin. Run
  `bun run --cwd packages/app build` from the repository root to produce
  them. Only those browser files belong on the viewer origin. Keep `main.js`
  for the installed binding checks. The install test copies the artifact to a fresh
  directory outside the checkout and runs it with no inherited environment and
  with the network, name lookups, shells, workers and child processes denied.
  Only two bundles may import `node:child_process` at all: the harness starts
  the agent tools, and the dispatcher starts the harness, git, gh and an
  attempt's package manager
  ([how the check allows it](../tools/packages/README.md#the-install-test)).
- Relay sends a person's answer or assignment from the browser straight to
  GitHub ([ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)).
  `app/src/github.ts` is its only door there, and `relay.html`'s content
  security policy allows no other outside address. Serve the page over HTTPS,
  or from loopback on a desktop, or it sends nothing. Send it with
  `Content-Security-Policy: frame-ancestors 'none'`: a page cannot forbid its
  own framing, and another site could otherwise lay it under a click. The app
  writes the answer record itself, since the app bundles nothing from `plugin/`;
  `tools/packages/relay-answer-record.test.ts` keeps it equal to the plugin's.
- The dispatcher's `src/handlers/route-work-order.ts` and
  `src/handlers/admit-antigravity-workload.ts` are pure handlers. Their proof
  mappings are the obligations `dispatcher.route-work-order` and
  `dispatcher.admit-antigravity-workload` in `boundaries.json`, proved by
  `replay/route-work-order.test.ts` and `replay/antigravity-workload.test.ts`.
  The host entry point also supports `--antigravity-fixture <path>` to exercise
  the native [Antigravity admission](../GLOSSARY.md#antigravity-admission)
  policy, grant recheck, [attempt ledger](../GLOSSARY.md#attempt-ledger),
  receipt and operator diagnostics against controlled fixtures without live
  model traffic.

Outputs (`dist/`, `generated/`, `.evidence/`, Turborepo's `.turbo/`) are
ignored by git. They must stay ignored: an output that is tracked becomes an
input of the task that made it, and the cache stops matching.

## The standalone harness

`harness` is the [standalone harness](../GLOSSARY.md#standalone-harness), the
one program behind Jig's local work: `jig`, a single executable that a person
installs once, apart from any agent plugin. It does two kinds of work. For a
dispatcher it carries out one *work order*: it checks the order, its checkout
and its evidence, starts the agent tool, checks what the tool left and returns
a proposal. A work order publishes nothing itself and reads no network. For a
person it runs a skill on [work no hub manages](#without-a-hub), with the
person's own credentials. It also holds the [scripts](#the-skills-scripts) of
the skills that have moved into it. Only `jig hub` talks to a hub. No release
of it is published yet.

| Command | What it does |
| --- | --- |
| `jig run <workflow> [arguments...]` | Runs a skill in the current checkout, once the work is proven [unmanaged](#without-a-hub). |
| `jig run --request` | The same for another skill: one JSON request on standard input, one JSON answer on standard output. |
| `jig skill [--cwd <directory>] <skill> <script> [arguments...]` | One [script of a skill](#the-skills-scripts), as the skill's text asks for it. |
| `jig stdio` | One session of the worker protocol on standard input and output. |
| `jig limits <tool>` | Says in one JSON line whether managed work on this tool's account could start now: `ok`, `rate-limited` (with the time it resets), `credential-revoked` or `unknown`. It starts no agent and exits 0 whatever the state; another exit code means that the installed set does not verify. `windows` lists the used share and the reset time of each window that the account reports. `codex`, `claude`, `antigravity` and `opencode` can be asked. A Claude token from `claude setup-token` may not read usage, so its answer is `unknown`. |
| `jig install ...` | Installs a release after checking its signature, then refreshes the machine files (below). `--bun <path>` names the Bun the `jig` command on `PATH` runs. |
| `jig uninstall [--machine] [--yes]` | Says what removal would do; with `--machine --yes` it [removes everything](#upgrade-way-back-and-repair) that an install or upgrade wrote: the jobs, the `jig` command, the Codex hook and every installed release. |
| `jig upgrade [<release number>] [--channel stable or latest] [--release <folder>] [--tool id=root,program]... [--bun path] [--no-tool-update] [--json]` | [Switches the machine](#upgrade-way-back-and-repair) to a newer release: `jig`, its own plugin and the dispatcher together. It [downloads](#a-release-from-a-channel) the newest one of the machine's channel, or the one with that number; `--release` takes a folder instead. The key, git, forges, dependency names and tools come from the record. |
| `jig rollback [--json]` | Returns to the release that the last upgrade kept. |
| `jig doctor [--offline] [--json]` | Checks the harness, the release's own plugin and dispatcher, each tool's program, whether the release offers what the plugin copy that the tool loads needs, Claude scopes, Bun, the `jig` command, the Codex hook, what a drive's pass can reach (warnings only; opens one connection to `1.1.1.1:443` and sends nothing, `--offline` leaves it out), the gc job and the config fit. Exit 0 healthy, 1 failing check, 4 when the installed set is not the tested one. |
| `jig status [--json]` | The daily job's state: where, schedule, next run, last receipt. |
| `jig receipts gc [<date> or <run id>]` | Lists the collection receipts, or prints one. |
| `jig verify [--managed]` | Checks the installed set again; `--managed` checks the agent plugins as managed work does. |
| `jig gc` | Resource collection: reports what agent sessions leave behind and, with `--collect`, removes what is finished. `jig gc install` schedules the daily job. |
| `jig budget` | What the outbound calls and each provider account spent. |
| `jig models [<model>] [--json]` | Shows the [model profiles](#model-profiles): what each language model takes, costs and is good at. |
| `jig clients <update, rollback, prune, status, install-timer, uninstall-timer>` | [Keeps the agent clients current](#agent-clients-update-themselves), each one checked before it is used. Nothing runs by itself until `install-timer --yes`. |
| `jig version`, `jig --version` | Its version, source commit and protocol. A build from a checkout says its commit and no number. |

`jig gc` and `jig budget` are host-local commands: they run on one machine,
need no hub, plugin or network, and do not check the installed set on each
start (`jig hub` is the same). They keep their own exit codes, 0, 1 and 2,
and their options. `jig gc install` is the one that needs the installed set:
it schedules the installed harness program (`gc --scheduled`), so it refuses
when the installation does not verify; `--uninstall` withdraws authority and
does not check. Installing a new harness release moves an installed job to the
new program, keeping its schedule and environment, and says on standard error
what to run when it cannot.

The `jig` command on `PATH` (`~/.local/bin/jig`) is a short script that runs a
minimal launcher copy under `<jig home>/harness/launcher/<digest>/` (the files
the harness embeds), which verifies and starts the installed program.
`jig install` and `jig upgrade` have the program they just installed refresh,
together, the gc job's program, that command's script and launcher copy, and
the Codex hook, so each is the new release's. A file at the command's path
that Jig did not write is never overwritten. An install into another Jig home
(`JIG_HOME`) leaves the user's own job, command and hook alone; with `--bun` it
writes the command only where there is none or its own. The default home owns
whichever `jig` command Jig wrote, a trial home's included.
`jig` with no arguments prints its identity; `jig help`, `jig <command> --help`
and `jig completion <shell>` exit 0, and an unknown command or option exits 2.
Collection's
code and its [README](harness/src/gc/README.md) live in `harness/src/gc/`,
the budget report in `harness/src/budget/`.

`jig skill` keeps its scripts' own exit codes, which each skill's text gives.
Other commands use the codes below. Exit 1 from `jig doctor` signals a
failed machine or configuration check. Exit 1 from `jig upgrade` or
`jig rollback` means one of two things: work waits or the lock is taken, and
nothing changed; or the other set is in force and a machine file or a tool's
own plugin still needs attention. `--json` tells them apart.

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | Refused, with a reason from the protocol's list. |
| 2 | The input was malformed. |
| 4 | The installed set is not the tested one; the message says how to reinstall it. |
| 10 | Cancelled, superseded or asked to end; [what it started has been ended](#a-work-order). |
| 11 | A defect in the harness. |

### What it trusts

A release is a directory with the files of its parts and `manifest.json`, the
[release manifest](../GLOSSARY.md#release-manifest): the version, source commit
and digest of every part that was tested together, the plugin included, signed
with an Ed25519 key. The plugin's launcher checks the signature,
the program's digest and every folder above them before it starts a release's
own installer
([how](../plugin/RECORDS.md#the-standalone-harness-installation)), so a
program swapped into a downloaded folder never runs. `jig install` checks the
signature against the public key it is given again, puts `jig`, the plugin and
the dispatcher of the release into one read-only folder,
`~/.jig/harness/<manifest digest>/`, and then
[switches to it](#upgrade-way-back-and-repair) by one rename of the
[installation record](../GLOSSARY.md#installation-record). A release with a lower sequence number
than the installed one is refused, and so is another release with the same
number, or one signed with another key; installing the same release again
puts a whole copy in a separate folder and switches to that. A record that cannot be read is never
replaced: a person removes it to start over. [plugin/RECORDS.md](../plugin/RECORDS.md#the-standalone-harness-installation)
has the form of the record, and
[the release list](../plugin/RECORDS.md#the-release-list) that of the manifest.

Every start of the work-order commands checks the set again, offline: the record and the manifest are
the user's own regular files (or root's) that nobody else can write to,
outside every repository checkout and the current directory; every folder
above them belongs to this user or root, and cannot be written by its group
or others unless its sticky bit protects the entries inside it; the manifest
is the one the record names and its signature holds; and the running program
has the digest the manifest gives for this platform. The program's digest and the
folders above it are checked again right before the launcher starts it.
So the harness does not start from the home directory itself, because the
record is below it. Managed work uses the plugin in the release's own folder,
whose digest the manifest gives; one that differs refuses the order. The copy
that an agent tool keeps serves a person's sessions only, so a marketplace that
updates it stops no work from a hub. The
harness never looks a program up on `PATH`: the record names each agent tool,
git and gh by absolute path. It refuses to start with `NODE_OPTIONS` or any
variable whose name begins with `BUN_` set to something, because these change
the program that runs or make it print what it sends, the credential
included. `BUN_INSTALL` and the names that begin with `BUN_INSTALL_` are a
shell's ordinary settings and are accepted.

### Upgrade, way back and repair

A machine runs one whole release: `jig`, the plugin it uses for work from a hub
and the dispatcher, tested together. They change together too.

```sh
jig upgrade
jig upgrade <release number>
jig upgrade --release <folder of the newer release>
jig rollback
```

**What an upgrade does.**

1. It [downloads the release](#a-release-from-a-channel), unless a folder is
   named, and checks it: the signature with a key that counts, a higher number,
   and the digest of every file. A changed file or an unknown key refuses the
   release.
2. It puts the release into a folder of its own, beside the one in force.
3. It asks the installed dispatcher what waits, when the release brings another
   dispatcher (next paragraph).
4. It writes `upgrade.json`: which release is kept and until when the check may
   take, which is 30 minutes.
5. It renames the installation record into place. That is the switch: before it
   the earlier release is in force, after it the new one.
6. The new `jig` checks the whole set. When that fails, or is not done within
   the 30 minutes, the kept release comes back.
7. It refreshes the collection job, the agent clients' job, the `jig` command,
   the dispatcher's entry and the Codex hook, and asks Claude Code and Codex to
   update their own copy of the plugin. `--no-tool-update` leaves those copies
   alone. A tool that has no copy gets none.

Each step is on the disk before the next one starts. Until the switch nothing
that is in force has changed.

**What stops it.** Another release's dispatcher may read the journal of effects
differently. So when the two dispatchers differ, neither an upgrade nor a way
back starts while the installed one runs or while work waits in its journal: an
attempt, an effect without its outcome, a result that waits for an approval, or
an answer that no publication took over. The command changes nothing and lists
each of them. For a dispatcher that runs it names the command that stops it and
the one that starts the new one. Releases with the same dispatcher switch
while it runs, and its next agent starts with the new `jig`.

An upgrade also stops before anything changes when the installed release is not
as it was installed, because it could not return if the new one failed. The same
release again, `jig upgrade --release <its folder>`, makes it whole first.

If the installed dispatcher is damaged, nobody can say what waits, so nothing
switches. Install the same release again, `jig upgrade --release <folder of the
installed release>`, which makes it whole. Without that folder, move the
dispatcher's state folder aside: what waited there is then not published.

**What a program reads.** The command never reads standard input. `--json`
prints one object:

| Field | What it says |
| --- | --- |
| `outcome` | `done` or `failed`. |
| `failed` | `before-switch`: nothing changed. `after-switch`: the record had been switched. |
| `inForce` | After a failure: `before` when a start uses the earlier release, `new` when that one could not come back. |
| `waiting` | What waits: the dispatcher, its kind and what it is. |
| `harness` | The version and the number, `before` and `after`. |
| `jobs`, `toolUpdates` | What became of each machine file, and of each agent tool's own copy. |

**The way back.** `jig rollback` returns to the one release that the last
upgrade kept, by the same steps. It is the only command that installs a lower
number. Afterwards nothing is kept, and the next upgrade may bring the release
that was left. Agent tools keep the copy of the plugin they have: when the
earlier release lacks an operation that it needs, its skills stop and name the
one command to run.

**Repair.** A cut in the power or a killed command leaves `upgrade.json`. The
next `jig` command finishes the change or takes it back, and so does the
dispatcher when it starts and before it starts an agent, whichever comes first.
The kept release's own program makes the repair, because it is known to work.
Before the switch
the change is taken back. After it the new release is checked; if the check
fails, or the 30 minutes have passed, the kept release returns. A clock that
was set back counts as past the deadline, and so does the time a machine slept:
the release that is known to work wins. An upgrade that nothing cut off counts
its own time, whatever the clock does. A release that failed goes away with its
folder. A first install that was cut off is repaired by running it again. A
repair that the older `jig` cannot read is left alone, with a message that says
so. A repair does not ask the agent tools to update their own copies: it says
so, and the next `jig upgrade` asks them.

**When neither release is whole.** The kept release may have been damaged while
the change was under way. Then a new release that passes its check stays, also
after the deadline. When it does not pass either, nothing starts, and each
refusal says so. Put a whole release in force with the `jig` that
`installation.json` names under `harness`: `<that path> upgrade --release
<folder>`, with the folder of the kept release, the same release or a later one.
When that `jig` does not run, use `jig install` from the release's folder, with
the options of the first install. The machine files and the work that waits are
treated as in any upgrade.

**Two at a time.** One lock admits one install, upgrade or way back. It belongs
to its process and ends with it, so none is ever left behind, and a process
that later gets the same number does not hold it. A link in the place of
`install.lock` is refused. A dispatcher that starts while another one is being
put in force waits for up to two minutes, so none begins work that the upgrade
did not see; `start.lock` is what it waits for. A program that started at the
moment of a switch may say that it is not the installed one; start it again.
The dispatcher does so itself.

**Who may write there.** An install, an upgrade and every start refuse when
`~/.jig/harness`, a folder above it or a file of a release belongs to another
user, or can be written by its group or by everyone. The message names the
folder; `chmod go-w <folder>` closes it. A folder above may be a link, and is
then held to the same rules where it leads.

**What runs on.** A release's folder stays while a process runs from it,
however many upgrades pass. `jig gc --collect` and each upgrade remove the
folders that nothing uses, never the one in force nor the kept one. They also
remove what a killed install left unfinished.

**The dispatcher.** Its configuration names the installation record
(`installation`), and then needs no change after an upgrade
([how](hub/README.md#run-work-on-a-host)). The unit starts
`~/.jig/harness/dispatcher.js`, which starts the dispatcher of the release in
force.

**Removal.** `jig uninstall --machine --yes` removes what an install or an
upgrade wrote, the Bun that the install script brought included. It refuses
while anything runs from a release. It first takes the installation out of
force, so that nothing starts any more, and removes the files last. Cut off
after that, no `jig` command starts; run
`~/.jig/harness/<release>/jig uninstall --machine --yes` to remove the rest, or
install again. The command prints that line before it begins. A file that an
operator wrote, such as `registries.json`, stays and is named, and so does the
dispatcher's state folder, which holds its enrollment and its journal. The
plugin in an agent tool is that tool's: `claude plugin uninstall jig@jig` and
`codex plugin remove jig@jig` take it away.

### A release from a channel

**The first install.** One script installs `jig` on Linux and macOS. It holds
the two public keys that a machine trusts from its first day. It downloads a
Bun whose digest it names, unless the machine has one that is new enough, and
checks the release with it before anything of that release runs. Then it says
what it will do, and asks before it changes anything that was there: a `jig`
command of an earlier install, or a plugin that an agent tool already has.
Claude Code and Codex add the plugin from the same channel. At the end the skill
`code-stats` runs once through the new command. No scheduled job is installed
and no shell profile changes.

When the script, a key, the list or the program of the release is refused, or the
person says no, nothing is left behind and nothing was changed. Two things can
still go wrong after that. The installation itself can be refused: then no
`jig` is installed, and a plugin that an agent tool added or updated stays,
which the script says. Or
`code-stats` or a plugin fails: then `jig` stays installed, the script says what
is missing, and it ends with an error.

| Option | What it does |
| --- | --- |
| `--channel stable` or `latest` | The channel to follow. `stable` when left out. |
| `--release <number>` | That release, not the newest. |
| `--from <folder>` | A release that somebody carried here. Nothing is asked of the channel, and no agent tool gets the plugin. Bun is still downloaded when the machine has none that is new enough, so install that first on a machine without a network. |
| `--yes` | Agrees to what it would ask. |

The script is not published yet, and until both keys are in
`packages/harness/release-keys.json` it refuses to run.

**What counts.** `jig upgrade` fetches the release's list, then the channel's
[withdrawals and key changes](../plugin/RECORDS.md#key-changes-and-withdrawals).
In this order it also sees a key change that was published with the list. It
believes the list only after it has followed every key change and read every
withdrawal. Withdrawals are kept even when the list cannot be had. It turns a
release down, with the reason, when

- a file was changed, or the download stopped halfway;
- the list names a file on another host than GitHub;
- its list is signed with a key this machine never trusted, with the
  [spare key](../GLOSSARY.md#spare-signing-key), or with a withdrawn key whose
  [key change](../GLOSSARY.md#key-change) does not name this list;
- a [withdrawal notice](../GLOSSARY.md#withdrawal-notice) names its number;
- the channel is an old copy: it shows an older list or fewer key changes than
  this machine has seen, or leaves out a withdrawal that this machine has seen
  and that still counts. One that a key signed which was withdrawn since may be
  left out;
- a key change is missing, or was signed with the main key.

What is installed stays as it was. What was learnt from signed lines is kept,
so a withdrawn release is refused from a folder too.

**When there is no other release,** nothing is downloaded. `jig upgrade` still
takes `--bun` and `--tool`, writes the machine files again and asks each agent
tool to update its plugin, so an upgrade that failed at one of these is repaired
by the same command.

**A release that was forged with a stolen key** and is installed cannot be
repaired by `jig upgrade`, since the forged program would do it. After the key
change `jig upgrade` refuses a lower number and says so. Set the machine up
anew.

**A withdrawn release that is installed** keeps working. `jig doctor` fails
with the reason and names `jig upgrade`, or `jig rollback` for the time when no
newer release is there. `jig rollback` does not return to a withdrawn one.

**Without contact.** When the last successful check is more than 14 days old,
`jig run`, `jig verify`, `jig rollback`, `jig status` and `jig doctor` say so.
Nothing is blocked. A check succeeds when the channel answers and shows
everything that this machine has seen. So a channel that somebody froze is not
noticed, however long it stands still: whoever can write the channel's branch,
or a proxy that ends the encryption on a company's machine, can keep a new
release or withdrawal from a machine. They can't bring in a release, nor take
back what the machine has seen.

`jig doctor` has two checks for this. `trust:release` fails when the installed
release was withdrawn or its key no longer counts. `trust:channel` asks the
channel, and with `--offline` it does not. It fails when the answer is an old
copy or not signed as it must be, and warns when there is no answer.

**An agent tool that updated itself** does not stop an upgrade on a machine
that follows a channel. The upgrade says so and records the program as it is.

### A work order

One session carries one order:

1. The first frame is the handshake. It names the manifest and harness digests
   the dispatcher expects; another set ends the session with exit code 4.
2. The session's working directory is the attempt's own directory. The order
   names the checkout, the output directory and the frozen snapshot below it.
   They must be apart, go through no link, and the output directory must be
   empty. Every component of a path is walked from one open directory to the
   next, without following a link at any step; that directory-relative walk
   exists on Linux, and a read refuses on a platform without it. The prepared
   worktree is bound to the order's repository and exact commits: its origin
   names the order's repository, its checked-out commit is the order's head
   commit, and the commits the order names are in its object store. The
   harness verifies the checkout once before launch, reading its git files
   through bounded non-blocking regular-file reads that stop at a
   cancellation or the order's deadline. In one synchronous step right
   before the agent starts, it compares the order's tool and plugin with the
   manifest once more and rechecks that the checkout is still the one it
   verified. A stale, foreign or changed checkout launches nothing; a tool or
   plugin that changed since the handshake also refuses the order, and ends
   the session with exit code 4. The worktree holds no file the commit does
   not name, except [installed dependencies](#installed-dependencies), and
   shares no file of it with another place by a hard link. The
   check does not lock the checkout: the dispatcher keeps every other writer
   out of a worktree it hands over. The snapshot must be read-only and have
   the order's digest, revision, generation and commits.
3. The agent tool that runs the order's model gets the instructions on its
   standard input, with the snapshot named as untrusted data and the verified
   plugin's directory as the only place to read the procedure from. The
   instructions send the agent to the repository's own `AGENTS.md` (or
   `CLAUDE.md`) first and name the sections of the procedure that are its part.
   For an order that changes code they also ask for tests, the repository's own
   quick checks, a fix for every regression the change causes and a report of
   what ran. Follow-ups and owner duties get none of these
   steps. They say which wins when these disagree: the order's rules, then the
   repository's instructions, then the procedure; the issue never says how to
   work ([`working-rules.ts`](harness/src/working-rules.ts)). It runs without
   the settings, rules and MCP (Model Context Protocol) servers of the person
   and of the checkout. Its output never reaches the session.
   Managed Claude Code, Codex, Antigravity and OpenCode run on Linux in [an isolation
   the harness builds and checks](#the-agents-isolation). Pickups, review
   responses, CI repairs and conflict resolutions can edit the disposable
   checkout and run local commands with each tool. Every worker proposes
   artifacts for the host to publish. The harness refuses owner duties until
   they have a complete typed output contract.
   When the Hub's offer says `mayAsk`, the instructions of a pickup also say how
   the agent can end with one question for a person, for every one of these
   tools. The answers of people to earlier questions come from the offer alone.
   They are one section of the instructions, marked as data, and change neither
   the isolation nor anything else of the order
   ([ADR-0036](../docs/adr/ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md)).
4. The agent lists its files in `jig-result.json`. The harness measures each
   file itself, reads the structured ones against their schemas, and takes
   every identity from the order, so an agent cannot claim a digest, a commit
   or a thread. A review must answer exactly the assigned threads and findings
   at their revisions, whether the order lists them or the snapshot of a
   review page does. Files that are missing or not what the order takes are
   refused as `proposal-mismatch`, the agent's failure and not the harness's.
   For an isolated agent, one line on standard error reports how it ended,
   what it cost, the output entry count and a fixed diagnostic for its final
   output.
5. Before it proposes, it asks the dispatcher whether the evidence still
   stands. A superseded revision ends the session without a proposal, and
   evidence that says anything else than before is refused.

A cancel for this attempt, the end of the input, a signal or the deadline ends
the agent, first by asking and then by force; so does a dispatcher that is
killed, since that ends the input, and a defect of the harness itself. Whenever
the agent ends, by itself included, what it left running is ended by force as
well. What the harness can find depends on the system:

- On Linux and macOS, the agent's process group; on Windows, the agent's
  program alone.
- On Linux, also every process that left the group but still has the
  attempt's mark in the environment it was started with. A process started
  with an emptied environment, or as another user, is not found.
- On other systems, a process that left the group lives on.

Whoever must rule out every such process, on any system, runs the harness in a
container or another boundary that can be ended as a whole.

The harness itself exits even when a process it could not end still holds the
agent's output.

#### When the harness is killed

A managed agent never outlives its harness for long, and no managed work starts
beside what an earlier attempt left. The harness sees to both; no dispatcher
has to. A harness killed by force (`SIGKILL`) can do nothing any more, so it
prepares for that before the agent starts. It writes an *attempt record*: the
attempt's mark, its own process and the attempt's temporary directory, which
holds the settings of its tool or what [its isolation](#the-agents-isolation)
is built from. From then on these stand by:

| What | When it acts | What it ends | What it misses |
| --- | --- | --- | --- |
| The parent-death signal, which Linux sends when a parent process dies | At once | The agent program, and with it everything in an isolated agent's isolation | An agent without isolation: its children, and the agent itself if it took the signal back |
| The attempt's *guard*, a second process of the harness that holds one end of a pipe | At once, when the harness is gone and the system closes the pipe | The agent's process group and every process with the mark; the temporary directory | What has an emptied environment and left the group, or runs as another user |
| The next start of the harness for managed work, before it answers the handshake | Within five seconds | What the guard did not get to, such as when the guard was killed too: every process with the mark, by force, and the temporary directory | What has an emptied environment, or runs as another user or in another pid namespace |

The parent-death signal needs `/usr/bin/setpriv` from util-linux 2.33 or later.
Without that file the harness says so on standard error and the guard alone
ends the agent. Managed work starts on Linux alone, so on other systems there is
nothing left to end. What none of them finds is one more reason for the
boundary above. Outside all of this are the Antigravity client's short version
and sign-in checks before an order starts, each ended after five seconds, and
the tool of a person's own `jig run`.

The next start looks for leftovers once, at the managed handshake. A session
that has shaken hands does not look again.

The records are in `attempts/` beside the installation record
(`~/.jig/harness/attempts/`), one file per attempt under way. An attempt that
ends in the ordinary way removes its own. What was ended after a harness was
killed is written to `attempts/ended/`: the work, the attempt, the processes,
the directory, and whether the guard or the next start did it. The newest 50
are kept. An attempt whose harness still runs is left alone. So is one that was
started in another pid namespace, such as another container, until the machine
starts again: its processes cannot be seen from here.

The next start refuses with `dependency-unavailable`, and takes no work, when
something of an earlier attempt may still run, or no attempt can be recorded:

- **A process that could not be ended.** The reason names the process, the work
  and the attempt. End it as the user it runs as, or find out what holds it,
  then start again.
- **A record that cannot be read.** The reason names the file. Check for agent
  processes that still run (on Linux, `JIG_WORKER_ATTEMPT` is in their
  environment, with the file's name as its value), end them, then remove the
  file.
- **A folder for the records that cannot be made, read or written.** The reason
  names it. The harness's user must be able to write to `attempts/`, since an
  attempt that cannot be recorded does not start.

The refusal gives the first reason, and standard error gives any others. A
temporary directory that could not be removed refuses nothing, since nothing
runs in it any more: standard error names it, and the next start tries again.
The harness removes only the directory the attempt's own mark names, never a
link or another user's directory.

Two variables are internal to the harness and nobody else's to set:
`JIG_WORKER_ATTEMPT` is the attempt's mark, and `JIG_MANAGED_WORKER` tells a
harness started inside a managed worker to take no order, start no local run
and install nothing.

### The agent's isolation

The harness isolates the agent itself, and the dispatcher does not: the program
that starts the agent is the only one that can check what it starts it in. It
uses [bubblewrap](https://github.com/containers/bubblewrap), a program that
starts another one with its own view of the file system, processes and network.
It must be installed at `/usr/bin/bwrap`, changeable by root alone, and the
system must let it make user namespaces. There is no other way yet, so managed
Claude Code, Codex, Antigravity and OpenCode are refused on macOS and Windows.

| The agent has | It does not have |
| --- | --- |
| The worktree and the output directory, to write | Any other worktree or the rest of the repository's checkout |
| The snapshot, the plugin and the agent tool, to read | The person's home, and so no SSH key, `~/.config/gh`, agent settings or Git credential |
| The system's programs in `/usr`, to read | Programs installed in the person's home, such as a runtime manager's |
| A home and a `/tmp` of its own, gone afterwards (Antigravity's home holds its sign-in and is in the attempt's directory) | The sockets of systemd, D-Bus and containers, and so no keyring |
| A git directory of its own, which reads all of the repository's objects | The repository's configuration, hooks and remotes, and the names of its other branches |
| The address of its model | Any other address, a forge or a package registry included |
| Its own processes | A process outside to see or to signal |

The objects are the repository's whole history: an agent that looks for them
can read what other branches committed. It can stage and commit in its git
directory, and nothing of that reaches the repository: the harness takes the
patch from the output directory. It reaches its model through the harness,
which admits a connection for one of the model's hosts and ports and refuses the
rest. A provider may serve many services behind one shared front, which routes
each request by the name inside the encryption, so the harness holds every
admitted connection to its host: it ends the encryption itself, with a
certificate made for the run that is valid for the allowed names alone and
that only the agent's client is told to trust (`NODE_EXTRA_CA_CERTS` for
Claude Code and OpenCode, `AGY_CA_CERT` for Antigravity). It passes a request on
only when the TLS name and its `Host` (HTTP/1.1) or `:authority` (HTTP/2) name
that host, on every request of a reused connection and for an upgrade, and it
asks the host anew, checking the host's own certificate. It refuses any other
request, a `CONNECT` inside, and an upgrade to anything but WebSocket: after a
switch it reads no more, and after HTTP/2 or another protocol a request could
name another host again. Codex's way admits no tunnel at all. Dependencies
therefore have to be
[installed before the handover](#installed-dependencies).

The first program inside is the harness again. It reads from the running system
whether the isolation holds: separate processes without privileges, exactly the
expected mounts and each of them showing the file or directory it should, none
of the private places, no variable that is not on the list or has another
value, and a way out that refuses every installed forge and one address that is
neither a forge nor a model. That address ends in `.invalid`, which is reserved
and names no host, and is too long to look up, so asking for it sends nothing off
the machine. It says the result on
standard error, as `jig: isolation verified: ...` or
`jig: isolation refused: <property>: <reason>`, and starts the agent only after
the first. A refusal ends the order as `dependency-unavailable`. The agent also
ends [when the harness is killed by force](#when-the-harness-is-killed), and the
folder `jig-agent-<mark>` in the system's temporary directory, which holds the
agent's git directory, is removed with it.

Codex and Antigravity have a sandbox of their own for the commands they run.
It cannot be built inside this isolation, so the harness turns it off: the
isolation is the boundary. Antigravity's managed settings permit local
commands and edits to the checkout and proposal output. Its client
compatibility probe uses separate read-only settings. Codex also needs the
helper programs that its release puts beside
`codex` (`codex-code-mode-host` and `codex-exec-server`). The isolation shows
them read-only, and the order is refused when one is missing.

**The sign-in of Claude Code.** The operator gives the harness one of these
variables, and the harness passes it to the agent's environment and nowhere
else:

- `CLAUDE_CODE_OAUTH_TOKEN`: a subscription account's token, from
  `claude setup-token`;
- `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` with `ANTHROPIC_BASE_URL`
  (an `https` address), for an account billed by use or a gateway. When both
  `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` are set (and no sign-in of
  another tool is present), the harness starts `claude-code` for the provider's
  own model name (`execution.model`) and the model gateway admits only that
  base address; without both, `execution.model` alone names the tool.

For a dispatcher that runs as a systemd service, put the line
`CLAUDE_CODE_OAUTH_TOKEN=...` into a file outside every checkout that only the
service's user can read (mode `0600`), and name the file in the unit's
`EnvironmentFile=`. The dispatcher must pass the variable on to `jig stdio`.
Every process of the service then has it in its environment, which other
processes of the same user can read. Without one the order is refused. The
files that `claude` itself signs in with are never read, copied or shown to
the agent, because they can hold sign-ins for other services. The harness
blanks the value in what it passes on from standard error. If it finds the
value in a result or artifact it discards the attempt's output and refuses
the proposal. It also refuses usage that names the value as a model.

**What an attempt used.** A dispatcher names a file in `JIG_ATTEMPT_USAGE`, and
the harness keeps in it what the agent's program says it used: input without
cached tokens, cache reads and writes, output with its reasoning, calls, turns
and the model that answered. It also counts the calls that had *lost the
cache*: the provider had to take in again more than half of what the
conversation had sent before, because the call came later than the provider
keeps a prompt, or because the start of the prompt had changed. A prompt that
the program made shorter is no such call. For Claude Code, Codex and OpenCode
it writes after each answer, so the file is there when the attempt fails, is
stopped or is killed. Antigravity prints its count once, at its end or when it
is stopped; one that is killed leaves no count. The dispatcher reports it with
the attempt's results, or on its own once a stopped attempt's lease is back. A
count that the program does not state is left out, never 0, and `coverage`
says `partial` when something can be missing: the run was stopped, or OpenCode
started a sub-agent, whose usage it does not print. Antigravity states no
number of calls, and Claude Code's is left out when its total holds more than
the answers it printed, as after a sub-agent; the lost caches are then left
out too. For OpenCode and Antigravity the model is the one that the order
names.

What this does not close: the agent can read its own model sign-in, as any
program can that uses one. It can send it only to the model's host, but could
disguise it in a proposal. The harness does not look at what the agent sends to
the model's address, so `ANTHROPIC_BASE_URL` must name a service that it is
safe to let the agent send anything to. No filter limits which system calls the
agent makes. A model host that is reached only through a proxy is not supported.

**The sign-in of Codex.** A ChatGPT account's sign-in also opens the services
connected to the account, such as a forge, and it is renewed with a token that
serves only once. So the agent never gets it:

- **A directory of the hub's own.** `CODEX_HOME` in the harness's environment
  names a directory with mode `0700` that holds a Codex sign-in nobody else
  uses. Sign in once, on the host:
  `mkdir -m 700 <directory> && CODEX_HOME=<directory> codex login --device-auth`.
  The person's own `~/.codex` is refused, because their sessions renew that
  one.
- **Renewed outside the isolation, one at a time.** Before an agent starts,
  the harness has Codex itself renew a sign-in with less than a day left, or
  one that would not last until the order's deadline. It holds a lock on the
  directory while it does, so several harness sessions can share one sign-in.
  One that waits longer than 12 seconds for its turn refuses the order. A
  running agent never renews.
- **Added on the way out.** The agent's Codex asks an address inside the
  isolation, without a sign-in. The harness passes on one kind of request, the
  one that has the model answer (`POST /responses`), and adds the sign-in
  there. Everything else is refused, and so is a request that has the service
  do something of its own: search the web, call a connector or an MCP server,
  or fetch a file or picture from an address. This holds for every command the
  agent starts, not only for Codex.

**The sign-in of Antigravity.** Google's terms let another program run the
official client headless on a person's own seat, and forbid passing its model
on to others or sharing the seat. So the native client keeps and renews its
sign-in itself, and the harness never opens the file:

- **A directory of the hub's own.** `JIG_ANTIGRAVITY_HOME` in the harness's
  environment names a directory with mode `0700`, outside every checkout,
  that `agy login` was run in as the home. Sign in once, on the host, with no
  session bus, so that the sign-in goes into its file and not into the
  person's keyring beside their own:
  `mkdir -m 700 <directory> && HOME=<directory> DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null/jig agy login --no-browser`.
- **Moved into the attempt.** Before the agent starts, `agy login --status`
  runs with that directory as its home and no session bus; a missing or
  expired sign-in refuses the order as `credential-revoked` and nothing
  starts. The harness then copies the sign-in file, and nothing else of the
  directory, into a home of the attempt's own, which goes with the attempt.
  Runs side by side renew their own copies. That holds while Google's
  renewal token serves more than once, which no signed-in run has shown yet;
  nothing is written back, so an agent cannot replace the runner's sign-in.
- **Google's hosts alone.** The way out takes `cloudcode-pa.googleapis.com`,
  `daily-cloudcode-pa.googleapis.com` and `oauth2.googleapis.com` on port 443
  and refuses the rest, the client's telemetry and its updater included. `JIG_ANTIGRAVITY_HOSTS` lists others as
  `host:port` separated by commas. When a run ends for want of an address the
  isolation refused, its reason names the address, and standard error lists
  every address that was refused.
  Google answers for its other services at these hosts too, when a request
  names one, so the harness passes on only the requests that name the host
  their connection was opened for ([the isolation](#the-agents-isolation)).
- **One question at `www.googleapis.com`.** The client asks there whose account
  it is signed in with, and ends without an answer. The same host takes uploads
  to Cloud Storage and Drive, so no run is connected to it, not even when
  `JIG_ANTIGRAVITY_HOSTS` lists it. The harness answers there itself, with the
  run's certificate that only the native client is told to trust
  (`AGY_CA_CERT`). It passes on
  `GET /oauth2/v2/userinfo` with the sign-in and nothing else of the request,
  keeps nothing of it, and refuses every other request.
- **A network that is away for a moment.** A client that could not reach its
  sign-in, before the account was looked up, has done no work. The harness asks
  it again for up to three minutes within the same attempt. A sign-in that
  Google refused ends the run at once.
  Once the host claims an item from the hub, the attempt still counts if
  isolation refuses startup or the run ends because isolation blocked a
  required address.

The agent can read its sign-in, as with Claude Code. A result or file of its
that holds a Google access or renewal token is refused, and the tokens are
blanked in what the harness passes on from standard error.
`jig limits antigravity` reads usage windows in isolation when available.
If a valid profile is missing its sign-in file or the file fails the privacy checks,
the command reports `credential-revoked` and names the expected file,
`.gemini/antigravity-cli/antigravity-oauth-token` under `JIG_ANTIGRAVITY_HOME`.
A profile with only `antigravity-oauth-token-unified` needs the expected file.

**The sign-in of OpenCode (and its border with the dispatcher).** A managed
OpenCode runner serves a provider account through OpenCode 2.x inside the same
checked isolation:

- **Tool and model.** Install OpenCode with
  `--tool opencode=<pluginRoot>,<program>`. In a work order, `execution.model`
  alone names the tool in `<provider>/<model>[#<variant>]` form (for example
  `opencode-go/glm-5.3` or `openrouter/anthropic/claude-sonnet-4`). Because
  Claude Code (`claude-*`), Codex (`gpt-*`, `o[0-9]*`, `codex-*`) and
  Antigravity (`gemini-*`) models never contain `/`, the pattern is disjoint
  and no second protocol field is needed. When `execution.effort` is set, the
  harness folds it into `-m <provider>/<model>#<effort>`.
- **Base address and extra hosts.** `JIG_OPENCODE_BASE_URL` in the harness's
  environment names the provider's base URL (`https://`, or `http://` only on
  explicit loopback `127.x.x.x` or `[::1]`, with no credentials, query,
  fragment, percent escapes or dot segments). Optional `JIG_OPENCODE_HOSTS`
  lists additional `host:port` pairs separated by commas. The agent reaches
  only the base URL's host and those listed hosts, and `CONNECT` refuses every
  other host.
- **Key file, never seen by the agent.** `JIG_OPENCODE_KEY_FILE` in the
  harness's environment names an absolute path to a regular file outside every
  checkout, owned by the harness's user, mode `0600`, not a symlink and with a
  single hard link; its first line holds the provider's API key. The harness
  reads the key outside the isolation, verifies from inside that the key file
  cannot be reached, passes a placeholder key into OpenCode's inline
  configuration pointing at the local gateway, and injects the real key at the
  gateway on requests forwarded to `JIG_OPENCODE_BASE_URL` alone without
  following redirects. As defense in depth, the key value is also blanked on
  standard error and refused if found in an output file.
- **Global policy pin and inline settings.** The harness mounts a read-only
  `XDG_CONFIG_HOME` (`/run/jig/opencode-config`) holding `opencode/opencode.json`
  in OpenCode 2.x's earliest-loaded global policy layer (so repository
  `opencode.json` cannot outrank it), with `deny *` followed by
  `allow <provider>` for `provider.use` (last matching rule wins within a
  policy list) and denials for plugins and interactive/web tools (`websearch`,
  `webfetch`, `question`), alongside last-wins `OPENCODE_CONFIG_CONTENT`
  pinning `providers.<provider>.settings.baseURL` to the local gateway and
  disabling sharing and updates. `OPENCODE_DISABLE_PROJECT_CONFIG` keeps
  OpenCode from reading the checkout's own `opencode.json` and `.opencode`,
  so none of its MCP servers starts.
- **Limits and refusals.** `jig limits opencode` checks `JIG_OPENCODE_KEY_FILE`
  (`credential-revoked` when missing or unusable). When `JIG_OPENCODE_BASE_URL`
  names an OpenCode Go endpoint (`/zen/go/...`), it reads `/zen/go/v1/usage`
  through the governed outbound transport and answers `ok`, `rate-limited`
  (with `resetsAtMs`), `credential-revoked` or `unknown`. Any other provider
  answers `unknown`. Pre-launch checks refuse OpenCode Go orders on
  `rate-limited` or `credential-revoked`; in-run gateway and OpenCode JSON
  error refusals map onto `unauthorized` (401 / `provider.auth` / `AuthError`)
  and `budget-exhausted` (402 / 429 / `provider.quota` / `provider.rate-limit` /
  `provider.go-limit`, with reset time when named). Token usage sums all
  `step_finish` events under the model's provider prefix.

**A reached limit.** It is an answer of its own and not a failed attempt. The
session ends with `worker.refused`, and the reason names the time the limit
resets when the service named one; Claude Code's result names none.
`meta.retryMs` gives the same time, counted from `meta.serverTimeMs`: at most a
day, and `null` for no time.

| Code | What happened |
| --- | --- |
| `rate-limited` | The account's limit was reached before the agent started (Codex or OpenCode Go). |
| `budget-exhausted` | The limit was reached while the agent ran. |
| `credential-revoked` | No usable sign-in, or it was refused before the agent started. |
| `unauthorized` | The model's service refused the sign-in while the agent ran. |

Only the usage the subscription includes counts before an agent starts: an
account that holds bought credits is refused all the same once that usage is
spent, and so is one that does not say how much is used. While an agent runs,
the harness reads the used share from each answer. Once it is 100 %, nothing
more is passed on and the order ends with `budget-exhausted`. Only answers that
were already under way may use credits.

An agent on a tool that the harness does not isolate gets a short list of
variables: the paths and locale a program needs, a proxy, and the model
account's own. Tokens for a forge or a tracker, an SSH agent and variables that
load code are not on it, and git and gh are pointed away from the person's
configuration. Git may use no transport but local files
(`GIT_ALLOW_PROTOCOL=file`). These variables are inherited, not enforced, so
for such a tool the boundary is still the dispatcher's to set.

### Model profiles

`jig models` lists what Jig knows about each language model, and `jig models
<model>` shows one [model profile](../GLOSSARY.md#model-profile), found by its
name or by an identifier a supplier uses: the limits, the effort levels with
advice, the speed, the public scores, the strength and the caution, and the
price and plan at each supplier. `--json` prints the same as one line. The
command reads two files and asks nothing of the network.

The shipped facts are in `harness/src/models/catalog.yaml`. An installation
puts its own in `<jig home>/models.yaml` (`~/.jig/models.yaml`), in the same
form. It replaces single fields, adds suppliers and adds models:

```yaml
version: 1
models:
  gpt-6.2-sol:
    sources:
      contract: { url: "https://example.com/prices", read_on: 2026-12-21 }
    suppliers:
      openai:
        price:
          value: { currency: USD, input: 1.5, output: 8 }
          from: contract
    measured:
      - stage: pickup
        effort: low
        runs: 42
        from: 2026-12-01
        to: 2026-12-21
        first_go: 0.9
        minutes: 9
```

- Every fact names one of the model's `sources` in the same file: an address
  and the day somebody read it. A list, such as `scores`, is replaced whole.
- Each value is shown with the layer it came from, `jig` or `installation`,
  its source and its day. A fact older than 30 days is marked `OLD`. Names,
  identifiers and harnesses need no source; those the installation set are
  listed.
- `measured` holds what the installation measured in its own work and is
  shown before what anybody claims, marked `PRELIMINARY` below 30 runs. The
  shipped file may not hold any.
- A file with an unknown field, a fact without a source or an identifier used
  twice is refused, and the message names the field.
- The tier comes from the model's family in `plugin/shared/model-families.ts`.
  A model without a family is `not classified`.

A profile changes no route and no runner: a person reads it and changes the
configuration ([design](../design/agent-routing.md#model-profiles)).

### Agent clients update themselves

`jig clients update` brings each installed Claude Code, Codex and Antigravity
to its publisher's newest release, but only after a check. It is off until
somebody installs its daily timer with `jig clients install-timer --yes`
(without `--yes` it prints the units). A host that never does so keeps the
programs that `jig install` pinned.

**Where the trust comes from.** Every download goes over HTTPS to a fixed
address, each redirect is checked against the publisher's hosts, and no byte
of the client runs before its checksum matched. What that proves differs:

| Client | Compared with | What it proves |
| --- | --- | --- |
| Claude Code | The SHA-256 in a manifest that the publisher signed with its key (checked with `gpg`, which must be installed). The key is downloaded, its fingerprint is written in the harness. | The holder of that key made this file for this version. Whoever controls the download server alone cannot replace it. |
| Codex | The SHA-256 in the release's own list and in GitHub's record of the file. A Sigstore signature is checked only when the release has one and `cosign` is installed. | Without `cosign`: that the file is whole and is the one GitHub shows. The checksum comes from the same place as the file, so it is no protection against someone who can change the release. |
| Antigravity | The SHA-512 in the publisher's manifest. There is no signature. | That the file is whole and is the one the manifest names. Whoever controls the manifest can replace both. |

The `metadata.json` in a version's folder names what was checked. An archive
with a link or a path outside its folder is refused. So is a release older than
the client in use, unless `--version` asks for it.

**The check.** The new client goes into a folder of its own below
`<jig home>/harness/clients/`; the one in use is not touched. It then runs only
inside bubblewrap: its sign-in status with no network and no desktop keyring,
its version, and one small read-only order through the
[agent's isolation](#the-agents-isolation), which must end with a result and a
token count. That order uses the account, a few cents or a little of its
allowance. The client gets what a managed agent of that tool gets, and for its
sign-in status a read-only view of `CODEX_HOME`, or a copy of Antigravity's
sign-in. The check writes no sign-in back, and blanks sign-ins in what it
records.

- The sign-in comes from the environment, as for `jig stdio`:
  `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_HOME`, `JIG_ANTIGRAVITY_HOME`. The timer's
  unit holds none, so give it a systemd drop-in with an `EnvironmentFile=`. One
  account per tool is checked, not every account of the host.
- `JIG_CLIENTS_MODEL_CLAUDE_CODE`, `JIG_CLIENTS_MODEL_CODEX` and
  `JIG_CLIENTS_MODEL_ANTIGRAVITY` name another model for the small order.
- Antigravity 1.6 asks Google when it is asked for its sign-in status, which
  the check does not allow. Its updates are therefore refused for now, and it
  stays on the pinned version.

**The record of each check.** Every check, passed or failed, adds one line to
`<jig home>/harness/clients/check-results.jsonl`: the tool, its version, the
digest of its program, the machine's platform, the revision of the contract
Jig checks clients against, where the client came from, the time and, for a
failure, the check that failed. A client is switched to only through a passing
line for exactly that program, platform and contract revision. When that line
cannot be written or read, the client in use stays and the next run tries
again.

**The switch and the way back.** A client that passed is used from the next
work order on; a running attempt keeps its own. A client that failed is not
tried again until there is a newer version or `--force` is given, also when the
check failed because a sign-in was missing. `jig clients rollback <tool>` goes
back to the client before, and the timer then leaves the one you left alone.
`--to <version>` picks another kept one. Clients unused for 14 days
(`--prune-days`) are removed, never the one in use, the one before it or one of
a running attempt.

An installation that names a program with `--tool` puts that program back in
use, and a harness release from before this command refuses an installation
record that names a client's version. Install that release again to go back
to it.

### Installed dependencies

A worktree must be exactly its commit: a file the index does not name refuses
the order, and so does a file that git ignores, because an ignored file can
change what an agent does. One exception exists for a dispatcher that installs
dependencies (a `node_modules` directory, say) into the worktree before it
hands the worktree over. This is the rule for that dispatcher:

- **Name the directories when you install the harness.** Pass
  `--dependencies node_modules` to `jig install`, once for each name (`.venv`
  and others). A name is a plain directory name, never a path, `.`, `..` or
  `.git`. Without the option no directory is accepted. Each `jig install`
  states it anew, and `jig upgrade` keeps the recorded names.
- **Git must ignore the directory.** The `.gitignore` files of the checked-out
  commit or the repository's `info/exclude` ignore it. The harness reads the
  `.gitignore` files from the commit, not from the disk. It does not read the
  person's global ignore file or `core.excludesFile`. An ignore file that
  the harness must read to decide about a directory or file refuses the order
  when it is larger than 256 KiB or has a line longer than 4096 bytes. So do
  ignore files that together hold more than 512 KiB; identical `.gitignore`
  files count once.
- **It is a real directory without tracked files.** It may sit at any depth
  (`packages/x/node_modules`). A link with a configured name is refused. A
  directory that git does not ignore, or that holds a tracked file, is checked
  as any other directory, so its untracked files refuse the order.
- **Install with copies.** A file shared by a hard link with a place outside
  the dependency directories is refused: an agent that edits it would change
  it for every other attempt. Bun on Linux and pnpm share files with their
  global cache or store in this way. Use `bun install --backend=copyfile`, or
  `pnpm install --config.package-import-method=copy`. npm copies already.
- **Keep them to a million entries.** The harness holds every file, directory
  and link below the dependency directories in memory until the agent starts,
  and refuses a worktree with more than 1,000,000 of them.
- **Keep links inside the worktree.** A symbolic link below the directory may
  lead to any place inside the worktree (the links that Bun makes in
  `.bin`, and that Bun and pnpm make for packages, do). A link that leads outside it, into
  `.git`, or in a loop is refused. A link whose target does not exist yet is
  accepted when the place would be inside. A plain `python3 -m venv .venv`
  links to the system interpreter and is refused; use
  `python3 -m venv --copies .venv`. A named pipe, socket or device file is
  refused, and so is a name or a link target that is not valid UTF-8.
- **Finish before the handover.** The harness records every entry below the
  directory and checks them again right before the agent starts. A change,
  addition or removal after the scan refuses the order.
- **You vouch for the contents.** The harness does not compare them with a
  lockfile.
- **Every other ignored file refuses the order**, with a reason that says the
  file is ignored by git.

A read-only tool is held to the same record: the harness scans the worktree
again after the run, and refuses the attempt as `effect-forbidden` when
anything below a dependency directory differs from what the run started with.

### Without a hub

`jig run` starts one skill of the installed plugin in the current checkout,
with the person's own credentials. It asks no hub, no dispatcher and no
marketplace. Where `jig install --bun` wrote the `jig` command, a person types
`jig run do-item '#12'`; without it, the plugin's launcher finds and checks the
installed harness:

```sh
plugin=/path/to/the/installed/plugin
bun --no-env-file --config="$plugin/runtime/bunfig.toml" \
  "$plugin/runtime/standalone-harness.ts" --operation local.unmanaged.run -- \
  run do-item '#12'
```

`--tool claude-code` after `run` names the agent tool. The workflows are
`do-item`, `drive-pr`, `followup`, `resolve-review-comments`,
`resolve-conflicts`, `review`, `fix-ci`, `change-areas`, `changelog`,
`reflect`, `review-reflections` and the planning, audit and authoring skills. Codex skill runs are
refused (`effect-forbidden`): Codex takes no plugin folder for one run, so
nothing shows which copy of the skill it would follow. A plugin or an agent
program that is not the tested one is named on standard error and does not stop
a local run; it would stop managed work.

**What is proven.** The run starts only when every repository it can name
beforehand is proven not to be managed by a hub. The proof reads the owner's
[registry](../GLOSSARY.md#binding-registry). A hub that keeps its
[bindings in its own store](hub/README.md#binding-a-source) is noticed only by
an open pull request it made, which names it in a hidden comment: the run is then
refused. Before its first one it cannot be seen from here, and in the repository
of a personal account the run starts, so do not run one on an issue that hub may
pick up. In an organization's repository without a registry the run is always
refused. What is proven:

- every remote of the checkout, for fetching and for publishing, as git
  rewrites its address, and every remote a branch names by address;
- the repository gh was told to use instead (`gh repo set-default`);
- the repositories the Jig configuration names: the one its issues are in and
  the one reflections are kept in, read from the same layers as the skills
  read, for the checkout and for the root `JIG_CONSUMER_ROOT` names. A project
  board refuses the run, because one board spans repositories whose bindings
  differ;
- the pull request `drive-pr` or `followup` acts on. These take exactly one
  target, in one of these forms only: `N`, `#N` (the checkout's one
  repository), `owner/repo#N` or `https://github.com/owner/repo/pull/N`, and
  their own options (`drive-pr`: `--bots-only`, `--keep-draft`,
  `--targeted-checks`). Anything else refuses before the start and lists the
  forms. The target is parsed once, its base and head are read and proven
  (together with the `.config/jig.yaml` at the pull request's head commit, in
  the person's layers, with and without the `JIG__` environment overrides, and on
  its own, refusing a symlink, submodule, unreadable configuration or relative
  `JIG_HOME` or `JIG_OVERLAY`), and the tool is given the canonical
  address, not the person's text. A pull
  request GitHub does not show refuses, because GitHub answers 404 for what a
  token cannot read;
- for `do-item` and the skills that start from an item or from words
  (`plan-epic`, `accept-epic`, `work-batch`, `file-issue`, `decide`, `explain`
  and `jig`), which take free text: every address in it, `owner/repo#N` anywhere, and `acme/app` as an argument of its
  own. An address that names no repository on public GitHub refuses the run.
  Numbers in the text are no targets, except a number on its own (`12`, `#12`),
  which is the item and must answer when read as an issue of the checkout's one
  repository. The number after an option that counts (`work-batch`'s `--budget`
  and `--limit`) does not name a target. Pass text as one argument;
- for `resolve-review-comments`, an optional pull request of the checkout’s
  repository and the `--bots-only` and `--dry-run` flags;
- for a skill that works on the checkout itself (`audit`, `priorities`, `adr`,
  `docs`, `code-stats`, `descar`, `design-brief-builder`, `red-team` and
  `orchestrate`, and the other review and delivery workflows): every address in the arguments, `owner/repo#N` anywhere, and
  the checkout's pull requests named as `#N` or `--pr N`. The rest are the
  skill's own words, files, branches and options;
- for a named repository that the person's
  [`clones`](../plugin/CONFIGURATION.md#clones-user-file-only) setting maps to
  a clone, that clone's remotes and configuration;
- for a fork among them, the repository it was made from.

What could lead the run elsewhere than was proven refuses it:

- `GH_REPO`, `GH_HOST`, `GIT_CONFIG`, `JIG_GITHUB_API_URL`, `JIG_GITHUB_GRAPHQL_URL`,
  `DRIVE_PR_WORKTREE` or `DRIVE_PR_TARGET` in the environment;
- a Claude Code settings file whose `env` sets one of those, `GH_CONFIG_DIR`, a
  GitHub token (`GH_TOKEN`, `GITHUB_TOKEN` or an enterprise one), any other
  `GIT_*`, `JIG_*` or `DRIVE_PR_*` variable, or `HOME`, `USERPROFILE` or
  `XDG_CONFIG_HOME`, because the tool would set it after the proof. The files
  read are the person's `settings.json`, `.claude.json` and `.config.json`, and
  `settings.json` and `settings.local.json` of the checkout, of the main
  checkout a worktree is linked to and of a mapped clone. A `GIT_*` or `JIG_*`
  variable belongs in the environment instead, where the proof reads it too;
- git settings included on some branches only (`includeIf "onbranch:…"`);
- a checkout that names something else after the proof than before it.

**Where the registry is.** The owner's
[registry](hub/src/core/source-bindings/README.md) says who manages a
repository. Every place that can name it is asked at every start:

1. `~/.jig/harness/registries.json` (`JIG_HOME` moves `~/.jig`), where the
   machine's operator names the registries kept elsewhere, in
   [the form the hub reads](hub/src/core/source-bindings/README.md#the-github-registry).
   Nothing but the operator can know of those, so a missing file refuses every
   run, and so does a file that says nothing of the owner of a repository the
   run is about. The refusal says what to add; the harness searches for no
   other registry. An owner's conventional registry is named here too, because
   a hub may use another name or branch all the same.

   **A first setup, with no registry anywhere,** needs one explicit step: the
   operator asks whoever runs a hub for that owner, and then says of the owner,
   by the ID the refusal prints, that there is none:

   ```json
   {
     "registries": [],
     "ownersWithoutRegistry": [
       {"forgeId": "github.com", "owner": "acme", "ownerId": "9001"}
     ]
   }
   ```

   Such an entry is refused once a registry of that owner is found, and an
   owner cannot be in both lists. The hub's own configuration has no such list.
   Like the installation record, the file must belong to the user and be
   writable by nobody else.
2. The organization's `jig_authority_registry` repository property, which names
   a repository of the same owner, on its default branch. The property counts
   only when the organization's own owners alone may set its values
   (`values_editable_by: org_actors`), and when it is declared once.
3. `<owner>/.jig-hub-authority`, by convention, on its default branch.

Two that name different registries prove nothing. So a conventional registry
kept on another branch than its repository's default is refused even when the
operator names it, until its owner makes that branch the default. A
conventional repository that GitHub does not show counts as not there only to a
credential shown to see every repository of the owner, whichever other registry
was found. An entry of the operator's file for another forge refuses the run,
and so does one under `registries` with another `ownerId` than the owner has.
An entry of `ownersWithoutRegistry` counts by its `ownerId` alone; the name in
it is for the reader.

**What counts as proof.** The registry is verified as the hub verifies it: the
rules that protect its branch, its whole history from the first commit, and
the digest that ties each version of a record to the one before. Then one of
these holds:

- the repository's record says `unmanaged`;
- no record of the repository ever existed there, and the owner declared no
  default;
- no registry was found, the operator's file says that the owner has none, the
  owner is a person's own account, the token is that account's own with the
  whole `repo` scope (a fine-grained or unreadable scope does not do), and none
  of the 100 newest open pull requests carries a hub's mark. An organization's missing registry proves nothing,
  because an organization may restrict what a token sees; nor does an App
  installation's, which cannot show it. There the owner's registry needs an
  explicit `unmanaged` record.

Everything else is refused as `authority-unverified`, with nothing started and
nothing published: a record that says `managed`, whatever the checkout's own
files say; a history that was rewritten or broken; a registry whose protection
the credential cannot see; an answer that did not come. An owner's default
(`org-default.json`) is not accepted for a repository without a record of its
own, because it was declared for the owner as a whole: the owner can write
that repository a record instead. The proof is read again at every start and
never kept.

A reader of a registry who may not edit its rules cannot see who may bypass
them, so the operator's file then carries
[their attestation](hub/src/core/source-bindings/README.md#who-may-bypass-the-ruleset).

**The credential** is the person's own for public GitHub: `GH_TOKEN`, else
`GITHUB_TOKEN`, else what the recorded gh gives, which is its active account's.
The agent inherits the same environment, so a person with several accounts sets
`GH_TOKEN` to the one that works on this repository. It goes to
`https://api.github.com` and nowhere else: a checkout on another host is
refused before a credential is looked for, as is an installation record that
gives github.com another address; a redirect is not followed, and certificate
checks cannot be turned off. GitHub Enterprise is not supported.

**Proven again at launch.** Immediately before the tool starts, the whole proof
is made again on fresh reads. The run refuses if anything differs: a
repository's ID, owner or default branch, the repository a fork was made
from, or the commit a named pull request's head is at. What a moved script publishes later is proven
[once more, before each write](#the-skills-scripts). The scripts still in the
plugin make
no such check, and neither does a command the agent runs by itself.

The run hands what it proved to the scripts it leads to (`JIG_LOCAL_RUN_PROOF`),
so a repository whose owner, name, registry, default branch or parent changed
since then refuses even if it is unmanaged again, and so does one whose pull
request now comes from another repository.

**The drive begins at the proven commit.** The same proof carries the head
commit each named pull request was admitted at. Until the drive has begun,
`drive-pr`'s placement, its attach and `drive.ts` refuse with
`authority-unverified` (exit `2`) when the pull request's head is another
commit, or when the worktree is: with commits of its own on top, or with a
`.config/jig.yaml` that is not the commit's, read from the disk whatever
`git status` says of it. Placement then creates no
tree, no pass starts and nothing is pushed. `DRIVE_PR_ATTACH=off` attaches nothing and
is held to the same check; `--dry-run`, which starts no pass, is not. A drive
armed in an Orca tab is handed the proof with its command. Once the drive has
begun, its own pushes move the head, so its passes and a later arm in the same
run go on; a new run proves the head it finds. A pull request the run opened
itself was not there to admit and is not held to a commit.

**Stopping.** A stop signal sent to the harness (`SIGINT`, `SIGTERM`, `SIGHUP`),
or the deadline, ends the tool and everything that still carries the run's
mark, which on Linux includes processes that left its process group; after a
short grace the tool is killed. The harness answers `dependency-unavailable`
for a stop and `deadline-passed` for a deadline. In a person's terminal an
interrupt reaches the tool as well, and the harness ends it only if it is still
running ten seconds later. Reads of GitHub still waiting are cancelled with
the stop. A tool that ends by itself leaves what it armed, such as a drive.
The run is in the person's own checkout, which no lock protects from a second
run.

**The requests** go through the
[governed transport](../GLOSSARY.md#governed-transport) the skills use,
bundled from `plugin/shared/`. They count against the machine's shared budget,
are recorded in its cost ledger as `harness/local-run`, and stop at a deadline
of five seconds for finding a registry and five for verifying it.

Some things are **not** proven:

- **A target nobody named.** A repository the arguments describe only in words
  (`acme/app` inside a longer sentence included), or that the agent finds by
  itself while it works. The agent has the person's own credentials and can
  reach whatever they can.
- **What a later working tree adds.** The configuration at the pull request's
  head commit is proven before a run starts, and moved scripts check it again
  before each publication; a commit pushed to that head afterwards can still
  change what an unmoved script or the agent's own commands read, and a newly
  created worktree's own tool settings file is not read beforehand.
- **What is no repository.** A reflection store that is a database or a command
  is not proven, and neither is what a hook or a connector of the agent tool
  does, nor the settings an administrator gives the tool for the whole machine,
  nor what a shell's startup file sets for the commands the agent runs.
- **Another tracker.** A configured tracker other than GitHub Issues refuses
  the run, because nothing yet ties its namespace to a registry.
- **A registry with checkpoints.** The operator's file has no place for the
  key that signs them, so such a registry is refused.
- **A repository that came from another owner.** Its new owner's registry has
  no record of it. This is a
  [known gap](hub/src/core/source-bindings/README.md#left-out) of the
  verification itself.

### The skills' scripts

`jig skill <skill> <script> [arguments...]` runs one script of a skill in the
current checkout, with the arguments, output and exit codes the script defines.
The skills' texts start their scripts this way, through the plugin's launcher,
and a script that starts another one does too. Each skill has a table of its
scripts (`src/skills/<skill>/scripts.ts`). A script or a skill that is not in
one refuses.

A script that only reads needs no hub and no proof. Before each act that a
script publishes (a GitHub write over the API or with `gh`, a `git push`, a
write to another tracker), the harness proves again, on fresh reads, that no
hub manages the repositories the act names, the ones its node IDs belong to and
the checkout's own. After `jig run` each must also be the repository that was
proven when the run started. When that cannot be shown, the act is refused as
`authority-unverified` and is not sent. What the script published before stays,
and the script reports it. A write to Linear or Jira is always refused, because
nothing yet ties their namespaces to a registry. A write to a GitHub Projects
board is also refused until the board has its own authority proof.

#### Filing where a hub manages the repository

One act is allowed where the proof shows that a hub manages the repository:
`do-item tracker create`. It sends the one request that creates the issue, then
one for each blocker and each related issue the draft names, on the new issue
alone. Any other request of the same process is refused as before, a second
issue included. A relation is recorded only when GitHub's answers show the new
issue itself, in the configured repository, under one ID throughout.

- The issue goes into the repository that the checkout's repository names for
  its issues. Its parent, blockers and related issues have to be there too.
- It holds a title, a text, labels, a type, a priority, a size and a parent. An
  assignee or a project is refused.
- Every label has to be in the label taxonomy, and none may be one that only a
  person sets (`issue_tracker.by_hand_labels`). That holds for a label that a
  type, a priority or a size is written as, too. Until the configuration has the
  list, an issue takes no label. The labels' names are read from GitHub.
- When the issues are kept in another repository, both repositories need the
  list and the taxonomy, and a label has to pass in both.
- The configuration and the taxonomy are read from the default branch on
  GitHub, not from the checkout. With several remotes, `jig.policyRemote` in the
  clone's Git configuration names the one that counts.

A draft that breaks one of these is refused with exit code `3` and nothing is
written. What cannot be proven or read still refuses as `authority-unverified`.
When a relation fails after the issue exists, `create` exits `13` and names the
issue and what is missing. An agent working for the hub files nothing
(`effect-forbidden`).

Jig's own checks and workflows run the same source files with Bun, in a
checkout, with no harness installed. There is no proof in that form; it is how
Jig's repository works on itself, and no plugin text uses it.

### Requests from a skill

`jig run --request` reads one request, one line on standard
input, which ends with a newline and comes within two seconds:

```json
{"schema":"jig-local-request/v1","id":"r1","workflow":"do-item","args":["#12"],"cwd":"/home/a/app"}
```

`tool` may name the agent tool; without it the first installed one that can run
skills does. The input must end after the request: a producer writes the line
and closes standard input. `deadlineSeconds` bounds the run (up to 24 hours);
a request without it gets four hours, so a caller that is gone does not leave
a run behind. A person's own `jig run` has no deadline but their own stop. The answer is one line on standard output, and everything the
tool prints goes to standard error. `ok` says that the tool ran; its own exit
code is `exitCode`, and the harness exits `1` when that is not zero. `id` is
`null` when the input was no request:

```json
{"schema":"jig-local-result/v1","id":"r1","ok":true,"tool":"claude-code","exitCode":0}
{"schema":"jig-local-result/v1","id":"r1","ok":false,"code":"authority-unverified","reason":"..."}
```

### The skills' scripts

The scripts of `resolve-review-comments`, `resolve-conflicts`, `review`,
`fix-ci`, `change-areas`, `changelog`, `reflect` and `review-reflections` are
in `harness/src/skills/<skill>/`. The plugin keeps each skill's text, which
starts a script through the plugin's launcher:

```sh
bun <plugin>/runtime/standalone-harness.ts -- skill fix-ci parse-ci-log <log file>
```

Each skill's `scripts.ts` is the table of the names it answers to, and
`harness/src/skills/run.ts` joins the tables. A name nobody holds is refused
with the list. A script started this way gets its arguments, standard input,
working directory and environment unchanged, and its exit code is the
command's. Scripts start each other through the same command, so nothing
depends on a path in the plugin or in a checkout. `drive-pr` there holds only
the scripts of that skill the others call.

A script that only reads needs no registry and no network of the harness's
own. Before anything is **published**, that is each `gh` command that writes,
each `git push` and each request a script sends itself to write, the harness
proves on fresh reads that every repository the act names, and every one the
checkout names, is still unmanaged. Otherwise the act is refused as
`authority-unverified` and nothing is sent, except for
[filing an issue](#filing-where-a-hub-manages-the-repository). So is an act whose target cannot
be read, and one to a Linear or Jira project, because nothing ties their
namespaces to a registry yet. A managed worker starts no script at all
(`effect-forbidden`).

The `changelog` action (`plugin/skills/changelog/action.yml`) is the one caller
that starts the scripts from source: a CI job has the repository of Jig at the
pinned ref and no installed harness, and its writes are the release App's.

### Making a release

```sh
bun tools/packages/release/plugin.ts <new directory>
bun tools/packages/harness/release.ts --key <private key file> --sequence <n> \
  --out <directory> --plugin <new directory>/plugin [--tool <id>]...
```

The first command writes the plugin as a machine installs it, with this
build's version and commit in it. The repository's own `plugin/` directory is
refused, because it also holds the tests, which no installed plugin has. The
sequence is a whole number from 1, higher than that of every release before
it. The second command builds the harness for this platform and the dispatcher
and writes them, the plugin, the signed
[release list](../plugin/RECORDS.md#the-release-list) and the public key into a
new or empty folder only. It refuses any other, so it never replaces or removes
a file. It bundles the harness in a temporary folder of its own. It generates
the protocol's code first, so it also works in a fresh checkout. `--tool` names
an agent tool the release was tested with, every one of them when left out. The
harness reads no `.env` or `bunfig.toml` at run time. The command publishes
nothing. [Releases](../design/releases.md) says where the release key will be
kept and how a release will be published.

A release made this way is a build from a checkout: each part says its commit
and no version number. Two builds of one commit on one machine, with one Bun,
give the same parts, whatever folder they are built in. The list is the same
too when the number, the day and the key are: it holds the day on which each
part was first released.

`tools/packages/release/` holds what a numbered release adds. `inputs.ts` says
what goes into each part: the modules its bundle reaches in the commit, its
dependencies from the lockfile, Bun and the builder itself. So a change to a
test or a document asks for no new version, and another Bun for a new version
of every product built with it. `plan.ts` names an unchanged part again from
the list before, with its version, commit and digests. A product that is given
a version though nothing of it changed is built again whole.

### Its tests

They live in `tools/packages/harness/`. `end-to-end.test.ts` and
`order-kinds.test.ts` compile the real program, install it in a clean home
outside the checkout and talk to it as a dispatcher does, against a stand-in
agent, with a `PATH` whose programs only record that they were run.
`end-to-end.test.ts` also starts the program through the launcher of the
built plugin, outside the checkout. The rest test one module each. The
end-to-end suite takes about 25 seconds, cold or warm: 1.5 to 3 seconds build
and compile the program, and 17 wait on purpose, for the protocol's own time
limits and for a pipe that stays open. `order-kinds.test.ts` takes about 3
seconds. `host-commands.test.ts` runs the compiled program's `jig gc` and
`jig budget` against the last captured release's help, refusals and
behaviour; the tests of the collection and budget modules are in
`tools/packages/harness/gc/` and `tools/packages/harness/budget/`.
`skill-commands.test.ts` does the same for the skills' scripts, and their own
suites are in `tools/packages/harness/<skill>/`.

## The hosted hub contract

`protocol/src/contract/` declares every message of the hosted hub's
protocol once, in [TypeBox](../GLOSSARY.md#typebox): one module per schema
document (`definitions/`, split into parts by size) and the operation
registry (`registry/`). The declarations use only builders that emit plain
Draft 2020-12 JSON Schema, plus two helpers in `portable.ts`: `OneOf`
(exactly one branch holds, which TypeBox's union does not say) and
`OpaqueMap` (keys that are data and pass through unchanged).

`generate` refuses the whole contract, before writing anything, on a
definition or field name that collides with another in the same scope,
breaks the lower camel case rule or takes a name the generated modules
declare (`Check`, `DefinitionName`), an object that admits unknown keys,
fields outside a closed object, a schema that declares no type and so
admits any value, a list without the schema of its items, an integer
without bounds inside the safe range (a larger value loses precision when
parsed, in a bound or in a literal), a keyword or TypeBox feature with no
JSON Schema meaning (a default, a codec, a refinement, a JavaScript-only
type), a keyword whose value is out of shape (a negative count, a
non-schema child), a refinement of a field its object does not declare, a
reference that resolves nowhere and a registry entry out of shape (a
message kind without its schema reference, or one that differs from the
kind its definition fixes). It then
writes, under `generated/contract/`:

- `schemas/`: one JSON Schema file per document, and `registry.json`;
- `validators/`: one module per definition, compiled ahead of time, so a
  reader validates without generating code at run time, and
  `validators.ts`, which indexes them and adds a type guard per definition;
- `types.ts`: one type per definition, where an optional field is `?:`
  and a nullable one also allows `null`, so omitted and null stay apart.
  A type holds each field's shape only: the correlations between fields
  (a key with its fingerprint, exactly one of several combinations) are
  enforced by the validators, so a value built from a type is checked with
  its validator before it is sent;
- `chapters/`: one Markdown chapter per document, listing the operations
  and shared frames whose messages it holds (requests, replies, alternate
  replies, feed events and sub-operations) and each definition's fields,
  presence and bounds, with a section per branch of an inline union.

Readers import `@jig/protocol/contract`. The declarations must reproduce
the frozen contract in [design/hub-protocol/schemas/](../design/hub-protocol/schemas/),
which `bun tools/design/verify-hub-contract.ts` checks: it regenerates
(the tracked tree must stay unchanged and every output, the generator's
whole inventory, must be ignored and match a second run), compares each
generated schema with the frozen one (the two file sets must match), and
runs the [fixtures](../design/hub-protocol/fixtures/), the trace examples
and samples derived from them through both the reviewed schemas (with Ajv)
and the generated validators, each on its own copy of the value. The two
must agree on every fixture and trace (a rejected fixture must fail for
its recorded keyword and path), refuse every hostile sample
(an unknown key beside or in place of a known one, an omitted required
field, null where it is not allowed, a number sent as a string, an integer
past its bound or 2^53) and accept opaque map keys without changing the
value. A definition no example holds gets a value built from its schema,
kept only when the reviewed schema accepts it.

To change the contract, edit the frozen schemas and the declarations
together, refresh the [contract input set](../GLOSSARY.md#contract-input-set)
with `bun tools/design/verify-hub-freeze.ts --write`, and run the contract
check.

## Audience bindings

An installed client must reach only the operations its boundary allows: a
browser build that carried the host's routes could be made to issue them.
So the contract generates one [audience binding](../GLOSSARY.md#audience-binding)
per kind of client, from the registry, under `generated/contract/bindings/`:

| Binding | Client | Routes | Built into |
| --- | --- | --- | --- |
| `browser` | The dashboard | Viewer and sign-in listeners (`feed`, `auth`) | `app` |
| `host` | A dispatcher on an enrolled host | The `host` listener, without the integration intake | `dispatcher` |
| `integration` | The integration runtime | Its enrollment on `host` and the source intake | `integration` |
| `cli` | `jig hub`, the viewer's command line | `feed` | `harness` |
| `mcp` | A private Model Context Protocol tool client | The `/mcp` tools | `harness` |
| `worker` | The dispatcher and the local worker it launches | The worker's standard input and output | `dispatcher`, `harness` |
| `admin` | The hub server's own administration commands | The local administration channel | `hub` |

`src/contract/bindings.ts` says which listeners, directions and operations
each binding admits, and which viewer capabilities admit a route on a viewer
listener, any one of them sufficing (reads need `work.read`, `fleet.read` or
`health.read`, the operator mutations `work.operate`). The registry does not
record who sends a route, so this is the one place that says it. A schema the
registry names without a message kind cannot be bound; `UNBOUND` lists each
such operation with the reason (the line `jig hub watch` prints is its own
output, not a message on the wire). `generate` refuses, before
writing anything, a binding that admits a listener it must never reach (the
browser and MCP bindings never reach `host`, `local` or `webhooks`), a
declaration naming an operation the registry does not hold, a route that
carries messages on a client's listener but that no binding admits, and two
routes of one binding sharing a name with different messages, and a schema
without a kind on a client's listener that `UNBOUND` does not list. A route
with several endpoints (the same call on `feed` and `auth`, or on two paths)
is one route with each endpoint listed, and a caller may choose the endpoint
by listener, path and direction. A call that sends no body (`GET /health`) has replies
and no request, and is read by its endpoint alone. Every call route with a
reply also accepts the error envelope as one, so a caller checks the reply's
kind. A notice (`worker.cancel`) declares no reply: its client takes an empty
answer as the acknowledgement and refuses any other (`invalid-reply`).

Each binding's module lists its routes and its calls' request and reply
types, and imports only the validators its routes name, so a client's bundle
holds no route, request kind or validator that only another audience uses. Readers import
`@jig/protocol/bindings/<binding>`, which adds the runtime in
`src/contract/binding-runtime.ts`. A client made with `createClient` refuses,
before its transport is called: a route its binding does not hold
(`not-found`, and a type error when the name is written in code), a version
the peer's handshake does not accept or a message of another version
(`version-incompatible`), a capability the caller was not granted
(`outside-scope`) and a request that fails its schema (`invalid-request`).
The responder's `readRequest` makes the same checks before any handler runs,
and finds the route by its endpoint and kind, so a request sent to the wrong
listener is refused. A side that takes only some directions of a binding (the
worker and the dispatcher share the `worker` binding) names them, to its
writer as the endpoint's direction and to `readRequest` as the directions it
reads, so the worker cannot send the dispatcher's commands. Replies and deliveries are written and read only when
they are one of the route's declared messages.

Each package's `src/main.ts` builds in the bindings of the table above
(the Hub includes every binding it serves). Given the path of a file of steps,
the installed program writes or reads each step's message through its
bindings and prints the results (the harness takes the path after the command
`protocol-steps`, which exists for this check); without any argument it prints
which protocol it was built against.
`bun tools/design/verify-hub-bindings.ts` builds every package into
its own directory, installs each outside the checkout, and passes every
route's messages between the installed programs: each request from its
writer to its reader, each reply (the error envelope and alternate replies
included) back, and each delivery from the hub to its client, with valid
samples from the [fixtures](../design/hub-protocol/fixtures/), the traces or
the definition's schema. Requests are sent on every endpoint of a route, and
the check fails when a request route, reply or delivery was not exercised.
It asks each installed client to write every route whose name none of its
bindings holds, to write its own routes at an unsupported version, without a
required capability and in a direction it does not send, and each reader to
read a request at an unsupported version, without a capability, through a
binding that does not serve its endpoint and from a direction it does not
read, and expects each refusal. It fails when a client's artifact holds the
path or request kind of a route only other bindings hold, when another
artifact does not hold that string (so the scan could not see it), or when
an artifact imports anything but the allowed built-in modules.

## Private reporting

The [private reporting poller](integration/README.md) runs where the sources
are reachable. Its checkpoint can contain source data. Keep it private and
give one process at a time access to it. The checkpoint also keeps the ranges
the poller could not read or send, until a
[repair](integration/README.md#repair-a-gap) covers them.

The started Hub takes its reports beside the signed webhooks. An administrator
[enrolls the connector](hub/README.md#private-connectors) and grants it the
sources it may report. Reports remain unverified and cannot authorize work. A
history that contradicts an earlier report is shown as unknown until a trusted
read, which the Hub makes of the source itself, settles it. Ask `liveApproval`
each time an approval is about to be used: it refuses a decision that has
expired or that was made for another head, base or set of requirements.

The Hub holds each credential to the
[intake quota](../design/hub-protocol/catalog-identity-and-sources.md#intake-quota)
whatever the listener's optional `rateLimit` hook does. Its storage bounds the
pages of incomplete approval histories for each credential, and releases them
under the
[approval replay rules](../design/hub-protocol/ordering-and-recovery.md#approval-replay).

## The hub's portable core and adapters

`hub/src/core/` is the part of the hub that runs unchanged on every platform
([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
`scripts/check-portability.ts` reads it automatically: no `bun:` or `node:`
import, no package import (a type-only import from `@jig/protocol/contract`
is fine) and no runtime global. A handled failure is a value with a closed
code ([ADR-0012](../docs/adr/ADR-0012-failures-as-values.md)), never a thrown
error and never free text. What lives there today follows
[hub resilience](../design/hub-resilience.md) and
[hub observability](../design/hub-observability.md):

- `clock.ts`: the [clock source](../GLOSSARY.md#clock-source) port (wall time,
  elapsed time, a cancellable sleep and a random sample), the deadline that
  takes the smaller of the remaining elapsed and wall allowances so a clock
  correction cannot extend a live call, and the check that refuses probes on
  untrusted time.
- `bounded-wait.ts`: one awaited hub operation bounded by its deadline and
  cancellation, rechecking both clocks on bounded sleep slices so a wall-clock
  step ends a hanging wait.
- `breaker.ts`, `breaker-registry.ts`, `breaker-store.ts`, `backoff.ts`,
  `outbound-budget.ts` and `governed-call.ts`: the durable
  [circuit breaker](../GLOSSARY.md#circuit-breaker) per registered dependency
  key, its single-permit recovery probe, and the one outbound budget every
  attempt (probes and failed calls included) is charged against exactly once.
  `health-holds.ts` projects the holds into the Health contract without a
  destination, owner, fence or reason.
- `redact.ts`, `log-record.ts` and `logger.ts`: a logger that builds each
  record from validated fields (never free text), scrubs credentials, diffs
  and private paths as a last check, and bounds its queue so a failing or
  stalled writer never blocks a caller.

`hub/src/adapters/` holds what needs a platform: the system clock, the
in-memory breaker store and budget (for tests, and for the check before a
restore, which has no database yet), `recovered-outbound.ts`, which keeps the
same breaker records and budget in the Hub's storage and recovery log, a plain JSON-lines writer on standard error and a writer that
routes the same records through [LogTape](../GLOSSARY.md#logtape), which stays
inside that one adapter. `window-budget.ts` gives each dependency its own number
of requests an hour, `sources/` sends the Hub's governed requests to GitHub and
Linear, and `source-bindings/` reads a binding registry. `hub/src/main.ts` is
the entry point of the installed Hub. Tests sit beside the code in `__tests__/` and use a scripted clock, so none
waits in real time.

## The boundary map

`boundaries.json` is the one checked data file for the boundaries:

- `lines`: which release line each package belongs to and the tag prefix of the
  line (`v`, `harness-v`, `hub-v`; the protocol is internal and has none). The
  check fails when a package is in no line or in two, a line names a package
  that does not exist, two lines share a prefix, or an internal package has a
  `build`, `sign` or `publish` script.
- `obligations`: each handler that owes a proof, with its `id`, the `handler`
  path, the `package` that owns it and the `evidence` task that proves it. An
  obligation may list the ids it takes over in `replaces`.
- `taskRetirements`: a task a package gives up on purpose (a handler moved to
  another package, so the old one no longer replays), with `package`, `task`
  and `reason`. The reason rule is the same as for `retirements`.
- `retirements`: an obligation given up on purpose, with the `id` and the
  `reason` a reviewer can judge. Without a replacement or a retirement, a
  removed obligation fails the check, and so does one left pointing at a path
  where the handler no longer is. Changing an obligation's `evidence` task
  under the same id fails: give the obligation a new id that `replaces` the old
  one, and retire the old id with a reason. An id that is both kept and
  retired fails.

Every script file in a package's `src/handlers/` (`.ts`, `.tsx`, `.mts`,
`.cts`, `.js`, `.jsx`, `.mjs`; tests excepted) needs an obligation proved by
`replay`, and the replay must import it. A package on a line with a tag prefix
owes `typecheck`, `build` and `install-test`, and an internal package owes
`typecheck`, whatever its scripts define; only a justified `taskRetirements`
entry lifts one. Each package may read only its own
directory, those of the workspace packages it declares and the repository
folders its `package.json` lists in `bundledSources` (`harness` bundles
the plugin’s shared code and manifest, audit data and review personas; a bundled source must exist, lie outside `packages/`
and have a `globalDependencies` glob in `turbo.json`): a build or
typecheck fails on any file it reads outside them (or on a git-ignored file
the key does not hold, except an output of a package's `generate` task), and a
replay fails on any file its tests import outside them (it runs under
`bun test`, so a path a test reads at run time is not checked). A registry
package under
`node_modules` is allowed when the package, or a workspace package it bundles,
lists it in `dependencies`, and so is any package `bun.lock` records beneath
one that is listed; an import of a registry package nobody lists fails. Code
from outside `packages/` reaches a package only through its caller or a folder
it bundles: the hub's
GitHub registry adapter is handed the governed transport of `plugin/`, and the
tests that join the two are in
[tools/packages](../tools/packages/README.md#source-bindings-on-github). No package has its own
`turbo.json`, and the root `workspaces` stays `["packages/*"]`.

## Changing the packages

Run `bun run packages` before pushing (it is part of `bun run gates`). It
selects what the change reaches from the base and the working tree, runs only
that, and compares the evidence with what the change owes. See
[tools/packages](../tools/packages/README.md) for the rules.

`bunfig.toml` sets `linker = "hoisted"`: without it, adding a workspace makes
Bun nest every dependency under an isolated layout, which the tools and the
website build do not expect.

The Turborepo configuration is `packages/turbo.json`, not a `turbo.json` at the
root, and the check names it with `--root-turbo-json`. A root `turbo.json` makes
Biome's undeclared-environment-variable rule report every `process.env` read in
the repository, which only these packages' cached tasks should answer for. To
run turbo by hand: `bunx turbo run build --root-turbo-json=packages/turbo.json`.
