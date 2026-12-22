// Publication: at most one attempt holds a shared source branch, and each
// permission admits at most one handoff for its bound operation. A handoff
// whose outcome is unknown keeps the branch blocked, even after the lease
// that covered it expired. No database transaction spans the hub and the
// destination, so a send can land after a point-in-time read found it absent.
//
// A release's counted authorization admits one more re-run of each covered
// failed run at the attempt observed when the authorization was counted
// (OP-HOST-16 item 7). A gates answer covers the release's failed runs; a
// steward record covers its named run at attempt 1, once per repository and
// run, and only with evidence. Reservations keep their (run, attempt)
// exclusivity across releases and require the target's current owner
// generation and the run's current attempt, with the release still untagged
// and free of holds or pending decisions.
module hubPublication {
  type Hold = { runId: int, attempt: int }
  type Evidence = { runId: int, passingJobs: Set[int], loggedJobs: Set[int], infrastructureFailure: bool }
  pure val releaseIds = Set(1, 2)
  pure val runIds = Set(1, 2)
  pure val jobSets = Set(1, 2).powerset()
  type State = {
    holder: int,         // attempt holding the branch lease, 0 = free
    expired: bool,       // the holder's lease ran out
    proposal: int,       // attempt whose patch digest is recorded, 0 = none
    permit1: str,        // permission of attempt 1: none, reserved, expired, consumed
    permit2: str,        // permission of attempt 2
    inFlight: int,       // admitted sends that neither landed nor were fenced
    landed: int,         // times the bound operation reached the destination
    unresolved: int,     // attempt whose handoff outcome is unknown, 0 = none
    observedAbsent: bool, // a point-in-time read saw nothing at the destination
    settled: bool,       // the operation landed and its outcome is confirmed
    doubleConsume: bool, // a permission admitted a second handoff
    noProposalAdmit: bool, // a push was admitted without its recorded proposal
    expiredAdmit: bool,  // a handoff was admitted from an expired reservation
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
    unauthorizedRerun: bool, // a re-run was admitted without its release's authorization
    rerunPastPin: bool,  // a re-run was admitted past its pinned authorization
    doubleRerun: bool,   // a second reservation for the same run and attempt
    staleOwnerAdmit: bool, // a re-run was admitted from a stale owner generation
    staleAttemptAdmit: bool, // a re-run was admitted for an attempt the run moved past
    stewardOutOfScope: bool, // a steward record was counted for a later attempt or again
    stewardNoEvidence: bool, // a steward record was counted without complete evidence
    taggedReleaseAdmit: bool, // the host reserved after observing the tag
    heldReleaseAdmit: bool, // the hub reserved while the release was held
    waitingReleaseAdmit: bool, // the hub reserved while a decision was pending
  }

  var s: State

