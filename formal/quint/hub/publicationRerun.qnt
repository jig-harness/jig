// Publication re-runs: a release's counted authorization admits one more
// re-run of each covered failed run at the attempt observed when the
// authorization was counted (OP-HOST-16 item 7). A gates answer covers the
// release's failed runs; a steward record covers its named run at attempt 1,
// once per repository and run, and only with evidence. Reservations keep
// their (run, attempt) exclusivity across releases, require the reserving
// release's own authorization and membership, and require the target's current
// owner generation and the run's current attempt, with the release still
// untagged and free of holds or pending decisions.
module hubPublicationRerun {
  type ReleaseHold = { releaseId: int, runId: int, attempt: int }
  type Evidence = { runId: int, passingJobs: Set[int], loggedJobs: Set[int], infrastructureFailure: bool }
  pure val releaseIds = Set(1, 2)
  pure val runIds = Set(1, 2)
  pure val jobSets = Set(1, 2).powerset()
  type State = {
    attempt1: int,          // run 1's observed attempt: 1 or 2
    attempt2: int,          // run 2's observed attempt: 1 or 2
    failedJobs1: Set[int],  // empty when run 1 passed at its current attempt
    failedJobs2: Set[int],  // empty when run 2 passed at its current attempt
    release1: str,          // ready, held, waiting, or tagged
    release2: str,
    evidence: Evidence,     // evidence observed for one steward submission
    pin11: int,             // release 1's authorizedReruns for run 1, 0 = none
    pin12: int,             // release 1's authorizedReruns for run 2
    pin21: int,             // release 2's authorizedReruns for run 1
    pin22: int,             // release 2's authorizedReruns for run 2
    gates1: bool,           // release 1's gates answer was counted
    gates2: bool,           // release 2's gates answer was counted
    ownerGeneration: int,   // target's current owner generation: 1 or 2
    held: Set[ReleaseHold], // admitted re-run reservations by (release, run, attempt)
    stewardRuns: Set[int],  // runs with a counted steward record
    unauthorizedRerun: bool,
    rerunPastPin: bool,
    doubleRerun: bool,
    staleOwnerAdmit: bool,
    staleAttemptAdmit: bool,
    taggedReleaseAdmit: bool,
    heldReleaseAdmit: bool,
    waitingReleaseAdmit: bool,
    stewardOutOfScope: bool,
    stewardNoEvidence: bool,
    foreignRunPinned: bool,
    passedRunPinned: bool,
    wrongPinAttempt: bool,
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
      unauthorizedRerun: false, rerunPastPin: false, doubleRerun: false,
      staleOwnerAdmit: false, staleAttemptAdmit: false,
      taggedReleaseAdmit: false, heldReleaseAdmit: false, waitingReleaseAdmit: false,
      stewardOutOfScope: false, stewardNoEvidence: false,
      foreignRunPinned: false, passedRunPinned: false, wrongPinAttempt: false,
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

  pure def pinOfState(st: State, releaseId: int, runId: int): int =
    if (releaseId == 1 and runId == 1) st.pin11
    else if (releaseId == 1) st.pin12
    else if (runId == 1) st.pin21
    else st.pin22

  def pinOf(releaseId: int, runId: int): int =
    pinOfState(s, releaseId, runId)

  def withPin(releaseId: int, runId: int, pin: int): State =
    if (releaseId == 1 and runId == 1) { ...s, pin11: pin }
    else if (releaseId == 1) { ...s, pin12: pin }
    else if (runId == 1) { ...s, pin21: pin }
    else { ...s, pin22: pin }

  def withAttempt(runId: int, attempt: int, jobs: Set[int]): State =
    if (runId == 1) { ...s, attempt1: attempt, failedJobs1: jobs }
    else { ...s, attempt2: attempt, failedJobs2: jobs }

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
  // attempt. Ownership, failure eligibility, and exact observed attempt are
  // checked against the written pins at the time they are written.
  action authorizeGates(checkMembership: bool, checkFailure: bool, pinOffset: int): bool = {
    nondet releaseId = releaseIds.oneOf()
    val covered = runIds.filter(id =>
      checkMembership.implies(belongsTo(releaseId, id)) and
      checkFailure.implies(failedJobsOf(id).size() > 0)
    )
    val pin1 = if (covered.contains(1)) s.attempt1 + pinOffset else pinOf(releaseId, 1)
    val pin2 = if (covered.contains(2)) s.attempt2 + pinOffset else pinOf(releaseId, 2)
    val nextState = {
      ...s,
      pin11: if (releaseId == 1) pin1 else s.pin11,
      pin12: if (releaseId == 1) pin2 else s.pin12,
      pin21: if (releaseId == 2) pin1 else s.pin21,
      pin22: if (releaseId == 2) pin2 else s.pin22,
      gates1: s.gates1 or releaseId == 1,
      gates2: s.gates2 or releaseId == 2,
    }
    val written = runIds.filter(id =>
      covered.contains(id) or pinOfState(nextState, releaseId, id) != pinOf(releaseId, id)
    )
    val foreignPin = written.exists(id => not(belongsTo(releaseId, id)))
    val passedPin = written.exists(id => failedJobsOf(id).size() == 0)
    val wrongPin = written.exists(id => pinOfState(nextState, releaseId, id) != attemptOf(id))
    all {
      if (releaseId == 1) not(s.gates1) else not(s.gates2),
      releaseStatus(releaseId) != "tagged",
      covered.size() > 0,
      s' = {
        ...nextState,
        foreignRunPinned: s.foreignRunPinned or foreignPin,
        passedRunPinned: s.passedRunPinned or passedPin,
        wrongPinAttempt: s.wrongPinAttempt or wrongPin,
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
    val foreignPin = not(belongsTo(releaseId, runId))
    val passedPin = failedJobs.size() == 0
    val wrongPin = pinOfState(pinned, releaseId, runId) != attemptOf(runId)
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
        stewardOutOfScope: s.stewardOutOfScope or outOfScope,
        stewardNoEvidence: s.stewardNoEvidence or not(complete),
        foreignRunPinned: s.foreignRunPinned or foreignPin,
        passedRunPinned: s.passedRunPinned or passedPin,
        wrongPinAttempt: s.wrongPinAttempt or wrongPin,
      },
    }
  }

