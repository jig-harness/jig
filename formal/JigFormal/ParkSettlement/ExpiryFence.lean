/-
  Park-Expiry CAS Fence & Legacy-Writer Drainage Model (Item 42 Stage 2)
  Formalizes `design/plan.md` §42 (interrupted forge-ledger publication,
  pending expiry recovery record, atomic answer-vs-expiry fence, and
  legacy-writer compatibility fence drainage).
  Zero external dependencies (Init only).
-/
namespace JigFormal.ParkSettlement.ExpiryFence

inductive FenceDecision where
  | answered (answerId : Nat)
  | expired
  deriving Repr, DecidableEq

structure PendingExpiryRecord where
  occId : Nat
  key : String
  questionTime : Nat
  expiryTime : Nat
  deriving Repr, DecidableEq

structure TerminalReceipt where
  occId : Nat
  decision : FenceDecision
  deriving Repr, DecidableEq

structure AnswerComment where
  occId : Nat
  answerId : Nat
  deriving Repr, DecidableEq

structure LedgerState where
  /-- Current active park occurrence in local disk state (lost on host disk crash). -/
  localActivePark : Option Nat := none
  /-- Compatibility fence: once enabled, no new legacy writer may be admitted. -/
  compatFenceActive : Bool := false
  /-- Number of legacy writers admitted before the compatibility fence that are still in flight. -/
  inFlightLegacyWriters : Nat := 0
  /-- Pending expiry may only be enabled after the compatibility fence has drained all legacy writers. -/
  pendingExpiryEnabled : Bool := false
  /-- Non-evictable authoritative shared recovery record for a pending expiry. -/
  pendingRecord : Option PendingExpiryRecord := none
  /-- Atomic compare-and-set fence winner per occurrence (encoded as a list of unique `(occId, decision)` pairs). -/
  fenceWinners : List (Nat × FenceDecision) := []
  /-- Published terminal receipts (at most one decision per occurrence). -/
  terminalReceipts : List TerminalReceipt := []
  /-- Correspondence comments recorded on the forge (answers after an expiry fence stay visible here). -/
  correspondence : List AnswerComment := []
  deriving Repr, DecidableEq

def LedgerState.init : LedgerState := {}

def winnerOf (winners : List (Nat × FenceDecision)) (occId : Nat) : Option FenceDecision :=
  (winners.find? (fun p => p.1 == occId)).map Prod.snd

def hasReceiptFor (receipts : List TerminalReceipt) (occId : Nat) : Bool :=
  receipts.any (fun r => r.occId == occId)

inductive Event where
  | openPark (occId : Nat)
  | startLegacyWrite
  | finishLegacyWrite
  | enableCompatFence
  | enablePendingExpiry
  | writePendingExpiry (rec : PendingExpiryRecord)
  | clearLocalActivePark
  | admitAnswer (occId : Nat) (answerId : Nat)
  | closeExpiryFence (occId : Nat)
  | publishTerminalReceipt (occId : Nat)
  | crashAndTakeover
  deriving Repr, DecidableEq

