# Operating the Hub

Start with [which system owns the work](../architecture/hub.md#identify-the-system).
Use the commands below for the **released plugin**. For the integration build, [choose a recovery log](#choose-a-recovery-log).
For a proposed rollout, review the [managed switch](#switch-to-managed-automation)
and its activation requirements.

## Enroll a host

1. **Hub operator** — Follow [setup](../../plugin/hub/README.md#setting-it-up)
   as a separate, unprivileged user. Keep settings private and separate the
   host interface, viewer feed and [webhook listener](../../plugin/hub/README.md#receiving-webhooks).
   Expose only webhook paths through a public tunnel. Preview with
   `jig install hub` before applying with `jig install hub --yes`.
2. **Hub operator** — Run `jig doctor hub` and `jig hub status`. Resolve
   failed checks. Give the joining operator the Hub fingerprint over a
   trusted channel. For custom settings pass the same `--settings` path to
   the Hub's administrative commands.
3. **Dispatcher operator** — Review repositories and tracker queues in the
   machine file. Replace the example address with the private endpoint
   and `FINGERPRINT` with the verified value. Run
   `jig hub join https://hub.example.net --fingerprint FINGERPRINT`.
   Give the approver the short code and joining host fingerprint.
4. **Approver** — Run `jig hub approve CODE` with that code. Check the
   caller, host, requested repositories and queues before confirming the
   host fingerprint. Stop on a mismatch. Check the resulting host ID and
   scope with `jig hub status`. Confirm the joining machine saved the pin.
5. **Dispatcher operator** — Check [repository owners](../../plugin/hub/README.md#repository-owners)
   before starting another machine. The owner flag defaults to true.
   Set `owner: false` on other machines during rollout. Confirm every
   candidate verifies the same Hub and its owner lease capability.

### Grant a viewer access

Host enrollment and viewer access are separate. The private front supplies
the viewer identity. In the [Hub settings](../../plugin/CONFIGURATION.md#the-hubs-settings-file),
merge this fragment into the existing feed configuration.

```yaml
feed:
  grants:
    reader@example.net:
      - example/widget
```

By default nobody has a grant. A list limits the viewer to repository
facts. Reserve `all` for viewers allowed to inspect the whole fleet,
including paths, accounts and receipts. Restart the service for changes,
including removals, to take effect. Check the audit record and verify
that the example reader sees only the intended repository and cannot
fetch host receipts. After removal verify access is denied.

### Retire a host

First [return any offline ownership](../../plugin/hub/README.md#return-ownership-to-the-hub)
while peers can still communicate. Drain active work.
Stop dispatch on that machine before revoking its ID with
`jig hub revoke HOST` on the Hub. Revocation ends Hub access but leaves
a running dispatcher able to act directly. For local
departure, set every owner flag false and drain old claims before
`jig hub leave`. Follow [enrollment and removal](../../plugin/hub/README.md#enrolling-a-dispatcher)
for the exact sequence.

## Diagnose the released service

| Symptom | Check and next action |
| --- | --- |
| A card is missing or stale | Compare the source with the last host report. Run `jig doctor hub` and inspect [health](../../plugin/hub/README.md#observing-it), sweep delay, delivery lag and subscriptions. Check the host's scope and the viewer grant separately. |
| Hub unreachable | Hosts can fall back to direct reads and claims within their budgets. Pickups and drives can continue. Leased owner duties wait for verified permission. Never turn on a second owner to clear a wait. Use the [explicit transfer procedure](../../plugin/hub/README.md#transfer-ownership-to-a-machine-file) for planned offline ownership. |
| Claims paused after restore | A new or restored Hub waits six minutes before new grants. Check [claim replay](../../plugin/hub/README.md#claims-and-leases) and owner records before intervening. |
| Identity or credential exposure | Stop the affected service, preserve evidence and follow [compromise recovery](../../plugin/hub/README.md#recovering-from-a-compromise). Routine [rotation](../../plugin/hub/README.md#rotation) alone cannot establish trust in a compromised identity. |

Before an [upgrade](../../plugin/hub/README.md#upgrading), run
`jig hub backup` as the Hub user. Protect the off-machine copy of
`enrollment-backup.sqlite` as a private key. Back up encrypted settings
separately. Preserve the latest owner disable file outside the enrollment
restore so an old backup cannot revive released authority. See
[backup contents and retention](../../plugin/hub/README.md#backups).

## Choose a recovery log

**Integration branch at `2d3c34865`.** PostgreSQL is optional. The
[installed Hub](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/README.md#run-the-installed-hub)
keeps workflow state in SQLite at `databasePath`. It also needs a recovery
log that stays current when the database rolls back. Choose one option
when provisioning a fresh instance. The [configuration reader](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/src/program/config.ts)
rejects both options together or neither. These are `hub.json` fields,
separate from the released plugin's settings.

| Recovery log | Configuration | What the operator must provide |
| --- | --- | --- |
| [Local SQLite file](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/README.md#the-recovery-log-in-a-file) (default design) | Set `recoveryLogPath` to a separate absolute path such as `/var/lib/hub/recovery-log.sqlite`. | A local disk, protected directory and service account isolated from agents. No database server is required. |
| [PostgreSQL](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/README.md#the-recovery-log-in-postgresql) | Omit `recoveryLogPath`. Set `recoveryUrlFile` and `recoveryOperatorUrlFile` to separate protected connection files. | Prepare the log before first start. Use separate writer and operator roles, a dedicated primary with `fsync` enabled, synchronous commits and a required synchronous standby in an independent failure domain. Verify the server certificate and hostname. |

The PostgreSQL operator connection excludes earlier writers at startup,
then closes. Keep the standby required throughout service and keep
PostgreSQL storage and backups outside the Hub machine and restore set.
There is no supported in-place log conversion.

### Restore the integration build

With a local log, one disk can hold both files. Losing that disk loses
the instance. **Never start from a whole-disk or virtual-machine snapshot.**
Rolling both files back together can silently undo a revocation or repeat
a write. Keep the log and companion files in place. Do not copy a log
back, rename it, change its permissions or let another program write it.

1. Use the installed Hub's [backup procedure](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/README.md#back-up-and-restore).
   The command rehearses replay and writes a database backup. Store it
   off the machine. It excludes the log and needs that log to restore.
2. Stop the Hub and prevent automatic restart. Restore only the workflow
   database. Run the installed `restore` command before `start`. Check the
   reported source bindings, new epoch, generation and quarantine deadline.
   Keep refused scopes closed.
3. If readiness returns 503, inspect `hub.recovery` for the cause. Check
   the original path and mount before declaring a log lost. If it is
   [irrecoverable](https://github.com/jig-harness/jig/blob/2d3c3486542765ea52d5728295c5e1d8982b4452/packages/hub/README.md#after-the-recovery-log-is-lost),
   stop the old instance, retain evidence and provision a new identity
   and signing key. Exclude old writers, bind sources again, enroll hosts
   afresh and settle outstanding work against source evidence before
   resuming. A new empty log cannot recover the old database.

## Switch to managed automation

**Proposed cutover.** This replaces the automation system. There is no
import of the plugin database. A new installation also needs evidence
that no earlier writer holds the scope.

### Before publication

Follow the [build order](../../design/hosted-hub.md#build-order) through
contract and evidence review, authority, live state, execution and Relay.
Rehearse the same signed candidate for workflow parity, load, recovery,
writer exclusion and live desktop and phone use. Keep it isolated.

For [existing automation](../../design/hub-storage/cutover.md#where-earlier-automation-can-still-act),
coordinate one outage. Freeze updates and promotions, keep a verified
offline full release and disable starts. Drain active work, undo offline
owner releases and stop timers, launchers and agents. Revoke old publishing
access at the forge and tracker. A disconnected machine that could still
write blocks the switch.

Reconcile processes, claims, pending results, stops, retry budgets and
uncertain writes. Back up settled state. Account for each obligation,
advance the protected [authority generation](../../GLOSSARY.md#authority-generation)
outside backups and record the mode change. Keep admissions closed.

### Activation evidence

Keep [private receipts](../../design/post-hub-operations.md#preserve-first-activation)
in order. Each step needs its own evidence.

| Step | Evidence before proceeding |
| --- | --- |
| O3 — signed publication | Obtain explicit release approval. Verify the signed package set and compatible harness. Replace cache launchers and pin participating tools to immutable enrollment artifacts. Stop if a tool cannot stay pinned. |
| O4 — fresh setup | [Initialize independent SQLite state](../../design/hub-storage/cutover.md#first-installation), keys and recovery checkpoints. Verify protected repository and tracker bindings by readback. Subscribe, rebuild inventory from sources and close gaps. Verify the independent recovery log and wait for startup quarantine to expire before enrolling the host afresh. |
| O5 — first action | Obtain explicit scope approval. Use one co-located dispatcher under its own account and supervisor. Match the first authorized action to its receipt, source outcome and dashboard result. |

Keep O3 through O5 on one signed package set. [Rolling upgrades](../../design/hub-rolling-upgrades.md)
are a later proposal dependent on persistent storage and transfer checks.
Keep automatic updates on the signed successor path only. Never overlap
old and new writers or fall back to standalone dispatch. Reversal needs
separate approval, another complete drained transfer and a higher
generation. Refuse it if the old software cannot represent outstanding
obligations or exclude other writers. See [mode changes](../../design/hosted-hub.md#changing-mode-and-recovering-authority).

## Recover managed work

**Proposed incident procedure.** Loss of contact blocks new admissions.
Keep local results and retry contact with bounded backoff. Check the
[admission record](../architecture/hub.md#admission-for-each-launch-or-write)
before assigning a replacement.

- **Lost reply after creating a draft** — Hold the branch and item.
  Exclude the old publisher and check the forge for the intended branch,
  head and draft. Match the result to the original request. Record a
  confirmed outcome once. Never resend from a status response. If the
  original send could still arrive, keep the target locked and escalate.
- **Host disappears** — A missed heartbeat or expired lease cannot prove
  process exit. Reconcile held work, temporary access, descendants and
  usage reservations. Quarantine a host whose cleanup is uncertain.
  Accept late evidence without restoring publication rights.
- **Database restore or host replacement from backup** — Follow the
  [reopening conditions](../../design/hub-protocol/ordering-and-recovery.md#restore-fence-recovery-epoch-and-reopening-predicate)
  below. A successful database read alone establishes no authority.

Fence the old coordinator and bind signing to its exclusive successor.
Replay the independent log and authorization history through the latest
checkpoint without gaps, including stops and revocations. Advance the
external [recovery epoch](../../GLOSSARY.md#recovery-epoch) before listening, invalidating challenges and
feed cursors. Keep epoch discovery rate-limited and separate from host
recovery traffic.

Allow at least six minutes of quarantine. Settle each outstanding action
or explicitly lock and escalate its targets. Advance and verify source
generations for all bindings. Keep admissions closed on missing history
or disputed authority. Verify that revoked access stays revoked and no
action was applied twice.

## Expand after activation

Follow the [post-activation order](../../design/post-hub.md#build-order)
per qualifying scope. These proposals add no conditions to O5.

1. **Solo use** starts immediately. Implement bounded registry verification
   first, then reconcile fleet inventory and prove one publisher through
   failover. Begin [reviewer extraction](../../design/post-hub.md#move-the-reviewer)
   immediately and qualify native accounts independently. The observation
   period applies to retiring the original source only.
2. **Persistent infrastructure** comes before organizational expansion.
   Qualify [PostgreSQL](../../design/post-hub-operations.md#prepare-persistent-service)
   as a primary. For a transfer, drain and freeze the hosted source,
   compare ordered row counts and digests including deletions, grants and
   budgets, and check both stores against the independent log. After any
   destination write, reversing requires the same proof in reverse.
3. **Small organization** trials cover [identity, settings and assignment](../../design/post-hub-policy.md).
   Reassign live work, revoke a connected reader and verify the payer.
4. **Collaboration** adds notebooks and separately tests optional merge
   delegation by replay without writes.
5. **Pilot** tests [shared tools](../../design/post-hub-providers.md#supply-the-pilots-shared-tools),
   provider access, private clients, administration and recovery under load.
6. **Full adoption** tests nested team grants and external delivery through
   revocation. Later polish covers private reporting and reviewed learning.
   Keep [managed review](../../design/hub-managed-review.md) and
   [measurement studies](../../design/post-hub.md#administration-and-reporting)
   separate from permission to publish.
