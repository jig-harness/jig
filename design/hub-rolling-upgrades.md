# Updating hosted Hub packages while work continues

**What problem this solves.** Operators need to install fixes without
waiting for every laptop to reconnect or interrupting every job. They
also need to know when replacing one program would make another lose a
result, repeat a write or accept an obsolete permission.

This proposal extends [plan item 49](plan.md) under
[ADR-0034](../docs/adr/ADR-0034-rolling-upgrades-after-hub-activation.md).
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
| Dashboard app | `hub-v` | Service operator serves immutable assets and checks cached desktop and phone clients on reconnect |
| Trusted front, where deployed | `hub-v` | Access operator checks viewer identity and forwarding to the Hub |
| Integration runtime | `hub-v` | Source operator checks observation formats, credentials and durable cursors |
| Dispatcher and publisher | `hub-v` | Host supervisor checks enrollment, claims and publication receipts |
| Local harness, worker and direct Hub client | `harness-v` | Host installer verifies the executable and handshake for all callers |
| Agent plugin per tool | `v` | Enrollment installer verifies the pinned artifact, receipt and matching harness |

The internal protocol follows each consuming build. Bind its generated
contracts to the artifact digest. Track installed, active, staged and
last verified versions and digests by installation, platform and scope,
including last contact, interface versions, schema and outstanding jobs.
Distinguish absent optional components from unreachable installations.
Keep browser build reports advisory. The server enforces permissions
and message versions independently on every operation.

### Authorize a path

Publish one signed manifest per tested set. A separate signed transition
binds the source and destination manifest digests, allowed intermediate
states and steps, operations, storage formats, platforms, test evidence,
expiry and permitted recovery paths. Verify against pinned trust roots.
Persist the highest accepted sequence and revocations outside restorable
state. Reject replay, forks, missing predecessors and unlisted combinations.

The Hub owns one durable rollout generation per fleet. In one transaction
compare the expected generation, step and verified inventory, reserve
the whole batch and its capacity across every affected scope, and record
the permitted mixed states. Count unreachable and already draining hosts
as unavailable. Immediately before each switch, require a successful
compare-and-swap against that reservation and current capacity. Serialize
local changes against the expected pin. Keep the reservation until the
actual outcome and readiness are verified. After a lost reply or restart,
reconcile durable intent with active digests before advancing. A competing
operator cannot spend the same capacity or authorize another path.

A scheduled installer checks for signed successors through the
[governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md).
Stage immutable files alongside the active copy. Follow the enrollment
sequence only after acknowledgment. Keep global channels and scheduled
full-plugin updates disabled for enrolled tools. Never fetch on invocation.
Verify files again at launch. Switch a tool's local record atomically,
retaining the verified predecessor. A shared harness must serve every
enrolled tool still using it. Hold the switch if any pairing is untested.
A Hub update leaves the repository's `jig.reconciled` unchanged.

Default to operator approval. An operator may preauthorize compatible
steps by installation, scope, maintenance window, maximum unavailable
hosts and expiry. Discovery alone grants no permission. Rehearse the same
digests in isolated staging under load, then update one eligible production
host first where capacity permits. Check the results before each further
batch. With one host, announce the local pause if work cannot move.
The singleton Hub rehearses in staging and switches once in production.

A signed emergency revocation overrides every pin and rollout permission.
Stop affected starts and writes, withdraw grants at the sources, isolate
running attempts and reconcile possible effects. Reject revoked recovery
targets. Expire managed authorization when revocation freshness runs out.
Disconnected machines can retain verified local-only use subject to known
revocations. Require fresh evidence before rejoining.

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
receipt and executable against that selection. Run
[harness.handshake](hub-protocol/catalog-host-and-worker.md#op-work-01--harnesshandshake-v-1)
(`OP-WORK-01`) with the harness's own expected manifest and package digest.
Require readiness and the requested workflow. Hold on mismatch. Bind
the selection to the attempt. At every claim, renewal and protected write,
including publication, check current membership, expiry, grants and
fences again. A successful handshake cannot extend authorization.

### Prove each intermediate state

Example for a release changing every component. Each cell denotes the
exact old (A) or new (B) digest for that column. Execute each row and
the transition into it with real packages. Reuse unchanged digests.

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
switch with no acknowledgment. Require one reservation and no second
switch. Substitute a same-protocol binary after claim and replay an
expired session during renewal and publication. Require rejection before
effects. If a row fails, prove a different order or use the paused path.

### Hand over work and recover

Close admissions briefly for Hub replacement. Stop the old writer,
fence its storage and log access, verify exclusion and acquire exclusive
ownership before the successor writes. Keep one primary. Check the
schema, independent log, pending records and readiness before reopening.
Back up before migration. Permit only proven backward-readable changes
during the overlap. Defer destructive cleanup until old readers have
retired and the rollback window has closed.

Keep active attempts on their original binaries and work identities.
Before replacing a dispatcher, stop local claims and drain its workers,
publisher and durable outbox. Across a Hub restart, preserve a lease only
if the successor verifies its owner, remaining time and current authority.
If renewal fails, stop protected work at the lease boundary. A timeout
cannot prove an old publisher stopped. Fence it at the source before
reassignment. Recover missing receipts by original operation identity
and source evidence. Hold uncertain writes and reserved budgets for
reconciliation. Never resend merely because the reply was lost.

At expiry close affected admissions, require old clients to refresh or
install a verified successor, and reject stale grants on reconnect.
Preserve late evidence for reconciliation without restoring write access.
An unreachable possible writer blocks affected handover until excluded.
Keep unrelated scopes open where authority is independent.

Test a laptop reconnecting after several missed releases. Follow the
signed enrollment sequence from its recorded pin. If a required step
has expired or been revoked, keep it out of managed service until an
authorized current successor from that pin or explicit enrollment repair
is available. Never activate an invalid intermediate artifact.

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
command. Show current and target digests, last check, update age,
approval, remaining overlap, draining jobs, unavailable capacity, failed
probe, safe next action and owner. Audit approvals, pauses, resumptions,
revocations and recovery with actor, scope, evidence, time and result.

Proposed rehearsal targets, subject to pilot measurements, are daily
discovery on connected installations and a seven-day overlap limit.
Under representative load probe reads and eligible starts every second.
Require at most 10 seconds of consecutive failed reads and 30 seconds of
blocked starts per compatible Hub switch. Keep one eligible host serving
each scope during fleet batches. Observe each canary for at least 15
minutes and one complete authorized job. Stop on a missed target or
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

First activation, switching database engines, public channel changes and
active-active Hub deployment stay outside this mechanism.
