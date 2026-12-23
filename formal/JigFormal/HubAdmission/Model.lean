/-!
# Hosted-hub admission and settlement safety

One work partition of the hosted hub, the host that holds its work lease and
the effects that host reserves, consumes, hands off and settles. The model
names its events after the protocol catalog's operations
(`design/hub-protocol/catalog-effects-and-extensions.md`,
`catalog-host-and-worker.md`, `catalog-identity-and-sources.md`) so a replay
can map each step to one request.

## Domains

Hosts, attempts, reservations and invocations are arbitrary natural numbers.
Reservation identifiers are allocated in order by `effect.reserve` and lease
identifiers by `work.claim`; neither is ever reused. Every other identifier
is chosen by the caller. Grant revisions and incarnations are natural
numbers that only grow. The partition holds one shared branch and work-item
lease, so exclusivity has one slot, and at most one admitted effect is
unsettled at a time. Clocks are abstracted: lease expiry is its own event,
and receipt deadlines, suspend detection and retry windows are outside the
model. A reservation records its effect kind at `effect.reserve`: a `launch`
is admitted as `possiblyStarted`, stays uncertain through the runtime call,
and reaches `running` only when `effect.reconcile` accepts `launch-started`
evidence, settling on `launch-exited` evidence; an `externalWrite` (a push
or merge) is admitted as `possiblySent` and settles from there without a
launch. The runtime service and push or merge share no evidence: a runtime
fence settles an absent launch only, and a destination-fenced guarantee
settles an absent external write only.

## Assumptions

- Each hub step is one atomic, serialized work-partition transaction whose
  recovery-log append and signing are fenced, so a crash loses only the
  volatile right to answer a consume and never a committed decision. The
  separate append and commit steps of the single-reservation experiment in
  `design/hub-storage/proof/` are collapsed into one atomic `effect.consume`
  step by this assumption.
- Receipts are signed and bound to their reservation and invocation, and
  the host verifies that binding before a handoff.
- The host's admission journal and its rollback guard never roll back, and
  a host crash ends every invocation it was running.
- Every typed settlement proof the hub accepts is authentic: an applied or
  refused result reports a real handoff, a burn attestation reports a
  journal that never started a handoff, a runtime fence really bars any
  later start, and a verified sender exclusion bars a later start or send.
  A verified destination exclusion really fences the destination against
  this invocation; on its own it shows neither that no commit landed nor
  that no in-flight request can still commit. Authoritative invocation
  outcome evidence establishes both of those facts for an external write,
  which is why an absent settlement needs it alongside the exclusion, and
  the hub refuses it once a recorded launch contradicts it. The model reads
  those facts from the host's journal, fence and exclusion state instead of
  from signatures.
- Requests are authenticated, so a request names the host, incarnation,
  lease and reservation it was issued for.
- Invocation identifiers are fresh: a caller never presents an invocation
  identifier already admitted for another reservation (OP-EFF-02). The model
  does not track identifier reuse; a history that replays a used invocation
  identifier is outside it.
- Each event is a first-attempt transition. The model does not track
  idempotency keys: a matching retry of `work.claim`, `effect.reserve`, or
  `effect.reconcile` returns its stored reply without changing state in the
  catalog, and is outside the model rather than refused as a new attempt.
  The vectors are first-attempt transitions only.

## What an absent settlement means

`confirmed-absent` on the host route means the invocation never made its
runtime or transport call and never can: a burn attestation shows no
handoff started, and a runtime fence counts only for a launch and only if
it landed before the call. An external write that was handed off reaches
absence only through a Hub-verified destination exclusion paired with
authoritative invocation outcome evidence that the target invocation never
committed and no in-flight request can still commit. Authoritative absence
evidence applies only to an external write and is refused once a recorded
launch contradicts it. An administrator's absent decision needs a verified
sender exclusion, a verified destination exclusion and that same
authoritative absence evidence for an external write that never launched.

Under those assumptions `reachable_safe` proves `Safe` for every finite
history from `init`, whatever its order, duplication, loss or crashes.
Nothing here establishes progress, exactly-once execution or that an
implementation matches the model.
-/
namespace JigFormal.HubAdmission.Model

/-! ## Vocabulary -/

/-- Why a step refused. The first group are reply codes the catalog lists for
    the operation that returns them; the last five are host-local or internal
    outcomes that no hub reply carries. -/
inductive Refusal where
  | grantStale
  | incarnationFenced
  | quarantineActive
  | alreadyConsumed
  | leaseLost
  | exclusivityHeld
  | invalidRequest
  | notFound
  | recoveryPaused
  | reconciliationProofInvalid
  | noReplyRight
  | receiptUnusable
  | handoffAlreadyDecided
  | noContinuation
  | noInvocation
  deriving DecidableEq, Repr

def Refusal.code : Refusal → String
  | .grantStale => "grant-stale"
  | .incarnationFenced => "incarnation-fenced"
  | .quarantineActive => "quarantine-active"
  | .alreadyConsumed => "already-consumed"
  | .leaseLost => "lease-lost"
  | .exclusivityHeld => "exclusivity-held"
  | .invalidRequest => "invalid-request"
  | .notFound => "not-found"
  | .recoveryPaused => "recovery-paused"
  | .reconciliationProofInvalid => "reconciliation-proof-invalid"
  | .noReplyRight => "no-reply-right"
  | .receiptUnusable => "receipt-unusable"
  | .handoffAlreadyDecided => "handoff-already-decided"
  | .noContinuation => "no-continuation"
  | .noInvocation => "no-invocation"

/-- Whether the code is one of the catalog's reply codes. -/
def Refusal.catalog : Refusal → Bool
  | .noReplyRight | .receiptUnusable | .handoffAlreadyDecided | .noContinuation
  | .noInvocation => false
  | _ => true

/-- A terminal settlement, named with the evidence that produced it. -/
inductive Outcome where
  | confirmedApplied
  | definiteRefusal
  | absentByBurn
  | absentByFence
  | absentByDestination
  | operatorApplied
  | operatorAbsent
  deriving DecidableEq, Repr

/-- The effect kind a reservation was made for. -/
inductive EffectKind where
  | launch
  | externalWrite
  deriving DecidableEq, Repr

/-- The hub's record of one reservation. -/
inductive Phase where
  | free
  | reserved
  | abandoned
  | possiblyStarted
  | possiblySent
  | running
  | escalated
  | settled (o : Outcome)
  deriving DecidableEq, Repr

/-- An admitted effect that still holds exclusivity. -/
def Phase.isOpen : Phase → Bool
  | .possiblyStarted | .possiblySent | .running | .escalated => true
  | _ => false

/-- The reservation was admitted by `effect.consume`. -/
def Phase.consumed : Phase → Bool
  | .possiblyStarted | .possiblySent | .running | .escalated | .settled _ => true
  | _ => false

/-- A reservation still holding branch or work-item exclusivity: an admitted
    unsettled effect, or a reservation under the live lease it was made
    under. A reservation whose lease was dropped no longer blocks. -/
def Phase.holds : Phase → Bool
  | .possiblyStarted | .possiblySent | .running | .escalated => true
  | _ => false

/-- The phase is a terminal settlement. -/
def Phase.isSettled : Phase → Bool
  | .settled _ => true
  | _ => false

/-- The host journal's entry for one invocation after `consume-pending`. -/
inductive Journal where
  | empty
  | handoffStarted
  | burnedUnused
  deriving DecidableEq, Repr

/-- Evidence a host offers on the `effect.reconcile` host route. -/
inductive Evidence where
  /-- Typed applied proof for an external write (push or merge). -/
  | confirmedApplied
  | definiteRefusal
  /-- `launch-started`: the hub accepts start evidence from the host,
      moving `possibly-started` to `running`. -/
  | launchStarted
  /-- `launch-exited`: zero live processes, settling a running launch. -/
  | launchExited
  | localBurnAttestation
  /-- `runtime-fence`: for a launch only, before its runtime call. -/
  | runtimeFence
  /-- `destination-fenced-guarantee` plus authoritative absence for an
      external write. -/
  | destinationFenced
  | bareAbsenceRead
  | operatorResolved
  deriving DecidableEq, Repr

