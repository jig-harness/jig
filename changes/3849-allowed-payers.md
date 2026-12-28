### Added

- The administrator can say whose accounts may pay for a Hub's work. `payer` in
  the Hub configuration names the payer with its accounts, and the other payers
  whose accounts may stand in. The Hub refuses a launch on any other account, also
  from a dispatcher of an earlier release. A stand-in runs work only when none of
  the payer's own accounts can start it: each is at its limit, only on machines
  that can start no more work, of a provider that may not do the work, or known
  only from a machine that is gone. What the Hub can't prove, such as an ended
  sign-in beside a working runner, or a busy runner on a machine with a free
  slot, makes the stand-in wait. Work and the machine's card say why an account may
  not start work, and Work says why a stand-in runs. Only people who see every
  machine read the accounts' names there. A follow-up of a merge that the rule
  refuses twelve times in a row goes to a person, who asks for one more with
  `jig hub work retry` once the setting is right. The Hub checks the account
  name in the host's file, not the sign-in behind it, and only for work that it
  starts itself. Before you return to an earlier Hub, take `payer` out of its
  configuration and the runners that may not pay out of each host's file. Nothing
  changes without the setting
  ([packages/hub/README.md](../packages/hub/README.md#whose-accounts-may-pay)).
