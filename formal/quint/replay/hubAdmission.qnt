// Hub admission replay: the decision and the next state for every attempted
// event, including a refusal that leaves the state unchanged. The bounded
// models in ../hub search orderings of actions and say nothing about what the
// hub answers to a request it refuses. This model answers that question for a
// recorded list of attempted events, so its answers can be compared with the
// Lean model's one step at a time. It restates in Quint the transition that
// formal/JigFormal/HubAdmission/Model.lean defines, and imports nothing
// generated. Agreement therefore catches a slip in transcribing a rule or in
// evaluating one. It does not catch a rule both models state wrongly: that
// needs the protocol catalog (design/hub-protocol/catalog-*.md) or a layer
// that was not written from the model.
//
// Sentinels, so a trace converts from ITF without optional values:
//   -1 stands for "none" in every integer field that can be absent
//   (enabledRevision, lease id, invocation, reservation, ...), and "" stands
//   for "none" in every string field (evidence, code, state, ...).
//
// The module `hubAdmissionReplay` holds the pure decision function `apply`.
// The module `hubAdmissionDriver` walks a list of cases through it, one event
// per step, so one `quint run` covers every case.
module hubAdmissionReplay {
  type Host = {
    host: int,
    enabledRevision: int,  // -1 = no revision enabled
    issuedRevision: int,
    incarnation: int,
  }

  // A lease with id -1 is "no lease".
  type Lease = {
    id: int, attempt: int, host: int, incarnation: int, grantRevision: int,
  }

  type Reservation = {
    id: int, attempt: int, host: int, grantRevision: int, incarnation: int,
    lease: int, effectKind: str,
    state: str,            // free, reserved, abandoned, possibly-started, ...
    evidence: str,         // "" until settled
    invocation: int,       // -1 until admitted
    auditOk: bool, replyRight: bool, ready: bool, dead: bool,
    receiptsIssued: int, receiptInFlight: bool,
    journal: str,          // undecided, handoff-started, burned-unused
    fenced: bool, senderExcluded: bool, destinationExcluded: bool,
    authoritativeAbsent: bool, authoritativeApplied: bool,
    handoffs: int, launches: int,
  }

  type State = {
    hosts: List[Host],
    quarantine: bool,
    lease: Lease,
    reservations: List[Reservation],
    nextLease: int,
  }

  // Arguments an event does not carry are -1 or "".
  type Event = {
    op: str, host: int, attempt: int, grantRevision: int, leaseId: int,
    incarnation: int, reservation: int, invocation: int, evidence: str,
    decision: str, effectKind: str,
  }

  // kind is one of the decision kinds of the vectors, or "unknown-operation".
  type Decision = {
    kind: str, code: str, catalogCode: bool, reservation: int,
    invocation: int, state: str, evidence: str, exclusivityStillHeld: bool,
  }

  type Out = { state: State, decision: Decision }

  pure val noLease: Lease =
    { id: -1, attempt: 0, host: 0, incarnation: 0, grantRevision: 0 }

  pure val absentReservation: Reservation = {
    id: -1, attempt: 0, host: 0, grantRevision: 0, incarnation: 0, lease: 0,
    effectKind: "launch", state: "free", evidence: "", invocation: -1,
    auditOk: false, replyRight: false, ready: false, dead: false,
    receiptsIssued: 0, receiptInFlight: false, journal: "undecided",
    fenced: false, senderExcluded: false, destinationExcluded: false,
    authoritativeAbsent: false, authoritativeApplied: false,
    handoffs: 0, launches: 0,
  }

  pure val noDecision: Decision = {
    kind: "", code: "", catalogCode: false, reservation: -1, invocation: -1,
    state: "", evidence: "", exclusivityStillHeld: false,
  }

  // ---- lookups and updates -------------------------------------------------

  pure def mapList(l: List[a], f: (a) => b): List[b] =
    l.foldl([], (acc, x) => acc.append(f(x)))

  pure def hostOf(s: State, h: int): Host = {
    val found = s.hosts.select(x => x.host == h)
    if (found.length() > 0) found.nth(0)
    else { host: h, enabledRevision: 1, issuedRevision: 1, incarnation: 1 }
  }

  pure def updHost(s: State, h: int, f: Host => Host): State =
    { ...s, hosts: s.hosts.mapList(x => if (x.host == h) f(x) else x) }