/-- The proofs that still settle an escalated effect: the write was made, or
    the launch is fenced. Anything weaker leaves it to an administrator. -/
def Evidence.settlesEscalated : Evidence → Bool
  | .confirmedApplied | .runtimeFence => true
  | _ => false

/-- An administrator's `admin.effect.resolve` decision. The proofs it needs
    are read from the state, never from the request. -/
inductive AdminDecision where
  | applied
  | absent
  deriving DecidableEq, Repr

inductive Event where
  /-- `grant.propagate` narrowing: disable the host's enabled revision. -/
  | grantRevoke (host : Nat)
  /-- `grant.propagate` widening: enable a strictly higher revision. -/
  | grantIssue (host : Nat)
  /-- `host.hello` advancing the host's incarnation. -/
  | hostHello (host : Nat)
  /-- A restore closes the durable restore fence. -/
  | restoreFence
  /-- A restore opens again. -/
  | restoreOpen
  /-- `work.claim` of the shared lease by one attempt. -/
  | claim (attempt host rev : Nat)
  /-- `lease.renew` naming the lease, attempt, host and incarnation. -/
  | renew (attempt host inc leaseId : Nat)
  /-- `lease.release` naming the lease, host and incarnation. -/
  | release (leaseId host inc : Nat)
  /-- The lease's deadline passes. -/
  | expire
  /-- `effect.reserve`, allocating the next reservation identifier. -/
  | reserve (attempt host rev : Nat) (kind : EffectKind)
  /-- `effect.consume` committing its admission. -/
  | consume (r inv : Nat)
  /-- The hub signs and sends the consume reply. -/
  | reply (r : Nat)
  /-- The network drops the reply in flight. -/
  | loseReply (r : Nat)
  /-- The hub process crashes, losing every volatile right to answer. -/
  | hubCrash
  /-- The hub recovers its committed state from the recovery log. -/
  | recover
  /-- The host records `handoff-started` for a received receipt. -/
  | recordHandoff (r : Nat)
  /-- The host moves `consume-pending` to `burned-unused`. -/
  | burn (r inv : Nat)
  /-- The host crashes, ending its invocations. -/
  | hostCrash (host : Nat)
  /-- The host calls the runtime or transport once: a launch starts. -/
  | launch (r : Nat)
  /-- The host places an operating-system or runtime fence on the launch. -/
  | runtimeFence (r inv : Nat)
  /-- The hub verifies a sender exclusion: the invocation's sender can no
      longer start or send. -/
  | senderExclude (r inv : Nat)
  /-- The hub verifies a destination exclusion: a fence at the destination
      against this invocation. Absence also needs authoritative outcome
      evidence. -/
  | destinationExclude (r inv : Nat)
  /-- Authoritative invocation outcome evidence: the target invocation never
      committed at the destination and no request of it can still commit. -/
  | confirmAuthoritativeAbsent (r inv : Nat)
  /-- Authoritative application evidence for an administrator's applied
      decision. -/
  | confirmAuthoritativeApplied (r inv : Nat)
  /-- `effect.reconcile` on the host route. -/
  | reconcile (r inv attempt : Nat) (ev : Evidence)
  /-- `effect.escalate`. -/
  | escalate (r inv : Nat)
  /-- `effect.abandon`. -/
  | abandon (r : Nat)
  /-- `admin.effect.resolve` through the Server Admin CLI only. -/
  | adminResolve (r : Nat) (d : AdminDecision)
  deriving DecidableEq, Repr

inductive Decision where
  | ack
  | claimed
  | renewed
  | released (exclusivityStillHeld : Bool)
  | reserved (r : Nat)
  | admitted (inv : Nat)
  | receiptIssued
  | handoffStarted
  | launched
  | launchStarted
  | burned
  | abandoned
  | settled (o : Outcome)
  | escalated
  | refused (code : Refusal)
  deriving DecidableEq, Repr

/-! ## State -/

structure Lease where
  /-- Allocated by `work.claim`; never reused. -/
  id : Nat
  attempt : Nat
  host : Nat
  inc : Nat
  rev : Nat
  deriving DecidableEq, Repr

/-- Point update of a function indexed by natural numbers. -/
def upd (f : Nat → α) (k : Nat) (v : α) : Nat → α := fun r => if r = k then v else f r

@[simp] theorem upd_apply (f : Nat → α) (k : Nat) (v : α) (r : Nat) :
    upd f k v r = if r = k then v else f r := rfl

structure State where
  /-- The revision enabled for each host in this partition, if any. -/
  grant : Nat → Option Nat
  /-- The highest revision ever issued to each host. -/
  issued : Nat → Nat
  /-- Each host's live incarnation. -/
  incarnation : Nat → Nat
  /-- The durable restore fence is closed. -/
  quarantine : Bool
  /-- The shared branch and work-item lease. -/
  lease : Option Lease
  /-- The next lease identifier. -/
  nextLease : Nat
  /-- The next reservation identifier; every later one is still free. -/
  next : Nat
  phase : Nat → Phase
  resHost : Nat → Nat
  resAttempt : Nat → Nat
  /-- The incarnation that created the reservation. -/
  resInc : Nat → Nat
  /-- The grant revision the reservation was checked under. -/
  resRev : Nat → Nat
  /-- The lease the reservation was made under. -/
  resLease : Nat → Nat
  /-- The effect kind the reservation was made for. -/
  resKind : Nat → EffectKind
  /-- The invocation bound at admission. -/
  invocation : Nat → Option Nat
  /-- Audit record: at admission the checked revision was the enabled one,
      the creating incarnation was live, no quarantine was active and the
      live lease was the reservation's own under an enabled revision. -/
  auditOk : Nat → Bool
  /-- Volatile right to answer the original consume request. -/
  pending : Nat → Bool
  /-- Receipts issued (observed only; no guard reads it). -/
  issues : Nat → Nat
  /-- An authenticated receipt is in flight or held, possibly duplicated. -/
  packet : Nat → Bool
  /-- The original host invocation has ended. -/
  dead : Nat → Bool
  journal : Nat → Journal
  /-- Volatile continuation after the `handoff-started` write. -/
  ready : Nat → Bool
  /-- A runtime fence bars any later start. -/
  fenced : Nat → Bool
  /-- A verified sender exclusion bars the sender. -/
  senderExcluded : Nat → Bool
  /-- A verified destination exclusion fences the destination against the
      invocation; absence also needs authoritative outcome evidence. -/
  destinationExcluded : Nat → Bool
  /-- Authoritative invocation outcome evidence: the invocation never
      committed at the destination and no request of it can still commit
      (OP-EFF-04 `confirmed-absent`). -/
  authoritativeAbsent : Nat → Bool
  /-- Authoritative application evidence for an administrator's applied
      decision. -/
  authoritativeApplied : Nat → Bool
  /-- Handoffs recorded (observed only). -/
  handoffs : Nat → Nat
  /-- Runtime or transport calls; `reconcileWith` reads this to reject
      runtime-fence absence once a call has run. -/
  launches : Nat → Nat

/-- Every host starts with revision 1 enabled and incarnation 1. -/
def init : State where
  grant := fun _ => some 1
  issued := fun _ => 1
  incarnation := fun _ => 1
  quarantine := false
  lease := none
  nextLease := 0
  next := 0
  phase := fun _ => .free
  resHost := fun _ => 0
  resAttempt := fun _ => 0
  resInc := fun _ => 0
  resRev := fun _ => 0
  resLease := fun _ => 0
  resKind := fun _ => .launch
  invocation := fun _ => none
  auditOk := fun _ => false
  pending := fun _ => false
  issues := fun _ => 0
  packet := fun _ => false
  dead := fun _ => false
  journal := fun _ => .empty
  ready := fun _ => false
  fenced := fun _ => false
  senderExcluded := fun _ => false
  destinationExcluded := fun _ => false
  authoritativeAbsent := fun _ => false
  authoritativeApplied := fun _ => false
  handoffs := fun _ => 0
  launches := fun _ => 0