  action init = {
    nondet jobs1 = jobSets.oneOf()
    nondet jobs2 = jobSets.oneOf()
    s' = {
      holder: 0, expired: false, proposal: 0, permit1: "none", permit2: "none",
      inFlight: 0, landed: 0, unresolved: 0, observedAbsent: false, settled: false,
      doubleConsume: false, noProposalAdmit: false, expiredAdmit: false,
      attempt1: 1, attempt2: 1,
      failedJobs1: jobs1, failedJobs2: jobs2, release1: "ready", release2: "ready",
      evidence: { runId: 0, passingJobs: Set(), loggedJobs: Set(), infrastructureFailure: false },
      pin11: 0, pin12: 0, pin21: 0, pin22: 0,
      gates1: false, gates2: false, ownerGeneration: 1,
      held: Set(), stewardRuns: Set(),
      unauthorizedRerun: false, rerunPastPin: false, doubleRerun: false,
      staleOwnerAdmit: false, staleAttemptAdmit: false,
      stewardOutOfScope: false, stewardNoEvidence: false,
      taggedReleaseAdmit: false, heldReleaseAdmit: false, waitingReleaseAdmit: false,
    }
  }

  def permitOf(a: int): str = if (a == 1) s.permit1 else s.permit2

  // An attempt takes the branch when it is free. After expiry a rival may take
  // it only when no handoff is unresolved; the faulty form ignores that.
  action acquire(waitForUnresolved: bool): bool = {
    nondet a = Set(1, 2).oneOf()
    all {
      not(s.settled),
      s.holder != a,
      s.holder == 0 or s.expired,
      waitForUnresolved.implies(s.unresolved == 0),
      s' = { ...s, holder: a, expired: false },
    }
  }

  action expire = all {
    s.holder != 0, not(s.expired),
    s' = { ...s, expired: true },
  }

  // An unconsumed reservation reaches its expiry instant. The safe form
  // refuses to consume it; the faulty form admits the handoff anyway.
  action expireReservation = {
    nondet a = Set(1, 2).oneOf()
    all {
      permitOf(a) == "reserved",
      s' = if (a == 1)
        { ...s, permit1: "expired" }
      else
        { ...s, permit2: "expired" },
    }
  }

  // A proposal binds the holder's patch before any push is admitted.
  action propose = all {
    s.holder != 0, s.proposal != s.holder,
    s' = { ...s, proposal: s.holder },
  }

  action reserve = all {
    s.holder != 0, not(s.expired), s.proposal == s.holder,
    permitOf(s.holder) == "none",
    s' = if (s.holder == 1) { ...s, permit1: "reserved" } else { ...s, permit2: "reserved" },
  }

  // Consuming a permission records the possibly-sent mark durably before the
  // transport handoff. The safe form needs a reserved unexpired permission, a
  // live lease and a matching proposal; the faulty forms consume an expired
  // reservation, deliver the same receipt twice or admit without the proposal.
  action consume(strictPermit: bool, needProposal: bool): bool = {
    nondet a = Set(1, 2).oneOf()
    all {
      s.holder == a, not(s.expired),
      strictPermit.implies(permitOf(a) == "reserved"),
      not(strictPermit).implies(permitOf(a) != "none"),
      needProposal.implies(s.proposal == a),
      s' = {
        ...s,
        permit1: if (a == 1) "consumed" else s.permit1,
        permit2: if (a == 2) "consumed" else s.permit2,
        inFlight: s.inFlight + 1,
        unresolved: a,
        doubleConsume: s.doubleConsume or permitOf(a) == "consumed",
        noProposalAdmit: s.noProposalAdmit or s.proposal != a,
        expiredAdmit: s.expiredAdmit or permitOf(a) == "expired",
      },
    }
  }

  // The send reaches the destination unless the destination fenced it.
  action land = all {
    s.inFlight > 0,
    s' = { ...s, inFlight: s.inFlight - 1, landed: s.landed + 1 },
  }

  // A read of the destination while a send is in flight may see nothing.
  action readAbsent = all {
    s.inFlight > 0, s.landed == 0,
    s' = { ...s, observedAbsent: true },
  }

  // A destination exclusion proof refuses every send still in flight.
  action fence = all {
    s.inFlight > 0,
    s' = { ...s, inFlight: 0 },
  }

  // Source and sender evidence settles the outcome. A bare point-in-time read
  // of "absent" is not evidence while a send is in flight; only the faulty
  // form accepts it and releases the block.
  action settle(requireExclusionProof: bool): bool = all {
    s.unresolved != 0,
    s.inFlight == 0 or (not(requireExclusionProof) and s.observedAbsent),
    s' = {
      ...s,
      unresolved: 0,
      settled: s.landed > 0,
      holder: if (s.landed > 0) s.holder else 0,
      expired: false,
      observedAbsent: false,
      proposal: if (s.landed > 0) s.proposal else 0,
      permit1: if (s.landed > 0) s.permit1 else "none",
      permit2: if (s.landed > 0) s.permit2 else "none",
    },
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
        stewardOutOfScope: s.stewardOutOfScope or
          (attemptOf(runId) != 1 or s.stewardRuns.contains(runId)),
        stewardNoEvidence: s.stewardNoEvidence or not(complete),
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
        doubleRerun: s.doubleRerun or s.held.contains(reservation),
        unauthorizedRerun: s.unauthorizedRerun or pin == 0,
        rerunPastPin: s.rerunPastPin or (pin != 0 and requestAttempt > pin),
        staleOwnerAdmit: s.staleOwnerAdmit or requestGeneration != s.ownerGeneration,
        staleAttemptAdmit: s.staleAttemptAdmit or requestAttempt != attemptOf(runId),
        taggedReleaseAdmit: s.taggedReleaseAdmit or status == "tagged",
        heldReleaseAdmit: s.heldReleaseAdmit or status == "held",
        waitingReleaseAdmit: s.waitingReleaseAdmit or status == "waiting",
      },
    }
  }

  action rest = any {
    expire, expireReservation, propose, reserve, land, readAbsent, fence,
    observeReleaseStatus, observeStewardEvidence, advanceRun, newOwner,
    authorizeGates(true, true), authorizeSteward(true, true, true),
  }
  action step = any {
    rest, acquire(true), consume(true, true), settle(true),
    reserveRerun(true, true, true, true, true, "ready"),
  }
  action rivalAfterExpiry = any { rest, acquire(false), consume(true, true), settle(true) }
  action duplicateReceipt = any { rest, acquire(true), consume(false, true), settle(true) }
  action blindAbsentRetry = any { rest, acquire(true), consume(true, true), settle(false) }
  action noProposal = any { rest, acquire(true), consume(true, false), settle(true) }
  action expiredReservation = any { rest, acquire(true), consume(false, true), settle(true) }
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

  val atMostOneLanding = s.landed <= 1
  val oneHandoffPerPermission = not(s.doubleConsume)
  val admittedOnlyWithProposal = not(s.noProposalAdmit)
  val admittedOnlyUnexpired = not(s.expiredAdmit)
  val rerunWithinAuthorization = not(s.unauthorizedRerun) and not(s.rerunPastPin)
  val oneReservationPerRunAttempt = not(s.doubleRerun)
  val rerunFromCurrentOwner = not(s.staleOwnerAdmit)
  val rerunAtCurrentAttempt = not(s.staleAttemptAdmit)
  val stewardWithinScope = not(s.stewardOutOfScope) and not(s.stewardNoEvidence)
  val onlyOwnRunsAuthorized = releaseIds.forall(releaseId => runIds.forall(runId =>
    (pinOf(releaseId, runId) > 0).implies(belongsTo(releaseId, runId))
  ))
  val onlyFailedRunsAuthorized = releaseIds.forall(releaseId => runIds.forall(runId =>
    (pinOf(releaseId, runId) > 0).implies(failedJobsOf(runId).size() > 0)
  ))
  val rerunOnlyUntagged = not(s.taggedReleaseAdmit)
  val rerunOnlyUnheld = not(s.heldReleaseAdmit)
  val rerunWithoutPendingDecision = not(s.waitingReleaseAdmit)
  val safe = atMostOneLanding and oneHandoffPerPermission and admittedOnlyWithProposal and
    admittedOnlyUnexpired and rerunWithinAuthorization and oneReservationPerRunAttempt and
    rerunFromCurrentOwner and rerunAtCurrentAttempt and stewardWithinScope and
    onlyOwnRunsAuthorized and onlyFailedRunsAuthorized and rerunOnlyUntagged and rerunOnlyUnheld and
    rerunWithoutPendingDecision

  // Useful completion exercises both branch publication and re-run admission.
  val completed = s.landed == 1 and s.settled and s.held.size() > 0
  val notCompleted = not(completed)
}