  pure def has(s: State, r: int): bool = r >= 0 and r < s.reservations.length()

  pure def resOf(s: State, r: int): Reservation =
    if (has(s, r)) s.reservations.nth(r) else absentReservation

  pure def updRes(s: State, r: int, f: Reservation => Reservation): State =
    if (has(s, r)) { ...s, reservations: s.reservations.replaceAt(r, f(resOf(s, r))) }
    else s

  pure def updAll(s: State, f: Reservation => Reservation): State =
    { ...s, reservations: s.reservations.mapList(f) }

  pure def hasLease(s: State): bool = s.lease.id >= 0

  // ---- phases --------------------------------------------------------------

  pure def isOpen(p: str): bool =
    p == "possibly-started" or p == "possibly-sent" or p == "running" or p == "escalated"

  pure def isSettled(p: str): bool =
    p == "confirmed-applied" or p == "definite-refusal" or
    p == "confirmed-absent" or p == "operator-resolved"

  pure def isConsumed(p: str): bool = isOpen(p) or isSettled(p)

  pure def isUncertain(p: str): bool =
    p == "possibly-sent" or p == "possibly-started" or p == "running"

  pure def noOpen(s: State): bool =
    s.reservations.select(x => isOpen(x.state)).length() == 0

  // A reservation holds exclusivity while admitted and unsettled, or while it
  // is only reserved under the live lease it was made under.
  pure def holdsExclusivity(s: State, x: Reservation): bool =
    isOpen(x.state) or
    (x.state == "reserved" and hasLease(s) and
      s.lease.id == x.lease and s.lease.attempt == x.attempt)

  pure def noHeld(s: State): bool =
    s.reservations.select(x => holdsExclusivity(s, x)).length() == 0

  pure def restoreReady(s: State): bool =
    s.reservations.select(x =>
      not(isSettled(x.state) or x.state == "abandoned" or x.state == "escalated")
    ).length() == 0

  // ---- decisions -----------------------------------------------------------

  pure def plain(kind: str): Decision = { ...noDecision, kind: kind }

  pure def isLocalCode(code: str): bool =
    code == "no-reply-right" or code == "receipt-unusable" or
    code == "handoff-already-decided" or code == "no-continuation" or
    code == "no-invocation"

  pure def refuse(s: State, code: str): Out = {
    state: s,
    decision: { ...plain("refused"), code: code, catalogCode: not(isLocalCode(code)) },
  }

  pure def done(s: State, kind: str): Out = { state: s, decision: plain(kind) }

  pure def unknown(s: State): Out = done(s, "unknown-operation")

  pure def settle(s: State, r: int, state: str, evidence: str): Out = {
    state: updRes(s, r, x =>
      { ...x, state: state, evidence: evidence, ready: false, replyRight: false }),
    decision: { ...plain("settled"), state: state, evidence: evidence },
  }

  // ---- grants, hosts, restore ----------------------------------------------

  // The check a consume makes against an enabled revision. The anyGrant fault
  // accepts any enabled revision instead of the one checked.
  pure def grantOk(fault: str, s: State, h: int, rev: int): bool = {
    val on = hostOf(s, h).enabledRevision
    if (fault == "anyGrant") on >= 0 else on == rev
  }

  pure def doGrantRevoke(s: State, e: Event): Out = {
    val dropped = hasLease(s) and s.lease.host == e.host
    val s1 = updHost(s, e.host, x => { ...x, enabledRevision: -1 })
    done({ ...s1, lease: if (dropped) noLease else s.lease }, "ack")
  }

  pure def doGrantIssue(s: State, e: Event): Out =
    if (s.quarantine) refuse(s, "quarantine-active")
    else done(updHost(s, e.host, x =>
      { ...x, enabledRevision: x.issuedRevision + 1, issuedRevision: x.issuedRevision + 1 }), "ack")

  pure def doHostHello(s: State, e: Event): Out =
    done(updHost(s, e.host, x => { ...x, incarnation: x.incarnation + 1 }), "ack")

  pure def doRestoreOpen(s: State): Out =
    if (restoreReady(s)) done({ ...s, quarantine: false }, "ack")
    else refuse(s, "recovery-paused")

  // ---- lease ---------------------------------------------------------------

