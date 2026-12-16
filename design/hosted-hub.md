# The hosted hub

**What problem this solves.** Someone opens a pull request while the
team's dispatchers are offline. A reviewer should see it on their phone,
follow the checks and know what still needs their attention. Today the
[hub](../GLOSSARY.md) [looks up targets from host reports](../plugin/hub/core/feed-world-load.ts)
and [updates existing cards](../plugin/hub/core/feed-world-overlay.ts).
Even a perfectly current copy of the repository can leave a new pull
request off the page.

The proposal makes the hub the team's primary web and mobile application.
It can show work before anyone starts it and schedule each task when the
evidence calls for it. A drive becomes the recorded history of those
tasks. No agent has to stay alive waiting for review.

This design extends [plan items 33, 42 and 49](plan.md). Its chapters cover
[interfaces and integrations](hub-interfaces.md), [data and deployment](hub-data.md)
and [reliability](hub-reliability.md).
The [hub guide](../plugin/hub/README.md) describes the released service.
The proposal changes no installed behavior.

## What a team chooses

- **Run the local harness.** A person invokes `do-item`, `drive-pr` and
  the other skills directly. Outside managed scope the skills need no
  hub. They keep their own claims, local state and handoff records.
- **Run the hub for automation.** The simplest installation starts the
  application with one [attached dispatcher](../GLOSSARY.md#attached-dispatcher)
  on the same machine. The installer selects compatible versions.
  The operator sees the machine and its health
  in the dashboard and can add remote hosts later. Even one machine
  depends on a working hub for scheduling.

Keep the responsibilities separate inside that installation. The hub
keeps source facts and makes workflow decisions. The dispatcher controls
the machine and its accounts. The harness performs a bounded task.
Supervise the dispatcher separately under its own operating system user,
with private state and credentials. Use the same enrollment checks over
loopback as for a remote host.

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
install compatible components together. A package can share a release
with others and still run separately.

| Package | What runs where | Release |
| --- | --- | --- |
| Agent plugin | Skills, prompts, adapters, hooks and minimal launch code inside each agent tool | `v<version>` |
| Local harness [command-line interface](../GLOSSARY.md) (CLI) | Machine installation of the `jig` executable, skill implementations and worker runtime | `harness-v<version>` |
| Hub | Server, storage, scheduler and outbound notifications on the team's infrastructure | `hub-v<version>` |
| App | Separately built dashboard served by the hub to a browser or phone. No additional server. | Hub |
| Dispatcher | Supervised on each execution host with workspace launcher, hub client and trusted publisher | Hub |
| [Integration runtime](../GLOSSARY.md#integration-runtime) | Separately installed poller where it can read sources and submit observations to a private hub | Hub |

For **local use**, install the harness once and the plugin in each agent
tool. For **automation**, add the hub with its app and one dispatcher.
Expose only the webhook routes senders need. For a **private installation**
add the [integration runtime](hub-interfaces.md#external-sources-and-chat)
with read-only source access and credentials limited to reporting
observations. Each **remote host** adds a dispatcher to its local setup
without installing the server. Each worker is a task invocation.

Split the [current operator commands](../plugin/hub/command.ts) by
where they run. The server package includes an administrative command
for approval, revocation, backup and recovery without any agent tools.
The dispatcher package includes host commands to join, inspect status
and leave without installing server code.

Claude Code and Codex install only the [agent plugin](../docs/adr/ADR-0002-the-plugin-is-its-directory.md)
through their marketplaces. The same boundary applies to future adapters.
Share one installed harness per compatible version across tools.
The [current launcher](../plugin/runtime/launcher.ts) resolves back into
the plugin. At cutover retire that route. Find the standalone executable
by an explicit trusted absolute path or a record written by its installer
outside the workspace. Launch it without a shell or a search on `PATH`.
Check its version and capabilities against the plugin's supported range.
Exchange bounded, versioned requests and results over standard input
and output. Explain missing or incompatible tools with the install or
upgrade command. Never search the checkout or download code on invocation.
The harness works without a marketplace, dispatcher or hub for local work.
Before claiming work, check the same selected harness against the
dispatcher's work order and result versions and the chosen agent
plugin's required operations. Hold the task if either check fails.
Record the selection and verify it again when invoking the worker.

Build each package with only its needed shared code and generated
[client contracts](hub-interfaces.md#one-definition-for-each-message).
Forbid runtime imports between installations. Move [change areas](../.config/change-areas.yaml),
portability, failure, record and telemetry checks and any
[merge protections](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
with the code. Give each release its own [notes](../docs/adr/ADR-0004-change-notes-released-after-the-merge.md)
and upgrade checks. A dashboard feature releases only the hub. A prompt
edit releases only the plugin. Operator migrations stay separate from
[consumer plugin reconciliation](../docs/adr/ADR-0017-a-repository-records-the-jig-version-it-reconciled.md).

After the [one cutover](#changing-mode-and-recovering-authority), upgrade
and roll back compatible releases independently. Promotion publishes a
compatibility floor for the plugin--harness pair and refuses a marketplace
update that would leave an installed host outside it. An update either retains
one compatible harness, or pins the old plugin and installs the compatible pair
as one transition; it never strands local skills between independent releases.
Negotiate supported
operations across the [60-day window](hub-interfaces.md#one-definition-for-each-message).
The hub release lists compatible package versions and content digests.
Reuse unchanged dispatcher and integration packages. A new dashboard
needs no remote host upgrade while its required operations still work.
Back up hub state before migrations. Block an older binary that cannot
read the migrated schema or pending work. Require a proven reverse
migration or the drained restore procedure before using it.

## How it works

![The hub uses source updates to refresh the dashboard and offer tasks to dispatchers. Isolated workers propose changes. Only the trusted host publisher can apply them.](jig-hub.svg)

The hub can also accept [requests from private tools](hub-interfaces.md#private-tools-and-work-requests)
and send [signed notifications to approved integrations](hub-interfaces.md#triggering-a-workflow-elsewhere)
while every dispatcher is offline.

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
does not change the pull request's source revision. An evaluation records the
generation it observed and may clear pending only when that same generation is
still current. Combine repeated hints, preserve distinct requests and
decisions.
Persist eligibility, blockers and next check time in the responsible
partition. Recover pending evaluations on restart.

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
The cutover retires only the timer-based discovery path, not those duties;
local unmanaged work keeps its existing direct path.

| One task | Stable identity within its source |
| --- | --- |
| Pick up assigned work | Tracker instance, namespace, item and assignment occurrence |
| Resolve a conflict | Pull request, head and base commits |
| Answer review | Pull request, head and round with a frozen set of thread revisions |
| Repair continuous integration ([CI](../GLOSSARY.md)) | Pull request, head, provider, run and run attempt |
| Follow up | Pull request and actual merge commit |

Qualify pull requests by forge and repository. For a pickup use a
single tracker partition for that assignment across repositories.
[Several repository labels](../plugin/dispatch/lib/sources/served-repo.ts)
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

The hub grants one compatible host an attempt against the expected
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

### Who may publish

Every entry point, including a fresh clone, reads the operator's protected
default-branch policy by stable forge and repository identifiers. For
managed work it binds the repository to one pinned hub identity and
[authority generation](../GLOSSARY.md#authority-generation). A successful
source read confirming an authoritative unmanaged record permits local work.
That record is either a repository never enrolled, or a durable,
owner-authorized removal record created only after the same drained transfer
and higher authority generation required for reversing managed mode. A missing
enrollment, restored host, unreadable policy or conflicting generation cannot
remove a binding. Refuse automated actions until the discrepancy is resolved.

The hub serializes attempts by work identifier and grants at most one
writer per source repository and branch, including across pull requests.
The source repository's partition owns that branch reservation, and permission
consumption checks it in the same transaction as the grant. Thus two pull
requests in different destination repositories still contend for one shared
source branch; an uncertain earlier send retains the reservation until it is
reconciled. Conflicting tasks wait. Keep a single authority for each branch.
If a fork or shared branch would cross independent authorities, refuse
automated publication. Require a live [owner lease](../GLOSSARY.md#owner-lease)
as well for repository owner duties.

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
3. At the final handoff to the process runtime or outbound transport,
   the trusted adapter revalidates the inputs and atomically consumes
   one bounded, single-use permission at the hub. Compare the
   [enabled grant revision](hub-interfaces.md#changing-access-across-partitions)
   inside that same transaction. Record **possibly
   started** or **possibly sent** durably before releasing the operation.
   Consumption is irrevocable admission for that one handoff: the adapter may
   consume only at a fence that immediately hands bytes or starts the process.
   A revocation, stop or lost contact after consumption cannot retract that
   first effect; it blocks later effects and requires reconciliation. If the
   adapter cannot make that fence atomic, it must not consume permission.
   Bind permission to this exact operation and expire it no later than
   the lease or evidence deadline. Suspension before handoff invalidates
   unused permission. Resumption requires fresh admission. Require the
   adapter to reject late handoffs even after a pause or restart. If
   the adapter cannot enforce this, refuse the operation. Use
   source conditions such as an expected branch head where available.
4. Hold exclusivity until the outcome is known. Reconcile against the
   runtime or source by identifier and intended result. While an earlier
   operation could still take effect, block conflicting work and
   reassignment, even after lease expiry. Require proof that the sender
   cannot resume and the request cannot land before treating absence as
   failure. Escalate uncertainty to a person. A late result can inform
   reconciliation but cannot settle a later attempt.

GitHub does not compare Jig attempts. A preflight check alone leaves a
race. The reservation prevents another Jig writer taking over mid-send.
It cannot freeze unrelated source changes. Decline an operation requiring
an atomic condition its destination cannot enforce. [Delegated merge](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
retains its certified head, bounded evidence age, dedicated identity
and post-merge check. Only the dispatcher can issue it.

Keep frequent progress in the hub. Record the input revisions, policy,
actor, decision, grant, cost and outcome for each attempt, including
refusals. Preserve external claims and ledger checkpoints for handoff,
stops, decisions, certification and completion. Reducing those records
requires every writer to enforce fencing and every reader to understand
the replacement. Keep human decisions on their existing paths.

### Changing mode and recovering authority

Schedule downtime for a single breaking cutover. Stopping the line
avoids running two schedulers or maintaining a compatibility layer.
Before publishing the smaller plugin, [freeze the old channels](../docs/adr/ADR-0004-change-notes-released-after-the-merge.md).
The [scheduled updater](../plugin/README.md#automatic-updates) runs before
dispatch and cleanup. An untouched installation must keep its full
package, including the commands needed to drain work and revoke access.
Retain a verified copy locally. Pin any installation following a moving
source branch to a full release before updating that checkout.

The repository operator and hub must agree on scope and one coordinator.
Disable starts, undo [offline owner releases](../plugin/hub/README.md#return-ownership-to-the-hub)
while the previous peers can acknowledge revocation, then stop previous
timers, launchers and agents. Revoke obsolete credentials and drain
outstanding effects. Reconcile claims, running processes, unacknowledged
results, retry budgets and stops before transfer. Block
on missing evidence. Advance a durable [authority generation](../GLOSSARY.md#authority-generation)
outside the database backup cycle. Only then switch every agent tool
to the new channels and replace cache launchers with the installed
harness. Install compatible peers together,
enroll against the pinned identity and rebuild snapshots. Refuse mixed
generations. This cutover alone waives the [protocol overlap window](hub-interfaces.md).
Reversing the cutover requires the same drained transfer of the entire installation
and a higher generation. Refuse rollback if prior software cannot safely
represent active work.

Loss of hub contact stops new launches and writes. Keep local results.
Retry with bounded exponential backoff and jitter. Renew leases on
independent deadlines. Timers also serve retries, host silence, local
resource changes, reconciliation and retention. Use [governed calls](../docs/adr/ADR-0021-outbound-calls-are-governed.md)
with explicit costs and deadlines throughout.

Before acknowledging a stop, grant, send, result or other consequential
change, [record it outside the restore set](hub-data.md#storage-and-retention).
After a new or restored database, quarantine grants for at least six
minutes (the five-minute lease plus drain margin). Fence the old
coordinator, advance the generation and reconcile outstanding work and
authority records before resuming. Elapsed time proves neither process
exit nor write completion. If authority history is unavailable, stay
paused.

## What would prove it works

- Publish the smaller plugin while an untouched installation follows
  each old channel. Trigger scheduled updates and verify that the
  original release still handles the commands to drain work. After
  migration verify no timer can invoke a cached dispatcher. Approve a
  remote host from a server-only installation, then leave from that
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
  their versions and exact bytes. Repeat in the other direction. Start from
  an already installed compatible host, promote only the plugin through the
  marketplace channel, and require either a still-compatible harness or the
  pin-and-pair transition before any local skill or managed claim runs.
- Replay the example with no dispatchers through the conflict. Resume a
  phone after cursor expiry. Expect the same cards as a fresh browser,
  no old merge command and no host required for discovery. Include a
  facts-route pull request with neither `ready` nor `converged` and verify
  that it is refreshed and checked.
- Deliver one answer during a burst of checks. Crash on either side of
  cursor advancement. Expect one effect, zero discovery ticks and no
  scan of unaffected repositories. Measure source delay, hub processing,
  page update and time to eligible launch separately.
- Pause a writer after reservation, and again after permission consumption but
  before the adapter handoff. Revoke its permission and resume. Expect no send
  in the first case; in the second, expect either the fenced handoff or a
  recorded refusal, never an unfenced later send. Lose a reply after an actual
  send and restore an older
  backup. Require reconciliation before reassignment. A gap in the
  restored history must prevent any grant.
- Open a fresh clone of a managed repository without enrollment. Refuse
  a direct write. After a policy revert, require the durable removal record
  before local work; keep a binding present and require refusal. Route an issue
  to two repositories. Require either an explicit split with one shared claim
  or a visible hold. Race two destination repositories that share one source
  branch and require one source-partition writer reservation.

## Left out

Implementation planning follows design review. A dedicated design session
will explore [analytics](hub-data.md), including how people compare
effort, cost and quality, drill into the evidence and export permitted
data.

## Review

On 2026-12-16 independent Codex reviewers examined the architecture,
data and integrations at `dd1c23b6ae8711755080ae4415d1893c2b1bfd05`.
The architecture reviewer examined the revised design, including
registration and reliability, at `e985e886e365e469a349481667fbf0324c2591e2`.
An independent Codex reviewer examined installation, release and
upgrade boundaries at `348c9ec16bdc81f81a4f547c7c16f29941c8e672`.
Implementation planning remains outside this review.
