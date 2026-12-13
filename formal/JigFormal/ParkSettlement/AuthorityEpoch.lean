/-
  Authority Epoch, Coverage Revision & Replay Fencing Model (Item 42 Stage 2)
  Formalizes `design/plan.md` §42 and `design/dispatch-dashboard.md` § The source feed
  (source authority attestations, hub acceptance time + epoch fence serialized with
  handoff, immutable accepted settlements, delayed delivery replay, and distinguishing
  authoritative settlement from incomplete reads or scope invalidations).
  Zero external dependencies (Init only).
-/
namespace JigFormal.ParkSettlement.AuthorityEpoch

structure AuthorityRecord where
  epoch : Nat
  host : String
  coveredRepos : List String
  startTime : Nat
  endTime : Option Nat
  minCoverageRev : Nat
  maxCoverageRev : Option Nat
  deriving Repr, DecidableEq

structure SettlementAttestation where
  occId : Nat
  repo : String
  host : String
  epoch : Nat
  obsTime : Nat
  coverageRev : Nat
  outcome : String
  deriving Repr, DecidableEq

structure AcceptedSettlement where
  attestation : SettlementAttestation
  acceptedAt : Nat
  hubEpochFence : Nat
  deriving Repr, DecidableEq

/-- What a consumer fold sees for a source read or stream event. -/
inductive FeedSignal where
  | settled (acc : AcceptedSettlement)
  | incompleteRead (repo : String)
  | scopeInvalidated (occId : Nat)
  | historyPending (occId : Nat)
  | historyExhausted (occId : Nat)
  deriving Repr, DecidableEq

def coversTime (rec : AuthorityRecord) (t : Nat) : Bool :=
  decide (rec.startTime ≤ t) &&
  match rec.endTime with
  | none => true
  | some e => decide (t ≤ e)

def coversRev (rec : AuthorityRecord) (rev : Nat) : Bool :=
  decide (rec.minCoverageRev ≤ rev) &&
  match rec.maxCoverageRev with
  | none => true
  | some m => decide (rev ≤ m)

def covers (rec : AuthorityRecord) (repo host : String) (t covRev : Nat) : Bool :=
  rec.host == host &&
  rec.coveredRepos.contains repo &&
  coversTime rec t &&
  coversRev rec covRev

/-- Replay verification checks BOTH the observation time and the hub's acceptance time
    against the authority record for the recorded epoch fence. -/
def replayValid (log : List AuthorityRecord) (acc : AcceptedSettlement) : Bool :=
  acc.hubEpochFence == acc.attestation.epoch &&
  match log.find? (fun r => r.epoch == acc.hubEpochFence) with
  | none => false
  | some rec =>
    covers rec acc.attestation.repo acc.attestation.host acc.attestation.obsTime acc.attestation.coverageRev &&
    covers rec acc.attestation.repo acc.attestation.host acc.acceptedAt acc.attestation.coverageRev

/-- Fold rule: ONLY a replay-verified authoritative settlement settles an occurrence.
    Incomplete reads, scope invalidations, `history-pending`, and `history-exhausted` NEVER settle. -/
def signalSettles (log : List AuthorityRecord) (sig : FeedSignal) : Option (Nat × String) :=
  match sig with
  | .settled acc =>
    if replayValid log acc then some (acc.attestation.occId, acc.attestation.outcome) else none
  | .incompleteRead _ => none
  | .scopeInvalidated _ => none
  | .historyPending _ => none
  | .historyExhausted _ => none

structure HubState where
  clock : Nat := 1
  currentEpoch : Nat := 1
  currentCoverageRev : Nat := 1
  authorityLog : List AuthorityRecord :=
    [{ epoch := 1
       host := "host-a"
       coveredRepos := ["owner/repo"]
       startTime := 1
       endTime := none
       minCoverageRev := 1
       maxCoverageRev := none }]
  accepted : List AcceptedSettlement := []
  deriving Repr, DecidableEq

def HubState.init : HubState := {}

def hasAccepted (xs : List AcceptedSettlement) (occId : Nat) : Bool :=
  xs.any (fun a => a.attestation.occId == occId)

inductive Event where
  | advanceClock (dt : Nat)
  | advanceCoverageRev (dr : Nat)
  | handoff (newHost : String) (newRepos : List String)
  | acceptSettlement (att : SettlementAttestation)
  deriving Repr, DecidableEq

def closeCurrentRecord (log : List AuthorityRecord) (epoch endT maxRev : Nat) : List AuthorityRecord :=
  log.map fun r =>
    if r.epoch == epoch then { r with endTime := some endT, maxCoverageRev := some maxRev }
    else r

