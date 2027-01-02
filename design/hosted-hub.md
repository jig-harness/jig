# The hosted hub

**What problem this solves.** Someone opens a pull request while the
team's dispatchers are offline. A reviewer should see it on their phone,
follow the checks and know what still needs their attention. Today the
[hub](../GLOSSARY.md) [looks up targets from host reports](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/feed-world-load.ts)
and [updates existing cards](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/core/feed-world-overlay.ts).
Even a perfectly current copy of the repository can leave a new pull
request off the page.

The proposal makes the hub the team's primary web and mobile application.
It can show work before anyone starts it and schedule each task when the
evidence calls for it. A drive becomes the recorded history of those
tasks. No agent has to stay alive waiting for review.

This design extends [the hub](control-plane.md) (retired plan item 49), the retired standalone dispatcher (retired plan item 33) and [plan item 42](plan.md). Its chapters cover
[interfaces and integrations](hub-interfaces.md), [data and deployment](hub-data.md),
[reliability](hub-reliability.md) and [verification](hub-verification.md).
The [technology studies](hub-stack/README.md) distinguish the contracts
to carry into implementation from the libraries still under evaluation.
The [hub guide](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md) describes the earlier plugin's service.
For current behavior, see [Hub architecture and access](../docs/architecture/hub.md)
and [Operating the Hub](../docs/runbooks/hub.md). [Later expansion](post-hub.md)
is a proposal of its own.

## What a team chooses

- **Run the local harness.** A person invokes `do-item`, `drive-pr` and
  the other skills directly. Outside managed scope the skills need no
  hub. They keep their own claims, local state and handoff records.
