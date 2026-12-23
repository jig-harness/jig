// Publication re-runs: a release's counted authorization admits one more
// re-run of each covered failed run at the attempt observed when the
// authorization was counted (OP-HOST-16 item 7). A gates answer covers the
// release's failed runs; a steward record covers its named run at attempt 1,
// once per repository and run, and only with evidence. Reservations keep
// their (run, attempt) exclusivity across releases and require the target's
// current owner generation and the run's current attempt, with the release
// still untagged and free of holds or pending decisions.
module hubPublicationRerun {
  type Hold = { runId: int, attempt: int }
  type Evidence = { runId: int, passingJobs: Set[int], loggedJobs: Set[int], infrastructureFailure: bool }
  pure val releaseIds = Set(1, 2)
  pure val runIds = Set(1, 2)
  pure val jobSets = Set(1, 2).powerset()
  type State = {
    attempt1: int,       // run 1's observed attempt: 1 or 2
    attempt2: int,       // run 2's observed attempt: 1 or 2
    failedJobs1: Set[int], // empty when run 1 passed
    failedJobs2: Set[int], // empty when run 2 passed
    release1: str,       // ready, held, waiting, or tagged
    release2: str,
    evidence: Evidence,  // evidence observed for one steward submission
    pin11: int,          // release 1's authorizedReruns for run 1, 0 = none
    pin12: int,          // release 1's authorizedReruns for run 2
    pin21: int,          // release 2's authorizedReruns for run 1
    pin22: int,          // release 2's authorizedReruns for run 2
    gates1: bool,        // release 1's gates answer was counted
    gates2: bool,        // release 2's gates answer was counted
    ownerGeneration: int, // target's current owner generation: 1 or 2
    held: Set[Hold],     // admitted re-run reservations by (run, attempt)
    stewardRuns: Set[int], // runs with a counted steward record
    fault: str,          // the first broken guarantee, "none" = safe
  }

  var s: State