def step (s : HubState) (ev : Event) : HubState × Bool :=
  match ev with
  | .advanceClock dt =>
    ({ s with clock := s.clock + dt }, true)

  | .advanceCoverageRev dr =>
    ({ s with currentCoverageRev := s.currentCoverageRev + dr }, true)

  | .handoff newHost newRepos =>
    -- Serialized with report acceptance: closes current epoch at `clock` and `currentCoverageRev`,
    -- and opens `currentEpoch + 1` strictly after (`clock + 1`, `currentCoverageRev + 1`).
    let closed := closeCurrentRecord s.authorityLog s.currentEpoch s.clock s.currentCoverageRev
    let nextEpoch := s.currentEpoch + 1
    let nextTime := s.clock + 1
    let nextRev := s.currentCoverageRev + 1
    let nextRec : AuthorityRecord :=
      { epoch := nextEpoch
        host := newHost
        coveredRepos := newRepos
        startTime := nextTime
        endTime := none
        minCoverageRev := nextRev
        maxCoverageRev := none }
    ({ s with
        clock := nextTime
        currentEpoch := nextEpoch
        currentCoverageRev := nextRev
        authorityLog := closed ++ [nextRec] }, true)

  | .acceptSettlement att =>
    -- Rejects epoch mismatch (former owner after handoff) and never replaces an existing settlement.
    if att.epoch != s.currentEpoch then (s, false)
    else if hasAccepted s.accepted att.occId then (s, false)
    else if att.obsTime > s.clock || att.coverageRev > s.currentCoverageRev then (s, false)
    else
      let candidate : AcceptedSettlement :=
        { attestation := att, acceptedAt := s.clock, hubEpochFence := s.currentEpoch }
      if replayValid s.authorityLog candidate then
        ({ s with accepted := s.accepted ++ [candidate] }, true)
      else
        (s, false)

inductive Reachable : HubState → Prop where
  | init : Reachable HubState.init
  | step {s : HubState} (hr : Reachable s) (ev : Event) : Reachable (step s ev).1

/-! ## Inductive Invariants & Unbounded Safety Theorems -/

structure GoodHub (s : HubState) : Prop where
  /-- Every record in `authorityLog` has `epoch ≤ currentEpoch`. -/
  epochs_bounded : ∀ r ∈ s.authorityLog, r.epoch ≤ s.currentEpoch
  /-- Every accepted settlement has `obsTime ≤ clock`, `acceptedAt ≤ clock`, and `coverageRev ≤ currentCoverageRev`. -/
  accepted_bounded : ∀ a ∈ s.accepted,
    a.attestation.obsTime ≤ s.clock ∧
    a.acceptedAt ≤ s.clock ∧
    a.attestation.coverageRev ≤ s.currentCoverageRev ∧
    a.hubEpochFence ≤ s.currentEpoch
  /-- Every accepted settlement currently passes `replayValid` against `authorityLog`. -/
  accepted_replay_valid : ∀ a ∈ s.accepted, replayValid s.authorityLog a = true
  /-- At most one accepted settlement exists per occurrence ID. -/
  unique_accepted : ∀ a1 ∈ s.accepted, ∀ a2 ∈ s.accepted,
    a1.attestation.occId = a2.attestation.occId → a1 = a2

theorem find?_closeCurrentRecord_eq (log : List AuthorityRecord) (ep endT maxRev targetEp : Nat)
    (r : AuthorityRecord)
    (hFind : log.find? (fun x => x.epoch == targetEp) = some r) :
    (closeCurrentRecord log ep endT maxRev).find? (fun x => x.epoch == targetEp) =
    some (if r.epoch == ep then { r with endTime := some endT, maxCoverageRev := some maxRev } else r) := by
  unfold closeCurrentRecord
  induction log with
  | nil => simp at hFind
  | cons x xs ih =>
    simp only [List.map_cons, List.find?_cons] at hFind ⊢
    have hEp : (if x.epoch == ep then { x with endTime := some endT, maxCoverageRev := some maxRev } else x).epoch = x.epoch := by
      split <;> rfl
    rw [hEp]
    cases hx : (x.epoch == targetEp)
    · simp only [hx] at hFind
      exact ih hFind
    · simp only [hx, Option.some.injEq] at hFind
      subst hFind
      rfl

theorem find?_append_some_rec (log : List AuthorityRecord) (next : AuthorityRecord) (ep : Nat)
    (r : AuthorityRecord) (h : log.find? (fun x => x.epoch == ep) = some r) :
    (log ++ [next]).find? (fun x => x.epoch == ep) = some r := by
  induction log with
  | nil => simp at h
  | cons x xs ih =>
    simp only [List.cons_append, List.find?_cons] at h ⊢
    cases hx : (x.epoch == ep)
    · simp only [hx] at h
      exact ih h
    · simp only [hx] at h ⊢
      exact h