  pure def doClaim(fault: str, s: State, e: Event): Out =
    if (s.quarantine) refuse(s, "quarantine-active")
    else if (hostOf(s, e.host).enabledRevision != e.grantRevision) refuse(s, "grant-stale")
    else if (hasLease(s) or not(fault == "rivalAfterExpiry" or noHeld(s)))
      refuse(s, "exclusivity-held")
    else done({ ...s,
      lease: { id: s.nextLease, attempt: e.attempt, host: e.host,
               incarnation: hostOf(s, e.host).incarnation, grantRevision: e.grantRevision },
      nextLease: s.nextLease + 1 }, "claimed")

  pure def doRenew(s: State, e: Event): Out = {
    val l = s.lease
    val live = hostOf(s, l.host)
    if (not(hasLease(s))) refuse(s, "lease-lost")
    else if (l.id != e.leaseId or l.attempt != e.attempt or l.host != e.host)
      refuse(s, "lease-lost")
    else if (s.quarantine) refuse(s, "quarantine-active")
    else if (l.incarnation != live.incarnation or e.incarnation != live.incarnation)
      refuse(s, "incarnation-fenced")
    else if (live.enabledRevision != l.grantRevision) refuse(s, "grant-stale")
    else done(s, "renewed")
  }

  pure def released(s: State): Out = {
    state: { ...s, lease: noLease },
    decision: { ...plain("released"), exclusivityStillHeld: not(noOpen(s)) },
  }

  pure def doRelease(s: State, e: Event): Out = {
    val l = s.lease
    val live = hostOf(s, l.host)
    if (not(hasLease(s))) refuse(s, "not-found")
    else if (l.id != e.leaseId or l.host != e.host) refuse(s, "not-found")
    else if (l.incarnation != live.incarnation or e.incarnation != live.incarnation)
      refuse(s, "incarnation-fenced")
    else released(s)
  }

  // ---- reserve and consume -------------------------------------------------

  pure def reserveFresh(s: State, e: Event): Out = {
    val id = s.reservations.length()
    val fresh = { ...absentReservation, id: id, attempt: e.attempt, host: e.host,
      grantRevision: e.grantRevision, incarnation: s.lease.incarnation,
      lease: s.lease.id, effectKind: e.effectKind, state: "reserved" }
    {
      state: { ...s, reservations: s.reservations.append(fresh) },
      decision: { ...plain("reserved"), reservation: id },
    }
  }

  pure def doReserve(s: State, e: Event): Out = {
    val l = s.lease
    if (not(hasLease(s))) refuse(s, "lease-lost")
    else if (s.quarantine) refuse(s, "quarantine-active")
    else if (l.attempt != e.attempt or l.host != e.host) refuse(s, "lease-lost")
    else if (l.incarnation != hostOf(s, e.host).incarnation) refuse(s, "incarnation-fenced")
    else if (hostOf(s, e.host).enabledRevision != e.grantRevision) refuse(s, "grant-stale")
    else if (hostOf(s, l.host).enabledRevision != l.grantRevision) refuse(s, "grant-stale")
    else if (not(noHeld(s))) refuse(s, "exclusivity-held")
    else reserveFresh(s, e)
  }

  pure def admit(s: State, r: int, inv: int): Out = {
    val x = resOf(s, r)
    val l = s.lease
    val audit =
      hostOf(s, x.host).enabledRevision == x.grantRevision and
      x.incarnation == hostOf(s, x.host).incarnation and not(s.quarantine) and
      l.id == x.lease and hostOf(s, l.host).enabledRevision == l.grantRevision
    {
      state: updRes(s, r, y => { ...y,
        state: if (y.effectKind == "launch") "possibly-started" else "possibly-sent",
        invocation: inv, replyRight: true, auditOk: audit }),
      decision: { ...plain("admitted"), invocation: inv },
    }
  }

  pure def consumeReserved(fault: str, s: State, r: int, inv: int): Out = {
    val x = resOf(s, r)
    val l = s.lease
    if (s.quarantine) refuse(s, "quarantine-active")
    else if (x.incarnation != hostOf(s, x.host).incarnation) refuse(s, "incarnation-fenced")
    else if (not(grantOk(fault, s, x.host, x.grantRevision))) refuse(s, "grant-stale")
    else if (not(hasLease(s))) refuse(s, "lease-lost")
    else if (l.id != x.lease or l.attempt != x.attempt) refuse(s, "lease-lost")
    else if (not(grantOk(fault, s, l.host, l.grantRevision))) refuse(s, "grant-stale")
    else if (not(noOpen(s))) refuse(s, "exclusivity-held")
    else admit(s, r, inv)
  }