/-- Deliberate faults for the negative controls. The real transition has
    every flag off. -/
structure Fault where
  /-- Admit when some revision is enabled instead of the checked one, for
      the reservation and for its lease. -/
  anyGrant : Bool := false
  /-- Let a rival claim once the lease is gone, ignoring unsettled effects. -/
  rivalAfterExpiry : Bool := false
  /-- Recovery restores the right to answer every consumed reservation. -/
  regrantOnRecover : Bool := false
  /-- A bare point-in-time absence read settles the effect as absent. -/
  bareReadSettles : Bool := false

/-- No admitted effect still holds exclusivity. -/
def noOpen (s : State) : Bool := (List.range s.next).all fun r => !(s.phase r).isOpen

theorem noOpen_open {s : State} {r : Nat} (h : noOpen s = true) (hr : (s.phase r).isOpen = true) :
    s.next ≤ r := by
  simp only [noOpen, List.all_eq_true, List.mem_range] at h
  by_cases hlt : r < s.next
  · have := h r hlt
    simp_all
  · omega

/-- Reservation `r` still holds branch or work-item exclusivity: an admitted
    unsettled effect, or a reservation under the live lease it was made under. -/
def holdsExclusivity (s : State) (r : Nat) : Bool :=
  (s.phase r).isOpen ||
    match s.phase r, s.lease with
    | .reserved, some l => l.id == s.resLease r && l.attempt == s.resAttempt r
    | _, _ => false

/-- No reservation holds branch or work-item exclusivity. -/
def noHeld (s : State) : Bool :=
  (List.range s.next).all fun r => !holdsExclusivity s r

theorem noHeld_held {s : State} {r : Nat} (h : noHeld s = true)
    (hr : holdsExclusivity s r = true) : s.next ≤ r := by
  simp only [noHeld, List.all_eq_true, List.mem_range] at h
  by_cases hlt : r < s.next
  · have := h r hlt
    simp_all
  · omega

/-- Every allocated reservation has a durable disposition: settled,
    abandoned or escalated. Before the restore fence opens, every reserved,
    admitted or escalated effect must be reconciled or locked. -/
def restoreReady (s : State) : Bool :=
  (List.range s.next).all fun r =>
    (s.phase r).isSettled || s.phase r = .abandoned || s.phase r = .escalated

def grantOk (f : Fault) (s : State) (host rev : Nat) : Bool :=
  if f.anyGrant then (s.grant host).isSome else s.grant host == some rev

/-! ## Transition -/

def settle (s : State) (r : Nat) (o : Outcome) : State × Decision :=
  ({ s with
      phase := upd s.phase r (.settled o)
      ready := upd s.ready r false
      pending := upd s.pending r false }, .settled o)

def reconcileWith (f : Fault) (s : State) (r : Nat) : Evidence → State × Decision
  | .confirmedApplied =>
    if s.resKind r = .externalWrite ∧ s.journal r = .handoffStarted ∧
        (s.phase r = .possiblySent ∨ s.phase r = .escalated) then
      settle s r .confirmedApplied
    else (s, .refused .reconciliationProofInvalid)
  | .definiteRefusal =>
    if s.journal r = .handoffStarted ∧ s.launches r = 0 ∧
        (s.phase r = .possiblySent ∨ s.phase r = .possiblyStarted) then
      settle s r .definiteRefusal
    else (s, .refused .reconciliationProofInvalid)
  | .launchStarted =>
    if s.resKind r = .launch ∧ s.journal r = .handoffStarted ∧
        s.phase r = .possiblyStarted ∧ 0 < s.launches r then
      ({ s with phase := upd s.phase r .running }, .launchStarted)
    else (s, .refused .reconciliationProofInvalid)
  | .launchExited =>
    if s.resKind r = .launch ∧ s.journal r = .handoffStarted ∧
        s.phase r = .running ∧ 0 < s.launches r then settle s r .confirmedApplied
    else (s, .refused .reconciliationProofInvalid)
  | .localBurnAttestation =>
    if s.journal r = .burnedUnused then settle s r .absentByBurn
    else (s, .refused .reconciliationProofInvalid)
  | .runtimeFence =>
    if s.resKind r = .launch ∧ s.fenced r = true ∧ s.launches r = 0 then
      settle s r .absentByFence
    else (s, .refused .reconciliationProofInvalid)
  | .destinationFenced =>
    if s.resKind r = .externalWrite ∧ s.destinationExcluded r = true ∧
        s.authoritativeAbsent r = true then settle s r .absentByDestination
    else (s, .refused .reconciliationProofInvalid)
  | .bareAbsenceRead =>
    if f.bareReadSettles then settle s r .absentByFence
    else (s, .refused .reconciliationProofInvalid)
  | .operatorResolved => (s, .refused .invalidRequest)