theorem covers_preserved_on_close (rec : AuthorityRecord) (repo host : String)
    (t covRev endT maxRev : Nat)
    (hCov : covers rec repo host t covRev = true)
    (ht : t ≤ endT) (hr : covRev ≤ maxRev) :
    covers { rec with endTime := some endT, maxCoverageRev := some maxRev } repo host t covRev = true := by
  unfold covers coversTime coversRev at hCov ⊢
  simp only [Bool.and_eq_true, decide_eq_true_eq] at hCov ⊢
  exact ⟨⟨⟨hCov.1.1.1, hCov.1.1.2⟩, ⟨hCov.1.2.1, ht⟩⟩, ⟨hCov.2.1, hr⟩⟩

theorem goodHub_init : GoodHub HubState.init := by
  constructor
  · intro r hr; simp [HubState.init] at hr; subst hr; decide
  · intro a ha; simp [HubState.init] at ha
  · intro a ha; simp [HubState.init] at ha
  · intro a1 ha1; simp [HubState.init] at ha1

theorem goodHub_step {s : HubState} (hg : GoodHub s) (ev : Event) :
    GoodHub (step s ev).1 := by
  cases ev with
  | advanceClock dt =>
    unfold step; dsimp only
    constructor
    · exact hg.epochs_bounded
    · intro a ha
      dsimp only
      have hb := hg.accepted_bounded a ha
      exact ⟨by omega, by omega, hb.2.2.1, hb.2.2.2⟩
    · exact hg.accepted_replay_valid
    · exact hg.unique_accepted

  | advanceCoverageRev dr =>
    unfold step; dsimp only
    constructor
    · exact hg.epochs_bounded
    · intro a ha
      dsimp only
      have hb := hg.accepted_bounded a ha
      exact ⟨hb.1, hb.2.1, by omega, hb.2.2.2⟩
    · exact hg.accepted_replay_valid
    · exact hg.unique_accepted

  | handoff newHost newRepos =>
    unfold step; dsimp only
    constructor
    · intro r hr
      dsimp only at hr ⊢
      simp only [List.mem_append, List.mem_singleton, closeCurrentRecord, List.mem_map] at hr
      rcases hr with ⟨x, hx, rfl⟩ | rfl
      · have hle := hg.epochs_bounded x hx
        split
        · dsimp only; omega
        · omega
      · exact Nat.le_refl _
    · intro a ha
      dsimp only
      have hb := hg.accepted_bounded a ha
      exact ⟨by omega, by omega, by omega, by omega⟩
    · intro a ha
      have hrv := hg.accepted_replay_valid a ha
      have hb := hg.accepted_bounded a ha
      unfold replayValid at hrv ⊢
      simp only [Bool.and_eq_true] at hrv
      rcases hrv with ⟨hEpEq, hMatch⟩
      cases hf : s.authorityLog.find? (fun r => r.epoch == a.hubEpochFence) with
      | none => simp [hf] at hMatch
      | some rec =>
        simp only [hf, Bool.and_eq_true] at hMatch
        have hClosed := find?_closeCurrentRecord_eq s.authorityLog s.currentEpoch s.clock s.currentCoverageRev a.hubEpochFence rec hf
        have hApp := find?_append_some_rec _
          { epoch := s.currentEpoch + 1, host := newHost, coveredRepos := newRepos,
            startTime := s.clock + 1, endTime := none,
            minCoverageRev := s.currentCoverageRev + 1, maxCoverageRev := none }
          _ _ hClosed
        simp only [hEpEq, hApp, Bool.true_and]
        split
        · exact Bool.and_eq_true_iff.mpr
            ⟨covers_preserved_on_close rec _ _ _ _ _ _ hMatch.1 hb.1 hb.2.2.1,
             covers_preserved_on_close rec _ _ _ _ _ _ hMatch.2 hb.2.1 hb.2.2.1⟩
        · exact Bool.and_eq_true_iff.mpr hMatch
    · exact hg.unique_accepted

  | acceptSettlement att =>
    unfold step; dsimp only
    split
    · exact hg
    · split
      · exact hg
      · split
        · exact hg
        · split
          · rename_i hneEp hNotAcc hNotFuture hValid
            have hEpEq : att.epoch = s.currentEpoch := by
              cases h : (att.epoch != s.currentEpoch) <;> simp_all
            have hNotAccF : hasAccepted s.accepted att.occId = false := by
              cases h : hasAccepted s.accepted att.occId <;> simp_all
            have hObsLe : att.obsTime ≤ s.clock := by
              have hF : (decide (att.obsTime > s.clock) || decide (att.coverageRev > s.currentCoverageRev)) = false := by
                cases h : (decide (att.obsTime > s.clock) || decide (att.coverageRev > s.currentCoverageRev)) <;> simp_all
              simp only [Bool.or_eq_false_iff, decide_eq_false_iff_not] at hF
              omega
            have hRevLe : att.coverageRev ≤ s.currentCoverageRev := by
              have hF : (decide (att.obsTime > s.clock) || decide (att.coverageRev > s.currentCoverageRev)) = false := by
                cases h : (decide (att.obsTime > s.clock) || decide (att.coverageRev > s.currentCoverageRev)) <;> simp_all
              simp only [Bool.or_eq_false_iff, decide_eq_false_iff_not] at hF
              omega
            constructor
            · exact hg.epochs_bounded
            · intro a ha
              simp only [List.mem_append, List.mem_singleton] at ha
              rcases ha with ha | rfl
              · exact hg.accepted_bounded a ha
              · exact ⟨hObsLe, Nat.le_refl _, hRevLe, Nat.le_refl _⟩
            · intro a ha
              simp only [List.mem_append, List.mem_singleton] at ha
              rcases ha with ha | rfl
              · exact hg.accepted_replay_valid a ha
              · exact hValid
            · intro a1 ha1 a2 ha2 hSame
              simp only [List.mem_append, List.mem_singleton] at ha1 ha2
              rcases ha1 with ha1 | rfl <;> rcases ha2 with ha2 | rfl
              · exact hg.unique_accepted a1 ha1 a2 ha2 hSame
              · exfalso
                unfold hasAccepted at hNotAccF
                have hAny : s.accepted.any (fun a => a.attestation.occId == att.occId) = true :=
                  List.any_eq_true.mpr ⟨a1, ha1, beq_iff_eq.mpr hSame⟩
                rw [hAny] at hNotAccF; cases hNotAccF
              · exfalso
                unfold hasAccepted at hNotAccF
                have hAny : s.accepted.any (fun a => a.attestation.occId == att.occId) = true :=
                  List.any_eq_true.mpr ⟨a2, ha2, beq_iff_eq.mpr hSame.symm⟩
                rw [hAny] at hNotAccF; cases hNotAccF
              · rfl
          · exact hg