- **Run the hub for automation.** The simplest installation starts the
  application with one [attached dispatcher](../GLOSSARY.md#attached-dispatcher)
  on the same machine. The installer selects the tested packages.
  The operator sees the machine and its health
  in the dashboard and can add remote hosts later. Even one machine
  depends on a working hub for scheduling.

These are two steps, not three levels
([ADR-0016 § v1.17](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-22--two-steps-in-your-session-and-with-a-hub-v117)).
Where the hub runs, on a person's machine or a team's server, and how it
hears of changes for each source, through webhooks at once or by looking on a
schedule, are two separate settings of the second step. A private hub can take
webhooks.
Users read the names of [ADR-0037](../docs/adr/ADR-0037-users-read-jig-the-hub-and-machine.md).

Keep the responsibilities separate inside that installation. The hub
keeps source facts and makes workflow decisions. The dispatcher controls
the machine and its accounts. The harness performs a bounded task.
Supervise the dispatcher separately under its own operating system user,
with private state and credentials. Use the same enrollment checks over
loopback as for a remote host.

The first release runs one [hub instance](../GLOSSARY.md#hub-instance)
per deployment. One instance can serve a person or an organization
with many teams. It keeps its identity when it moves. Start with
[embedded SQLite](hub-data.md#deployment-and-acceptance). Production
PostgreSQL is the first infrastructure priority after cutover.

## What each installation includes

Today [one installer and version](control-plane.md#where-it-lives) keep
the host and hub in step. Each agent tool also caches the server, dashboard
and dispatcher. On 2026-12-16 we summed the file sizes under `plugin/`
selected by the [release filter](../tools/plugin/artifact.ts) at
`v0.441.0`. Each copy carries 30,947,490 bytes. The entire `hub/`
directory, including client code, accounts for only 6.82%. Skill
scripts alone account for 11,366,261 bytes. Move the bulk of skill
execution out of these caches too.

Keep one repository and the current license. Offer one setup that can
install the chosen components together. A package can share a release
with others and still run separately.

| Package | What runs where | Release |
| --- | --- | --- |
| Agent plugin | Skills, prompts, adapters, hooks and minimal launch code inside each agent tool | `v<version>` |
| Local harness [command-line interface](../GLOSSARY.md) (CLI) | Machine installation of `jig` with local skills, worker runtime and a direct hub client | `harness-v<version>` |
| Dispatcher | Supervised on each execution host with the session runtime that M2 ([#3559](https://github.com/jig-harness/jig/issues/3559)) builds (host selection, capacity leases and isolated worker environments), hub client and trusted publisher | Local harness |
| Hub | Server, storage, scheduler and outbound notifications on the team's infrastructure | `hub-v<version>` |
| App | Separately built dashboard served by the hub to a browser or phone. No additional server. | Hub |
| [Integration runtime](../GLOSSARY.md#integration-runtime) | Separately installed poller where it can read sources and submit observations to a private hub | Hub |

One more package, [`packages/protocol`](hub-interfaces.md#one-definition-for-each-message),
is internal to the build. Its schemas, validators and client types follow
the product that owns each interface. It adds no installation or release.

For **local use**, install the harness once and the plugin in each agent
tool. For **automation**, add the hub with its app and one dispatcher.
Expose only the webhook routes senders need. For a **private installation**
add the [integration runtime](hub-interfaces.md#external-sources-and-chat)
with read-only source access and credentials limited to reporting
observations. Each **remote host** adds a dispatcher to its local setup
without installing the server. Each worker is a task invocation.

Split the [current operator commands](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/command.ts) by
where they run. The server package includes an administrative command
for approval, revocation, backup and recovery without any agent tools.
The dispatcher package includes host commands to join, inspect status
and leave without installing server code.

Claude Code and Codex install only the [agent plugin](../docs/adr/ADR-0002-the-plugin-is-its-directory.md)
through their marketplaces. The same boundary applies to future adapters.
Share one installed harness across tools.
The harness works without a marketplace, dispatcher or hub for local work.

The plugin starts the harness through a
[small launcher of its own](../plugin/runtime/standalone-harness.ts).
The launcher takes the program's absolute path from the
[installation record](../GLOSSARY.md#installation-record), which the
harness's installer writes outside every workspace. A caller can also
name the harness by its path, digest, manifest and key. That pins which
installed set the caller expects, and the installation record must name
that same set: the harness reads the record at the handshake and refuses
when there is none or it names another. Nothing else finds a harness. The launcher never searches
`PATH`, a checkout or the plugin cache, never uses a shell and never
downloads code.

Before every start, and without the network, it checks:

- the record, the manifest and the program are real files outside every
  checkout, owned by this user or the administrator and writable by nobody
  else, and every folder above them belongs to this user or the administrator
  and cannot be written by its group or everyone unless its sticky bit
  protects the entries inside it
- the manifest's signature, and the digests of the manifest and the
  program
- the manifest lists this platform, this protocol version and every
  operation the caller and the plugin need
- the program confirms all of it in the
  [handshake](hub-protocol/catalog-host-and-worker.md#op-work-01--harnesshandshake-v-1),
  one bounded request and result over standard input and output

Work then travels the same way, as bounded, versioned messages over
standard input and output. Diagnostics go to standard error.

A missing or incompatible harness stops the command before the harness
receives any work. The command ends with exit code 4, the reason and how
to reinstall the tested set. Checking a file and then running it leaves a
moment in which the file could be replaced, so the folders above it are
checked with it and the program's digest and folders are checked again
right before it starts. The installer keeps the harness's own folder
private to the user; a folder above it that its group or everyone can
write to refuses the start until the person closes it.
[Where the plugin keeps its records](../plugin/RECORDS.md#the-standalone-harness-installation)
gives the form of the record and the manifest.

An upgrade installs only the signed successor of the installed set.
[Releases](releases.md) designs the way back to the set before it.

Still owed:

- **A release.** No `harness-v` release is published. [Releases](releases.md)
  says how one will be built, signed and published.
- **The dispatcher's check.** Before claiming work, check the same
  selected harness against the dispatcher's work order and result
  versions and the chosen agent plugin's required operations. Hold the
  task if either check fails. Record the selection and verify it again
  when invoking the worker.

Build each package with only its needed shared code and generated
[client contracts](hub-interfaces.md#one-definition-for-each-message).
Forbid runtime imports between installations. Move [change areas](../.config/change-areas.yaml),
portability, failure, record and telemetry checks and any
[merge protections](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
with the code. Give each release its own [notes](../docs/adr/ADR-0004-change-notes-released-after-the-merge.md)
and upgrade checks. A dashboard feature releases only the hub. A prompt
edit releases only the plugin. Operator migrations stay separate from
[consumer plugin reconciliation](../docs/adr/ADR-0017-a-repository-records-the-jig-version-it-reconciled.md).

Match one tested set of packages on each machine. Between the hub and its
machines support releases up to 8 weeks apart, hub first
([ADR-0040](../docs/adr/ADR-0040-a-hub-works-with-older-machines.md),
[releases](releases.md#a-hub-and-its-machines)). Record the packages'
independent versions, content digests and [interface versions](hub-interfaces.md#one-definition-for-each-message)
in a signed [release manifest](../GLOSSARY.md#release-manifest). An installation needs only the entries
for its selected components. A new dashboard can reuse the same
dispatcher and integration packages by digest. Check the files that do
the hub's work, with [the plugin copy that `jig` keeps](releases.md#two-copies-of-the-plugin),
locally against the trusted manifest before invocation, even while the
hub is offline. A changed file or stale local binary must stop the
affected command and explain how to reinstall the tested set. A
marketplace update stops nothing by itself. It changes the agent tool's
own copy, which serves a person's sessions and works as long as `jig`
offers the operations it asks for. It must not make a release active for
managed work: the local launcher first verifies the manifest's compatible
harness and plugin pair. An offline installation
keeps its previously verified local mode and refuses only the managed
operations it cannot prove compatible; it can opt in later by installing a
complete tested set. The [rolling upgrade proposal](hub-rolling-upgrades.md)
applies only to a change that the 8 weeks cannot cover.

Back up hub state before migrations. Block an older binary that cannot
read the migrated schema or pending work. Require a proven reverse
migration or the drained restore procedure before using it.

## How it works

![The hub uses source updates to refresh the dashboard and offer tasks to dispatchers. Isolated workers propose changes. Only the trusted host publisher can apply them.](jig-hub.svg)

The [local CLI](hub-interfaces.md#the-local-cli-as-a-hub-client) offers
the same scoped work views, watches and retry requests as the app and
private [Model Context Protocol](hub-interfaces.md#private-tools-and-work-requests)
(MCP) tools. Even with every dispatcher offline, the hub can serve these
clients, record requests and send [signed notifications](hub-interfaces.md#triggering-a-workflow-elsewhere).
Task execution waits for a host.

The [portable core](control-plane.md#the-portable-core-and-its-adapters)
owns the rules behind every interface. Validate inputs at runtime and
declare each operation's dependencies and possible failures in its types.
The [runtime contract](hub-reliability.md) bounds concurrency, cancels
work on timeout, pauses calls to failing dependencies with
[circuit breakers](../GLOSSARY.md#circuit-breaker) and permits retries
only where repetition is safe.

The page reads a private hub endpoint. Event senders need access only
to the webhook path. A fully private installation can use a separate poller
with read-only source access and permission to submit observations for
its assigned scope. It cannot run work or approve writes. That costs
periodic reads and up to a polling interval of added delay when healthy.
Each dispatcher initiates its own connection. A hosted dashboard does
not require an open laptop, an inbound route to a host or a second
dashboard server.

Today a [dispatcher tick](dark-factory-dispatch.md) can operate alone
or use the hub and fall back to direct reads and claims. The proposed
[cutover](#changing-mode-and-recovering-authority) retires both paths.
All automation then runs in [managed mode](../GLOSSARY.md#managed-mode).
See the proposed amendments on
[runtime placement](../docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md),
the [resident dispatcher](../docs/adr/ADR-0013-records-not-a-daemon.md),
[durable requests](../docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md)
and [division of authority](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md).

### One pull request through the system

1. **Open.** With all dispatchers stopped, the hub learns of a pull request
   at head H against base B. It records the source facts and publishes a
   Work row linked to its issue. A tracker priority change moves the row.
   The last session report still shows its own age. The browser applies
   each revision across Work, Merge, Inbox and Health together.
2. **Check.** Every in-scope open pull request discovered through the facts
   route is a candidate, whether or not it has a label. The configured
   `jig:ready` or `jig:converged` label can prioritize its refresh and brings
   the card into view immediately. It says **Checking**
   while evidence is missing. Only the [shared readiness rule](../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)
   can place it in a ready lane, including through the facts route without
   a drive. `converged` describes a drive. `ready` can still mean approval
   or a branch update is due. Neither label grants execution or merge
   permission. Recheck every candidate's threads and other evidence
   within ten minutes, even without a drive. Remove the command and rank
   when evidence expires.
3. **Base moves.** Another merge advances B to C. Invalidate every
   affected comparison as soon as the move is known. Remove the old rank
   and merge command even if H is unchanged. Check visible candidates
   first. While the forge computes the answer, show uncertainty. A
   confirmed conflict for H against C removes the candidate and shows
   the conflict in Work in one revision. A late answer for B cannot
   restore it. A missed event or unobserved push waits for reconciliation.
4. **Resume.** A host reconnects. For a managed drive already authorized
   to run, conflict repair takes the branch ahead of a failed check and
   new review comments. The worker receives H, C and the scoped evidence.
   A successful push produces H2. Discard repairs for H, refresh the
   threads and decide again. No slot waits for H2's checks.
5. **Decide.** A new round needs a person's choice. Their phone resumes
   from its cursor or loads a replacement snapshot. The person confirms
   the exact answer through [browser Send](../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md).
   The hub observes it on the forge. The dispatcher verifies the author,
   question and answer before resuming the affected work. Inbox shows
   one receipt even if the answer arrived twice. A concurrent expiry
   and answer follow the [dashboard's settlement rules](dispatch-dashboard.md).
6. **Finish.** A person merges. The actual merge commit identifies the
   follow-up. Closing without merging removes the open work and starts
   no follow-up. A delayed session report can add history but cannot
   reopen closed work. A separately authorized [webhook](hub-interfaces.md#triggering-a-workflow-elsewhere)
   can notify an external service of the merge even if every dispatcher
   stops. The receiver uses its own permissions to update a tracker.

### What makes work eligible

The hub starts with all in-scope repositories and tracker items. It
joins host execution by stable identifier. Source, observation and last
confirmation times stay separate. Store each change with its replay
record in the same partition transaction. A [REST](../GLOSSARY.md)
snapshot and [viewer feed](../GLOSSARY.md#viewer-feed) serve authorized
rows and removals. A separate host subscription carries changed targets,
kinds and revisions. Each resumes independently. Viewing a card costs
no upstream call.

In the hub's portable core, a deterministic evaluator consumes source changes,
requests, results and due deadlines. Index dependent work by issue, pull
request, branch, decision and run. Every trigger increments the target's
hub-owned pending generation, including a tracker change or deadline that
does not change the pull request's source revision. Mark older eligibility
unclaimable immediately. Read a consistent set of inputs at generation G.
In one partition transaction require G still current and pending, then
write eligibility, blockers, next deadline and any offers, and clear
pending. If the guard fails discard the entire result. Claims recheck
that generation. Combine repeated hints, preserve distinct requests and
decisions and recover pending evaluations on restart.

Use the repository's approved default-branch policy, supplied as
versioned data by its authorized owner host because the hub's current
App cannot read files. Record its commit and digest. Missing, stale or
conflicting policy leaves affected tasks waiting. Recheck it at use.
Apply dependencies, holds, stops, retry budgets and
[overlap rules](overlap-aware-admission.md) before ranking eligible
tasks by declared priority and age. Share turns across repositories.
A newly free slot triggers selection from this inventory. Managed triggers
also create and address the repository-scoped duties formerly reached by the
dispatcher tick: steward and `jig send` work, epic acceptance, notices and
board writes each have a durable target, identity and authorization check.
Those duties survive retirement of timer-based discovery. Local
unmanaged work keeps a thin local scheduler
([ADR-0033](../docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md)).

| One task | Stable identity within its source |
| --- | --- |
| Pick up assigned work | Tracker instance, namespace, item and assignment occurrence |
| Resolve a conflict | Pull request, head and base commits |
| Answer review | Pull request, head and round with a frozen set of thread revisions |
| Repair continuous integration ([CI](../GLOSSARY.md)) | Pull request, head, provider, run and run attempt |
| Follow up | Pull request and actual merge commit |

Qualify pull requests by forge and repository. Keep one authority for
a tracker assignment across repositories.
[Several repository labels](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/sources/served-repo.ts)
can match one item. Hold ambiguous routing for a person. Explicitly
requested work in several repositories creates distinct tasks under
that same authority, which serializes effects on the shared item.

Keep the work identifier on retry and grant a new numbered attempt.
Carry round limits, failures, spend and stop decisions across attempts,
hosts and replacement tasks at their existing drive or stage scope.
Changing an identifier cannot clear a stop. A validated retry request
can ask for another evaluation within that policy. Only the applicable
human decision can lift a human stop.

### What the dispatcher does

A supervised dispatcher records pending changes before
advancing its cursor. It immediately resumes the long poll. No managed
discovery tick or repository-wide wake stands between an answer and its
target. A held connection, a burst of checks and a stalled worker must
each leave acknowledgements, renewals and deadlines free to run.

At invocation the host checks scope, owner or contributor role, local
load, account limits and workspace safety. It chooses the agent, model
and effort under [routing policy](agent-routing.md) and available
[providers](provider-accounts.md), recording the actual choice and
reason. It reserves local capacity, acquires any required
[proposed slot lease](hub-slot-pools.md) and claims the current task.
Refusal releases unused reservations. A pool update can prompt another
try. Capacity grants no authority over work. At cutover the managed
rule supersedes [offline starts](hub-slot-pools.md#outages-recovery-and-policy-changes)
under any pool policy, including for workers.

The hub grants one verified host an attempt against the expected
revision. The host checks current source facts, external claims and
permissions, records launch intent durably and checks authority
[at launch](#who-may-publish). It gives the worker a
[work order](../GLOSSARY.md#work-order) with the goal, attempt, target,
inputs, allowed outputs and a revisioned snapshot. The worker can ask
the host for fresher evidence. A changed prerequisite sends the task
back for evaluation. The agent need never reconstruct the queue or
ledger. Only the host holds execution, hub and pool credentials.

Report exits promptly and retain results locally until acknowledged.
Reconcile launch intent against the runtime after a crash before
restarting. Release a local slot on verified exit. Count uncertain starts
locally until resolved, even when a pool lease expires.
Waiting on checks, capacity or a person requires no
worker. The hub can identify cleanup candidates. Only the host can
verify process exit, workspace identity, locks, unsent records and
local changes before [garbage collection](resource-gc.md).

### Routing facts

The work offer carries no routing facts. The host routes each offer by
the `actionKind` that `work.offered` already carries (`pickup`,
`conflict.resolve`, `review.respond`, `ci.repair` or `followup.execute`)
and by facts it reads from the tracker before it claims:

- the [complexity tier](../GLOSSARY.md#complexity-tier), from the
  item's type, size and flags under the
  [routing rules](../docs/adr/ADR-0009-routes-are-derived-by-rules-as-data.md);
- whether the item is on its epic's [critical path](../GLOSSARY.md#critical-path),
  read from the epic's rendered plan, which records the path and its
  rationale. Priority equal to the epic's is only a cheap approximation: a
  reasoned override, blocker propagation or the Low floor under the
  [priority rule](../plugin/skills/plan-epic/SKILL.md#the-priority-rule)
  of `/jig:plan-epic` can give an off-path child the epic's priority or a
  path child another one, so a host that needs the answer reads the plan;
- program membership, from the program label
  ([ADR-0033](../docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md)).

`work.offered` gains no routing fields at cutover. The account, model
and effort that run the work stay host-local policy: the host chooses
accounts, keeps execution credentials and enforces local policy
([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).

Revisit this when either of two things happens, each with its own remedy:

- Hosts with different account classes decline the same work repeatedly
  (re-offer eligibility after a decline is
  [#3698](https://github.com/jig-harness/jig/issues/3698)). The remedy is a
  routing hint on the offer, such as the class of work a host declares it
  serves.
- Finding the item behind a pull request costs measurable tracker or forge
  calls, because a `pr-branch` target carries the pull request and branch but
  no item identifiers. The remedy is an optional `itemIds[]` field on that
  target.

Before release either remedy is an optional field. After release each is a
field added to a closed message, so it needs
[version negotiation](hub-protocol/README.md#common-schema-and-wire-rules).

### Who may publish

Each source has exactly one place that says which hub works it, its
[source binding](../GLOSSARY.md#source-binding). An owner starts
without a registry: the hub keeps the binding in its own store, and one
command makes it. An owner who wants the rule enforced from outside the
hub adds a registry, at the start or later
([ADR-0035](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)).

**In the hub's store.** Record each binding with the same fields, generations
and links as a registry, so that it can move into one with its history. Each
change is a decision in the hub's [recovery log](hub-storage/README.md). This
excludes nobody outside the hub: neither a second hub nor one
restored from an old backup. So pause every such owner after a restore,
until the operator confirms that no other hub works for it. A confirmation
counts for one [recovery epoch](../GLOSSARY.md#recovery-epoch). While an owner is
paused, read none of its sources, offer no work and admit no merge. Before the
first binding, check that the owner keeps no conventional registry, and refuse if
the forge gives no clear answer.

Detect a second hub where it costs no request. The publisher ends each pull
request it opens with a hidden comment that names its hub. A hub that reads the
mark of another one in a source its own store binds stops that source, until
the operator confirms the owner again. Count only a pull request from a branch the
publisher names, in the repository itself, opened after the binding and after the
last confirmation. This is a detection, not an exclusion: it comes after the
other hub's first publication, and anyone who may edit the pull request can write
or remove the mark. So a mark may stop a source and never start one.

**In a registry.** Once the operator's configuration names a registry for an
owner, only the registry counts for that owner. When it is missing, unreadable
or silent about a source, the hub does not work the source. It never falls back
to its store. One command moves an owner's bindings there. The hub first
records in its store that a registry now decides for this owner, with no work of the
owner open. Then the operator's own process writes the missing versions in one
conditional update. Running it again completes a move that ended between the two.
The hub records the same when a named registry answers with a version that its
store does not hold, for example a transfer to another hub.
That record stays: without the configured registry the owner's sources wait. Only an
explicit command, which warns about what is lost, ends it. The rest of this section describes the registry.

Keep mode history under the repository owner's control at the forge,
outside the default branch, checkout and hub backups. Key it by stable
forge and repository IDs. Require a protected, append-only record whose
first enrollment cannot be removed or hidden by a policy change. One
possible adapter reads an owner-maintained registry in a separate
protected repository with an independently anchored sequence. Discover
the registry from trusted forge configuration, never the checkout.
Verify continuity and current coverage for the repository ID, even
after a rename or transfer. A missing file or denied lookup proves
nothing. Refuse to activate from a registry without these guarantees.

Every entry point, including a fresh clone, checks this record before
publication. A binding in a hub's store is not visible to it. It sees only the
mark on an open pull request, and refuses then. Before that, a person who
works locally in such a repository must know that the hub works there too. A
complete source read proving no enrollment permits local work without a hub. A source that has never allowed managed activation
can establish that fact for its entire namespace. Once enrolled,
require both the record and protected
policy to agree on the pinned hub and [authority generation](../GLOSSARY.md#authority-generation).
Only an owner-authorized removal after a drained transfer to a higher
generation restores local publication. A reverted policy, missing local
enrollment or uncertain history cannot do so.

One local write is allowed beside the hub: filing a new issue, with its parent,
its blockers and the issues it is related to. It starts nothing, because a
person still gives the work to the hub. So it may not carry a label that only a
person sets, such as one that lets the hub pick an issue up. Every doubt
about the binding still refuses it
([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2027-01-02--an-agent-may-file-issues-where-a-hub-manages-the-repository-v126)).

Apply the same rule to every source that can be shared across
[instances](hub-data.md#instance-boundaries). The real source repository
controls its branch writers, even on a pull request opened elsewhere.
The tracker owner controls the binding for a tracker instance,
namespace and stable item ID. Choose one authoritative scope for
each item. Repository links and assignment occurrences cannot create
competing bindings.

The source owner controls the binding. One entry in an existing
protected registry can cover a whole tracker namespace. This needs
neither a dedicated service nor a ledger per item. Serialize the first
activation too. Record one hub instance and generation only if the
last verified state, including absence, still holds.
A losing contender must reread the binding. Before granting work and
again before admitting a launch or write, verify that every affected
binding is current and names this coordinator. Check the bound
generations in the work transaction. Hold on missing, stale or
disputed proof. Local entry points need the same proof of unmanaged
status for every affected source. Where a source cannot be managed,
standalone work requires no hub configuration.

**Proposed, not built:** a local entry point looks for a hub on each target of a
write and refuses when it finds one or cannot check. Without a registry it needs no
proof that there is none. Each source a hub works in carries a visible
[sign](../GLOSSARY.md#hub-sign) for that. A hub that shows none cannot be detected
([working without a hub](work-without-a-hub.md)).

To transfer a binding, close admissions in the old work partition
first. Keep it closed through restart. Drain admitted actions, reconcile
uncertain sends and fence previous publishers at the sources. Only
then may the owner advance the binding and the new instance verify
all required generations before enabling work. A partial transfer or
an unreachable writer whose exclusion cannot be proved keeps work
paused.

Initially each instance keeps one [work partition](hub-data.md#storage-and-retention)
for all coordinated assignments. Keep eligibility, attempts, leases,
stops, retry budgets and publication rights there. Give a shared tracker
item one claim and a source repository and branch one writer, even
across pull requests in different destination repositories.

Serialize replacement, stop and admission there. The transaction
consuming permission checks the current attempt and every interfering
reservation, including the source branch and any shared item. An
uncertain send keeps those reservations. Require a live [owner lease](../GLOSSARY.md#owner-lease)
for owner duties. Hold an operation if its controlling state spans
authorities. Any future split requires a drained transfer that keeps
each such decision in one partition.

The host isolates write credentials from workers. Only its trusted
publisher may apply their proposed changes. Restrict automation at
the forge and tracker to dedicated publisher identities. Exclude old
credentials and prevent agents inheriting a person's login. A local
harness targeting managed work must use the same path. If any automation
can bypass it, refuse activation. Independent human edits remain possible
and invalidate the evidence they change.

Apply one rule to process launches and publication, including pushes,
comments, labels and tracker updates.

1. Recheck authority, permissions, policy, source claims, target revision
   and all facts that gate the write at their sources. Check a decision's
   current occurrence and digest or the reviewed commit for an approval.
   Missing or disputed evidence blocks the effect.
2. Atomically reserve the intended effect in the hub against the
   current generation, live lease, host, attempt, expected
   revision and [idempotency key](../GLOSSARY.md#idempotency-key). Tie the
   key to one intended change across retries. Reject different content.
   Reservation alone authorizes no start or send.
3. **Admission takes effect at the durable hub commit.** Recheck the
   reservation, current authority, lease, stops, evidence revision and
   [enabled grant revision](hub-interfaces.md#changing-access-across-partitions).
   In that transaction consume permission once and record **possibly
   started** or **possibly sent**. Only then return a signed receipt
   bound to the exact operation, host incarnation and one invocation,
   expiring by the earlier lease or evidence deadline. A stop or
   revocation that wins before consumption blocks admission. A later
   stop, revocation or outage blocks further admissions but cannot
   recall that one operation.
4. The trusted adapter needs the authenticated reply in the original
   invocation. On lost acknowledgement, query status for reconciliation
   only. Never reconstruct permission from status or replay it after
   restart. Before local handoff check the binding, deadline, current
   prerequisites and known cancellations. Reject on observed suspension
   or uncertain clock. Durably mark the operation used once before
   invoking the process runtime or transport, with automatic retries
   disabled. A pause after the last local check can still delay this
   admitted operation. Keep it outstanding even if the lease expires.
5. Hold exclusivity until the outcome is known. Reconcile against the
   runtime or source by identifier and intended result. While an earlier
   operation could still take effect, block conflicting work and
   reassignment, even after lease expiry. Require proof that the sender
   cannot resume and the request cannot land before treating absence as
   failure. Escalate uncertainty to a person. A late result can inform
   reconciliation but cannot settle a later attempt.

GitHub does not compare Jig attempts. The reservation prevents another
Jig writer taking over mid-send. It cannot freeze independent edits.
Use source conditions such as an expected branch head on a push.
Decline an operation if an indispensable condition cannot be enforced
at the destination. [Delegated merge](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
retains its certified head, bounded evidence age, dedicated identity
and post-merge check. Only the dispatcher can issue it.

Keep frequent progress in the hub. Record the input revisions, policy,
actor, decision, grant, cost and outcome for each attempt, including
refusals. Preserve external claims and ledger checkpoints for handoff,
stops, decisions, certification and completion. Reducing those records
requires every writer to enforce fencing and every reader to understand
the replacement. Keep human decisions on their existing paths.

### Proving parity before the cutover

For the [cutover milestone](#what-to-review-before-planning-delivery),
inventory the workflows supported by the last full release. For each,
record the installed entry point, inputs, observable result, failure
cases and acceptance evidence. Link it to the equivalent test on the
new packages or an explicit retirement in this design. The
[parity cases](hub-parity/README.md) hold that inventory, its
reproducible cases, the check that every workflow stays mapped and the
[release baseline](hub-parity/README.md#the-release-baseline) that holds
the inventory against each installed full release.

One workflow lies outside that inventory because it never ran from the
plugin: the workspace launcher, which wired an issue tracker's "open in
coding agent" button to a workspace on the machine. This design retires it
explicitly. A session starts through the dispatcher's session runtime or
through `do-item`, never from a tracker button, so the hub line carries
no replacement and no acceptance test for it. The launcher and its
documentation live on `main`.

Build the new packages on the [program branch](../GLOSSARY.md) `hub-1.0`
while `main` stays frozen ([ADR-0033](../docs/adr/ADR-0033-the-hosted-hub-replaces-code-in-place-on-a-program-branch.md)).
Hosts keep running `main`'s frozen release, the last full release, which
stays the only production writer until activation. There must never be two
live writers. Code on `hub-1.0` runs with no production credentials,
writable production paths or delivery routes.

Delete first. Code with no place in the target architecture leaves
`hub-1.0` as soon as kept code no longer imports it, without waiting for its
replacement. First untangling pull requests move the shared modules into
kept code or an internal package, cut the gates' imports of telemetry and
workflow-contract code, re-point the skills, tools and garbage collection
and budget code, and point the parity inventory at the captured release.
Then one deletion pull request per area removes dispatch, the hub service,
send, ask, worker and runtime code, and the dashboard. Waves that rebuild
those parts build against the protocols and read `main`, which keeps the old
code, for reference. Where code has a replacement, [replace it in
place](../GLOSSARY.md): move or rewrite it and delete what it supersedes, with
its tests, carrying their verified coverage into the new homes. Reuse shared
logic through a single build input or implement the new boundary
independently. Keep the delivery tooling working at every step: the gates,
the test runner, change-area resolution, the validation plan, the hub design
verifiers and the protocol chapter generators.

Local unmanaged work stays supported. Keep the local harness, so a person
can still run the skills with no dispatcher and no hub. Rebuild it as a
small local loop that runs the same round tasks the hub would dispatch
(review comments, CI repair and conflict repair), with local records
(mailbox, ledger and lease) and no dependency on the dispatch library. One
round implementation serves both steps, the local loop and the dispatcher with
a hub wherever that hub runs, and only the scheduler differs.

Compare against the captured release, not against old code kept in the
tree. Install it outside the checkout as the
[release baseline](hub-parity/README.md#the-release-baseline) does. Where
a comparison has to invoke it, use a small invocation adapter. Run it only
against isolated test leases. It grants no production authority. For
example, ask the captured harness to propose one conflict repair for
work `w7`, attempt 2, revision 42, head H and base C. Validate that exact
live lease and snapshot at the dispatcher/harness boundary before invocation
(never passing `leaseId` to the worker). Return a proposed patch and
evidence or a typed refusal. A mismatch launches nothing.

Replay the same sanitized histories and clocks through the captured
release and the replacements.
Compare eligible work, blockers, decisions, receipts and intended
effects by identity. Run real launches in disposable workspaces against
test accounts and isolated receivers. Include missed events, revoked
access, duplicate delivery, exhausted quotas, retention expiry and an
older backup restored across a stop or uncertain write. Test the
[package combinations and proofs](hub-verification.md#what-a-change-must-show)
and meet the [load and recovery targets](hub-data.md#deployment-and-acceptance).

Require every supported duty and failure case to have a checked outcome,
zero unexplained differences, zero production effects and no duplicate
sandbox effects. Explicitly expect earlier visibility without host
reports, targeted work instead of discovery ticks and a pause in
automation during outages. No final change removes the old
implementations: each replacement has already deleted what it superseded,
keeping the [verified coverage](hub-verification.md#which-tests-can-go)
and path protections in their new homes. Once the final comparison
before activation has finished, remove the comparison adapter. Preserve the final full release, `main`'s frozen
release, for the drained switch and recovery. Install the actual
replacement packages outside the checkout. Before activation repeat the comparison against
the captured baseline. Record the tested digests and deploy those bytes.

### Changing mode and recovering authority

[Provision a fresh hub](hub-storage/cutover.md) independently of the
plugin database. Initial enrollment requires a verified authority
binding and fresh credentials. A change of publisher also requires
excluding earlier writers, even when no historical data is needed.

For installations switching from earlier automation, announce one outage
with the operator and participating hosts.
Before publication stop automatic updates, including agent marketplace
updates, channel promotion and [plugin updates](../plugin/README.md#automatic-updates).
Retain a verified, pinned offline copy of the full release for revocation,
draining and recovery. Keep the candidate isolated.

Disable new starts. Drain active work and undo [offline owner releases](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md#return-ownership-to-the-hub)
while previous peers can acknowledge revocation. Stop old timers,
launchers and agents. Revoke old credentials and prevent every previous
automation identity from publishing at the sources. Verify this against
the source access rules, grants and outstanding effects. A list of
marketplace installations cannot establish exclusion. A disconnected
writer that might still act blocks the cutover.

Reconcile claims, processes, unsent results, uncertain writes, stops
and retry budgets. Back up the settled state. Prove every outstanding
obligation has a place in the new state or settle it explicitly.
Advance the [authority generation](../GLOSSARY.md#authority-generation)
outside the backup cycle and record the mode change. Only after these
checks may the operator publish the smaller plugin and release the
tested packages. Replace cache launchers with the installed harness.
Verify the manifest, register hosts afresh and rebuild snapshots
before enabling automation. Each participating tool follows a
[release channel](releases.md#how-the-pause-ends) that carries the smaller
plugin for a person's own sessions. For the hub's work the harness
[keeps its own copy](releases.md#two-copies-of-the-plugin). Verify each later
release before atomically replacing the local record, retaining the current
verified set if the update is interrupted.

Never fall back to independent dispatch. Reversing the switch requires
another drained
transfer of the whole installation and a higher generation. Refuse
rollback if prior software cannot represent current obligations or
exclude superseded writers.

Loss of hub contact blocks new admissions. Already admitted operations
remain subject to [reconciliation](#who-may-publish). Keep local results.
Retry with bounded exponential backoff and jitter. Renew leases on
independent deadlines. Timers also serve retries, host silence, local
resource changes, reconciliation and retention. Use [governed calls](../docs/adr/ADR-0021-outbound-calls-are-governed.md)
with explicit costs and deadlines throughout.

Before acknowledging a stop, grant, send, result or other consequential
change, [record it outside the restore set](hub-data.md#storage-and-retention).
After a new or restored database, quarantine grants for at least six
minutes (the five-minute lease plus drain margin). Fence the old
coordinator, advance the generation and reconcile outstanding work and
authority records before resuming. An owner whose bindings are in the hub's
store also waits for [the operator's confirmation](#who-may-publish). Elapsed time proves neither process
exit nor write completion. If authority history is unavailable, stay
paused.

## What would prove it works

- Leave an automatic updater active on a participating machine or
  one earlier writer unfenced.
  Expect publication to wait. After the switch verify no timer can
  invoke a cached dispatcher. Approve a remote host from a server-only
  installation, then leave from that
  host without server code. Give the plugin and dispatcher disjoint
  harness requirements and expect no claim.
- [Test installed copies](../tools/plugin/plugin.test.ts) outside the
  checkout without development dependencies. Run a local skill with only
  the plugin and harness. Require zero hub downloads. Reject server,
  dispatcher, dashboard or full skill implementations in the plugin.
  Measure downloads, installed bytes per agent cache and total machine
  footprint separately, including any fetched history. Skill files outside
  script directories occupy 2,770,398 bytes. Explore a plugin around
  three mebibytes including hooks and launchers. Set a size limit only
  after testing the working package.
  Release a hub-only change and confirm the plugin and harness retain
  their versions and exact bytes. Repeat in the other direction.
  Replace just the harness's own plugin copy with untested bytes, even while
  offline.
  Expect no invocation or claim and a clear reinstall instruction.
  Publish a later release on the channel, then upgrade to it. Interrupt that
  upgrade before the local record changes and expect the prior verified set to
  remain active.
  Run a real older release against a new hub, as
  [releases](releases.md#how-the-protocol-stays-compatible) describes.
- Replay the example with no dispatchers through the conflict. Resume a
  phone after cursor expiry. Expect the same cards as a fresh browser,
  no old merge command and no host required for discovery. Include a
  facts-route pull request with neither `ready` nor `converged` and verify
  that it is refreshed and checked.
- Deliver one answer during a burst of checks. Crash on either side of
  cursor advancement. Expect one effect, zero discovery ticks and no
  scan of unaffected repositories. Measure source delay, hub processing,
  page update and time to eligible launch separately. Delay an evaluation
  until the next generation has committed and cleared pending. Its late
  result must change no offer, deadline, blocker or eligibility.
- Pause a writer after reservation. Revoke its permission and expect no
  send. Instead pause after admission, let the lease expire and resume
  before the local check. Expect refusal. Pause just after that check
  and revoke. Allow at most the one admitted handoff. Lose an admission
  reply and expect no handoff. Lose a reply to the actual send and
  restore an older backup. In every uncertain case block reassignment
  until reconciled. A gap in restored history must prevent any grant.
- Open a fresh clone of a managed repository without enrollment. Refuse
  a direct write. Revert policy to pre-enrollment contents and clone
  again. Require the durable removal record before local publication.
  Allow a never-enrolled repository with verified empty history. Route an issue
  to two repositories. Require either an explicit split with one shared claim
  or a visible hold. Race two destination repositories that share one source
  branch and require one writer. Stop the destination attempt after
  reservation but before consumption. Verify refusal even when the
  source head is unchanged. Repeat with a shared tracker assignment.

## What to review before planning delivery

After the architecture review in stage 1, stage 2 specifies the
[hosted hub communication protocol](hub-protocol/README.md)
([review criteria](hub-interfaces.md#reviewing-the-complete-protocol)),
settling both directions of every operation, its payloads, permissions,
failures and recovery, and how to verify agreement between participants.

Then conduct two focused reviews in parallel.

- **Stage 3a — [Database design](hub-data.md#database-design).**
  See the [storage proposal and feasibility trial](hub-storage/README.md).
  Map one logical schema to SQLite and PostgreSQL. Review the hardest
  operations with a small PostgreSQL feasibility prototype. Assess
  deployment alternatives and define the [benchmark profiles](hub-data.md#benchmark-profiles).
- **Stage 3b — [Dashboard app review](prototypes/relay-dashboard/stage-3-review.md).**
  Walk through the [approved prototype](prototypes/relay-dashboard/README.md)
  on desktop and phone against the [live inventory](hub-data.md#the-live-inventory).
  Revisit Work, Merge, Inbox and Health against the [review scorecard](prototypes/relay-dashboard.scorecard.md).
  Map each view and interaction to its [REST operation](hub-interfaces.md#http-and-reconnects)
  and feed change. Check accuracy, keyboard use and contrast. Test what
  a person can see and do with stale data, a reconnect, revoked access
  or a stopped fleet. Distinguish required fixes from suggested usability
  improvements.

Bring gaps from either review back to the shared contract and its
examples before building the replacements.

## Evidence before generating validators

A pull request may change several times before it merges. Its final
diff cannot tell a team which earlier revision a reviewer checked, how
much a failed attempt cost or when the team committed to the work.
Before generating the shared clients and validators, compare the
[capture boundaries](hub-storage/evidence.md#capture-boundaries) with
the evidence needed for [delivery measurement](hub-delivery-units.md#before-generating-validators),
[review response](hub-managed-review.md#before-generating-validators),
[verification coverage](hub-verification-assessment.md#before-generating-validators)
and [change quality](hub-quality-assessment.md#before-generating-validators).

1. For each fact, name its producer, stable identity, event and observation
   times, revision, access and retention rules, and how to represent gaps.
   Distinguish facts the hub can derive or store locally from those that
   must cross a boundary. Record each decision with the affected storage
   or protocol design, including deliberate deferrals. The
   [fact matrix](hub-storage/fact-matrix.md) holds these decisions.
2. Where a required fact cannot reach the hub, revise the contract before
   generation. Update its catalog, registry, schemas, examples and
   verification matrix together. Check the [recovery rules](hub-protocol/ordering-and-recovery.md)
   and run [the protocol verifier](../tools/design/verify-hub-protocol.ts).
3. Review a worked delivery with a changed scope, a superseded review, a
   retry and a missing bill. Show which results can still be established
   after replay and which must be withheld. Resolve gaps in required facts
   before proceeding.
4. Freeze the reconciled inputs as the
   [contract input set](../GLOSSARY.md#contract-input-set)
   ([`contract-inputs.json`](hub-protocol/contract-inputs.json)) and run the
   [contract freeze gate](../GLOSSARY.md#contract-freeze-gate)
   (`bun tools/design/verify-hub-freeze.ts`). It blocks generation while a
   required fact is deferred, an input changed without regenerating the
   set, a stored record family is unregistered, a required workflow is
   missing, a conflict is open or a
   [review page regression](hub-protocol/page-admission-cases.json) fails.
   A fact the first deployment needs, such as a time only the hub
   observes, cannot be deferred.

This checkpoint concerns evidence available from the first deployment.
The proposed assessment trials run offline. Their results cannot change
permissions, satisfy a required check or authorize a merge. Scoring,
paid reviews and new scheduling authority can wait until after cutover.

### Worked delivery

Suppose an epic first enters Todo at minute 0. At minute 20 the owner
adds a required migration to the original application change. Both
scope revisions survive, with their effective times and the identities
of the required pull requests.

| Minute | Event | Result after replay |
| --- | --- | --- |
| 30 | A reviewer checks the application at head A. A correction produces head B. | The review of A remains in the history. It cannot cover B. |
| 40 | Review of B fails after a charge of $1. The provider reports the same charge twice. | One failed attempt and $1. The duplicate report adds no attempt or cost. |
| 50 | An authorized retry costs $2 and completes review of B. A late report for A arrives. | Two attempts at B cost $3 together. A cannot replace B's evidence. The bill for reviewing A is still missing. |
| 60–80 | The application and migration merge after their required checks, reviews and approvals. | Two distinct merges. Neither review completion nor a delivery score grants merge authority. |
| 90 | Independent acceptance covers the revised scope and the tracker confirms delivery. | One accepted epic. Commitment to acceptance took 90 minutes. Keep the scope change visible. |

A person or the dispatcher under the
[delegated merge policy](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
must act on fresh evidence for each target. Withhold total review
cost and cost per delivered unit while the bill for A is missing.
If the first transition time is unavailable, the duration is unknown
even when the latest tracker state is complete.

### What the examples establish

The [protocol verifier](../tools/design/verify-hub-protocol.ts) checks the
message examples. The proposed [source history](hub-protocol/catalog-identity-and-sources.md#delivery-history)
can carry scope revisions, transitions and actual merge ranges.
The [work result](hub-protocol/catalog-host-and-worker.md#op-host-07--workresult-v-1)
can carry check receipts and charge claims. Neither optional report
guarantees complete history.

The [SQLite replay](hub-storage/evidence.md#replay-example) folds the
whole worked delivery into fresh storage, in arrival order, reversed,
shuffled and twice. With verified attribution it establishes the two
scope revisions, the review history that cannot cover B, review
coverage bound to each pull's own head, one charge per duplicate report,
two attempts at B for $3, two merges with the checks observed by each
merge and the 90-minute duration. It withholds the total and the cost per delivered unit while
the bill for A is missing and the failed attempt's report is partial.
Variations drop the first transition, the second merge, the acceptance
and each check observation, and each withholds only the measures that
need it. The [fact matrix](hub-storage/fact-matrix.md) lists the facts with
no field or column today. The contract input set records each Deferred
row with the measure it withholds and the step (`settledBy`) that settles
it; an Unsupported row names the measure it withholds and remains
unsupported until an authorized producer exists. Require implementation
tests for adapter trust, real source coverage, revocation and interrupted
replay before trusting such results.

## Build order

Each step depends on the preceding step. The work within a step can
proceed in parallel where the table identifies separate tracks.

| Step | Work and completion condition |
| --- | --- |
| Foundations | Land the reviewed designs and shared contract together. Then check [isolated package builds](hub-verification.md#how-to-build-and-release) and record [workflow parity](#proving-parity-before-the-cutover) cases in parallel. Include both clean startup and exclusion of overlapping writers. |
| Evidence review | Verify the [capture boundaries and worked replay](#evidence-before-generating-validators) against the shared contract. Check summary-only and paged review responses. Record unsupported measurements and block any missing required workflow. Complete when the [contract freeze gate](../tools/design/verify-hub-freeze.ts) passes and reports the [contract input set](hub-protocol/contract-inputs.json) snapshot identifier. |
| Shared contracts | Generate validators and clients for each audience while independently modeling interleavings and proving the [safety rules](hub-verification.md#which-rules-to-prove). Replay those cases against each implementation as it arrives. |
| Authority | Build SQLite decisions, the independent recovery log and replay controls alongside enrollment, grants and extraction of the standalone harness. Exercise recovery before accepting live state. |
| Live state | Build source intake, Work and Merge projections and authorized feeds. Compare [read models](hub-storage/README.md#choosing-a-snapshot-representation) on both engines before settling the physical layout. In parallel capture the original measurements and attribution. |
| Execution and Relay | Exercise scheduling, launch, publication and reconciliation while building Work, Merge, Inbox and Fleet Health against the same feeds. Verify current grants across both paths. |
| Rehearsal | Exercise parity, release, clean startup, exclusion, live devices, load and recovery against the same signed candidate. |
| Activation | Require operator authorization and the [mode change checks](#changing-mode-and-recovering-authority). Start with an independent instance and enable automation only where it holds exclusive authority. |
| After activation | Prioritize PostgreSQL and verified transfer of the hosted hub's own state. Plan organization features, [score calibration](hub-delivery-units.md#calibrating-the-score), [managed review](hub-managed-review.md#build-order) and the [verification](hub-verification-assessment.md#build-order) and [quality](hub-quality-assessment.md#build-order) trials separately. |

The [cutover](#proving-parity-before-the-cutover) requires the
[signed, tested package set](#what-each-installation-includes) to
pass the recorded acceptance cases for every currently supported
workflow across products except explicit retirements. It must also
deliver the new dashboard working against live data on desktop and
phone. Required safety, freshness and recovery checks apply from the
first deployment.

Keep [evidence that cannot be reconstructed](hub-data.md#measurement-and-comparison)
from the start, within access and retention limits. Group additional
capabilities in a separate post-cutover epic. Reserve a dedicated
[analytics design session](hub-data.md#seeing-where-the-work-went)
for comparing effort, cost and quality, exploring the underlying
evidence and exporting permitted data.

## Review

On 2026-12-16 independent Codex reviewers examined the architecture,
data and integrations at `dd1c23b6ae8711755080ae4415d1893c2b1bfd05`.
The architecture reviewer examined the revised design, including
registration and reliability, at `e985e886e365e469a349481667fbf0324c2591e2`.
An independent Codex reviewer examined installation, release and
upgrade boundaries at `348c9ec16bdc81f81a4f547c7c16f29941c8e672`.
Independent Codex reviewers examined the cutover, authority boundaries
and verification approach at `ba3b5200c86f4a4edf6d854e2c7ac154d6790fe1`.
An independent Codex reviewer examined instance boundaries,
storage choices and the transition between engines at
`47c1ebea823d8a2d5eb3b4a33b732b4cf49ca7cb` on 2026-12-16.
On 2026-12-17 an independent Codex reviewer examined the evidence and
generation boundaries at `f5df65f6b0ddb20f248889a9456ebc41b3bcef22`.
Implementation planning remains outside this review.
