# Working without a hub: design

**What problem this solves.** Most people who use Jig have no
[hub](../GLOSSARY.md#hub), the optional server that hands out work. The next
release moves the skills' scripts into the `jig` program, and that program
writes only after a proof that no hub manages the target. Almost nobody without
a hub can give that proof. An organization would need a protected
[registry](../GLOSSARY.md#binding-registry) with a record for each repository,
and for Linear and Jira no proof exists. The published plugin, `v0.442.6`, has no
such check, so the next release would stop work that goes on today.

**The rule.** Before every write, `jig` looks for a hub on each target of that
write. If it finds one, it refuses. If it cannot check, it refuses. If it finds
none, and the check has provably seen the target, it writes. There is no question
and no setup.

**The accepted limit.** A hub that shows no sign cannot be detected. The likely
harm is duplicate work: a person's session and the hub work on the same item.

The owner decided this rule on 2027-01-02, and that the
[first publication](releases.md#build-order) waits for it. A sentence marked
**Default** is a choice the owner has not ruled on by itself. Nothing here is
built, except that an agent may
[file issues](#filing-issues-beside-a-hub) in a repository that a hub manages. The
design belongs to
[item 45 of the plan](plan.md#45-distribution-a-common-setup-entry-point).

## What a person meets

| Where they work | Today on `main` | With the first publication |
| --- | --- | --- |
| Their own account on github.com | Works after they write `~/.jig/harness/registries.json` by hand | Works |
| A repository of an organization or of somebody else, or a fork | Refused, unless the owner's registry says `unmanaged` | Works |
| A Linear team their credential can see | Refused, and it also stops every GitHub write from that checkout | Works |
| Reflections in Notion or through the repository's own store command | Refused | Works (**Default**) |
| A Jira project | Refused, as Linear is | Refused, until [its own step](#build-order). GitHub writes from that checkout work, in every skill that does not need the tracker |
| A GitHub project board | Refused, as Linear is | Refused, until later (**Default**). GitHub writes as with Jira |
| GitHub Enterprise and every other host | Refused | Refused |
| A repository or team where a hub shows itself | Refused, except for filing issues on GitHub | The same |

A job in continuous integration and a container work in the same way, with the
credential they have. `jig doctor` shows for the current checkout what the check
finds, so a person can see it before the first write.

A refusal names the target and the reason: a hub is there, something could not be
read, or `jig` cannot yet write there. For a missing permission it names the
permission.

## The check

Each target of a write is judged on fresh reads, right before the write is sent.
Any one of these shows a hub:

1. **A registry.** One that the organization's property
   `jig_authority_registry` names, the owner's `.jig-hub-authority`, or one that
   this machine's `registries.json` names. It is
   [judged as today](../packages/README.md#without-a-hub): a record that says
   `managed` refuses, and so does a registry that is broken or cannot be read.
2. **The sign:** the label `jig:managed`
   ([where it is](#how-a-hub-shows-itself)).
3. **A hub's mark** on one of the newest 100 open pull requests of a repository.

**A named registry is never passed over.** When the property has a value, `jig`
must be able to read the registry, and to see that only the organization's owners
may set the property. A collaborator, or the token of a CI job, often can do
neither, and is then refused. When the property itself cannot be read, that
refuses too.

**No setup.** `registries.json` is optional. It only names a registry that nothing
at the forge names, and a file that is there but cannot be trusted or read
refuses. A list `ownersWithoutRegistry` in it has no effect.

**"No sign" must not mean "cannot see".** GitHub gives the same `404` for a label
that does not exist and for a repository that the credential may not see. So:

- The check reads with the credential that will write. A push can use a key
  that reads nothing, so there it uses the person's GitHub credential.
- One answer holds both the target itself, by its stable ID, and the label or its
  absence. On GitHub that is one GraphQL request for the repository and its label.
  On Linear it is one for the team and its labels.
- An answer without the target, with any error in it, or cut short, refuses.
  Linear shows an application's token the public teams only, so a write to a
  private team with such a token is refused.

A conventional registry that GitHub answers with `404` counts as not there. It may
be one that this credential cannot see. An owner with such a registry sets the
property, which everybody who can read the repository sees, and the sign shows the
hub as well.

`jig run` checks the repositories it can name before it starts, and each write
again. Where the configuration names a tracker or board that `jig` cannot write to
yet, a skill that writes to the tracker, such as `do-item`, refuses at the start and
says why, because it would stop halfway. Every other skill starts, and only a write
to that tracker is refused. A Linear team in the configuration is checked at the start
by the skills that write to it. A hub's own agents publish nothing by themselves, as today.

### Filing issues beside a hub

This comes before the check for a sign. In a repository on GitHub that a hub
manages, `do-item tracker create` may
[file one issue](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2027-01-02--an-agent-may-file-issues-where-a-hub-manages-the-repository-v126)
within the limits that are built
([#5891](https://github.com/jig-harness/jig/issues/5891)). So a registry's record,
a sign or a mark does not stop that one act. It only brings in those limits. When
the check fails, nothing is filed. The same for Linear and Jira is
[later work](#left-out).

**Default:** a bug report to Jig itself also goes ahead. It is the one issue that
the person has read and confirmed, in Jig's own repository, where a hub works.

## What a write's targets are

Nothing in a text may choose the target. Today `jig` reads a command line without
knowing which words are values. It takes an address that is the value of `--body`
for a target, and also a title such as `--repo=me/free`. That is harmless only
while the checkout's own repository is always checked too.

| Write | Its targets |
| --- | --- |
| A `gh` command with an explicit `--repo`, a REST call with the repository in its path, or a GraphQL call with node IDs | Every repository that it names or that its IDs belong to. Only these three leave out the checkout's repository |
| Any other `gh` command | Every remote of the checkout, the original of a fork, the repository `GH_REPO` names, and any address given in place of a number |
| `git push` | The same, and the remote or address it pushes to |
| A Linear call | The team of every issue, comment, relation and attachment it names, and every team it names itself |
| A reflection to Notion or to a store command | The checkout's repositories. No hub takes work from such a store |

**Command lines are read by a table.** It lists each `gh` command that may write,
its flags, and which of them take a value. A flag's value is never read as a flag or
a target. A command or a flag outside the table refuses, and so does a request whose
targets cannot be read.

**Refused by name,** because their second target is easy to miss:

- `gh issue transfer`;
- every write to a project board: `gh project`, a flag such as `--project` or
  `--add-project`, and the GraphQL calls for boards;
- a push that also pushes submodules, by its option or by git's settings
  (`push.recurseSubmodules`, `submodule.recurse`).

**A tracker write can touch two teams.** A relation touches the teams of both
issues, a parent the teams of parent and child, and a move the old team and the new
one. Each is checked. Some calls carry only the ID of a comment, a relation or an
attachment. Linear is then asked first which issues and teams it belongs to. If
it does not say so for every ID, the write is refused. An upload names the issue it
is for, or is refused.

## How a hub shows itself

A hub may keep its bindings
[in its own store](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md),
which nobody else can read, and its mark on a pull request comes late. So each
source that a hub works in carries a standing [sign](../GLOSSARY.md#hub-sign),
where everybody who can read the source sees it:

| Source | The sign |
| --- | --- |
| GitHub repository | The label `jig:managed` exists in the repository |
| Linear team | The label `jig:managed` exists in the team itself. A label of the whole workspace is no sign |
| Jira project | To be settled by [its test](#build-order). Jira has no labels without an issue, so one issue that everybody in the project can see would carry it |

- **A person makes it,** when they bind the source (**Default**). So the hub needs
  no new right.
- **No sign, no work.** From the first public hub release on, a hub offers nothing
  new from a source until its own read shows the sign, also after somebody deleted
  it. What runs goes on, and Health says what is missing.
- **At the end** the person who takes the source away from the hub deletes the sign,
  after the last work there. The same helps when a hub is gone for good, and the
  refusal says so.

Like the [mark](hosted-hub.md#who-may-publish), a sign may stop work and never
start it. Anybody who can make a label can make one or remove it.

**Hubs that already run show no sign.** So nobody uses the new `jig` on a source of
a running hub before the label is there. That is
[a step of its own](#build-order), with a check.

## Which rules this relaxes

| Rule | Today | With this design |
| --- | --- | --- |
| [`OP-ID-11`](hub-protocol/catalog-identity-and-sources.md#op-id-11--modeverify-v-1) | Work is local only after one of three proofs | Without a registry it is enough that the check saw the target and found no hub. That is no proof, and the text says so |
| The same, for a missing conventional registry | Its `404` proves nothing | It counts as not there. A registry that the property names still refuses |
| [`OP-WORK-09`](hub-protocol/catalog-host-and-worker.md#op-work-09--localunmanagedrun-v-1) | A local run needs such a proof, for every remote and every repository in the configuration | It needs the check, for the targets of each write |
| [Who may publish](hosted-hub.md#who-may-publish) | Local entry points need the proof "for every affected source" | They need the check for it |
| [ADR-0016, v1.11](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-16--hosted-application-and-managed-mode-v111) | "Uncertainty blocks action" | A check that fails blocks. That a hub might be there without a sign does not |
| [The registry](../packages/hub/src/core/source-bindings/README.md#the-registry) | A tracker project needs an explicit record | Only where a registry for that tracker is named |

Not relaxed: a managed worker publishes nothing, every write is checked again, and
nothing here excludes a second hub
([#4697](https://github.com/jig-harness/jig/issues/4697)). The proof from the
forge's installation data ([#3784](https://github.com/jig-harness/jig/issues/3784))
is no longer needed for a team without a hub.

## What can go wrong

The check keeps a hub and a person's session from doing the same work twice. It is
no wall against an attacker: the agent holds the person's own credentials and can
call `gh` without `jig`, today as well. Without a hub the first two rows cannot
happen.

| What | How likely, and what it costs |
| --- | --- |
| **A hub shows no sign** | Possible for a hub built from `main` whose operator left out the label, also when binding a further source, for the hub and the dispatcher inside `v0.442.6`, and after somebody deleted the label. It costs a second branch and pull request, or a doubled comment. The [claim](../plugin/skills/do-item/references/claim-and-delegation.md) on an issue often stops the second session earlier |
| **The sign appears between the check and the write** | Seconds. One write goes through, and the next one is refused |
| **A registry that is hidden from this person,** with no property and no sign | Rare, and then the hub is not found |
| **A hostile checkout** | Its remotes can lead a write without an explicit repository to any place the person may write to, and its configuration can name a Notion page or a command as its store. New for organizations and trackers. The write shows in the person's name |
| **A false sign** | Somebody who may make labels can stop their colleagues' `jig` in one repository or team, until the label is deleted |
| **A narrow token** | More refusals than necessary, each with the permission that is missing |

## Build order

**Before the first publication**

1. **Targets of each write** (one pull request). The table for command lines, the
   three refusals by name, and the teams of a Linear call. Until step 3 the
   checkout's repository is always checked too, so nothing is allowed yet that is
   refused today.
2. **The label on every source of a running hub** (no pull request). Whoever
   operates a hub does this, for the maintainers' own hub that is the owner. They take the
   list from `bind-source … list`, make the label in each repository and team,
   and read each one back with a credential that is not the hub's. Done when no
   source on the list is without it. Step 3 merges only after this, because the
   maintainers also run builds from `main`. From then until step 5 the operator makes
   the label before they bind a further source, since the hub does not check it yet.
   `packages/hub/README.md` says so from step 3 on, and the whole list is read again
   in step 4 and right before the daily run is turned on.
3. **The check** (two pull requests: GitHub, then Linear with Notion and the store
   command). One shared name for the label, `jig doctor`'s line, and each read's
   cost. They correct `packages/README.md`, the skills' texts and the waiting change
   notes that describe the strict proof. The release note tells whoever runs a hub to
   make the label before anybody there installs `jig`.
4. **A rehearsal and a security review** (no pull request, except for repairs). On
   clean machines: a member of an organization, a collaborator, a fork, a token with few
   rights, Linear with a person's key and with an application's token, a CI job and a
   container. `jig doctor` has to show the hub for every source from step 2, and one
   write for each kind of source is tried there and refused. An independent reviewer reads the code, with a hostile
   checkout and hostile texts.

**Before the [first public hub release](releases.md#build-order)**

5. **No sign, no work** (one pull request). `bind-source` prints how to make the
   sign, and the hub offers nothing new without it.

**Later**

6. **Jira** (one pull request, after a test). An account with few rights has to see
   either the sign or an error, and never an empty answer for a project that is
   hidden from it. The test also measures how soon Jira's search shows a new sign.
7. **Project boards** (one pull request).

Done when a person without a hub installs `jig` and works in an organization on
github.com and with Linear without any setup, and when a session of theirs is
refused in every source that a hub works in.

## Left out

- **Agents that file issues in a Linear or Jira project that a hub manages.**
- **Registries for trackers** that every participant can find. That stays with
  [#4697](https://github.com/jig-harness/jig/issues/4697).
- **Outside contributors to a repository that a hub manages.** From a checkout whose
  remotes include it, a push or a pull request through `jig` stays refused, as
  today.

## Review

An independent security review on 2027-01-02 compared this design with the code.
The text holds its findings. Not checked: how Linear shows the label to each kind of
credential, and everything about Jira. The code needs
[a review of its own](#build-order).
