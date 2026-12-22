// Access: an admission must carry the grant revision that is enabled in the
// deciding partition at the moment it commits, and a revocation is confirmed
// only after every affected partition has closed. Checking only that some
// grant is enabled lets a launch checked under an old revision go through
// after the operator revoked and later granted access again.
module hubAccess {
  type State = {
    directory: str,    // active, revoking, revoked, regranted
    deciding: int,     // enabled revision in the deciding work partition, 0 = closed
    other: int,        // enabled revision in another affected partition
    confirmed: bool,   // revocation confirmed to the operator
    ticket: int,       // revision checked before the launch was paused, 0 = none
    launches: Set[int],
    staleLaunch: bool,
    earlyConfirm: bool,
  }

  var s: State

  action init = s' = {
    directory: "active", deciding: 1, other: 1, confirmed: false,
    ticket: 0, launches: Set(), staleLaunch: false, earlyConfirm: false,
  }

  // A request checks its revision before the launch, which another actor may
  // delay across the whole revocation.
  action check = all {
    s.ticket == 0,
    s.directory == "active",
    s' = { ...s, ticket: s.deciding },
  }

  // New admissions stop in the directory first, then each partition closes.
  action beginRevoke = all {
    s.directory == "active",
    s' = { ...s, directory: "revoking" },
  }
  action closeDeciding = all {
    s.directory == "revoking", s.deciding != 0,
    s' = { ...s, deciding: 0 },
  }
  // Closure stays available after an acknowledgement, early or not, so the
  // early-confirmation fault isolates the acknowledgement rule alone.
  action closeOther = all {
    s.directory == "revoking" or s.directory == "revoked", s.other != 0,
    s' = { ...s, other: 0 },
  }

  // Confirmation requires both partitions closed. The faulty form confirms as
  // soon as the deciding partition closes.
  action confirm(requireAll: bool): bool = all {
    s.directory == "revoking",
    not(s.confirmed),
    s.deciding == 0,
    requireAll.implies(s.other == 0),
    s' = {
      ...s,
      directory: "revoked",
      confirmed: true,
      earlyConfirm: s.earlyConfirm or s.other != 0,
    },
  }

  // A fresh grant issues revision 2 for the same host in every partition.
  action regrant = all {
    s.directory == "revoked",
    s.deciding == 0, s.other == 0,
    s' = { ...s, directory: "regranted", deciding: 2, other: 2 },
  }

  // Admission commits only when the checked revision is the enabled one. The
  // faulty form only checks that some grant is enabled.
  action admit(compareRevision: bool): bool = all {
    s.ticket != 0,
    s.deciding != 0,
    compareRevision.implies(s.ticket == s.deciding),
    s' = {
      ...s,
      ticket: 0,
      launches: s.launches.union(Set(s.ticket)),
      staleLaunch: s.staleLaunch or s.ticket != s.deciding,
    },
  }

  // A stale or closed request is refused and leaves nothing behind.
  action refuse = all {
    s.ticket != 0,
    s.deciding == 0 or s.ticket != s.deciding,
    s' = { ...s, ticket: 0 },
  }

  // A fresh request under the new revision may check and launch.
  action checkAfterRegrant = all {
    s.ticket == 0, s.directory == "regranted",
    s' = { ...s, ticket: s.deciding },
  }

  action rest = any { check, refuse, beginRevoke, closeDeciding, closeOther, regrant, checkAfterRegrant }
  action step = any { rest, confirm(true), admit(true) }
  action enabledOnly = any { rest, confirm(true), admit(false) }
  action earlyConfirmation = any { rest, confirm(false), admit(true) }

  val noStaleLaunch = not(s.staleLaunch)
  val noEarlyConfirmation = not(s.earlyConfirm)
  val safe = noStaleLaunch and noEarlyConfirmation

  // The old launch ran under revision 1 before revocation; the fresh request
  // under revision 2 also launched.
  val completed = s.launches.contains(1) and s.launches.contains(2)
  val notCompleted = not(completed)
}
