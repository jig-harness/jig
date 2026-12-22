// Publication: at most one attempt holds a shared source branch, and each
// permission admits at most one handoff for its bound operation. A handoff
// whose outcome is unknown keeps the branch blocked, even after the lease
// that covered it expired. No database transaction spans the hub and the
// destination, so a send can land after a point-in-time read found it absent.
module hubPublication {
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
  }

  var s: State

  action init = s' = {
    holder: 0, expired: false, proposal: 0, permit1: "none", permit2: "none",
    inFlight: 0, landed: 0, unresolved: 0, observedAbsent: false, settled: false,
    doubleConsume: false, noProposalAdmit: false, expiredAdmit: false,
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

  action rest = any { expire, expireReservation, propose, reserve, land, readAbsent, fence }
  action step = any { rest, acquire(true), consume(true, true), settle(true) }
  action rivalAfterExpiry = any { rest, acquire(false), consume(true, true), settle(true) }
  action duplicateReceipt = any { rest, acquire(true), consume(false, true), settle(true) }
  action blindAbsentRetry = any { rest, acquire(true), consume(true, true), settle(false) }
  action noProposal = any { rest, acquire(true), consume(true, false), settle(true) }
  action expiredReservation = any { rest, acquire(true), consume(false, true), settle(true) }

  val atMostOneLanding = s.landed <= 1
  val oneHandoffPerPermission = not(s.doubleConsume)
  val admittedOnlyWithProposal = not(s.noProposalAdmit)
  val admittedOnlyUnexpired = not(s.expiredAdmit)
  val safe = atMostOneLanding and oneHandoffPerPermission and admittedOnlyWithProposal and admittedOnlyUnexpired

  // Useful completion: one attempt's send landed and its outcome settled.
  val completed = s.landed == 1 and s.settled
  val notCompleted = not(completed)
}
