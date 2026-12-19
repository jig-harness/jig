// Source intake: a source change reaches the repository partition and the
// work partition in two commits, and a crash can fall between them. The hub
// records the watermark and the invalidation obligation in one commit before it
// acknowledges the source, so a claim made after the crash cannot admit work on
// eligibility computed before the change.
module hubSourceIntake {
  type State = {
    watermark: int,     // newest source revision committed in the repository partition
    seen: int,          // revision the work partition evaluated eligibility at
    obligation: bool,   // an invalidation is owed to the work partition
    acked: bool,        // the source was told the change was taken
    crashed: bool,
    admitted: Set[int], // revisions at which a claim admitted work
    staleAdmission: bool,
    crashedOnce: bool,        // the hub crashed after taking a change
    replayedAfterCrash: bool, // the obligation was replayed after that crash
    claimedAfterReplay: bool, // a claim admitted work after that replay
  }

  var s: State

  action init = s' = {
    watermark: 0, seen: 0, obligation: false, acked: false, crashed: false,
    admitted: Set(), staleAdmission: false,
    crashedOnce: false, replayedAfterCrash: false, claimedAfterReplay: false,
  }

  // The safe commit writes watermark and obligation together. The faulty
  // commit acknowledges after the watermark alone, so a crash loses the
  // invalidation.
  action intake(withObligation: bool): bool = all {
    not(s.crashed), s.watermark < 2,
    s' = {
      ...s,
      watermark: s.watermark + 1,
      obligation: withObligation,
      acked: true,
    },
  }

  action crash = all {
    s.watermark > 0, not(s.crashed),
    s' = { ...s, crashed: true, crashedOnce: true },
  }

  action restart = all {
    s.crashed,
    s' = { ...s, crashed: false },
  }

  // Replaying the obligation re-evaluates eligibility at the committed
  // watermark; replaying it twice changes nothing.
  action replayObligation = all {
    not(s.crashed), s.obligation,
    s' = {
      ...s,
      obligation: false,
      seen: s.watermark,
      replayedAfterCrash: s.replayedAfterCrash or s.crashedOnce,
    },
  }

  // A claim admits work on the eligibility the work partition holds. The safe
  // form refuses while an invalidation is owed; the faulty form does not.
  action claim(checkObligation: bool): bool = all {
    not(s.crashed), s.seen > 0,
    checkObligation.implies(not(s.obligation)),
    s' = {
      ...s,
      admitted: s.admitted.union(Set(s.seen)),
      staleAdmission: s.staleAdmission or s.seen < s.watermark,
      claimedAfterReplay: s.claimedAfterReplay or s.replayedAfterCrash,
    },
  }

  // The first evaluation of a fresh change, before any obligation exists.
  action evaluate = all {
    not(s.crashed), s.seen < s.watermark, not(s.obligation),
    s' = { ...s, seen: s.watermark },
  }

  action rest = any { crash, restart, replayObligation, evaluate }
  action step = any { rest, intake(true), claim(true) }
  action lostObligation = any { rest, intake(false), claim(true) }
  action claimIgnoresObligation = any { rest, intake(true), claim(false) }

  val noStaleAdmission = not(s.staleAdmission)

  // Useful completion: a change arrived, the hub crashed, recovery replayed the
  // obligation and a claim admitted work at the new revision.
  val completed =
    s.claimedAfterReplay and s.admitted.contains(1) and s.watermark == 1 and s.seen == 1
  val notCompleted = not(completed)
}