theorem reachable_goodHub {s : HubState} (hr : Reachable s) : GoodHub s := by
  induction hr with
  | init => exact goodHub_init
  | step _ ev ih => exact goodHub_step ih ev

/-! ## Headline Safety Theorems -/

/-- Theorem 1: After a handoff, a former owner submitting a report with an old epoch
    is ALWAYS rejected without altering accepted settlements. -/
theorem former_owner_rejected_after_handoff (s : HubState) (newHost : String)
    (newRepos : List String) (att : SettlementAttestation)
    (hOld : att.epoch ≤ s.currentEpoch) :
    let s1 := (step s (.handoff newHost newRepos)).1
    step s1 (.acceptSettlement att) = (s1, false) := by
  unfold step
  dsimp only
  have hNe : att.epoch ≠ s.currentEpoch + 1 := by omega
  have hBne : (att.epoch != s.currentEpoch + 1) = true := bne_iff_ne.mpr hNe
  simp [hBne]

/-- Theorem 2: Delayed replay of any previously accepted settlement remains valid
    across arbitrary subsequent handoffs and clock/revision advances. -/
theorem accepted_settlement_survives_all_handoffs {s : HubState} (hr : Reachable s)
    {a : AcceptedSettlement} (ha : a ∈ s.accepted) :
    replayValid s.authorityLog a = true :=
  (reachable_goodHub hr).accepted_replay_valid a ha

/-- Theorem 3: At most one accepted settlement ever exists per occurrence ID (never overwritten). -/
theorem accepted_settlement_unique {s : HubState} (hr : Reachable s)
    {a1 a2 : AcceptedSettlement} (h1 : a1 ∈ s.accepted) (h2 : a2 ∈ s.accepted)
    (hSame : a1.attestation.occId = a2.attestation.occId) :
    a1 = a2 :=
  (reachable_goodHub hr).unique_accepted a1 h1 a2 h2 hSame

/-- Theorem 4: Incomplete reads, scope invalidations, `history-pending`, and `history-exhausted`
    NEVER settle an occurrence in the fold. -/
theorem non_evidence_signals_never_settle (log : List AuthorityRecord) (repo : String) (occId : Nat) :
    signalSettles log (.incompleteRead repo) = none ∧
    signalSettles log (.scopeInvalidated occId) = none ∧
    signalSettles log (.historyPending occId) = none ∧
    signalSettles log (.historyExhausted occId) = none :=
  ⟨rfl, rfl, rfl, rfl⟩

end JigFormal.ParkSettlement.AuthorityEpoch
