# Operating the Hub

Use this guide with the [installed Hub procedure](../../packages/hub/README.md)
on `main`. The [architecture guide](../architecture/hub.md) explains
which actors can read, launch and publish.

## Give access

1. [Provision the Hub](../../packages/hub/README.md#run-the-installed-hub)
   under its service account and
   [bind the source](../../packages/hub/README.md#binding-a-source).
   Verify the binding before offering work.
2. [Enroll the dispatcher](../../packages/hub/README.md#enroll-a-host) with
   a Hub address, instance ID and key fingerprint received over a trusted
   channel. Compare both host fingerprints before approving the requested
   repository and queue scope. Leave a mismatched request unapproved.
3. [Grant viewer access](../../packages/hub/README.md#let-a-viewer-in)
   separately. Verify repository scope and capabilities in Relay. A viewer
   who approves publishing or merges needs the capability for that action.
   To let people sign in with Okta, follow [Connect Okta](connect-okta.md).

## Turn owner's chores on or off

A fresh single-machine install joins without `--owner-eligible`, so the host
cannot hold the owner role that the owner's chores need. Keep the host's
`host.json` and `publisher.json` as described in the
[installed host procedure](../../packages/hub/README.md#run-work-on-a-host).

The Hub does not hand out the chores themselves yet: it offers no owner duty,
so no label, notice or board update is written under this lease. Enabling
prepares the host: it checks the credentials and lets the host hold the owner
lease of each opted-in repository.

1. Opt repositories in under `.config/jig.yaml` on the default branch:
   - Pull-request state labels: `dispatch.labels.enabled: true`.
   - Notices: `dispatch.notices_branch: <branch>`.
   - Board updates: set the workflow states in `issue_tracker.states`; for a
     GitHub Projects board set `issue_tracker.github.states_from: project`
     and `issue_tracker.github.project`.
2. Give the publisher the
   [credentials that these chores need](../../tools/hub-install/README.md#owners-chores-on-an-installed-single-machine-host).
3. Enable the host as root, recording the choice and preserving it across
   renewals:

```sh
sudo env HOME=/var/lib/jig-agents "$(bun -p process.execPath)" --no-env-file \
  tools/hub-install/owner-chores.ts enable \
  --installed /opt/jig/<commit> \
  --host-config /var/lib/jig-agents/host.json
```

During the 90-day grant renewal, run the same command with `renew` in place of
`enable`, so that `--owner-eligible` is repeated. `renew` also completes a
change that was cut short. To turn the owner role off, use `disable`; `status`
prints the Hub grant beside the recorded choice.

## Choose a recovery log

The workflow database is SQLite. The recovery log records decisions first
so a restored database can replay decisions it missed. At provisioning,
choose one log configuration in the installed Hub's settings.

| Log | Configuration | Recovery boundary |
| --- | --- | --- |
| [Local SQLite](../../packages/hub/README.md#the-recovery-log-in-a-file) | Set `recoveryLogPath` to a separate file on a protected local disk. | Survives a lost or restored workflow database. Loss of the disk containing the log loses the instance. Keep the log and its companion files in place. |
| [PostgreSQL](../../packages/hub/README.md#the-recovery-log-in-postgresql) | Set `recoveryUrlFile` and `recoveryOperatorUrlFile`. Prepare the log before startup. | Use separate writer and operator roles, a dedicated primary with durable commits and a required synchronous standby in an independent failure domain. Keep log storage and backups outside the Hub restore set. |

## Recover managed work

- **Hub unreachable.** Leave new managed launches and writes paused. Keep
  local results and retry contact. Use Fleet Health after it returns to
  check grants, leases and outstanding work.
- **Publisher reply lost.** Check the original request, branch, revision and
  source outcome. The publisher reconciles an admitted write before another
  send is possible. Use the
  [effect decision procedure](../../packages/hub/README.md#decide-an-effect-that-nothing-settles)
  when evidence cannot settle it.
- **Execution host gone.** An expired lease can end launch authority while
  the original process still runs. Reconcile held work, surviving processes
  and uncertain writes before assigning replacement work.
- **Workflow database lost or restored.** Follow
  [Back up and restore](../../packages/hub/README.md#back-up-and-restore).
  Stop the old coordinator and preserve the current recovery log. Put the
  backup at the configured database location, or run `provision` to rebuild
  the lost database when there is no backup. Run `restore` before `start`.
  Check the new epoch, authority generation, source bindings and quarantine.
  Once the Hub is serving, confirm waiting owners; running dispatchers greet
  the Hub again by themselves and learn the new generation without a restart. A healthy readiness probe can coexist
  with quarantine and closed admissions.
- **Recovery log irrecoverable.** Follow
  [the lost-log procedure](../../packages/hub/README.md#after-the-recovery-log-is-lost).
  Preserve evidence, exclude earlier writers and reestablish authority from
  source evidence under a new instance and key. Never roll the database
  and recovery log back together from a whole-machine snapshot.

## Change the active installation

When moving a repository from the old dispatcher, drain and stop the old
writers and revoke their source write access before enabling the Hub.
Reconcile uncertain actions, verify source bindings and keep admissions
closed until authority and recovery checks pass. Then
[hand over](../../packages/hub/README.md#take-over-a-pull-request) each open pull
request that the Hub should look after. Preserve the signed package
set, binding readback, grant scope and the first action's receipt, source
outcome and Relay result. See
[cutover checks](../../design/hub-storage/cutover.md) for the full sequence.

Use the [signed rolling upgrade procedure](../../packages/hub/README.md#rolling-upgrades)
on installations that enable it. Check the release transition and Fleet
Health before proceeding to the next host. Qualify new scopes separately
using the [post-activation plan](../../design/post-hub-operations.md).
