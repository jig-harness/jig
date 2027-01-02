---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The administrator can say whose accounts may pay for a Hub's work. `payer` in
  the Hub configuration names the payer with its accounts, and the other payers
  whose accounts may stand in. The Hub refuses a launch on any other account, also
  from a dispatcher of an earlier release. A stand-in pays only when every own account
  is at its limit, is paused, may not do the work, or is on no machine that is
  up. A machine that is merely busy never counts. When all own machines are
  busy, new work waits until an agent ends. Unknown means wait. After a provider
  limit ends, a machine may keep reporting its account as limited for a retry
  wait of 1 to 60 minutes, and a stand-in may pay during that time. Work and the
  machine's card explain refusals. Work says why a stand-in runs. Only fleet
  readers can see account names there. After twelve refusals of a merge
  follow-up, a person can ask again with `jig hub work retry` once the setting
  is right. The Hub checks the machine's configured account name for work it
  starts. Before reverting to an older Hub, remove `payer` and any runners that
  may not pay. This rule only applies with `payer`
  ([packages/hub/README.md](../packages/hub/README.md#whose-accounts-may-pay)).
