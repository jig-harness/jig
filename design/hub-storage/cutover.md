# Starting an independent hub

A new hub can serve a new installation without a plugin database,
host history or an earlier hub. Its schema has its own version sequence.
There is no import step. The operator must still establish who may act
on each repository and tracker.

## First installation

1. Verify the signed package set. Provision a fresh instance ID, signing
   boundary, independent coordinator and recovery epoch. Create the
   [local schema](README.md#physical-layout) with empty directory and
   work partitions. Pair each partition with an independent sequence-zero
   checkpoint before acknowledging any decisions. Keep admissions closed.
2. Check each protected mode binding under
   [`OP-ID-11`](../hub-protocol/catalog-identity-and-sources.md). Verify
   initial absence or the current generation. If earlier automation
   exists, follow the exclusion procedure below first. Record the new
   managed binding conditionally against that proof, pinning this instance
   and using the first or next generation. Verify it by readback. A missing
   local database cannot prove that a binding is new.
3. Install the host GitHub App token-renewal timer outside the Hub's service
   account following the
   [Hub token-renewal runbook](../../packages/hub/README.md#renewing-the-github-app-installation-token),
   confirming the first renewal writes `registryTokenFile` and
   `github.tokenFile` (mode `0600`, owned by the Hub account, replaced by
   rename) and drilling the `github-installation-token-renewal-failed` alarm
   before starting source intake. Grant access explicitly. Establish source
   subscriptions and record deliveries while scanning current forge and tracker
   state. Reconcile overlapping revisions, gaps, claims and hold markers. Check
   completeness before granting eligibility. With no hosts enrolled an
   authorized viewer can already browse source inventory. Mark missing history
   as unknown.
4. Enroll hosts with fresh keys and incarnations. Verify the signed package
   manifest, local grants, policy and current authority. Observe the
   [new database quarantine](../hosted-hub.md#changing-mode-and-recovering-authority)
   before enabling work. Issue leases only under the new authority.

## Where earlier automation can still act

Use the [coordinated outage](../hosted-hub.md#changing-mode-and-recovering-authority)
for affected installations. Stop timers and launchers, drain live work,
fence writers and revoke old credentials at the sources. Check applicable
[open obligations](../hub-protocol/ordering-and-recovery.md#existing-automation-at-cutover)
with their owners. Settle them before switching or keep the affected
scope closed. Retain external records under their existing contracts.
An unresolved merge or missing evidence of writer exclusion blocks
activation. No database conversion can establish exclusive authority.

When moving a binding between hosted instances, follow
[`OP-EFF-06`](../hub-protocol/catalog-effects-and-extensions.md) including
settlement of all effects. Never inherit credentials, leases, replay
keys, cursors or permission to act. To reverse an authority change, fence
and drain again and advance the protected generation. Stay paused if
safe reversal cannot be proved.

## Recovering this instance

A lost database for an existing instance requires
[restore and reconciliation](README.md#restore-and-transfer). A later
move of this instance from SQLite to PostgreSQL requires verified
transfer of its full authoritative contents. Neither procedure is part
of creating a fresh hub.
