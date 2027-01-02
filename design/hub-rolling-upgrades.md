# Updating hosted Hub packages while work continues

**What problem this solves.** Operators need to install fixes without
waiting for every laptop to reconnect or interrupting every job. They
also need to know when replacing one program would make another lose a
result, repeat a write or accept an obsolete permission.

This proposal extends [the hub](control-plane.md) (retired plan item 49) under
[ADR-0034](../docs/adr/ADR-0034-rolling-upgrades-after-hub-activation.md).
It is for a change that reaches machines less than 8 weeks older than their
hub and would break them. Ordinary upgrades will need no signed transition:
[releases](releases.md#a-hub-and-its-machines) designs them, under
[ADR-0040](../docs/adr/ADR-0040-a-hub-works-with-older-machines.md).
Keep [O3 through O5](post-hub-operations.md#preserve-first-activation)
on one signed set. Preserve the registry and PostgreSQL priorities.
Until every participant can enforce this design, install support through
a coordinated pause on a complete tested set.

## How it works

### Know what is running

Keep the [release lines](../docs/adr/ADR-0004-change-notes-released-after-the-merge.md)
and [installation boundaries](hosted-hub.md#what-each-installation-includes).
Record each component separately even when several share a tag.

| Component | Release | Who installs and verifies it |
| --- | --- | --- |
| Hub server and administration tools | `hub-v` | Service operator checks storage, recovery log and pending work |
| Dashboard app | `hub-v` | Service operator serves immutable assets; the server enforces exchange versions and permissions |
| Trusted front (`feed` and `auth` listeners of the Hub, where deployed) | `hub-v` | Access operator checks viewer identity and forwarding to the Hub |
| Integration runtime | `hub-v` | Source operator checks observation formats, credentials and durable cursors |
| Dispatcher and publisher | `harness-v` | Host supervisor checks enrollment, claims and publication receipts |
| Local harness, worker and direct Hub client | `harness-v` | Host installer verifies the executable and handshake for all callers |
| Agent plugin per tool | `v` | `jig` verifies the [copy it keeps for hub work](releases.md#two-copies-of-the-plugin) against the signed release; the agent tool installs its own from a channel |

The trusted front is part of the Hub package's own listeners, not a
separate Jig package. An operator-managed reverse proxy or private-network
front in front of it is outside the signed set: transition evidence
records it as an excluded external dependency, and tests it when its
identity contract (TLS termination, front headers or trusted client
address) changes.

The internal protocol follows each consuming build. Bind its generated
contracts to the artifact digest. Track installed, active, staged and
last verified versions and digests by installation, platform and scope,
including last contact, interface versions, schema and outstanding jobs.
Distinguish absent optional components from unreachable installations.
Serving an app, including a cached browser, desktop or phone app, uses
the [viewer exchange](hub-protocol/catalog-identity-and-sources.md#op-view-01--viewerhello-v-1)
as its separately versioned operation contract. The server enforces
message versions and permissions independently on every operation and
rejects an incompatible exchange version. Browser build reports,
including the optional `packageDigest` in `viewer.hello`, stay
advisory: the schema cannot attest the running browser assets, so a
reported or omitted digest never establishes app membership. The signed
set therefore guarantees tested exchange and operation versions, not
exact build membership, for browser apps: a browser build that
negotiates a supported exchange version can still reconnect while a
valid viewer grant admits it, even when that build was never tested for
the combination. Compatibility evidence for browser apps names those
tested exchange and operation versions in the signed transition. The
service operator serves immutable assets and makes revocation
enforceable at the server boundaries that admit an app, never at a
client-supplied build report.

To revoke the app's credentials, the operator revokes every viewer grant
and token that could admit it. It identifies affected sessions from the
server's viewer grant, session and token records, and uses a reported
`packageDigest` only as an advisory filter for that work, never as proof
of which build ran. Revoking one grant or token does not by itself stop
a cached build that reconnects with another valid credential.
[admin.revoke](hub-protocol/catalog-identity-and-sources.md#op-id-09--adminrevoke-v-1)
blocks new admissions, rejects active and staged credentials and viewer
tokens, closes held polls and disables the old grant revision in every
affected partition; the operator confirms refusal on the app's next
exchange and operation, and requires a fresh exchange to rejoin.

Bind each viewer session to the exchange and operation versions it
negotiates in `viewer.hello`. The server records that binding with the
session and checks it on every operation, including `viewer.snapshot` and
`viewer.changes`, and binds the session's cursors to it. When the app
cannot be excluded from its credentials, the operator withdraws the
exchange version it negotiates. Withdrawal affects every client using
that version, so the operator announces it and makes a verified successor
available first. On withdrawal, the server invalidates every active
session and cursor bound to that version, closes held polls and refuses
subsequent operations with `version-incompatible` until the client
reloads or installs the verified successor and starts a fresh exchange
to rejoin.

### Authorize a path

Publish one signed manifest per tested set: the
[signed list](releases.md#one-signed-list) of its release, which replaces the
format that the transition code reads today. A separate signed transition
binds the source and destination manifest digests, allowed intermediate
states and steps, operations, storage formats, platforms, test evidence,
expiry and permitted recovery paths. Verify against pinned trust roots.
Persist the highest accepted sequence, revocations, fleet approvals,
pauses, consumed switch permissions and unsettled batch reservations
[outside restorable state](hosted-hub.md#changing-mode-and-recovering-authority),
replay them before reopening and block on a gap. Reconcile them with
host pins before reopening. Reject replay, forks, missing predecessors
and unlisted combinations.

The Hub owns one [rollout generation](../GLOSSARY.md#rollout-generation)
per fleet. In one transaction compare the expected generation, step and
verified inventory, reserve the whole batch and its capacity across every
affected scope, and record the permitted mixed states. Count unreachable
and already draining hosts as unavailable. Immediately before each switch,
the host takes one bounded, single-use switch permission for that step and
requires a successful compare-and-swap against the reservation and current
capacity. A switch permission authorizes one step within its expiry; the
installer checks the selected digests, retained predecessor and expected
local pin again immediately before replacing the pin. Serialize local
changes against the expected pin. Keep the reservation, and everything a
possibly executed switch may have spent, until the actual outcome and
readiness are verified, so no second operator can use them. A host that
changes its pin, loses the acknowledgment and stays offline is fenced at
the Hub and charged against unavailable capacity; its part of the
reservation stays held until it reconnects and reconciles, or another
operator settles it by a new transition, without assuming its local
switch happened. Unaffected scopes continue under their own reservations
while that portion waits. After a lost reply or restart, reconcile
durable intent with active digests before advancing. A competing operator
cannot spend the same capacity or authorize another path.

A scheduled installer checks for signed successors through the
[governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md).
Stage immutable files alongside the active copy. While a transition is under
way, hold the scheduled upgrades of its machines, so that none moves past the
approved step. Never fetch on invocation.
Verify files again at launch. Switch a tool's local record atomically,
retaining the verified predecessor. A shared harness must serve every
enrolled tool still using it. Hold the switch if any pairing is untested.
A Hub update leaves the repository's `jig.reconciled` unchanged.

Default to operator approval. An operator may preauthorize compatible
steps by installation, scope, maintenance window, maximum unavailable
hosts and expiry. Discovery alone grants no permission.
[Evergreen](releases.md#evergreen) is no such permission: it covers only
upgrades that need no signed transition, and pauses while one is under
way. Rehearse the same digests in isolated staging under load, then update
one eligible production host first where capacity permits. Check the
results before each further batch. With one host, announce the local pause
if work cannot move. The singleton Hub rehearses in staging and switches
once in production.

A signed emergency revocation overrides every pin and rollout permission.
Stop affected starts and writes, withdraw grants at the sources, isolate
running attempts and reconcile possible effects. Reject revoked recovery
targets. Expire managed authorization when its
[revocation freshness](../GLOSSARY.md#revocation-freshness) runs out —
when its last verified revocation check is older than the operator's
bound. Disconnected machines can retain verified local-only use subject
to known revocations. Require fresh evidence before rejoining.

### Enforce the approved combination

The cutover [host.hello](hub-protocol/catalog-identity-and-sources.md#op-id-06--hosthello-v-1)
(`OP-ID-06`) returns one `manifestDigest`. Keep that version restricted to
a single set. Before rolling, version the exchange to bind authenticated
active component digests and their manifests to the instance, enrolled
host, incarnation, rollout generation and approved transition. Return the
verified selection. Check it against the current allowed combinations
and reserved step. Reject unlisted digests even with identical protocol
versions (426, work pending). Invalidate stale sessions on replacement,
revocation or loss of eligibility. Require a fresh exchange to rejoin.

Before a claim and again at invocation, verify the selected plugin,
receipt and executable against that selection. A trusted local supervisor,
selected by the host installer from the pinned installation record,
measures the active dispatcher, publisher and harness binaries and refuses
the verified selection and credentials to any other executable, including
a same-protocol binary substituted after claim. Run
[harness.handshake](hub-protocol/catalog-host-and-worker.md#op-work-01--harnesshandshake-v-1)
(`OP-WORK-01`) with the harness's own expected manifest and package digest.
Require readiness and the requested workflow. Hold on mismatch. Bind
the selection to the attempt. At every claim, renewal and protected write,
including publication, check current membership, expiry, grants and
fences again. A successful handshake cannot extend authorization.

### Prove each intermediate state

Example for a release changing every component. Each cell denotes the
exact old (A) or new (B) digest tested for that column; for the browser
app, the cell names the tested build digest, while the signed-set
guarantee above still admits an unlisted browser build that negotiates a
supported exchange version. Execute each row and the transition into it
with real packages. Reuse unchanged digests.

A coordinated baseline already supports the exchange version negotiation
and the first B Hub handover: the Hub keeps answering `OP-ID-06` v1 to
clients that do not offer the versioned exchange, while clients that
support it use the versioned exchange.

| Step | Hub | Front | App | Integration | Dispatcher | Harness | Plugin |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Baseline | A | A | A | A | A | A | A |
| Replace writer | B | A | A | A | A | A | A |
| Replace front | B | B | A | A | A | A | A |
| Serve app | B | B | B | A | A | A | A |
| Move poller | B | B | B | B | A | A | A |
| Drain and replace dispatcher | B | B | B | B | B | A | A |
| Move shared harness | B | B | B | B | B | B | A |
| Move enrolled tools | B | B | B | B | B | B | B |

Test simultaneous old and new hosts, old cached apps against each later
row, direct clients and tools moving separately. Enumerate these variants
in the signed evidence, including absent optional packages. Repeat for
each supported engine and platform. Exercise an old claim finishing on
the new Hub, renewals, stops, permission withdrawal, duplicate observations,
lost replies, replay and restart at each step. Test reverse steps against
state written by B before authorizing them. Reject a B dispatcher on
Hub A in this example. Never infer support from pairwise results.
Race two operators for the last available host and restart one after a
switch with no acknowledgment. Have another host change its pin and lose
the acknowledgment while offline; fence it, count it against unavailable
capacity and settle its held reservation only on reconciliation. Require
one reservation and no second switch. Rehearse a shared-harness switch
while an A dispatcher attempt is still running; require that the running
attempt keeps its original executable and selection and that new attempts
use the new selection. Substitute a same-protocol binary after claim and
replay an expired session during renewal and publication. Require
rejection before effects. If a row fails, prove a different order or
use the paused path.

### Hand over work and recover

Close admissions briefly for Hub replacement. Stop the old writer,
fence its storage and log access, verify exclusion and acquire exclusive
ownership before the successor writes. Keep one primary. Check the
schema, independent log, pending records and readiness before reopening.
Back up before migration. Permit only changes proven readable in both
directions during the overlap: prior software must represent the pending
work, stops, grants, receipts, budgets and independent log records the
new software can write, and must exclude previous writers. Defer
destructive cleanup until old readers have retired and the rollback
window has closed.

A fenced planned handover qualifies for a separate opening rule and does
not run the ordinary startup and restore
[quarantine](hub-protocol/ordering-and-recovery.md#expiry-quarantine-outage-and-stop-propagation):
the successor proves exclusion of the previous writer, exclusive storage
and log ownership, verified schema and pending records, and continuous
verified authority. The ordinary six-minute quarantine still applies to a
Hub's first start, to a restore, and to the successor of a prepared
handover that does not prove that continuity, because the stop was not
clean or the handover ran out. It refuses new claims and lease extensions.
Any other restart on the same database and log has no quarantine.

Keep active attempts on their original binaries and work identities.
The trusted local installation record selects the harness for each new
attempt, and a switch of the tool covers that selection in the same
atomic local record. A dispatcher drains before any row that replaces
it; an attempt that already holds a selection keeps its executable and
selection until it ends, and the host starts no new attempt with the old
selection once the record switches. Before replacing a dispatcher, stop
local claims and drain its workers, publisher and durable outbox. Across
a Hub restart, preserve a lease only if the successor verifies its
owner, remaining time and current authority. If renewal fails, stop
protected work at the lease boundary. A timeout cannot prove an old
publisher stopped. Fence it at the source before reassignment. Recover
missing receipts by original operation identity and source evidence.
Hold uncertain writes and reserved budgets for reconciliation. Never
resend merely because the reply was lost.

At expiry close affected admissions, require old clients to refresh or
install a verified successor, and reject stale grants on reconnect.
Before overlap ends, start no job that cannot finish in the remaining
overlap; when it ends, stop an old attempt from starting new work, drain
or cancel it at local handoff, and reconcile its possibly sent effects
and already issued receipts without restoring write access. Preserve
late evidence for reconciliation. An unreachable possible writer blocks
affected handover until excluded. Keep unrelated scopes open where
authority is independent.

Test a laptop reconnecting after several missed releases. Follow the
signed enrollment sequence from its recorded pin to a current
combination. Intermediate artifacts only contribute verified history
along that path; a laptop that does not hold the steps needs a separately
signed transition from its recorded pin to a current combination, or
explicit enrollment repair. If a required step has expired or been
revoked, keep it out of managed service until an authorized current
successor from that pin or the repair is available. Enrollment repair
proves the recorded pin and holds the laptop's outstanding work for
reconciliation until the new enrollment is verified. Never activate an
invalid intermediate artifact.

On failure halt promotion. Retain a still-authorized combination or issue
a higher-sequence signed successor using previous digests only along a
tested reverse path. Never rewind enrollment or cross package layouts.
For incompatible changes schedule an operator-approved outage covering
all dependent scopes. Close starts, drain and reconcile, exclude previous
writers, back up settled state, install the complete target and verify
bindings, recovery evidence and readiness before explicit reopening.
If reverse execution is unsafe, repair forward or follow
[verified restore and transfer](post-hub-operations.md#prepare-persistent-service),
including reconciliation of later writes, epoch change and quarantine.
Keep admissions closed if neither recovery can be proved.

### Show progress and measure disruption

Expose the same redacted status in Fleet Health and the administrative
command. Both surfaces authorize every row and derived total against the
caller's current [fleet scope](hub-protocol/catalog-identity-and-sources.md#op-view-01--viewerhello-v-1)
before redaction, so a viewer restricted to owned hosts sees neither
rows nor counts for other installations. Show current and target digests,
last check, update age, approval, remaining overlap, draining jobs,
unavailable capacity, failed probe, safe next action and owner. Audit
approvals, pauses, resumptions, revocations and recovery with actor,
scope, evidence, time and result.

Proposed rehearsal targets, subject to pilot measurements, are daily
discovery on connected installations and a seven-day overlap limit.
Under representative load probe reads and eligible starts every second.
Time consecutive failed reads from the last successful probe before the
outage to the first successful probe after it, so probe timing
uncertainty counts inside the measured interval; a measured result passes
only when successful probes bracket it. Require at most 10 seconds of
consecutive failed reads and 30 seconds of blocked starts per compatible
Hub switch. Keep one eligible host serving each scope during fleet
batches, except an announced pause when the sole eligible host cannot
move work; the next batch waits until a serving host is available.
Unplanned loss of a serving host halts further switches until capacity
is verified. Observe each first upgraded production host for at least
15 minutes and one complete authorized job. Stop on a missed target or
missing evidence. Report single-host and incompatible downtime separately
from admission closure through successful reopening against the approved
window. No path permits overlapping writers, lost accepted work, duplicate
effects or permission expansion.

## Build order

1. Inventory package identities and expose read-only update status.
2. Generate transition evidence and test the installer and rejection
   cases offline, including interrupted switches and revoked predecessors.
3. Rehearse writer replacement, host drain, paused migration and recovery
   with fault injection in isolated staging.
4. Enable operator-controlled rollout on a pilot. Allow scheduled
   promotion only after the pilot meets the approved budgets.

## Left out

First activation, switching database engines, ordinary upgrades
([releases](releases.md)) and
active-active Hub deployment stay outside this mechanism.