  // The source shows a run at its next attempt, which may pass or fail with any
  // subset of jobs. A run's attempt never moves back, including after a
  // cancelled check's retry or the release workflow's spent automatic retries.
  action advanceRun = {
    nondet runId = runIds.oneOf()
    nondet nextJobs = jobSets.oneOf()
    all {
      attemptOf(runId) < 2,
      s' = withAttempt(runId, attemptOf(runId) + 1, nextJobs),
    }
  }

  // A new owner lease moves the target's owner generation.
  action newOwner = all {
    s.ownerGeneration < 2,
    s' = { ...s, ownerGeneration: s.ownerGeneration + 1 },
  }

  // One step represents the host's source recheck and the hub's reservation.
  // The host checks membership, the tag and attempt. The hub checks holds,
  // decisions, the reserving release's pin, owner and cross-release
  // (run, attempt) exclusivity.
  action reserveRerun(
    authMode: str,
    checkCurrentAttempt: bool,
    checkOwnerGeneration: bool,
    checkPin: bool,
    exclusivityMode: str,
    uncheckedStatus: str
  ): bool = {
    nondet releaseId = releaseIds.oneOf()
    nondet runId = runIds.oneOf()
    nondet requestAttempt = Set(1, 2).oneOf()
    nondet requestGeneration = Set(1, 2).oneOf()
    val otherReleaseId = if (releaseId == 1) 2 else 1
    val ownPin = pinOf(releaseId, runId)
    val otherPin = pinOf(otherReleaseId, runId)
    val effectivePin = if (authMode == "borrowed" and ownPin == 0) otherPin else ownPin
    val status = releaseStatus(releaseId)
    val releaseReservation = { releaseId: releaseId, runId: runId, attempt: requestAttempt }
    val sameReleaseHeld = s.held.contains(releaseReservation)
    val sameRunAttemptHeld = s.held.exists(h => h.runId == runId and h.attempt == requestAttempt)
    val unauthorized = ownPin == 0
    val pastPin = ownPin != 0 and requestAttempt > ownPin
    val staleOwner = requestGeneration != s.ownerGeneration
    val staleAttempt = requestAttempt != attemptOf(runId)
    all {
      belongsTo(releaseId, runId),
      if (authMode == "none") true else effectivePin != 0,
      checkCurrentAttempt.implies(requestAttempt == attemptOf(runId)),
      checkOwnerGeneration.implies(requestGeneration == s.ownerGeneration),
      checkPin.implies(effectivePin >= requestAttempt),
      if (exclusivityMode == "global") not(sameRunAttemptHeld)
      else if (exclusivityMode == "release-local") not(sameReleaseHeld)
      else true,
      status == "ready" or status == uncheckedStatus,
      s' = {
        ...s,
        held: s.held.union(Set(releaseReservation)),
        unauthorizedRerun: s.unauthorizedRerun or unauthorized,
        rerunPastPin: s.rerunPastPin or pastPin,
        doubleRerun: s.doubleRerun or sameRunAttemptHeld,
        staleOwnerAdmit: s.staleOwnerAdmit or staleOwner,
        staleAttemptAdmit: s.staleAttemptAdmit or staleAttempt,
        taggedReleaseAdmit: s.taggedReleaseAdmit or status == "tagged",
        heldReleaseAdmit: s.heldReleaseAdmit or status == "held",
        waitingReleaseAdmit: s.waitingReleaseAdmit or status == "waiting",
      },
    }
  }

  action rest = any {
    observeReleaseStatus, observeStewardEvidence, advanceRun, newOwner,
    authorizeGates(true, true, 0), authorizeSteward(true, true, true),
  }
  action step = any {
    rest, reserveRerun("own", true, true, true, "global", "ready"),
  }
  action unauthorizedRerunStep = any { rest, reserveRerun("none", true, true, false, "global", "ready") }
  action otherReleaseAuthorization = any { rest, reserveRerun("borrowed", true, true, true, "global", "ready") }
  action rerunPastAuthorization = any { rest, reserveRerun("own", true, true, false, "global", "ready") }
  action rivalReleaseRerun = any { rest, reserveRerun("own", true, true, true, "release-local", "ready") }
  action staleOwnerRerun = any { rest, reserveRerun("own", true, false, true, "global", "ready") }
  action staleAttemptRerun = any { rest, reserveRerun("own", false, true, true, "global", "ready") }
  action gatesIgnoreMembership = any { rest, authorizeGates(false, true, 0) }
  action gatesIgnoreOutcome = any { rest, authorizeGates(true, false, 0) }
  action gatesWrongPin = any { rest, authorizeGates(true, true, 1) }
  action rerunAfterTag = any { rest, reserveRerun("own", true, true, true, "global", "tagged") }
  action rerunWhileHeld = any { rest, reserveRerun("own", true, true, true, "global", "held") }
  action rerunWhileWaiting = any { rest, reserveRerun("own", true, true, true, "global", "waiting") }
  action stewardScope = any { rest, authorizeSteward(true, false, false) }
  action stewardEvidence = any { rest, authorizeSteward(false, true, true) }

  val rerunWithinAuthorization = not(s.unauthorizedRerun) and not(s.rerunPastPin)
  val oneReservationPerRunAttempt = not(s.doubleRerun)
  val rerunFromCurrentOwner = not(s.staleOwnerAdmit)
  val rerunAtCurrentAttempt = not(s.staleAttemptAdmit)
  val stewardWithinScope = not(s.stewardOutOfScope) and not(s.stewardNoEvidence)
  val onlyOwnRunsAuthorized = not(s.foreignRunPinned)
  val onlyFailedRunsAuthorized = not(s.passedRunPinned)
  val pinMatchesObservedAttempt = not(s.wrongPinAttempt)
  val rerunOnlyUntagged = not(s.taggedReleaseAdmit)
  val rerunOnlyUnheld = not(s.heldReleaseAdmit)
  val rerunWithoutPendingDecision = not(s.waitingReleaseAdmit)
  val safe = rerunWithinAuthorization and oneReservationPerRunAttempt and
    rerunFromCurrentOwner and rerunAtCurrentAttempt and stewardWithinScope and
    onlyOwnRunsAuthorized and onlyFailedRunsAuthorized and pinMatchesObservedAttempt and
    rerunOnlyUntagged and rerunOnlyUnheld and rerunWithoutPendingDecision

  // Useful completion: a failed run is authorized and a re-run reserved.
  val completed = s.held.size() > 0
  val notCompleted = not(completed)
}
