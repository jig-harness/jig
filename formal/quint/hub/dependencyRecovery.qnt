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
    leaseEpoch: int,     // recovery epoch that issued the current lease
    live: bool,          // the current probe lease has not expired
    successes: Set[Success],
    staleClear: bool,
    cleared: bool,
  }

  var s: State

  action init = s' = {
    hold: false, epoch: 1, lease: 0, leaseEpoch: 0, live: false, successes: Set(),
    staleClear: false, cleared: false,
  }

  action placeHold = all {
    not(s.hold), not(s.cleared),
    s' = { ...s, hold: true },
  }

  // A replacement lease supersedes the previous one.
  action grantLease = all {
    s.hold, s.lease < 3,
    s' = { ...s, lease: s.lease + 1, leaseEpoch: s.epoch, live: true },
  }

  action expireLease = all {
    s.live,
    s' = { ...s, live: false },
  }

  // A restart or restore opens a new recovery epoch. A restored database can
  // still show the lease as live, so the epoch is the only thing that tells an
  // old success from a current one.
  action restart = all {
    s.epoch < 2,
    s' = { ...s, epoch: s.epoch + 1 },
  }

  // The probe observes the dependency healthy under the live lease. The
  // success carries the lease and the epoch that issued the lease, so a lease
  // inherited across a restart reports its old epoch, not the current one.
  action probeSucceeds = all {
    s.lease != 0, s.live,
    s' = { ...s, successes: s.successes.union(Set({ lease: s.lease, epoch: s.leaseEpoch })) },
  }

  // Delivering a success clears the hold. The safe form requires the current
  // lease, still live, issued in the current epoch. Each faulty form skips exactly one
  // of the three checks, so one branch cannot stand in for the others.
  action deliver(checkLease: bool, checkLive: bool, checkEpoch: bool): bool = {
    nondet r = s.successes.oneOf()
    all {
      s.hold,
      checkLease.implies(r.lease == s.lease),
      checkLive.implies(s.live),
      checkEpoch.implies(r.epoch == s.epoch),
      s' = {
        ...s,
        hold: false,
        cleared: true,
        staleClear: s.staleClear or not(r.lease == s.lease and s.live and r.epoch == s.epoch),
      },
    }
  }

  action rest = any { placeHold, grantLease, expireLease, restart, probeSucceeds }
  action step = any { rest, deliver(true, true, true) }
  action replacedLease = any { rest, deliver(false, true, true) }
  action expiredLease = any { rest, deliver(true, false, true) }
  action oldEpoch = any { rest, deliver(true, true, false) }

  val noStaleClear = not(s.staleClear)

  val completed = s.cleared and not(s.staleClear)
  val notCompleted = not(completed)
}