  pure def doConsume(fault: str, s: State, e: Event): Out = {
    val p = resOf(s, e.reservation).state
    if (p == "free") refuse(s, "invalid-request")
    else if (p == "abandoned") refuse(s, "lease-lost")
    else if (p == "reserved") consumeReserved(fault, s, e.reservation, e.invocation)
    else refuse(s, "already-consumed")
  }

  // ---- receipts and the host's journal -------------------------------------

  pure def doReply(s: State, e: Event): Out =
    if (resOf(s, e.reservation).replyRight)
      done(updRes(s, e.reservation, x => { ...x, replyRight: false,
        receiptInFlight: true, receiptsIssued: x.receiptsIssued + 1 }), "receipt-issued")
    else refuse(s, "no-reply-right")

  pure def doRecover(fault: str, s: State): Out =
    if (fault == "regrantOnRecover")
      done(updAll(s, x => { ...x, replyRight: isConsumed(x.state) }), "ack")
    else done(s, "ack")

  pure def handoffAllowed(x: Reservation): bool =
    x.receiptInFlight and not(x.dead) and x.journal == "undecided" and
    not(x.fenced) and not(x.senderExcluded) and
    (x.state == "possibly-sent" or x.state == "possibly-started")

  pure def doRecordHandoff(s: State, e: Event): Out =
    if (handoffAllowed(resOf(s, e.reservation)))
      done(updRes(s, e.reservation, x => { ...x, journal: "handoff-started",
        ready: true, handoffs: x.handoffs + 1 }), "handoff-started")
    else refuse(s, "receipt-unusable")

  pure def doBurn(s: State, e: Event): Out = {
    val x = resOf(s, e.reservation)
    if (has(s, e.reservation) and x.journal == "undecided" and x.invocation == e.invocation)
      done(updRes(s, e.reservation, y => { ...y, journal: "burned-unused", ready: false }),
        "burned-unused")
    else refuse(s, "handoff-already-decided")
  }

  pure def doHostCrash(s: State, e: Event): Out =
    done(updAll(s, x => if (x.host == e.host)
      { ...x, dead: true, receiptInFlight: false, ready: false } else x), "ack")

  pure def doLaunch(s: State, e: Event): Out = {
    val x = resOf(s, e.reservation)
    if (has(s, e.reservation) and x.effectKind == "launch" and
        x.state == "possibly-started" and x.ready and not(x.fenced) and
        not(x.senderExcluded))
      done(updRes(s, e.reservation, y =>
        { ...y, ready: false, launches: y.launches + 1 }), "launched")
    else if (has(s, e.reservation) and x.effectKind != "launch")
      refuse(s, "no-invocation")
    else refuse(s, "no-continuation")
  }

  // ---- exclusions and authoritative evidence -------------------------------

  pure def doRuntimeFence(s: State, e: Event): Out = {
    val x = resOf(s, e.reservation)
    if (x.invocation != e.invocation) refuse(s, "no-invocation")
    else if (x.effectKind != "launch") refuse(s, "invalid-request")
    else done(updRes(s, e.reservation, y => { ...y, fenced: true, ready: false }), "ack")
  }

  pure def doSenderExclude(s: State, e: Event): Out =
    if (resOf(s, e.reservation).invocation != e.invocation) refuse(s, "no-invocation")
    else done(updRes(s, e.reservation, y =>
      { ...y, senderExcluded: true, ready: false }), "ack")

  pure def doDestinationExclude(s: State, e: Event): Out =
    if (resOf(s, e.reservation).invocation != e.invocation) refuse(s, "no-invocation")
    else done(updRes(s, e.reservation, y => { ...y, destinationExcluded: true }), "ack")

  pure def doConfirmAbsent(s: State, e: Event): Out = {
    val x = resOf(s, e.reservation)
    if (x.invocation != e.invocation) refuse(s, "no-invocation")
    else if (x.effectKind != "external-write" or x.launches > 0)
      refuse(s, "reconciliation-proof-invalid")
    else done(updRes(s, e.reservation, y => { ...y, authoritativeAbsent: true }), "ack")
  }

