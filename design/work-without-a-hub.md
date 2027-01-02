# Working without a hub: design

**What problem this solves.** Most people who use Jig have no
[hub](../GLOSSARY.md#hub), the optional server that hands out work. The next
release moves the skills' scripts into the `jig` program, and that program
writes to GitHub or a tracker only after it has proven that no hub manages the
target. Almost nobody without a hub can give that proof. An organization would
need a protected [registry](../GLOSSARY.md#binding-registry) with a record for
each repository, and for Linear and Jira no proof exists at all. The published
plugin, `v0.442.6`, has no such check, so the next release would stop work that
goes on today.

With this design a person says once that no hub hands out their work, and `jig`
then works as the published plugin does. A hub's own record still wins over that
answer. The [first publication](releases.md#build-order) waits for it. It belongs
to [item 45 of the plan](plan.md#45-distribution-a-common-setup-entry-point).

The owner decided on 2027-01-02 that the release waits, that the question is
asked once, and that a hub's record wins. A sentence marked **Default** is a
choice the owner has not ruled on by itself. Nothing here is built.

## What is refused today

[Without a hub](../packages/README.md#without-a-hub) describes the check in full.
For somebody who has no hub it comes to this:

| Where they work | Today |
| --- | --- |
| Their own GitHub account, with their own token of the whole `repo` scope | Works, once they have written the operator's file by hand |
| An organization's repository, somebody else's repository as a collaborator, a fork of either, or any repository with a narrower token | Refused, unless the owner keeps a registry with an explicit `unmanaged` record |
| Linear, Jira, or a GitHub project board | Every write is refused. Naming one in the configuration also refuses each GitHub write and push from that checkout |
| Reflections kept in Notion or by a command of the repository's own | Every write to the store is refused |
| A checkout with a remote that is not on github.com, such as a mirror or a local folder | Everything is refused |
| A machine without `~/.jig/harness/registries.json` | Everything is refused. Neither the installer nor `jig doctor` says so |

The check is also weaker than it looks. An owner with a hub and no registry is
[the normal case](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md),
and nobody outside can read such a hub's store. Only an open pull request the
hub made shows it. So the strict proof stops many people who have no hub, and
does not find every hub.

## What a person meets

**Installing.** At a terminal, `jig install` asks whether a hub hands out work
for the account that is signed in and its organizations. Inside a checkout it
also asks about the owners and the tracker that the checkout works with. It lists
them by name, and the person can strike any of them out.

- **No:** `jig` records it for exactly those names and works.
- **Yes:** `jig` records that too. It writes nothing there and says that the work
  goes through the hub.
- **I don't know:** nothing is recorded, and the question says whom to ask:
  whoever set Jig up for the team.

**On GitHub** a person works with every repository of an owner they answered for:
the organization's, a colleague's, a fork. A contributor is asked about the
original's owner only when a write goes there, such as opening the pull request.
**On Linear** the answer is for one team of one workspace, **on Jira** for one
project of one site. Creating, moving and commenting on issues there then works as
before.

**Something new later.** When a write meets an owner or a project nobody was asked
about, `jig` collects every such name of the checkout into one question and says
where it found each: a remote, or the configuration. In a terminal `jig` asks by
itself. In an agent's session the script refuses and hands the skill the
question. The skill puts it to the person and runs the command with their answer.

**Nobody there to ask.** `jig` refuses, writes nothing, and prints the one command:

```sh
jig no-hub github.com/acme linear.app/acme/ENG acme.atlassian.net/APP
```

Arming a drive asks beforehand about everything the drive will write to, so that
it does not stop at night. **Default:** the command is called `jig no-hub`.
`--list` shows the answers and prints the one command that gives the same answers
on another machine. `--forget` takes one back. `jig doctor` shows for the current
checkout what is answered, what is open, and where a hub was found.

**For a whole team on GitHub,** an organization's owner can answer for everybody,
and then nobody is asked. They set the property `jig_authority_registry`, which
`jig` reads already, to `no hub` for all repositories. It counts only when the
organization's owners alone may change it, as today. Only members can see who may,
so for everybody else the value counts as not set, and they answer for themselves.
A space cannot be part of a repository's name, so it never means a registry.
Linear and Jira have nothing that every member can read and only an owner can set.
There a team pastes the command into its setup notes.

**In continuous integration and in containers** the same command is a step before
the first write. It asks nothing and needs the credential the job already has,
which it uses to look the names up. An image can also bring the file along.
**Default:** no environment variable gives the answer, because a checkout's agent
settings can set one.

## How a write is judged

Each write is judged by its own target, on fresh reads, right before it is sent.
The first line that applies decides:

1. **A registry is there:** it decides alone, as today. Its `managed` record
   refuses, its `unmanaged` record allows. One that is named and cannot be read,
   or that says nothing of the target, refuses. For a tracker it is a registry
   that the operator's file names for that workspace or site.
2. **A hub's sign is there:** refused. This is [the sign](#how-a-hub-shows-itself)
   or, in a repository, a hub's mark on an open pull request.
3. **A read fails:** refused for now, and nothing is concluded from it. The
   refusal names a permission that is missing. A conventional registry that
   GitHub answers with `404` is not a failed read.
4. **The organization's property says `no hub`, or this machine's answer does for
   this very target:** sent.
5. **There is no answer:** asked or refused, as above.

So a hub's own record, in a registry or as a sign, wins over every answer.

| Write | Its target |
| --- | --- |
| A GitHub call or a push that says where it goes | The repositories it names, or the remote it pushes to |
| One that does not say | Every GitHub remote of the checkout, and the original of a fork |
| A Linear or Jira call | The team or project of the issue it changes, read from the tracker, or the one it creates the issue in |
| A GitHub project board | The board's owner, and the repository of the item it moves |
| A reflection to Notion or to a command | The checkout's GitHub repositories. No hub takes work from such a store |
| A bug report to Jig itself | None: `jig` files the one issue that the person has read and confirmed, in Jig's own repository |

So a Linear team in the configuration no longer stops a push to GitHub, and
neither does a remote that the write does not go to. A write whose target `jig`
cannot name, and a push to a host other than github.com, are refused.

`jig run` judges every target of a run before it starts, the tracker included, and
each write again. A run that would stop halfway at its tracker had better not
begin.

## Where the answer is kept

The answers live in the file that the
[operator's statement](../packages/README.md#without-a-hub) is in today,
`~/.jig/harness/registries.json`, under the same rules: it belongs to the user,
nobody else can write to it, and it is in no checkout and not below the current
directory. Nothing in `.config/jig.yaml` or anywhere else in a checkout can give
or change an answer. A missing file now means that nobody was asked yet
([#3933](https://github.com/jig-harness/jig/issues/3933)).

Each answer names one target by the stable ID its system gives, with the readable
name beside it: a GitHub owner or a single repository, a Linear organization and
team, or a Jira site and project. So a renamed target keeps its answer, and a new
one that takes over an old name does not get it. **Default:** there is no answer
for everything, and none for a whole workspace or site, because a large company can
have a hub for one project only. An entry of today's `ownersWithoutRegistry` counts as the same
answer. **Default:** an answer does not expire. The next section ends it when a
hub arrives. `jig` changes the file under a lock and replaces it in one step.

`jig no-hub` refuses in a session that Jig started by itself, such as a drive's
pass or dispatched work, as the
[blocker override](../plugin/skills/do-item/references/claim-and-delegation.md#blocker-override)
does for the latter. In any other session `jig` cannot tell whether a person or
their agent typed the command ([what follows from that](#what-can-go-wrong)).

## How a hub shows itself

A mark on an open pull request comes late, and a hub's claim of a GitHub issue
leaves nothing on the issue. So each source a hub works in carries a standing
[sign](../GLOSSARY.md#hub-sign), where everybody who can read the source sees it:

| Source | The sign |
| --- | --- |
| GitHub repository | The label `jig:managed` exists in the repository |
| Linear team | The label `jig:managed` exists in the team. One of the whole workspace does not count, because it would stop every team |
| Jira project | One issue that everybody in the project can see has the label `jig:managed` and says that a hub hands out work here. Jira's labels do not exist by themselves, and a project property needs an administrator |

- **A person makes it when they bind the source. Default.** `bind-source` prints
  the command or the page for it. So neither the hub nor the dispatcher needs a
  new right, and the hub still writes nothing on Jira.
- **No sign, no work.** The hub offers nothing new from a source until its own read
  shows the sign, also after somebody deleted it. What runs goes on, and Health
  says what is missing.
- **On the issue too.** A local write to a Jira issue is also refused while a hub's
  [claim marker](hub-jira.md#claiming) is on it. A local pickup already refuses an
  issue that is in progress or somebody else's.
- **At the end** the person who gives the source back deletes the sign, after the
  last work there. The same helps when a hub is gone for good, and the refusal says
  so.

A sign may stop work and never start it, like the
[mark](hosted-hub.md#who-may-publish). Anybody who can make a label can make one,
and its absence proves nothing.

**When a hub arrives later,** the next local write to that source finds the sign
and is refused. `jig` writes down that the old answer has ended there, for this
team, project or single repository, and the owner's other repositories keep
theirs. Once the sign is gone, the person is asked again. Where `jig` cannot
change the file, as in an image, and where a job gives the answer at each start,
only the sign itself stops the write. A session in the middle of work keeps its
commits and files, and the refusal says that the work now goes through the hub.

**What shows no sign.** The hub and the dispatcher inside the published `v0.442.6`
have none, nor has a hub built from `main` before step 7. The mark finds the latter
once a pull request of it is open. Towards the former a session is as careful as
that release's own sessions are: both heed the claims on an issue and a drive's
ledger on a pull request.

## Which rules this relaxes

| Rule | Today | With this design |
| --- | --- | --- |
| [`OP-ID-11`](hub-protocol/catalog-identity-and-sources.md#op-id-11--modeverify-v-1) | Work is local only after one of three proofs, and a `404` on the registry proves nothing | For a target without a registry, a person's answer and no visible sign of a hub are enough. That is no proof, and the text says so |
| The same, for a target's surroundings | Every remote of the checkout, the configured repositories and a fork's original must be proven for each write | Only what the write itself reaches, and nothing for a bug report to Jig |
| [`OP-WORK-09`](hub-protocol/catalog-host-and-worker.md#op-work-09--localunmanagedrun-v-1) | A local run needs such a proof | It accepts the answer too |
| [Who may publish](hosted-hub.md#who-may-publish) | Local entry points need the proof "for every affected source" | Each write needs it, or the answer, for its own target |
| [ADR-0016, v1.11](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-16--hosted-application-and-managed-mode-v111) | "Uncertainty blocks action" | It blocks where a registry is silent, a read fails or nobody answered. It no longer blocks where a person answered |
| [The registry](../packages/hub/src/core/source-bindings/README.md#the-registry) | A tracker project needs an explicit record | Unchanged inside a registry. Without one, the answer counts |

Not relaxed: a managed worker publishes nothing, a registry that is named decides
alone ([ADR-0035](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)),
every write is checked again, and one hub still does not exclude a second
([#4697](https://github.com/jig-harness/jig/issues/4697),
[#3769](https://github.com/jig-harness/jig/issues/3769)). The third proof, from
the forge's installation data
([#3784](https://github.com/jig-harness/jig/issues/3784)), is no longer needed
for a team without a hub.

## What can go wrong

The check keeps a hub and a person's session from doing the same work twice. It is
no wall against an attacker: the agent holds the person's own credentials and can
call `gh` without `jig`, today as well.

| What | Without a hub | With a hub |
| --- | --- | --- |
| **Two sessions on one item** | As likely as with the published plugin. The [claim](../plugin/skills/do-item/references/claim-and-delegation.md) guards against it, and this changes nothing | Possible where a hub shows no sign, and in the seconds between the check and the write. On Jira a new sign can take minutes to show in a search, so the hub waits until its own search finds it. Costs a second branch and pull request or a doubled comment. Until now an organization and a tracker were safe from this because everything was refused |
| **A wrong answer** | Harmless | With the sign, the first write is refused. Without one it lasts until the hub has a pull request open, and comments on a tracker go on even then. Likely in a large company, where a member may not know |
| **An old answer** | Harmless | The same, until the next write reads the sign. Work that is not published yet may be done twice |
| **A registry this person may not read** | Does not happen | `404` no longer refuses. The sign still shows the hub. An owner with a registry also sets the property to its name, and then `404` refuses |
| **A hostile checkout** | Its remotes or configuration can name a target the person answered for earlier, and a skill then writes there. New for organizations and trackers. The write shows in the person's name. A Notion page or a command that it names as its store is not checked at all, as in `v0.442.6` | The same. It cannot give an answer. A variable in its agent settings can move `~/.jig`, but `jig` starts only from a place that holds a whole installation |
| **An agent that answers by itself,** on its own or because a text told it to | Harmless | The agent could have written with `gh` anyway. The sign still refuses. The skills forbid it, and `--list` shows when each answer was given |
| **A shared machine** | Each account of the system has its own file. People who share one account share its answers | The same |
| **A false or a deleted sign** | Somebody with write access can stop their colleagues' `jig` in one repository or team, and each is asked again after the sign is deleted | Deleting it keeps the hub from new work there until it is back |

## Build order

One pull request for each step. Steps 1 to 6 come before the
[first publication](releases.md#build-order), and no released `jig` holds only a
part of them.

1. **`jig` reads the signs.** Their names live in the protocol package, for the
   hub and `jig` alike. A test for each system shows that a sign refuses whatever
   the person answered. Each read's cost is measured.
2. **The answer for GitHub.** The file's new form, its lock, `jig no-hub`, the
   organization's property, and answers that end. The texts and change notes that
   describe the strict check are corrected here.
3. **Each write names its own target.** The Linear, Jira, board and reflection
   calls say what they write to. GitHub calls and pushes are judged by where they
   go. Trackers, boards and stores stay refused until step 4.
4. **The answer for Linear, Jira, boards and reflections,** in single writes and in
   `jig run`.
5. **Asking.** The installer, the terminal, the skills' texts, arming a drive and
   `jig doctor`.
6. **A rehearsal on clean machines:** a member and an owner of an organization, a
   collaborator, a fork, a token with few rights, Linear, Jira, a board, a CI job
   and a container. Each skill runs once. An independent security review of the
   code goes with it, with a hostile checkout and a false answer.
7. **The hub works only where its sign is,** before the
   [first public hub release](releases.md#build-order). Each source that is bound
   already needs its sign before the upgrade, or its new work waits.

Done when a person without a hub installs `jig`, answers once, and then works in
an organization with Linear or Jira as with `v0.442.6`, and when a hub that is
bound to the same project stops that person's next write.

## Open questions

- **Dropping the question.** Once every supported hub shows the sign, `jig` could
  work without asking wherever it can read that no sign is there. That would end
  the question for everybody and trust the sign alone. To decide after the first
  public hub release.

## Left out

- **An answer that the repository carries.** A fork or a pull request could then
  give it.
- **Registries for trackers** that every participant can find. That stays with
  [#4697](https://github.com/jig-harness/jig/issues/4697).
- **Outside contributors to a repository a hub manages.** They can push to their
  own fork. Opening the pull request through `jig` stays refused, as today.

## Review

Reviewed on 2027-01-02 by an independent agent with fresh context, which looked
for ways past a hub's record and compared the text with the code at
`90a28b6413`. It read the draft before its first commit, `a7eb38669f`, which
already holds the result. Not checked: how Linear and Jira show the sign to
accounts with few rights, and how fast Jira's search finds a new one. The code
needs [a review of its own](#build-order).