  action init = {
    nondet jobs1 = jobSets.oneOf()
    nondet jobs2 = jobSets.oneOf()
    s' = {
      attempt1: 1, attempt2: 1,
      failedJobs1: jobs1, failedJobs2: jobs2, release1: "ready", release2: "ready",
      evidence: { runId: 0, passingJobs: Set(), loggedJobs: Set(), infrastructureFailure: false },
      pin11: 0, pin12: 0, pin21: 0, pin22: 0,
      gates1: false, gates2: false, ownerGeneration: 1,
      held: Set(), stewardRuns: Set(),
      fault: "none",
    }
  }

  def attemptOf(runId: int): int =
    if (runId == 1) s.attempt1 else s.attempt2

  def failedJobsOf(runId: int): Set[int] =
    if (runId == 1) s.failedJobs1 else s.failedJobs2

  // Run 1 is shared. Run 2 belongs only to release 1.
  pure def belongsTo(releaseId: int, runId: int): bool =
    releaseId == 1 or runId == 1

  def releaseStatus(releaseId: int): str =
    if (releaseId == 1) s.release1 else s.release2

  def pinOf(releaseId: int, runId: int): int =
    if (releaseId == 1 and runId == 1) s.pin11
    else if (releaseId == 1) s.pin12
    else if (runId == 1) s.pin21
    else s.pin22

  def withPin(releaseId: int, runId: int, pin: int): State =
    if (releaseId == 1 and runId == 1) { ...s, pin11: pin }
    else if (releaseId == 1) { ...s, pin12: pin }
    else if (runId == 1) { ...s, pin21: pin }
    else { ...s, pin22: pin }

  def withAttempt(runId: int, attempt: int): State =
    if (runId == 1) { ...s, attempt1: attempt }
    else { ...s, attempt2: attempt }

  // A tag, hold, or pending decision can intervene after a pin is counted.
  // A tag is terminal. A hold or pending decision can clear.
  action observeReleaseStatus = {
    nondet releaseId = releaseIds.oneOf()
    nondet status = Set("ready", "held", "waiting", "tagged").oneOf()
    all {
      releaseStatus(releaseId) != "tagged",
      releaseStatus(releaseId) != status,
      s' = if (releaseId == 1) { ...s, release1: status } else { ...s, release2: status },
    }
  }

  // The gates answer pins each failed run of this release to its observed
  // attempt. The two faults independently admit a foreign or successful run.
  action authorizeGates(checkMembership: bool, checkFailure: bool): bool = {
    nondet releaseId = releaseIds.oneOf()
    val covered = runIds.filter(id =>
      checkMembership.implies(belongsTo(releaseId, id)) and
      checkFailure.implies(failedJobsOf(id).size() > 0)
    )
    val pin1 = if (covered.contains(1)) s.attempt1 else pinOf(releaseId, 1)
    val pin2 = if (covered.contains(2)) s.attempt2 else pinOf(releaseId, 2)
    all {
      if (releaseId == 1) not(s.gates1) else not(s.gates2),
      releaseStatus(releaseId) != "tagged",
      covered.size() > 0,
      s' = {
        ...s,
        pin11: if (releaseId == 1) pin1 else s.pin11,
        pin12: if (releaseId == 1) pin2 else s.pin12,
        pin21: if (releaseId == 2) pin1 else s.pin21,
        pin22: if (releaseId == 2) pin2 else s.pin22,
        gates1: s.gates1 or releaseId == 1,
        gates2: s.gates2 or releaseId == 2,
      },
    }
  }

  action observeStewardEvidence = {
    nondet runId = runIds.oneOf()
    nondet passing = jobSets.oneOf()
    nondet logged = jobSets.oneOf()
    nondet infrastructure = Set(true, false).oneOf()
    s' = { ...s, evidence: {
      runId: runId, passingJobs: passing, loggedJobs: logged, infrastructureFailure: infrastructure,
    } }
  }

  // A steward record covers its named failed run at attempt 1, once per
  // repository and run. Either source of evidence must cover every failed job.
  // The faulty form accepts coverage of only some of those jobs.
  action authorizeSteward(requireCompleteEvidence: bool, requireFirst: bool, oncePerRun: bool): bool = {
    nondet releaseId = releaseIds.oneOf()
    nondet runId = runIds.oneOf()
    val failedJobs = failedJobsOf(runId)
    val passing = s.evidence.passingJobs
    val logged = s.evidence.loggedJobs
    val infrastructure = s.evidence.infrastructureFailure
    val complete = failedJobs.subseteq(passing) or (infrastructure and failedJobs.subseteq(logged))
    val someCoverage = failedJobs.intersect(passing).size() > 0 or
      (infrastructure and failedJobs.intersect(logged).size() > 0)
    val pinned = withPin(releaseId, runId, attemptOf(runId))
    val outOfScope = attemptOf(runId) != 1 or s.stewardRuns.contains(runId)
    all {
      releaseStatus(releaseId) != "tagged",
      belongsTo(releaseId, runId),
      failedJobs.size() > 0,
      s.evidence.runId == runId,
      if (requireCompleteEvidence) complete else someCoverage,
      requireFirst.implies(attemptOf(runId) == 1),
      oncePerRun.implies(not(s.stewardRuns.contains(runId))),
      s' = {
        ...pinned,
        stewardRuns: s.stewardRuns.union(Set(runId)),
        fault: if (s.fault != "none") s.fault
          else if (outOfScope) "steward-scope"
          else if (not(complete)) "steward-evidence"
          else "none",
      },
    }
  }

  // The source shows a run at its next attempt; a run's attempt never moves
  // back, including after a cancelled check's retry or the release workflow's
  // spent automatic retries.
  action advanceRun = {
    nondet runId = runIds.oneOf()
    all {
      attemptOf(runId) < 2,
      s' = withAttempt(runId, attemptOf(runId) + 1),
    }
  }

  // A new owner lease moves the target's owner generation.
  action newOwner = all {
    s.ownerGeneration < 2,
    s' = { ...s, ownerGeneration: s.ownerGeneration + 1 },
  }

  // One step represents the host's source recheck and the hub's reservation.
  // The host checks the tag and attempt. The hub checks holds, decisions,
  // the pin, owner and (run, attempt) key.
  action reserveRerun(
    checkAuthorization: bool,
    checkCurrentAttempt: bool,
    checkOwnerGeneration: bool,
    checkPin: bool,
    checkExclusivity: bool,
    uncheckedStatus: str
  ): bool = {
    nondet releaseId = releaseIds.oneOf()
    nondet runId = runIds.oneOf()
    nondet requestAttempt = Set(1, 2).oneOf()
    nondet requestGeneration = Set(1, 2).oneOf()
    val pin = pinOf(releaseId, runId)
    val status = releaseStatus(releaseId)
    val reservation = { runId: runId, attempt: requestAttempt }
    val unauthorized = pin == 0
    val pastPin = pin != 0 and requestAttempt > pin
    val duplicate = s.held.contains(reservation)
    val staleOwner = requestGeneration != s.ownerGeneration
    val staleAttempt = requestAttempt != attemptOf(runId)
    all {
      checkAuthorization.implies(pin != 0),
      checkCurrentAttempt.implies(requestAttempt == attemptOf(runId)),
      checkOwnerGeneration.implies(requestGeneration == s.ownerGeneration),
      checkPin.implies(pin >= requestAttempt),
      checkExclusivity.implies(not(s.held.contains(reservation))),
      status == "ready" or status == uncheckedStatus,
      s' = {
        ...s,
        held: s.held.union(Set(reservation)),
        fault: if (s.fault != "none") s.fault
          else if (unauthorized) "unauthorized-rerun"
          else if (pastPin) "rerun-past-pin"
          else if (duplicate) "double-rerun"
          else if (staleOwner) "stale-owner"
          else if (staleAttempt) "stale-attempt"
          else if (status == "tagged") "tagged-release"
          else if (status == "held") "held-release"
          else if (status == "waiting") "waiting-release"
          else "none",
      },
    }
  }

  action rest = any {
    observeReleaseStatus, observeStewardEvidence, advanceRun, newOwner,
    authorizeGates(true, true), authorizeSteward(true, true, true),
  }
  action step = any {
    rest, reserveRerun(true, true, true, true, true, "ready"),
  }
  action unauthorizedRerunStep = any { rest, reserveRerun(false, true, true, false, true, "ready") }
  action rerunPastAuthorization = any { rest, reserveRerun(true, true, true, false, true, "ready") }
  action rivalReleaseRerun = any { rest, reserveRerun(true, true, true, true, false, "ready") }
  action staleOwnerRerun = any { rest, reserveRerun(true, true, false, true, true, "ready") }
  action staleAttemptRerun = any { rest, reserveRerun(true, false, true, true, true, "ready") }
  action gatesIgnoreMembership = any { rest, authorizeGates(false, true) }
  action gatesIgnoreOutcome = any { rest, authorizeGates(true, false) }
  action rerunAfterTag = any { rest, reserveRerun(true, true, true, true, true, "tagged") }
  action rerunWhileHeld = any { rest, reserveRerun(true, true, true, true, true, "held") }
  action rerunWhileWaiting = any { rest, reserveRerun(true, true, true, true, true, "waiting") }
  action stewardScope = any { rest, authorizeSteward(true, false, false) }
  action stewardEvidence = any { rest, authorizeSteward(false, true, true) }

  val rerunWithinAuthorization = s.fault != "unauthorized-rerun" and
    s.fault != "rerun-past-pin"
  val oneReservationPerRunAttempt = s.fault != "double-rerun"
  val rerunFromCurrentOwner = s.fault != "stale-owner"
  val rerunAtCurrentAttempt = s.fault != "stale-attempt"
  val stewardWithinScope = s.fault != "steward-scope" and
    s.fault != "steward-evidence"
  val onlyOwnRunsAuthorized = releaseIds.forall(releaseId => runIds.forall(runId =>
    (pinOf(releaseId, runId) > 0).implies(belongsTo(releaseId, runId))
  ))
  val onlyFailedRunsAuthorized = releaseIds.forall(releaseId => runIds.forall(runId =>
    (pinOf(releaseId, runId) > 0).implies(failedJobsOf(runId).size() > 0)
  ))
  val rerunOnlyUntagged = s.fault != "tagged-release"
  val rerunOnlyUnheld = s.fault != "held-release"
  val rerunWithoutPendingDecision = s.fault != "waiting-release"
  val safe = rerunWithinAuthorization and oneReservationPerRunAttempt and
    rerunFromCurrentOwner and rerunAtCurrentAttempt and stewardWithinScope and
    onlyOwnRunsAuthorized and onlyFailedRunsAuthorized and rerunOnlyUntagged and
    rerunOnlyUnheld and rerunWithoutPendingDecision

  // Useful completion: a failed run is authorized and a re-run reserved.
  val completed = s.held.size() > 0
  val notCompleted = not(completed)
}
