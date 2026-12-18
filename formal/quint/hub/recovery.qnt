// Recovery: a restore keeps every outstanding obligation or stays paused, a
// prior coordinator's delayed append cannot land once recovery opened, and a
// late result cannot settle a later attempt. The independent recovery log
// holds one entry per obligation the hub acknowledged; a restored database
// can be older than that log.
module hubRecovery {
  type State = {
    logLen: int,         // entries in the independent recovery log
    dbLen: int,          // obligations the restored or live database holds
    backupLen: int,      // obligations in the newest backup
    paused: bool,        // recovery is paused after a restore
    generation: int,     // authority generation
    coordinator: int,    // fence token of the coordinator allowed to append
    delayed: int,        // fence token of an append still in flight, 0 = none
    attempt: int,        // current attempt of the recovered work
    lateFrom: int,       // attempt whose result arrives late, 0 = none
    resumedWithGap: bool,
    staleAppend: bool,
    wrongSettle: bool,
    settled: bool,
  }

  var s: State

  action init = s' = {
    logLen: 0, dbLen: 0, backupLen: 0, paused: false, generation: 1,
    coordinator: 1, delayed: 0, attempt: 1, lateFrom: 0,
    resumedWithGap: false, staleAppend: false, wrongSettle: false, settled: false,
  }

  // Append-before-commit: the log entry exists before the database commit.
  action record = all {
    not(s.paused), s.logLen < 3,
    s' = { ...s, logLen: s.logLen + 1, dbLen: s.dbLen + 1 },
  }

  action backup = all {
    not(s.paused),
    s' = { ...s, backupLen: s.dbLen },
  }

  // Restoring an older image loses obligations that the log still holds, and
  // the next coordinator takes a higher fence token.
  action restore = all {
    s.backupLen < s.dbLen, not(s.paused),
    s' = { ...s, dbLen: s.backupLen, paused: true, coordinator: s.coordinator + 1 },
  }

  // Replaying the log from the anchor brings back one lost obligation.
  action replayLog = all {
    s.paused, s.dbLen < s.logLen,
    s' = { ...s, dbLen: s.dbLen + 1 },
  }

  // Resuming advances the authority generation. It needs every obligation
  // back; the faulty form resumes despite a gap in the log.
  action resume(requireComplete: bool): bool = all {
    s.paused,
    requireComplete.implies(s.dbLen == s.logLen),
    s' = {
      ...s,
      paused: false,
      generation: s.generation + 1,
      resumedWithGap: s.resumedWithGap or s.dbLen < s.logLen,
    },
  }

  // The previous coordinator still has an append in flight.
  action startDelayedAppend = all {
    s.delayed == 0,
    s' = { ...s, delayed: s.coordinator },
  }

  // The log anchor compares the fence token on every append. The faulty form
  // accepts the delayed append from the fenced coordinator.
  action landDelayedAppend(checkFence: bool): bool = all {
    s.delayed != 0,
    checkFence.implies(s.delayed == s.coordinator),
    s' = {
      ...s,
      delayed: 0,
      logLen: if (checkFence and s.delayed != s.coordinator) s.logLen else s.logLen + 1,
      staleAppend: s.staleAppend or s.delayed != s.coordinator,
    },
  }

  action newAttempt = all {
    not(s.paused), s.attempt < 2,
    s' = { ...s, attempt: s.attempt + 1, lateFrom: s.attempt },
  }

  // A result settles only the attempt it belongs to.
  action lateResult(checkAttempt: bool): bool = all {
    s.lateFrom != 0,
    checkAttempt.implies(s.lateFrom == s.attempt),
    s' = {
      ...s,
      lateFrom: 0,
      wrongSettle: s.wrongSettle or s.lateFrom != s.attempt,
    },
  }

  action settleCurrent = all {
    not(s.paused), s.lateFrom == 0, s.logLen > 0,
    s' = { ...s, settled: true },
  }

  action rest = any { record, backup, restore, replayLog, startDelayedAppend, newAttempt, settleCurrent }
  action step = any { rest, resume(true), landDelayedAppend(true), lateResult(true) }
  action resumeWithGap = any { rest, resume(false), landDelayedAppend(true), lateResult(true) }
  action delayedAppend = any { rest, resume(true), landDelayedAppend(false), lateResult(true) }
  action lateSettlement = any { rest, resume(true), landDelayedAppend(true), lateResult(false) }

  val noResumeWithGap = not(s.resumedWithGap)
  val noStaleAppend = not(s.staleAppend)
  val noWrongSettlement = not(s.wrongSettle)
  val safe = noResumeWithGap and noStaleAppend and noWrongSettlement

  // Useful completion: a restore lost an obligation, the log restored it, the
  // hub resumed and the current attempt settled.
  val completed = s.generation == 2 and s.dbLen == s.logLen and s.logLen > 0 and s.settled
  val notCompleted = not(completed)
}
