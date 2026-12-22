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
// generation and the run's current attempt.
module hubPublication {
  type Hold = { run: int, attempt: int }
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
    stewardNoEvidence: bool, // a steward record was counted without evidence
  }

  var s: State

  action init = s' = {
    holder: 0, expired: false, proposal: 0, permit1: "none", permit2: "none",
    inFlight: 0, landed: 0, unresolved: 0, observedAbsent: false, settled: false,
    doubleConsume: false, noProposalAdmit: false, expiredAdmit: false,
    attempt1: 1, attempt2: 1,
    pin11: 0, pin12: 0, pin21: 0, pin22: 0,
    gates1: false, gates2: false, ownerGeneration: 1,
    held: Set(), stewardRuns: Set(),
    unauthorizedRerun: false, rerunPastPin: false, doubleRerun: false,
    staleOwnerAdmit: false, staleAttemptAdmit: false,
    stewardOutOfScope: false, stewardNoEvidence: false,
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

  def attemptOf(run: int): int =
    if (run == 1) s.attempt1 else s.attempt2

  def pinOf(release: int, run: int): int =
    if (release == 1 and run == 1) s.pin11
    else if (release == 1) s.pin12
    else if (run == 1) s.pin21
    else s.pin22

  def withPin(release: int, run: int, pin: int): State =
    if (release == 1 and run == 1) { ...s, pin11: pin }
    else if (release == 1) { ...s, pin12: pin }
    else if (run == 1) { ...s, pin21: pin }
    else { ...s, pin22: pin }

  def withAttempt(run: int, attempt: int): State =
    if (run == 1) { ...s, attempt1: attempt }
    else { ...s, attempt2: attempt }

  // The release decision's gates answer covers the release's failed runs and
  // pins each run to its observed attempt. It is offered once per release.
  action authorizeGates = {
    nondet release = Set(1, 2).oneOf()
    all {
      if (release == 1) not(s.gates1) else not(s.gates2),
      s' = if (release == 1)
        { ...s, pin11: s.attempt1, pin12: s.attempt2, gates1: true }
      else
        { ...s, pin21: s.attempt1, pin22: s.attempt2, gates2: true },
    }
  }

  // A steward record covers its named run only, at attempt 1, once per
  // repository and run, and only with passing history for every failed job
  // or complete infrastructure failure evidence. Faulty forms skip a check.
  action authorizeSteward(
    requireEvidence: bool,
    requireFirst: bool,
    oncePerRun: bool,
  ): bool = {
    nondet release = Set(1, 2).oneOf()
    nondet run = Set(1, 2).oneOf()
    nondet evidence = Set(true, false).oneOf()
    all {
      requireEvidence.implies(evidence),
      requireFirst.implies(attemptOf(run) == 1),
      oncePerRun.implies(not(s.stewardRuns.contains(run))),
      s' = {
        ...withPin(release, run, attemptOf(run)),
        stewardRuns: s.stewardRuns.union(Set(run)),
        stewardOutOfScope: s.stewardOutOfScope or
          (attemptOf(run) != 1 or s.stewardRuns.contains(run)),
        stewardNoEvidence: s.stewardNoEvidence or not(evidence),
      },
    }
  }

  // The source shows a run at its next attempt; a run's attempt never moves
  // back, including after a cancelled check's retry or the release workflow's
  // spent automatic retries.
  action advanceRun = {
    nondet run = Set(1, 2).oneOf()
    all {
      attemptOf(run) < 2,
      s' = withAttempt(run, attemptOf(run) + 1),
    }
  }

  // A new owner lease moves the target's owner generation.
  action newOwner = all {
    s.ownerGeneration < 2,
    s' = { ...s, ownerGeneration: s.ownerGeneration + 1 },
  }

  // The owner host reads the release and the run, then reserves one
  // forge.write rerun-checks for a covered run at its current attempt. The
  // hub admits it while the attempt is within the release's pin, the owner
  // generation is current and (run, attempt) is not already held. Faulty forms
  // skip one check each.
  action reserveRerun(
    checkAuthorization: bool,
    checkCurrentAttempt: bool,
    checkOwnerGeneration: bool,
    checkPin: bool,
    checkExclusivity: bool,
  ): bool = {
    nondet release = Set(1, 2).oneOf()
    nondet run = Set(1, 2).oneOf()
    nondet requestAttempt = Set(1, 2).oneOf()
    nondet requestGeneration = Set(1, 2).oneOf()
    all {
      checkAuthorization.implies(pinOf(release, run) != 0),
      checkCurrentAttempt.implies(requestAttempt >= attemptOf(run)),
      checkOwnerGeneration.implies(requestGeneration == s.ownerGeneration),
      checkPin.implies(pinOf(release, run) >= requestAttempt),
      checkExclusivity.implies(
        not(s.held.contains({ run: run, attempt: requestAttempt })),
      ),
      s' = {
        ...s,
        held: s.held.union(Set({ run: run, attempt: requestAttempt })),
        doubleRerun: s.doubleRerun or
          s.held.contains({ run: run, attempt: requestAttempt }),
        unauthorizedRerun: s.unauthorizedRerun or pinOf(release, run) == 0,
        rerunPastPin: s.rerunPastPin or
          (pinOf(release, run) != 0 and requestAttempt > pinOf(release, run)),
        staleOwnerAdmit: s.staleOwnerAdmit or
          requestGeneration != s.ownerGeneration,
        staleAttemptAdmit: s.staleAttemptAdmit or
          requestAttempt < attemptOf(run),
      },
    }
  }

  action rest = any {
    expire, expireReservation, propose, reserve, land, readAbsent, fence,
    authorizeGates, authorizeSteward(true, true, true), advanceRun, newOwner,
  }
  action step = any {
    rest, acquire(true), consume(true, true), settle(true),
    reserveRerun(true, true, true, true, true),
  }
  action rivalAfterExpiry = any { rest, acquire(false), consume(true, true), settle(true) }
  action duplicateReceipt = any { rest, acquire(true), consume(false, true), settle(true) }
  action blindAbsentRetry = any { rest, acquire(true), consume(true, true), settle(false) }
  action noProposal = any { rest, acquire(true), consume(true, false), settle(true) }
  action expiredReservation = any { rest, acquire(true), consume(false, true), settle(true) }
  action unauthorizedRerunStep = any { rest, reserveRerun(false, true, true, false, true) }
  action rerunPastAuthorization = any { rest, reserveRerun(true, true, true, false, true) }
  action rivalReleaseRerun = any { rest, reserveRerun(true, true, true, true, false) }
  action staleOwnerRerun = any { rest, reserveRerun(true, true, false, true, true) }
  action staleAttemptRerun = any { rest, reserveRerun(true, false, true, true, true) }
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
  val safe = atMostOneLanding and oneHandoffPerPermission and admittedOnlyWithProposal and admittedOnlyUnexpired and rerunWithinAuthorization and oneReservationPerRunAttempt and rerunFromCurrentOwner and rerunAtCurrentAttempt and stewardWithinScope

  // Useful completion: one attempt's send landed and its outcome settled.
  val completed = s.landed == 1 and s.settled
  val notCompleted = not(completed)
}