  pure def doConfirmApplied(s: State, e: Event): Out =
    if (resOf(s, e.reservation).invocation != e.invocation) refuse(s, "no-invocation")
    else done(updRes(s, e.reservation, y => { ...y, authoritativeApplied: true }), "ack")

  // ---- reconcile -----------------------------------------------------------

  pure def invalidProof(s: State): Out = refuse(s, "reconciliation-proof-invalid")

  // The evidence settles only when its condition holds on the reservation.
  pure def reconcileWith(fault: str, s: State, r: int, ev: str): Out = {
    val x = resOf(s, r)
    val handed = x.journal == "handoff-started"
    if (ev == "confirmed-applied")
      if (x.effectKind == "external-write" and handed and
          (x.state == "possibly-sent" or x.state == "escalated"))
        settle(s, r, "confirmed-applied", "confirmed-applied")
      else invalidProof(s)
    else if (ev == "definite-refusal")
      if (handed and x.launches == 0 and
          (x.state == "possibly-sent" or x.state == "possibly-started"))
        settle(s, r, "definite-refusal", "definite-refusal")
      else invalidProof(s)
    else if (ev == "launch-started")
      if (x.effectKind == "launch" and handed and x.state == "possibly-started" and
          x.launches > 0)
        done(updRes(s, r, y => { ...y, state: "running" }), "launch-started")
      else invalidProof(s)
    else if (ev == "launch-exited")
      if (x.effectKind == "launch" and handed and x.state == "running" and x.launches > 0)
        settle(s, r, "confirmed-applied", "confirmed-applied")
      else invalidProof(s)
    else if (ev == "local-burn-attestation")
      if (x.journal == "burned-unused")
        settle(s, r, "confirmed-absent", "local-burn-attestation")
      else invalidProof(s)
    else if (ev == "runtime-fence")
      if (x.effectKind == "launch" and x.fenced and x.launches == 0)
        settle(s, r, "confirmed-absent", "runtime-fence")
      else invalidProof(s)
    else if (ev == "destination-fenced-guarantee")
      if (x.effectKind == "external-write" and x.destinationExcluded and
          x.authoritativeAbsent)
        settle(s, r, "confirmed-absent", "destination-fenced-guarantee")
      else invalidProof(s)
    else if (ev == "bare-absence-read")
      if (fault == "bareReadSettles") settle(s, r, "confirmed-absent", "runtime-fence")
      else invalidProof(s)
    else unknown(s)
  }

  // The proofs that still settle an escalated effect.
  pure def settlesEscalated(ev: str): bool =
    ev == "confirmed-applied" or ev == "runtime-fence"

  pure def doReconcile(fault: str, s: State, e: Event): Out = {
    val x = resOf(s, e.reservation)
    if (e.evidence == "operator-resolved") refuse(s, "invalid-request")
    else if (not(isUncertain(x.state)) and
        not(x.state == "escalated" and settlesEscalated(e.evidence))) invalidProof(s)
    else if (x.invocation != e.invocation or x.attempt != e.attempt) invalidProof(s)
    else reconcileWith(fault, s, e.reservation, e.evidence)
  }

  // ---- escalate, abandon, administrator ------------------------------------

  pure def doEscalate(s: State, e: Event): Out = {
    val x = resOf(s, e.reservation)
    if (not(has(s, e.reservation))) refuse(s, "not-found")
    else if (not(isUncertain(x.state))) refuse(s, "invalid-request")
    else if (x.invocation != e.invocation) refuse(s, "not-found")
    else done(updRes(s, e.reservation, y => { ...y, state: "escalated" }), "escalated")
  }

  pure def doAbandon(s: State, e: Event): Out = {
    val p = resOf(s, e.reservation).state
    if (p == "reserved")
      done(updRes(s, e.reservation, y => { ...y, state: "abandoned" }), "abandoned")
    else if (p == "abandoned") done(s, "abandoned")
    else if (p == "free") refuse(s, "not-found")
    else refuse(s, "already-consumed")
  }

  pure def adminDecide(s: State, r: int, d: str): Out = {
    val x = resOf(s, r)
    if (d == "applied")
      if (x.authoritativeApplied and x.journal == "handoff-started")
        settle(s, r, "operator-resolved", "applied-evidence")
      else invalidProof(s)
    else if (d == "absent")
      if (x.effectKind == "external-write" and x.launches == 0 and x.senderExcluded and
          x.destinationExcluded and x.authoritativeAbsent)
        settle(s, r, "operator-resolved", "sender-and-destination-exclusion")
      else invalidProof(s)
    else unknown(s)
  }