def stepWith (f : Fault) (s : State) : Event → State × Decision
  | .grantRevoke h =>
    ({ s with
        grant := upd s.grant h none
        lease := match s.lease with
          | some l => if l.host = h then none else some l
          | none => none }, .ack)
  | .grantIssue h =>
    if s.quarantine then (s, .refused .quarantineActive)
    else
      ({ s with grant := upd s.grant h (some (s.issued h + 1)),
                  issued := upd s.issued h (s.issued h + 1) }, .ack)
  | .hostHello h => ({ s with incarnation := upd s.incarnation h (s.incarnation h + 1) }, .ack)
  | .restoreFence => ({ s with quarantine := true }, .ack)
  | .restoreOpen =>
    if restoreReady s then ({ s with quarantine := false }, .ack)
    else (s, .refused .recoveryPaused)
  | .claim a h rev =>
    if s.quarantine then (s, .refused .quarantineActive)
    else if s.grant h ≠ some rev then (s, .refused .grantStale)
    else if s.lease.isSome || !(f.rivalAfterExpiry || noHeld s) then
      (s, .refused .exclusivityHeld)
    else
      ({ s with
          lease := some { id := s.nextLease, attempt := a, host := h, inc := s.incarnation h,
                          rev := rev }
          nextLease := s.nextLease + 1 }, .claimed)
  | .renew a h inc leaseId =>
    match s.lease with
    | none => (s, .refused .leaseLost)
    | some l =>
      if l.id ≠ leaseId ∨ l.attempt ≠ a ∨ l.host ≠ h then (s, .refused .leaseLost)
      else if s.quarantine then (s, .refused .quarantineActive)
      else if l.inc ≠ s.incarnation l.host ∨ inc ≠ s.incarnation l.host then
        (s, .refused .incarnationFenced)
      else if s.grant l.host ≠ some l.rev then (s, .refused .grantStale)
      else (s, .renewed)
  | .release leaseId h inc =>
    match s.lease with
    | none => (s, .refused .notFound)
    | some l =>
      if l.id ≠ leaseId ∨ l.host ≠ h then (s, .refused .notFound)
      else if l.inc ≠ s.incarnation l.host ∨ inc ≠ s.incarnation l.host then
        (s, .refused .incarnationFenced)
      else ({ s with lease := none }, .released (!noOpen s))
  | .expire => ({ s with lease := none }, .released (!noOpen s))
  | .reserve a h rev kind =>
    match s.lease with
    | none => (s, .refused .leaseLost)
    | some l =>
      if s.quarantine then (s, .refused .quarantineActive)
      else if l.attempt ≠ a ∨ l.host ≠ h then (s, .refused .leaseLost)
      else if l.inc ≠ s.incarnation h then (s, .refused .incarnationFenced)
      else if s.grant h ≠ some rev then (s, .refused .grantStale)
      else if s.grant l.host ≠ some l.rev then (s, .refused .grantStale)
      else if !noHeld s then (s, .refused .exclusivityHeld)
      else
        ({ s with
            next := s.next + 1
            phase := upd s.phase s.next .reserved
            resHost := upd s.resHost s.next h
            resAttempt := upd s.resAttempt s.next a
            resInc := upd s.resInc s.next l.inc
            resRev := upd s.resRev s.next rev
            resLease := upd s.resLease s.next l.id
            resKind := upd s.resKind s.next kind }, .reserved s.next)
  | .consume r inv =>
    match s.phase r with
    | .free => (s, .refused .invalidRequest)
    | .abandoned => (s, .refused .leaseLost)
    | .reserved =>
      if s.quarantine then (s, .refused .quarantineActive)
      else if s.resInc r ≠ s.incarnation (s.resHost r) then (s, .refused .incarnationFenced)
      else if !grantOk f s (s.resHost r) (s.resRev r) then (s, .refused .grantStale)
      else match s.lease with
        | none => (s, .refused .leaseLost)
        | some l =>
          if l.id ≠ s.resLease r ∨ l.attempt ≠ s.resAttempt r then (s, .refused .leaseLost)
          else if !grantOk f s l.host l.rev then (s, .refused .grantStale)
          else if !noOpen s then (s, .refused .exclusivityHeld)
          else
            ({ s with
                phase := upd s.phase r
                  (if s.resKind r = .launch then .possiblyStarted else .possiblySent)
                invocation := upd s.invocation r (some inv)
                pending := upd s.pending r true
                auditOk := upd s.auditOk r
                  (s.grant (s.resHost r) == some (s.resRev r) &&
                    s.resInc r == s.incarnation (s.resHost r) && !s.quarantine &&
                    l.id == s.resLease r && s.grant l.host == some l.rev) }, .admitted inv)
    | _ => (s, .refused .alreadyConsumed)
  | .reply r =>
    if s.pending r then
      ({ s with
          pending := upd s.pending r false
          packet := upd s.packet r true
          issues := upd s.issues r (s.issues r + 1) }, .receiptIssued)
    else (s, .refused .noReplyRight)
  | .loseReply r => ({ s with packet := upd s.packet r false }, .ack)
  | .hubCrash => ({ s with pending := fun _ => false }, .ack)
  | .recover =>
    if f.regrantOnRecover then
      ({ s with pending := fun r => (s.phase r).consumed }, .ack)
    else (s, .ack)
  | .recordHandoff r =>
    if s.packet r && !s.dead r && s.journal r == .empty && !s.fenced r &&
        !s.senderExcluded r &&
        (s.phase r == .possiblySent || s.phase r == .possiblyStarted) then
      ({ s with
          journal := upd s.journal r .handoffStarted
          ready := upd s.ready r true
          handoffs := upd s.handoffs r (s.handoffs r + 1) }, .handoffStarted)
    else (s, .refused .receiptUnusable)
  | .burn r inv =>
    if decide (r < s.next) && s.journal r == .empty && s.invocation r == some inv then
      ({ s with
          journal := upd s.journal r .burnedUnused
          ready := upd s.ready r false }, .burned)
    else (s, .refused .handoffAlreadyDecided)
  | .hostCrash h =>
    let hit := fun r => decide (r < s.next) && s.resHost r == h
    ({ s with
        dead := fun r => hit r || s.dead r
        packet := fun r => !hit r && s.packet r
        ready := fun r => !hit r && s.ready r }, .ack)
  | .launch r =>
    if decide (r < s.next) && s.resKind r == .launch &&
        s.phase r == .possiblyStarted && s.ready r && !s.fenced r &&
        !s.senderExcluded r then
      ({ s with
          ready := upd s.ready r false
          launches := upd s.launches r (s.launches r + 1) }, .launched)
    else if decide (r < s.next) && s.resKind r ≠ .launch then (s, .refused .noInvocation)
    else (s, .refused .noContinuation)
  | .runtimeFence r inv =>
    if s.invocation r ≠ some inv then (s, .refused .noInvocation)
    else if s.resKind r ≠ .launch then (s, .refused .invalidRequest)
    else ({ s with fenced := upd s.fenced r true, ready := upd s.ready r false }, .ack)
  | .senderExclude r inv =>
    if s.invocation r ≠ some inv then (s, .refused .noInvocation)
    else
      ({ s with
          senderExcluded := upd s.senderExcluded r true
          ready := upd s.ready r false }, .ack)
  | .destinationExclude r inv =>
    if s.invocation r ≠ some inv then (s, .refused .noInvocation)
    else ({ s with destinationExcluded := upd s.destinationExcluded r true }, .ack)
  | .confirmAuthoritativeAbsent r inv =>
    if s.invocation r ≠ some inv then (s, .refused .noInvocation)
    else if s.resKind r ≠ .externalWrite ∨ 0 < s.launches r then
      (s, .refused .reconciliationProofInvalid)
    else ({ s with authoritativeAbsent := upd s.authoritativeAbsent r true }, .ack)
  | .confirmAuthoritativeApplied r inv =>
    if s.invocation r ≠ some inv then (s, .refused .noInvocation)
    else ({ s with authoritativeApplied := upd s.authoritativeApplied r true }, .ack)
  | .reconcile r inv a ev =>
    if ev = .operatorResolved then (s, .refused .invalidRequest)
    else if s.phase r ≠ .possiblySent ∧ s.phase r ≠ .possiblyStarted ∧
        s.phase r ≠ .running ∧
        ¬(s.phase r = .escalated ∧ ev.settlesEscalated = true) then
      (s, .refused .reconciliationProofInvalid)
    else if s.invocation r ≠ some inv ∨ s.resAttempt r ≠ a then
      (s, .refused .reconciliationProofInvalid)
    else reconcileWith f s r ev
  | .escalate r inv =>
    if decide (r < s.next) then
      if s.phase r ≠ .possiblySent ∧ s.phase r ≠ .possiblyStarted ∧
          s.phase r ≠ .running then
        (s, .refused .invalidRequest)
      else if s.invocation r ≠ some inv then (s, .refused .notFound)
      else ({ s with phase := upd s.phase r .escalated }, .escalated)
    else (s, .refused .notFound)
  | .abandon r =>
    match s.phase r with
    | .reserved => ({ s with phase := upd s.phase r .abandoned }, .abandoned)
    | .abandoned => (s, .abandoned)
    | .free => (s, .refused .notFound)
    | _ => (s, .refused .alreadyConsumed)
  | .adminResolve r d =>
    if decide (r < s.next) then
      if s.phase r ≠ .escalated then (s, .refused .invalidRequest)
      else match d with
        | .applied =>
          if s.authoritativeApplied r = true ∧ s.journal r = .handoffStarted then
            settle s r .operatorApplied
          else (s, .refused .reconciliationProofInvalid)
        | .absent =>
          if s.resKind r = .externalWrite ∧ s.launches r = 0 ∧
              s.senderExcluded r = true ∧ s.destinationExcluded r = true ∧
              s.authoritativeAbsent r = true then
            settle s r .operatorAbsent
          else (s, .refused .reconciliationProofInvalid)
    else (s, .refused .notFound)

/-- The real transition: no fault. -/
def step : State → Event → State × Decision := stepWith {}

def run (trace : List Event) : State := trace.foldl (fun s e => (step s e).1) init

/-! ## Safety invariant -/