def step (s : LedgerState) (ev : Event) : LedgerState × Bool :=
  match ev with
  | .openPark occId =>
    if s.localActivePark.isSome then (s, false)
    else ({ s with localActivePark := some occId }, true)

  | .startLegacyWrite =>
    -- Compatibility fence rejects any new legacy writer before it can mutate anything.
    if s.compatFenceActive then (s, false)
    else ({ s with inFlightLegacyWriters := s.inFlightLegacyWriters + 1 }, true)

  | .finishLegacyWrite =>
    match s.inFlightLegacyWriters with
    | 0 => (s, false)
    | n + 1 => ({ s with inFlightLegacyWriters := n }, true)

  | .enableCompatFence =>
    ({ s with compatFenceActive := true }, true)

  | .enablePendingExpiry =>
    -- Enabled ONLY after compatibility fence is active AND every in-flight legacy write drained.
    if s.compatFenceActive && s.inFlightLegacyWriters == 0 then
      ({ s with pendingExpiryEnabled := true }, true)
    else
      (s, false)

  | .writePendingExpiry rec =>
    -- Shared authoritative write before clearing local state; requires drained compatibility fence.
    if !s.pendingExpiryEnabled || s.pendingRecord.isSome then (s, false)
    else ({ s with pendingRecord := some rec }, true)

  | .clearLocalActivePark =>
    -- Local state clears the active park ONLY after the complete recovery record was read back.
    match s.pendingRecord with
    | none => (s, false)
    | some _ => ({ s with localActivePark := none }, true)

  | .admitAnswer occId answerId =>
    -- Every answer comment stays visible in correspondence.
    -- Only an answer bound to `occId` admitted BEFORE the fence sets the winner;
    -- an answer after an expiry fence remains visible without changing the decision.
    let corr' := s.correspondence ++ [{ occId := occId, answerId := answerId }]
    match winnerOf s.fenceWinners occId with
    | some _ =>
      ({ s with correspondence := corr' }, true)
    | none =>
      ({ s with
          correspondence := corr',
          fenceWinners := s.fenceWinners ++ [(occId, .answered answerId)] }, true)

  | .closeExpiryFence occId =>
    -- Atomic CAS at the terminal boundary for a pending expiry occurrence:
    -- if an answer was already admitted before the fence, that answer remains the winner;
    -- otherwise expiry wins explicitly.
    match s.pendingRecord with
    | none => (s, false)
    | some rec =>
      if rec.occId != occId then (s, false)
      else match winnerOf s.fenceWinners occId with
      | some _ => (s, true)
      | none =>
        ({ s with fenceWinners := s.fenceWinners ++ [(occId, .expired)] }, true)

  | .publishTerminalReceipt occId =>
    -- Readers treat expiry/answer as terminal only after the occurrence-bound decision
    -- is durably recorded. Idempotent: never duplicates or replaces an existing receipt.
    match winnerOf s.fenceWinners occId with
    | none => (s, false)
    | some dec =>
      if hasReceiptFor s.terminalReceipts occId then
        let pend' := match s.pendingRecord with
          | some r => if r.occId == occId then none else some r
          | none => none
        ({ s with pendingRecord := pend' }, true)
      else
        let pend' := match s.pendingRecord with
          | some r => if r.occId == occId then none else some r
          | none => none
        ({ s with
            terminalReceipts := s.terminalReceipts ++ [{ occId := occId, decision := dec }],
            pendingRecord := pend' }, true)

  | .crashAndTakeover =>
    -- Original host and disk are lost (`localActivePark := none`), while authoritative
    -- shared ledger state (`pendingRecord`, `fenceWinners`, `terminalReceipts`) survives.
    ({ s with localActivePark := none }, true)

inductive Reachable : LedgerState → Prop where
  | init : Reachable LedgerState.init
  | step {s : LedgerState} (hr : Reachable s) (ev : Event) : Reachable (step s ev).1

/-! ## Helper Lemmas -/

theorem find?_append_of_some {α : Type} (p : α → Bool) (xs ys : List α) (a : α)
    (h : xs.find? p = some a) : (xs ++ ys).find? p = some a := by
  induction xs with
  | nil => simp at h
  | cons x xs ih =>
    simp only [List.cons_append, List.find?_cons] at h ⊢
    cases hpx : p x
    · simp only [hpx] at h
      exact ih h
    · simp only [hpx] at h ⊢
      exact h

theorem find?_append_of_none {α : Type} (p : α → Bool) (xs ys : List α)
    (h : xs.find? p = none) : (xs ++ ys).find? p = ys.find? p := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    simp only [List.cons_append, List.find?_cons] at h ⊢
    cases hpx : p x
    · simp only [hpx] at h
      exact ih h
    · simp only [hpx] at h
      cases h

theorem winnerOf_append_preserved (ws : List (Nat × FenceDecision)) (x : Nat × FenceDecision)
    (occId : Nat) (dec : FenceDecision)
    (h : winnerOf ws occId = some dec) :
    winnerOf (ws ++ [x]) occId = some dec := by
  unfold winnerOf at h ⊢
  cases hf : ws.find? (fun p => p.1 == occId) with
  | none => simp [hf] at h
  | some p =>
    simp only [hf, Option.map_some, Option.some.injEq] at h
    rw [find?_append_of_some _ _ _ _ hf]
    simp [h]

theorem winnerOf_append_new (ws : List (Nat × FenceDecision)) (occId : Nat) (dec : FenceDecision)
    (h : winnerOf ws occId = none) :
    winnerOf (ws ++ [(occId, dec)]) occId = some dec := by
  unfold winnerOf at h ⊢
  cases hf : ws.find? (fun p => p.1 == occId) with
  | some p => simp [hf] at h
  | none =>
    rw [find?_append_of_none _ _ _ hf]
    simp

theorem winnerOf_append_other (ws : List (Nat × FenceDecision)) (occ1 occ2 : Nat)
    (dec : FenceDecision) (hne : occ1 ≠ occ2) :
    winnerOf (ws ++ [(occ1, dec)]) occ2 = winnerOf ws occ2 := by
  unfold winnerOf
  cases hf : ws.find? (fun p => p.1 == occ2) with
  | some p =>
    rw [find?_append_of_some _ _ _ _ hf]
  | none =>
    rw [find?_append_of_none _ _ _ hf]
    have hbf : (occ1 == occ2) = false := beq_false_of_ne hne
    simp [hbf]

/-! ## Inductive Safety Invariants -/

structure GoodLedger (s : LedgerState) : Prop where
  /-- Pending expiry is never enabled unless the compatibility fence is active and drained. -/
  drained_before_pending : s.pendingExpiryEnabled = true →
    s.compatFenceActive = true ∧ s.inFlightLegacyWriters = 0
  /-- A pending recovery record exists only after pending expiry was enabled. -/
  pending_requires_enabled : s.pendingRecord.isSome = true → s.pendingExpiryEnabled = true
  /-- Every published terminal receipt agrees with the occurrence's atomic fence winner. -/
  receipts_match_winner : ∀ r ∈ s.terminalReceipts,
    winnerOf s.fenceWinners r.occId = some r.decision

theorem goodLedger_init : GoodLedger LedgerState.init := by
  constructor
  · intro h; simp [LedgerState.init] at h
  · intro h; simp [LedgerState.init] at h
  · intro r hr; simp [LedgerState.init] at hr

theorem goodLedger_step {s : LedgerState} (hg : GoodLedger s) (ev : Event) :
    GoodLedger (step s ev).1 := by
  cases ev with
  | openPark occId =>
    unfold step; dsimp only
    split <;> exact { hg with }
  | startLegacyWrite =>
    unfold step; dsimp only
    split
    · exact hg
    · rename_i hnot
      have hcf : s.compatFenceActive = false := by cases b : s.compatFenceActive <;> simp_all
      constructor
      · intro hp
        have ⟨hc, _⟩ := hg.drained_before_pending hp
        rw [hcf] at hc; cases hc
      · exact hg.pending_requires_enabled
      · exact hg.receipts_match_winner
  | finishLegacyWrite =>
    unfold step; dsimp only
    cases hinf : s.inFlightLegacyWriters with
    | zero => exact hg
    | succ n =>
      constructor
      · intro hp
        have ⟨_, h0⟩ := hg.drained_before_pending hp
        rw [hinf] at h0; cases h0
      · exact hg.pending_requires_enabled
      · exact hg.receipts_match_winner
  | enableCompatFence =>
    unfold step; dsimp only
    constructor
    · intro hp; exact ⟨rfl, (hg.drained_before_pending hp).2⟩
    · exact hg.pending_requires_enabled
    · exact hg.receipts_match_winner
  | enablePendingExpiry =>
    unfold step; dsimp only
    split
    · rename_i hcond
      simp only [Bool.and_eq_true, beq_iff_eq] at hcond
      constructor
      · intro _; exact hcond
      · intro _; rfl
      · exact hg.receipts_match_winner
    · exact hg
  | writePendingExpiry rec =>
    unfold step; dsimp only
    split
    · exact hg
    · rename_i hnot
      have hpe : s.pendingExpiryEnabled = true := by
        cases b : s.pendingExpiryEnabled <;> simp_all
      constructor
      · exact hg.drained_before_pending
      · intro _; exact hpe
      · exact hg.receipts_match_winner
  | clearLocalActivePark =>
    unfold step; dsimp only
    cases hp : s.pendingRecord with
    | none => exact hg
    | some r =>
      dsimp only
      exact { hg with
        pending_requires_enabled := by
          intro hsome; exact hg.pending_requires_enabled (by simp [hp]) }
  | admitAnswer occId answerId =>
    unfold step; dsimp only
    cases hw : winnerOf s.fenceWinners occId with
    | some d => exact { hg with }
    | none =>
      constructor
      · exact hg.drained_before_pending
      · exact hg.pending_requires_enabled
      · intro r hr
        exact winnerOf_append_preserved s.fenceWinners (occId, .answered answerId) r.occId r.decision
          (hg.receipts_match_winner r hr)
  | closeExpiryFence occId =>
    unfold step; dsimp only
    cases hp : s.pendingRecord with
    | none => exact hg
    | some rec =>
      dsimp only
      split
      · exact hg
      · cases hw : winnerOf s.fenceWinners occId with
        | some d => exact hg
        | none =>
          dsimp only
          constructor
          · exact hg.drained_before_pending
          · intro _; exact hg.pending_requires_enabled (by simp [hp])
          · intro r hr
            exact winnerOf_append_preserved s.fenceWinners (occId, .expired) r.occId r.decision
              (hg.receipts_match_winner r hr)
  | publishTerminalReceipt occId =>
    unfold step; dsimp only
    cases hw : winnerOf s.fenceWinners occId with
    | none => exact hg
    | some dec =>
      dsimp only
      split
      · constructor
        · exact hg.drained_before_pending
        · intro hsome
          cases hp : s.pendingRecord with
          | none => simp [hp] at hsome
          | some r => exact hg.pending_requires_enabled (by simp [hp])
        · exact hg.receipts_match_winner
      · constructor
        · exact hg.drained_before_pending
        · intro hsome
          cases hp : s.pendingRecord with
          | none => simp [hp] at hsome
          | some r => exact hg.pending_requires_enabled (by simp [hp])
        · intro r hr
          simp only [List.mem_append, List.mem_singleton] at hr
          rcases hr with hr | rfl
          · exact hg.receipts_match_winner r hr
          · exact hw
  | crashAndTakeover =>
    unfold step; dsimp only
    exact { hg with }

theorem reachable_goodLedger {s : LedgerState} (hr : Reachable s) : GoodLedger s := by
  induction hr with
  | init => exact goodLedger_init
  | step _ ev ih => exact goodLedger_step ih ev

/-! ## Headline Safety Theorems -/

/-- Theorem 1: Pending expiry is NEVER active while any legacy writer is still in flight or unfenced. -/
theorem no_pending_expiry_with_live_legacy_writers {s : LedgerState} (hr : Reachable s)
    (h : s.pendingRecord.isSome = true) :
    s.compatFenceActive = true ∧ s.inFlightLegacyWriters = 0 :=
  (reachable_goodLedger hr).drained_before_pending
    ((reachable_goodLedger hr).pending_requires_enabled h)

/-- Theorem 2: At most one terminal decision can ever be published for any occurrence
    (never both `answered` and `expired`, and never two different answers). -/
theorem unique_terminal_outcome_per_occurrence {s : LedgerState} (hr : Reachable s)
    {r1 r2 : TerminalReceipt} (h1 : r1 ∈ s.terminalReceipts) (h2 : r2 ∈ s.terminalReceipts)
    (hSame : r1.occId = r2.occId) :
    r1.decision = r2.decision := by
  have hg := reachable_goodLedger hr
  have w1 := hg.receipts_match_winner r1 h1
  have w2 := hg.receipts_match_winner r2 h2
  rw [hSame] at w1
  rw [w1] at w2
  exact Option.some.inj w2

/-- Theorem 3: Once an occurrence has a fence winner (either answered or expired),
    NO single event can ever change or erase that winner. -/
theorem fence_winner_immutable (s : LedgerState) (ev : Event) (occId : Nat) (dec : FenceDecision)
    (hw : winnerOf s.fenceWinners occId = some dec) :
    winnerOf (step s ev).1.fenceWinners occId = some dec := by
  cases ev with
  | openPark _ => unfold step; dsimp only; split <;> exact hw
  | startLegacyWrite => unfold step; dsimp only; split <;> exact hw
  | finishLegacyWrite => unfold step; dsimp only; cases s.inFlightLegacyWriters <;> exact hw
  | enableCompatFence => exact hw
  | enablePendingExpiry => unfold step; dsimp only; split <;> exact hw
  | writePendingExpiry _ => unfold step; dsimp only; split <;> exact hw
  | clearLocalActivePark => unfold step; dsimp only; cases s.pendingRecord <;> exact hw
  | admitAnswer o a =>
    unfold step; dsimp only
    cases hwo : winnerOf s.fenceWinners o with
    | some _ => exact hw
    | none => exact winnerOf_append_preserved s.fenceWinners (o, .answered a) occId dec hw
  | closeExpiryFence o =>
    unfold step; dsimp only
    cases s.pendingRecord with
    | none => exact hw
    | some rec =>
      dsimp only
      split
      · exact hw
      · cases hwo : winnerOf s.fenceWinners o with
        | some _ => exact hw
        | none => exact winnerOf_append_preserved s.fenceWinners (o, .expired) occId dec hw
  | publishTerminalReceipt o =>
    unfold step; dsimp only
    cases winnerOf s.fenceWinners o with
    | none => exact hw
    | some _ => dsimp only; split <;> exact hw
  | crashAndTakeover => exact hw

/-- Theorem 4: An answer bound to a DIFFERENT occurrence never alters the current occurrence's fence winner. -/
theorem wrong_occurrence_answer_isolated (s : LedgerState) (occ1 occ2 answerId : Nat)
    (hne : occ1 ≠ occ2) :
    winnerOf (step s (.admitAnswer occ1 answerId)).1.fenceWinners occ2 =
    winnerOf s.fenceWinners occ2 := by
  unfold step; dsimp only
  cases winnerOf s.fenceWinners occ1 with
  | some _ => rfl
  | none => exact winnerOf_append_other s.fenceWinners occ1 occ2 (.answered answerId) hne

/-- Theorem 5: A disk crash preserves the pending recovery record, fence winners, and terminal receipts. -/
theorem crash_preserves_authoritative_state (s : LedgerState) :
    let s' := (step s .crashAndTakeover).1
    s'.pendingRecord = s.pendingRecord ∧
    s'.fenceWinners = s.fenceWinners ∧
    s'.terminalReceipts = s.terminalReceipts := by
  exact ⟨rfl, rfl, rfl⟩

end JigFormal.ParkSettlement.ExpiryFence