  pure def doAdminResolve(s: State, e: Event): Out =
    if (not(has(s, e.reservation))) refuse(s, "not-found")
    else if (resOf(s, e.reservation).state != "escalated") refuse(s, "invalid-request")
    else adminDecide(s, e.reservation, e.decision)

  // ---- the decision function -----------------------------------------------

  // fault is one of: none, anyGrant, rivalAfterExpiry, regrantOnRecover,
  // bareReadSettles. An operation this model does not know is never
  // answered with a guess: its decision kind is "unknown-operation".
  pure def apply(fault: str, s: State, e: Event): Out = {
    val op = e.op
    if (op == "grant.revoke") doGrantRevoke(s, e)
    else if (op == "grant.issue") doGrantIssue(s, e)
    else if (op == "host.hello") doHostHello(s, e)
    else if (op == "restore.fence") done({ ...s, quarantine: true }, "ack")
    else if (op == "restore.open") doRestoreOpen(s)
    else if (op == "work.claim") doClaim(fault, s, e)
    else if (op == "lease.renew") doRenew(s, e)
    else if (op == "lease.release") doRelease(s, e)
    else if (op == "lease.expire") released(s)
    else if (op == "effect.reserve") doReserve(s, e)
    else if (op == "effect.consume") doConsume(fault, s, e)
    else if (op == "effect.admitted") doReply(s, e)
    else if (op == "network.lose-reply")
      done(updRes(s, e.reservation, x => { ...x, receiptInFlight: false }), "ack")
    else if (op == "hub.crash") done(updAll(s, x => { ...x, replyRight: false }), "ack")
    else if (op == "hub.recover") doRecover(fault, s)
    else if (op == "host.record-handoff") doRecordHandoff(s, e)
    else if (op == "host.burn-unused") doBurn(s, e)
    else if (op == "host.crash") doHostCrash(s, e)
    else if (op == "host.launch") doLaunch(s, e)
    else if (op == "host.runtime-fence") doRuntimeFence(s, e)
    else if (op == "hub.verify-sender-exclusion") doSenderExclude(s, e)
    else if (op == "hub.verify-destination-exclusion") doDestinationExclude(s, e)
    else if (op == "hub.confirm-authoritative-absent") doConfirmAbsent(s, e)
    else if (op == "hub.confirm-authoritative-applied") doConfirmApplied(s, e)
    else if (op == "effect.reconcile") doReconcile(fault, s, e)
    else if (op == "effect.escalate") doEscalate(s, e)
    else if (op == "effect.abandon") doAbandon(s, e)
    else if (op == "admin.effect.resolve") doAdminResolve(s, e)
    else unknown(s)
  }
}

// Walks a recorded list of cases through `apply`, one attempted event per
// step. A case boundary resets the model to the next case's initial state.
module hubAdmissionDriver {
  import hubAdmissionReplay.*

  type Case = { name: str, fault: str, initial: State, events: List[Event] }

  const cases: List[Case]

  // The step just applied. Before the first step caseIndex is 0 and
  // stepIndex is -1, so the first step starts on case 0's initial state.
  var caseIndex: int
  var stepIndex: int
  var model: State
  var lastDecision: Decision

  pure def total: int = cases.foldl(0, (n, c) => n + c.events.length())

  action init = all {
    caseIndex' = 0,
    stepIndex' = -1,
    model' = cases.nth(0).initial,
    lastDecision' = noDecision,
  }

  // Nothing is enabled once every event of every case has been applied.
  action step = {
    val atEnd = stepIndex + 1 >= cases.nth(caseIndex).events.length()
    val nextCase = if (atEnd) caseIndex + 1 else caseIndex
    val nextStep = if (atEnd) 0 else stepIndex + 1
    all {
      nextCase < cases.length(),
      val c = cases.nth(nextCase)
      val start = if (atEnd) c.initial else model
      val out = apply(c.fault, start, c.events.nth(nextStep))
      all {
        caseIndex' = nextCase,
        stepIndex' = nextStep,
        model' = out.state,
        lastDecision' = out.decision,
      },
    }
  }
}