/-- What holds for every reservation identifier. -/
def ResInv (s : State) (r : Nat) : Prop :=
  (s.next ≤ r → s.phase r = .free) ∧
  s.issues r ≤ 1 ∧
  (s.pending r = true → s.issues r = 0 ∧ (s.phase r).consumed = true) ∧
  (0 < s.issues r → (s.phase r).consumed = true ∧ s.pending r = false) ∧
  (s.packet r = true → 0 < s.issues r) ∧
  (s.journal r = .handoffStarted → s.handoffs r = 1 ∧ s.issues r = 1) ∧
  (s.journal r ≠ .handoffStarted → s.handoffs r = 0) ∧
  s.launches r ≤ s.handoffs r ∧
  (s.resKind r = .externalWrite → s.launches r = 0) ∧
  (s.authoritativeAbsent r = true → s.resKind r = .externalWrite) ∧
  (s.ready r = true →
    s.journal r = .handoffStarted ∧ s.launches r = 0 ∧ s.fenced r = false ∧
      s.senderExcluded r = false ∧ (s.phase r).isSettled = false) ∧
  ((s.phase r).consumed = true → s.auditOk r = true ∧ (s.invocation r).isSome = true) ∧
  ((s.invocation r).isSome = true → (s.phase r).consumed = true) ∧
  (s.phase r = .possiblyStarted → s.resKind r = .launch ∧ s.launches r ≤ 1) ∧
  (s.phase r = .possiblySent → s.launches r = 0) ∧
  (s.phase r = .free → s.launches r = 0 ∧ s.authoritativeAbsent r = false) ∧
  (s.phase r = .reserved → s.launches r = 0) ∧
  (s.phase r = .running →
    s.launches r = 1 ∧ s.journal r = .handoffStarted ∧ s.resKind r = .launch) ∧
  (s.phase r = .settled .confirmedApplied →
    s.journal r = .handoffStarted ∧
      (s.resKind r = .launch → s.launches r = 1) ∧
      (s.resKind r = .externalWrite → s.launches r = 0)) ∧
  (s.phase r = .settled .definiteRefusal →
    s.journal r = .handoffStarted ∧ s.launches r = 0) ∧
  (s.phase r = .settled .operatorApplied →
    s.journal r = .handoffStarted ∧ s.authoritativeApplied r = true) ∧
  (s.phase r = .settled .absentByBurn →
    s.journal r = .burnedUnused ∧ s.launches r = 0 ∧ s.ready r = false) ∧
  (s.phase r = .settled .absentByFence →
    s.fenced r = true ∧ s.launches r = 0 ∧ s.resKind r = .launch) ∧
  (s.phase r = .settled .absentByDestination →
    s.destinationExcluded r = true ∧ s.authoritativeAbsent r = true ∧
      s.launches r = 0 ∧ s.resKind r = .externalWrite ∧ s.ready r = false) ∧
  (s.phase r = .settled .operatorAbsent →
    s.senderExcluded r = true ∧ s.destinationExcluded r = true ∧
      s.authoritativeAbsent r = true ∧ s.ready r = false ∧
      s.resKind r = .externalWrite ∧ s.launches r = 0) ∧
  ((s.phase r).isOpen = true → ∀ l, s.lease = some l →
    l.attempt = s.resAttempt r ∧ l.id = s.resLease r)

def Safe (s : State) : Prop :=
  (∀ r, ResInv s r) ∧
  (∀ r r', (s.phase r).isOpen = true → (s.phase r').isOpen = true → r = r') ∧
  (∀ h v, s.grant h = some v → v ≤ s.issued h)

/-- `Safe` holds before any event. -/
theorem initial : Safe init := by
  simp [Safe, ResInv, init, Phase.isOpen, Phase.consumed, Phase.isSettled]

set_option maxHeartbeats 4000000 in
/-- `ResInv` holds for every reservation after any step. The proof splits on
    every guard in `stepWith`, but not every guard is needed for `Safe`:
    some refusals give the catalog's answer rather than protect an
    invariant. The decision-level theorems below pin those guards down
    (`claim_refused_while_lease_live`, `claim_refused_stale_grant`,
    `renew_refused_under_quarantine`, `no_handoff_after_host_crash` and the
    consume refusals). -/
theorem preserves_res (s : State) (e : Event) (h : Safe s) (r : Nat) :
    ResInv (step s e).1 r := by
  obtain ⟨hi, _, _⟩ := h
  have hr := hi r
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;>
    first
    | exact hr
    | (unfold ResInv at hr ⊢
       refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;>
         grind [Phase.isOpen, Phase.consumed, Phase.isSettled, holdsExclusivity, noHeld_held,
           upd, noOpen_open])

