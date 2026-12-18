// Dependency recovery: a hold placed on an unavailable dependency clears only
// when the current, unexpired probe lease reports success in the recovery
// epoch that issued it. An old success delivered after a restart, a restore
// or a replacement lease must not clear the hold.
module hubDependencyRecovery {
  type Success = { lease: int, epoch: int }
  type State = {
    hold: bool,
    epoch: int,          // recovery epoch, advanced by restart or restore
    lease: int,          // identifier of the current probe lease, 0 = none
    live: bool,          // the current probe lease has not expired
    successes: Set[Success],
    staleClear: bool,
    cleared: bool,
  }

  var s: State

  action init = s' = {
    hold: false, epoch: 1, lease: 0, live: false, successes: Set(),
    staleClear: false, cleared: false,
  }

  action placeHold = all {
    not(s.hold), not(s.cleared),
    s' = { ...s, hold: true },
  }

  // A replacement lease supersedes the previous one.
  action grantLease = all {
    s.hold, s.lease < 3,
    s' = { ...s, lease: s.lease + 1, live: true },
  }

  action expireLease = all {
    s.live,
    s' = { ...s, live: false },
  }

  // A restart or restore opens a new recovery epoch and drops the lease.
  action restart = all {
    s.epoch < 2,
    s' = { ...s, epoch: s.epoch + 1, live: false },
  }

  // The probe observes the dependency healthy under its lease and epoch.
  action probeSucceeds = all {
    s.lease != 0,
    s' = { ...s, successes: s.successes.union(Set({ lease: s.lease, epoch: s.epoch })) },
  }

  // Delivering a success clears the hold. The safe form requires the current
  // lease, still live, in the current epoch.
  action deliver(checkCurrent: bool): bool = {
    nondet r = s.successes.oneOf()
    all {
      s.hold,
      checkCurrent.implies(r.lease == s.lease and s.live and r.epoch == s.epoch),
      s' = {
        ...s,
        hold: false,
        cleared: true,
        staleClear: s.staleClear or not(r.lease == s.lease and s.live and r.epoch == s.epoch),
      },
    }
  }

  action rest = any { placeHold, grantLease, expireLease, restart, probeSucceeds }
  action step = any { rest, deliver(true) }
  action oldSuccess = any { rest, deliver(false) }

  val noStaleClear = not(s.staleClear)

  val completed = s.cleared and not(s.staleClear)
  val notCompleted = not(completed)
}