/-- At most one admitted effect is unsettled at a time. -/
theorem preserves_open (s : State) (e : Event) (h : Safe s) (r r' : Nat) :
    ((step s e).1.phase r).isOpen = true → ((step s e).1.phase r').isOpen = true → r = r' := by
  obtain ⟨hi, ho, _⟩ := h
  have hr := hi r
  have hr' := hi r'
  have hor := ho r r'
  unfold ResInv at hr hr'
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;>
    first
    | exact hor
    | grind [Phase.isOpen, Phase.consumed, holdsExclusivity, upd, Option.map_eq_some_iff,
        noOpen_open, noHeld_held]

/-- An enabled revision never exceeds the highest revision issued. -/
theorem preserves_grant (s : State) (e : Event) (h : Safe s) (x v : Nat) :
    (step s e).1.grant x = some v → v ≤ (step s e).1.issued x := by
  obtain ⟨_, _, hg⟩ := h
  have hx := hg x
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;>
    first
    | exact hx v
    | grind [upd]

/-- Every transition preserves `Safe`. -/
theorem preserves (s : State) (e : Event) (h : Safe s) : Safe (step s e).1 :=
  ⟨preserves_res s e h, preserves_open s e h, preserves_grant s e h⟩

/-- Fold a history over the real transition from any state. -/
def runFrom (s : State) (trace : List Event) : State :=
  trace.foldl (fun s e => (step s e).1) s

/-- `run` is `runFrom` the initial state. -/
theorem run_eq (trace : List Event) : run trace = runFrom init trace := rfl

/-- `Safe` survives any finite history from a safe state. -/
theorem safe_runFrom (s : State) (h : Safe s) (trace : List Event) : Safe (runFrom s trace) := by
  induction trace generalizing s with
  | nil => exact h
  | cons e rest ih => exact ih _ (preserves s e h)

/-- `Safe` holds after every finite history from `init`. -/
theorem reachable_safe (trace : List Event) : Safe (run trace) :=
  safe_runFrom init initial trace

/-! ## Authority, fencing and refusal -/

/-- A refusal leaves the whole state unchanged. -/
theorem refusal_unchanged (s : State) (e : Event) (c : Refusal) :
    (step s e).2 = .refused c → (step s e).1 = s := by
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;> simp

/-- `effect.consume` admits only a reserved reservation whose checked grant
    revision is the enabled one and whose creating incarnation is live, with
    no quarantine, under the reservation's own live lease (the one it was
    reserved under, identified by its lease identifier), only while that
    lease's revision is still enabled, and only when no other admitted effect
    is unsettled. -/
theorem consume_admits_only_under_live_authority (s : State) (r inv i : Nat) :
    (step s (.consume r inv)).2 = .admitted i →
    s.phase r = .reserved ∧ s.grant (s.resHost r) = some (s.resRev r) ∧
    s.resInc r = s.incarnation (s.resHost r) ∧ s.quarantine = false ∧
    (∃ l, s.lease = some l ∧ l.id = s.resLease r ∧ l.attempt = s.resAttempt r ∧
      s.grant l.host = some l.rev) ∧ noOpen s = true := by
  simp only [step, stepWith, grantOk]
  (repeat' split) <;> simp_all

/-- Replaying `effect.consume` on an admitted reservation is refused
    `already-consumed` and changes nothing. -/
theorem consume_replay_refused (s : State) (r inv : Nat) (h : (s.phase r).consumed = true) :
    step s (.consume r inv) = (s, .refused .alreadyConsumed) := by
  simp only [step, stepWith]
  split <;> simp_all [Phase.consumed]

/-- A consume for a reservation made by a fenced incarnation is refused
    `incarnation-fenced`. -/
theorem fenced_incarnation_refused (s : State) (r inv : Nat)
    (hp : s.phase r = .reserved) (hq : s.quarantine = false)
    (hi : s.resInc r ≠ s.incarnation (s.resHost r)) :
    step s (.consume r inv) = (s, .refused .incarnationFenced) := by
  simp [step, stepWith, hp, hq, hi]

/-- `lease.renew` under a fenced incarnation is refused `incarnation-fenced`. -/
theorem renew_fenced_refused (s : State) (l : Lease)
    (hl : s.lease = some l) (hq : s.quarantine = false)
    (hi : l.inc ≠ s.incarnation l.host) :
    step s (.renew l.attempt l.host l.inc l.id) = (s, .refused .incarnationFenced) := by
  simp [step, stepWith, hl, hq, hi]

/-- `host.hello` fences every reservation the previous incarnation made. -/
theorem hello_fences_previous (s : State) (h r : Nat)
    (hr : s.resHost r = h) (hi : s.resInc r = s.incarnation h) :
    (step s (.hostHello h)).1.resInc r ≠
      (step s (.hostHello h)).1.incarnation ((step s (.hostHello h)).1.resHost r) := by
  simp [step, stepWith, hr, hi]

/-- While the restore fence is closed no claim, reservation or consume admits. -/
theorem quarantine_blocks_admission (s : State) (hq : s.quarantine = true) (r inv a h v : Nat)
    (k : EffectKind) :
    (∀ i, (step s (.consume r inv)).2 ≠ .admitted i) ∧
    (step s (.claim a h v)).2 = .refused .quarantineActive ∧
    (∀ m, (step s (.reserve a h v k)).2 ≠ .reserved m) := by
  refine ⟨fun i hc => ?_, ?_, fun m => ?_⟩
  · have := consume_admits_only_under_live_authority s r inv i hc
    simp_all
  · simp [step, stepWith, hq]
  · simp only [step, stepWith]
    split <;> simp_all

/-- A consume checked under a revision that is no longer the enabled one is
    refused `grant-stale`, even after access is regranted at a higher revision. -/
theorem stale_revision_refused (s : State) (r inv : Nat)
    (hp : s.phase r = .reserved) (hq : s.quarantine = false)
    (hi : s.resInc r = s.incarnation (s.resHost r))
    (hg : s.grant (s.resHost r) ≠ some (s.resRev r)) :
    step s (.consume r inv) = (s, .refused .grantStale) := by
  simp [step, stepWith, grantOk, hp, hq, hi, hg]

/-- A claim is refused while any lease is live. -/
theorem claim_refused_while_lease_live (s : State) (l : Lease) (hl : s.lease = some l)
    (a h v : Nat) : (step s (.claim a h v)).2 ≠ .claimed ∧ (step s (.claim a h v)).1 = s := by
  simp only [step, stepWith]
  repeat' split
  all_goals simp_all

/-- A claim under a revision that is not the host's enabled one is refused
    `grant-stale`. -/
theorem claim_refused_stale_grant (s : State) (a h v : Nat) (hq : s.quarantine = false)
    (hg : s.grant h ≠ some v) : step s (.claim a h v) = (s, .refused .grantStale) := by
  simp [step, stepWith, hq, hg]

/-- `lease.renew` is refused `quarantine-active` while the restore fence is
    closed. -/
theorem renew_refused_under_quarantine (s : State) (l : Lease) (hl : s.lease = some l)
    (hq : s.quarantine = true) :
    step s (.renew l.attempt l.host l.inc l.id) = (s, .refused .quarantineActive) := by
  simp [step, stepWith, hl, hq]

/-- A revocation drops the host's live lease, so nothing reserved under it
    can be consumed. -/
theorem revoke_drops_lease (s : State) (l : Lease) (hl : s.lease = some l) :
    (step s (.grantRevoke l.host)).1.lease = none := by
  simp [step, stepWith, hl]

/-- `grant.issue` enables a revision strictly above any the host held. -/
theorem grant_issue_strictly_higher (s : State) (h : Safe s) (x v : Nat)
    (hq : s.quarantine = false) (hv : s.grant x = some v) :
    ∃ v', (step s (.grantIssue x)).1.grant x = some v' ∧ v < v' := by
  have := h.2.2 x v hv
  exact ⟨s.issued x + 1, by simp [step, stepWith, hq], by omega⟩

/-! ## Exclusivity and competing attempts -/

/-- An attempt holds the shared branch and work-item exclusivity through the
    lease or through an admitted effect that is not settled. -/
def Holds (s : State) (a : Nat) : Prop :=
  s.lease.map Lease.attempt = some a ∨ ∃ r, (s.phase r).isOpen = true ∧ s.resAttempt r = a

/-- A live lease is the lease of every unsettled admitted effect. -/
theorem lease_matches_open (s : State) (h : Safe s) (r : Nat) (hr : (s.phase r).isOpen = true) :
    ∀ l, s.lease = some l → l.attempt = s.resAttempt r ∧ l.id = s.resLease r := by
  have hi := h.1 r
  unfold ResInv at hi
  grind

/-- At most one attempt holds exclusivity. -/
theorem one_holder (s : State) (h : Safe s) (a b : Nat) (ha : Holds s a) (hb : Holds s b) :
    a = b := by
  unfold Holds at ha hb
  rcases ha with ha | ⟨r, hr, rfl⟩ <;> rcases hb with hb | ⟨r', hr', rfl⟩
  · simp_all
  · have := lease_matches_open s h r' hr'
    cases hl : s.lease <;> simp_all
  · have := lease_matches_open s h r hr
    cases hl : s.lease <;> simp_all
  · rw [h.2.1 r r' hr hr']

/-- An unsettled admitted effect has an allocated reservation identifier. -/
theorem open_allocated (s : State) (h : Safe s) (r : Nat) (hr : (s.phase r).isOpen = true) :
    r < s.next := by
  have := (h.1 r).1
  by_cases hlt : r < s.next
  · exact hlt
  · simp_all [Phase.isOpen]

/-- A rival claim is refused while an admitted effect is unsettled, even
    after the holder's lease expired or was released. -/
theorem rival_refused_while_open (s : State) (h : Safe s) (r a x v : Nat)
    (hr : (s.phase r).isOpen = true) :
    (step s (.claim a x v)).2 ≠ .claimed ∧ (step s (.claim a x v)).1 = s := by
  have hn := open_allocated s h r hr
  have hheld : holdsExclusivity s r = true := by
    simp [holdsExclusivity, hr]
  have hno : noHeld s = false := by
    cases hc : noHeld s
    · rfl
    · have := noHeld_held hc hheld
      omega
  simp only [step, stepWith, hno]
  repeat' split
  all_goals simp_all

/-! ## Settlement and uncertain outcomes -/

/-- The event settles reservation `r`. -/
def Event.settles (r : Nat) : Event → Bool
  | .reconcile k _ _ _ => k == r
  | .adminResolve k _ => k == r
  | _ => false

/-- An admitted effect stops holding exclusivity only by settling, through
    `effect.reconcile` or `admin.effect.resolve` for that reservation.
    `lease.release`, lease expiry, crashes and grant changes never free it. -/
theorem open_until_settled (s : State) (hs : Safe s) (e : Event) (r : Nat)
    (hr : (s.phase r).isOpen = true) :
    ((step s e).1.phase r).isOpen = false →
    ((step s e).1.phase r).isSettled = true ∧ e.settles r = true := by
  have hf : s.phase s.next = .free := (hs.1 s.next).1 (Nat.le_refl _)
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;> grind [Phase.isOpen, Phase.isSettled, Event.settles, upd]

/-- A settled outcome never changes. -/
theorem settled_stable (s : State) (hs : Safe s) (e : Event) (r : Nat) (o : Outcome)
    (h : s.phase r = .settled o) : (step s e).1.phase r = .settled o := by
  have hf : s.phase s.next = .free := (hs.1 s.next).1 (Nat.le_refl _)
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;> grind [upd]

/-- A bare point-in-time absence read never settles an effect. -/
theorem bare_read_refused (s : State) (r inv a : Nat) :
    step s (.reconcile r inv a .bareAbsenceRead) = (s, .refused .reconciliationProofInvalid) := by
  simp only [step, stepWith, reconcileWith]
  repeat' split
  all_goals simp_all

/-- The host route never accepts an operator resolution. -/
theorem host_route_never_operator_resolved (s : State) (r inv a : Nat) :
    (step s (.reconcile r inv a .operatorResolved)).1 = s ∧
    ∃ c, (step s (.reconcile r inv a .operatorResolved)).2 = .refused c := by
  simp only [step, stepWith, reconcileWith]
  repeat' split
  all_goals simp_all

/-- The event is `admin.effect.resolve` for reservation `r`. -/
def Event.adminResolves (r : Nat) : Event → Bool
  | .adminResolve k _ => k == r
  | _ => false

/-- The event is `effect.reconcile` for reservation `r`, with a proof that
    still settles an escalated effect. -/
def Event.provesEscalated (r : Nat) : Event → Bool
  | .reconcile k _ _ ev => k == r && ev.settlesEscalated
  | _ => false

/-- An escalated effect leaves escalation only through `admin.effect.resolve`,
    or by the proof that the write was made or that the launch is fenced. -/
theorem escalation_resolved_only_by_admin_or_proof (s : State) (hs : Safe s) (e : Event)
    (r : Nat) (h : s.phase r = .escalated) :
    (step s e).1.phase r ≠ .escalated →
      e.adminResolves r = true ∨ e.provesEscalated r = true := by
  have hf : s.phase s.next = .free := (hs.1 s.next).1 (Nat.le_refl _)
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;> grind [upd, Event.adminResolves, Event.provesEscalated]

/-- A result bound to another invocation or an older attempt cannot settle
    this reservation. -/
theorem late_result_refused (s : State) (r inv a : Nat) (ev : Evidence)
    (hev : ev ≠ .operatorResolved) (h : s.invocation r ≠ some inv ∨ s.resAttempt r ≠ a) :
    step s (.reconcile r inv a ev) = (s, .refused .reconciliationProofInvalid) := by
  simp only [step, stepWith]
  repeat' split
  all_goals simp_all

/-- An admitted reservation stays admitted. -/
theorem consumed_stable (s : State) (hs : Safe s) (e : Event) (r : Nat)
    (h : (s.phase r).consumed = true) : ((step s e).1.phase r).consumed = true := by
  have hf : s.phase s.next = .free := (hs.1 s.next).1 (Nat.le_refl _)
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;> grind [upd, Phase.consumed]

/-- Once the right to answer an admitted reservation is gone, no step
    restores it or issues another receipt. -/
theorem pending_stays_closed (s : State) (hs : Safe s) (e : Event) (r : Nat)
    (h : (s.phase r).consumed = true) (hp : s.pending r = false) :
    (step s e).1.pending r = false ∧ (step s e).1.issues r = s.issues r := by
  have hf : s.phase s.next = .free := (hs.1 s.next).1 (Nat.le_refl _)
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;> grind [upd, Phase.consumed]


/-- A settled outcome never changes along any later history. -/
theorem settled_stable_trace (s : State) (hs : Safe s) (trace : List Event) (r : Nat)
    (o : Outcome) (h : s.phase r = .settled o) : (runFrom s trace).phase r = .settled o := by
  induction trace generalizing s with
  | nil => exact h
  | cons e rest ih => exact ih _ (preserves s e hs) (settled_stable s hs e r o h)

/-- What an absent settlement guarantees. On the host route, by burn
    attestation or runtime fence, the invocation never made its runtime or
    transport call; a runtime fence settles only a launch, and none can start
    later. A handed-off external write reaches absence only with both a
    verified destination exclusion and authoritative invocation outcome
    evidence that it never committed. An operator's absent settlement means
    a verified sender exclusion, a verified destination exclusion and that
    authoritative absence evidence all held for an external write that never
    launched. -/
theorem absent_settlement_sound (s : State) (h : Safe s) (r : Nat) :
    (s.phase r = .settled .absentByBurn →
      s.handoffs r = 0 ∧ s.launches r = 0 ∧ s.ready r = false) ∧
    (s.phase r = .settled .absentByFence →
      s.launches r = 0 ∧ s.fenced r = true ∧ s.ready r = false ∧
        s.resKind r = .launch) ∧
    (s.phase r = .settled .absentByDestination →
      s.launches r = 0 ∧ s.destinationExcluded r = true ∧
        s.authoritativeAbsent r = true ∧ s.resKind r = .externalWrite ∧
        s.ready r = false) ∧
    (s.phase r = .settled .operatorAbsent →
      s.senderExcluded r = true ∧ s.destinationExcluded r = true ∧
        s.authoritativeAbsent r = true ∧ s.ready r = false ∧
        s.resKind r = .externalWrite ∧ s.launches r = 0) := by
  have hr := h.1 r
  unfold ResInv at hr
  refine ⟨fun hp => ?_, fun hp => ?_, fun hp => ?_, fun hp => ?_⟩ <;> grind

/-- A host-route absent settlement never follows a runtime or transport
    call. -/
theorem host_absent_never_launched (s : State) (h : Safe s) (r : Nat)
    (hp : s.phase r = .settled .absentByBurn ∨ s.phase r = .settled .absentByFence ∨
      s.phase r = .settled .absentByDestination) :
    s.launches r = 0 := by
  have := absent_settlement_sound s h r
  rcases hp with hp | hp | hp
  · exact (this.1 hp).2.1
  · exact (this.2.1 hp).1
  · exact (this.2.2.1 hp).1

/-! ## Single-use admission and one-use handoff -/

/-- The step admitted reservation `r`. -/
def admitsAt (r : Nat) : Event → Decision → Bool
  | .consume k _, .admitted _ => k == r
  | _, _ => false

/-- Admissions of reservation `r` along a history. -/
def admissions (r : Nat) : State → List Event → Nat
  | _, [] => 0
  | s, e :: rest =>
    (if admitsAt r e (step s e).2 then 1 else 0) + admissions r (step s e).1 rest

/-- An admitted consume leaves the effect uncertain: a launch in
    `possibly-started`, an external write in `possibly-sent`. -/
theorem consume_admitted_phase (s : State) (r inv i : Nat) :
    (step s (.consume r inv)).2 = .admitted i →
    (step s (.consume r inv)).1.phase r =
      (if s.resKind r = .launch then .possiblyStarted else .possiblySent) := by
  simp only [step, stepWith, grantOk]
  (repeat' split) <;> simp_all [upd]

/-- Only a reservation not yet admitted can be admitted. -/
theorem admits_from_unconsumed (s : State) (e : Event) (r : Nat)
    (h : admitsAt r e (step s e).2 = true) :
    (s.phase r).consumed = false ∧ ((step s e).1.phase r).consumed = true := by
  cases e with
  | consume k inv =>
    cases hd : (step s (.consume k inv)).2 <;> simp only [hd, admitsAt, beq_iff_eq] at h <;>
      try contradiction
    subst h
    have := consume_admits_only_under_live_authority s k inv _ hd
    have hp := consume_admitted_phase s k inv _ hd
    rw [hp, this.1]
    split <;> simp [Phase.consumed]
  | _ => simp [admitsAt] at h

/-- From any safe state a reservation is admitted at most once more, and never again once admitted. -/
theorem admissions_bound (r : Nat) (s : State) (hs : Safe s) (trace : List Event) :
    admissions r s trace ≤ (if (s.phase r).consumed then 0 else 1) := by
  induction trace generalizing s with
  | nil => simp [admissions]
  | cons e rest ih =>
    simp only [admissions]
    have hrest := ih (step s e).1 (preserves s e hs)
    have hmono := consumed_stable s hs e r
    by_cases ha : admitsAt r e (step s e).2 = true
    · have ⟨h0, h1⟩ := admits_from_unconsumed s e r ha
      simp_all
    · cases hc : (s.phase r).consumed <;> cases hc' : ((step s e).1.phase r).consumed <;>
        simp_all

/-- Each reservation is admitted at most once in any history, whatever the
    competing, duplicated or replayed consumes. -/
theorem at_most_one_admission (r : Nat) (trace : List Event) : admissions r init trace ≤ 1 := by
  have := admissions_bound r init initial trace
  split at this <;> omega

/-- At most one receipt is issued per reservation, launches never exceed
    handoffs, and handoffs never exceed one or the receipts issued. -/
theorem one_receipt_one_handoff (trace : List Event) (r : Nat) :
    (run trace).issues r ≤ 1 ∧ (run trace).launches r ≤ (run trace).handoffs r ∧
    (run trace).handoffs r ≤ 1 ∧ (run trace).handoffs r ≤ (run trace).issues r := by
  have hr := (reachable_safe trace).1 r
  unfold ResInv at hr
  by_cases hj : (run trace).journal r = .handoffStarted
  · have := hr.2.2.2.2.2.1 hj
    have := hr.2.2.2.2.2.2.2.1
    omega
  · have := hr.2.2.2.2.2.2.1 hj
    have := hr.2.2.2.2.2.2.2.1
    have := hr.2.1
    omega

/-- Every admission in any history was checked against the enabled grant
    revision and the live incarnation with the restore fence open. -/
theorem admission_audited (trace : List Event) (r : Nat)
    (h : ((run trace).phase r).consumed = true) : (run trace).auditOk r = true :=
  (((reachable_safe trace).1 r).2.2.2.2.2.2.2.2.2.2.2.1 h).1

/-- After a hub crash and recovery no later history issues another receipt
    for an admitted reservation, even if none reached the host. -/
theorem crash_recover_never_regrants (s : State) (hs : Safe s) (r : Nat)
    (h : (s.phase r).consumed = true) (suffix : List Event) :
    (runFrom (step (step s .hubCrash).1 .recover).1 suffix).issues r = s.issues r := by
  have closed (events : List Event) (t : State) (ht : Safe t) (hc : (t.phase r).consumed = true)
      (hp : t.pending r = false) : (runFrom t events).issues r = t.issues r := by
    induction events generalizing t with
    | nil => rfl
    | cons e rest ih =>
      have keep := pending_stays_closed t ht e r hc hp
      exact (ih _ (preserves t e ht) (consumed_stable t ht e r hc) keep.1).trans keep.2
  have hs' := preserves _ .recover (preserves s .hubCrash hs)
  have := closed suffix (step (step s .hubCrash).1 .recover).1 hs'
    (by simpa [step, stepWith] using h) (by simp [step, stepWith])
  simpa [step, stepWith] using this

/-! ## Corollaries over every reachable history -/

/-- At most one attempt holds exclusivity after any history. -/
theorem reachable_one_holder (trace : List Event) (a b : Nat)
    (ha : Holds (run trace) a) (hb : Holds (run trace) b) : a = b :=
  one_holder _ (reachable_safe trace) a b ha hb

/-- A rival claim is refused after any history that leaves an admitted
    effect unsettled. -/
theorem reachable_rival_refused (trace : List Event) (r a x v : Nat)
    (hr : ((run trace).phase r).isOpen = true) :
    (step (run trace) (.claim a x v)).2 ≠ .claimed :=
  (rival_refused_while_open _ (reachable_safe trace) r a x v hr).1

/-- A settled outcome reached by any history never changes afterwards. -/
theorem reachable_settled_stable (trace suffix : List Event) (r : Nat) (o : Outcome)
    (h : (run trace).phase r = .settled o) : (runFrom (run trace) suffix).phase r = .settled o :=
  settled_stable_trace _ (reachable_safe trace) suffix r o h

/-- After any history, a host-route absent settlement follows no runtime or
    transport call, a destination-fenced absent external write rests on
    verified destination exclusion and authoritative absence, and an
    operator's absent settlement rests on verified sender and destination
    exclusions and the same authoritative absence for an external write
    that never launched. -/
theorem reachable_absent_sound (trace : List Event) (r : Nat) :
    let s := run trace
    (s.phase r = .settled .absentByBurn →
      s.handoffs r = 0 ∧ s.launches r = 0 ∧ s.ready r = false) ∧
    (s.phase r = .settled .absentByFence →
      s.launches r = 0 ∧ s.fenced r = true ∧ s.ready r = false ∧
        s.resKind r = .launch) ∧
    (s.phase r = .settled .absentByDestination →
      s.launches r = 0 ∧ s.destinationExcluded r = true ∧
        s.authoritativeAbsent r = true ∧ s.resKind r = .externalWrite ∧
        s.ready r = false) ∧
    (s.phase r = .settled .operatorAbsent →
      s.senderExcluded r = true ∧ s.destinationExcluded r = true ∧
        s.authoritativeAbsent r = true ∧ s.ready r = false ∧
        s.resKind r = .externalWrite ∧ s.launches r = 0) :=
  absent_settlement_sound _ (reachable_safe trace) r

/-! ## Host crashes -/

/-- An ended invocation stays ended, and records no further handoff. -/
theorem dead_keeps_handoffs (s : State) (e : Event) (r : Nat) (h : s.dead r = true) :
    (step s e).1.dead r = true ∧ (step s e).1.handoffs r = s.handoffs r := by
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;> grind [upd]

/-- After `host.crash`, no later history records a handoff for a
    reservation that host made. -/
theorem no_handoff_after_host_crash (s : State) (h r : Nat) (hn : r < s.next)
    (hh : s.resHost r = h) (suffix : List Event) :
    (runFrom (step s (.hostCrash h)).1 suffix).handoffs r = s.handoffs r := by
  have closed (events : List Event) (t : State) (hd : t.dead r = true) :
      (runFrom t events).handoffs r = t.handoffs r := by
    induction events generalizing t with
    | nil => rfl
    | cons e rest ih =>
      have keep := dead_keeps_handoffs t e r hd
      exact (ih _ keep.1).trans keep.2
  have := closed suffix (step s (.hostCrash h)).1 (by simp [step, stepWith, hn, hh])
  simpa [step, stepWith] using this

/-- A dead reservation with no launch continuation stays that way, and
    its launch count is unchanged. -/
theorem dead_keeps_launches (s : State) (e : Event) (r : Nat)
    (hd : s.dead r = true) (hr : s.ready r = false) :
    (step s e).1.dead r = true ∧ (step s e).1.ready r = false ∧
      (step s e).1.launches r = s.launches r := by
  cases e <;> simp only [step, stepWith, settle, reconcileWith, grantOk] <;>
    (repeat' split) <;> grind [upd]

/-- A crash ends the host's launch continuations for existing reservations,
    even when the host already recorded a handoff. -/
theorem no_launch_after_host_crash (s : State) (h r : Nat) (hn : r < s.next)
    (hh : s.resHost r = h) (suffix : List Event) :
    (runFrom (step s (.hostCrash h)).1 suffix).launches r = s.launches r := by
  have closed (events : List Event) (t : State) (hd : t.dead r = true)
      (hr : t.ready r = false) : (runFrom t events).launches r = t.launches r := by
    induction events generalizing t with
    | nil => rfl
    | cons e rest ih =>
      obtain ⟨dead, ready, launches⟩ := dead_keeps_launches t e r hd hr
      exact (ih _ dead ready).trans launches
  have := closed suffix (step s (.hostCrash h)).1
    (by simp [step, stepWith, hn, hh]) (by simp [step, stepWith, hn, hh])
  simpa [step, stepWith] using this

end JigFormal.HubAdmission.Model
