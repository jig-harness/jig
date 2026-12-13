/-
  Delegated Merge Journal & Crash-Recovery Interlock Model (ADR-0030)
  Pure Lean 4 state machine for `plugin/dispatch/lib/merge-journal.ts`,
  `plugin/dispatch/lib/merge-pause.ts`, and `plugin/dispatch/lib/tick-merge.ts`.
  Zero external dependencies (Init only).
-/
namespace JigFormal.DelegatedMerge.Journal

def MERGE_ATTEMPT_LIMIT : Nat := 3

structure Target where
  slug : String
  pr : Nat
  head : String
  deriving Repr, DecidableEq

structure AttemptRecord where
  target : Target
  retry : Nat
  refused : Bool := false
  merged : Bool := false
  closed : Bool := false
  audited : Bool := false
  exhausted : Bool := false
  mismatch : Bool := false
  deriving Repr, DecidableEq

structure PendingVerification where
  target : Target
  retry : Nat
  reason : Option String
  stopped : Bool
  deriving Repr, DecidableEq

structure HostState where
  attempts : List AttemptRecord := []
  pending : Option PendingVerification := none
  /-- True iff the process that armed `pending` is still alive under the act lock
      and has not yet sent the mutation or crashed. -/
  liveUnsent : Bool := false
  pauseFile : Bool := false
  pauseFileUnreadable : Bool := false
  /-- Ghost verification state: every target for which a GitHub merge mutation
      was sent (or may have been sent before a crash). -/
  sentTargets : List Target := []
  deriving Repr, DecidableEq

def HostState.init : HostState := {}

def hostStopped (s : HostState) : Bool :=
  s.pauseFile || s.pauseFileUnreadable

def attemptsFor (s : HostState) (t : Target) : List AttemptRecord :=
  s.attempts.filter (fun a => a.target == t)

/-- Matches `previouslyAttempted` in `plugin/dispatch/lib/merge-journal.ts`.
    Both check `refused && !(closed || merged || audited || exhausted || mismatch)`,
    so a recorded mismatch fences the attempt on its own; the single-writer
    assumption is what additionally rules out `refused` and `mismatch`
    coexisting on one attempt. -/
def isDefiniteUnsentRefusal (a : AttemptRecord) : Bool :=
  a.refused && !(a.closed || a.merged || a.audited || a.exhausted || a.mismatch)

def previouslyAttempted (s : HostState) (t : Target) : Bool :=
  let ks := attemptsFor s t
  if ks.isEmpty then false
  else
    let unsentOnly := ks.all isDefiniteUnsentRefusal
    !unsentOnly || ks.length ≥ MERGE_ATTEMPT_LIMIT

def updateAttempt (s : HostState) (t : Target) (retry : Nat)
    (f : AttemptRecord → AttemptRecord) : List AttemptRecord :=
  s.attempts.map fun a =>
    if a.target == t && a.retry == retry then f a else a

inductive Event where
  | arm (t : Target)
  | refuseUnsent
  | sendAndVerifyOk
  | sendAndMismatch (pauseWriteOk : Bool)
  | crashWhilePending (mutationMayHaveBeenSent : Bool)
  | recoverTick (repoSlug : String) (pauseWriteOk : Bool)
  | operatorRemovePause
  | pauseReadError (unreadable : Bool)
  deriving Repr, DecidableEq

def step (s : HostState) (ev : Event) : HostState × Bool :=
  match ev with
  | .arm t =>
    -- Matches tick-merge.ts (`hostStop() !== null`) + `armMergeVerification`
    if hostStopped s || s.pending.isSome || previouslyAttempted s t then
      (s, false)
    else
      let retry := (attemptsFor s t).length
      let rec' : AttemptRecord := { target := t, retry := retry }
      let pend : PendingVerification := { target := t, retry := retry, reason := none, stopped := false }
      ({ s with
          attempts := s.attempts ++ [rec'],
          pending := some pend,
          liveUnsent := true }, true)

  | .refuseUnsent =>
    -- Matches `recordMergeRefusal` (only reachable when live process has NOT sent mutation)
    match s.pending with
    | none => (s, false)
    | some p =>
      if !s.liveUnsent || p.stopped || p.reason.isSome then (s, false)
      else
        ({ s with
            attempts := updateAttempt s p.target p.retry (fun a => { a with refused := true }),
            pending := none,
            liveUnsent := false }, true)

  | .sendAndVerifyOk =>
    -- Matches `recordMergeSuccess`
    match s.pending with
    | none => (s, false)
    | some p =>
      if !s.liveUnsent || p.stopped || p.reason.isSome then (s, false)
      else
        ({ s with
            attempts := updateAttempt s p.target p.retry (fun a => { a with merged := true }),
            pending := none,
            liveUnsent := false,
            sentTargets := s.sentTargets ++ [p.target] }, true)

  | .sendAndMismatch pauseWriteOk =>
    -- Matches `pauseUnverifiedMerge` -> `writeMergePause` + `recordMergeMismatch`
    match s.pending with
    | none => (s, false)
    | some p =>
      if !s.liveUnsent || p.stopped || p.reason.isSome then (s, false)
      else
        let stopped' := s.pauseFile || pauseWriteOk
        ({ s with
            attempts := updateAttempt s p.target p.retry (fun a => { a with mismatch := true }),
            pending := some { p with reason := some "mismatch", stopped := stopped' },
            liveUnsent := false,
            pauseFile := stopped',
            sentTargets := s.sentTargets ++ [p.target] }, true)

  | .crashWhilePending sent =>
    -- Process dies after `armMergeVerification` (possibly after sending mutation).
    -- SQLite keeps `pending` (`stopped = false`, `reason = none`), process is no longer live.
    match s.pending with
    | none => (s, false)
    | some p =>
      if !s.liveUnsent then (s, false)
      else
        let sent' := if sent then s.sentTargets ++ [p.target] else s.sentTargets
        ({ s with liveUnsent := false, sentTargets := sent' }, true)

  | .recoverTick _repoSlug pauseWriteOk =>
    -- Matches `recoverMergeVerification` in `plugin/dispatch/lib/merge-pause.ts`
    -- Runs in a fresh tick (only when previous process is no longer holding the act lock).
    if s.liveUnsent then (s, false)
    else
      match s.pending with
      | none => (s, false)
      | some p =>
        if p.stopped && !hostStopped s then
          ({ s with pending := none }, true)
        else
          let stopped' := s.pauseFile || pauseWriteOk
          let attempts' :=
            if !p.stopped then
              updateAttempt s p.target p.retry (fun a => { a with mismatch := true })
            else s.attempts
          let pending' :=
            if !p.stopped then
              some { p with reason := p.reason.orElse (fun _ => some "stopped-before-answer"), stopped := stopped' }
            else
              some p
          ({ s with attempts := attempts', pending := pending', pauseFile := stopped' }, true)

  | .operatorRemovePause =>
    ({ s with pauseFile := false }, true)

  | .pauseReadError unreadable =>
    ({ s with pauseFileUnreadable := unreadable }, true)

/-- Reachability relation over arbitrary event traces. -/
inductive Reachable : HostState → Prop where
  | init : Reachable HostState.init
  | step {s : HostState} (hr : Reachable s) (ev : Event) : Reachable (step s ev).1

/-! ## Inductive Safety Invariants -/

/-- The core structural invariant preserved by every reachable state. -/
structure GoodState (s : HostState) : Prop where
  /-- Every attempt's retry index is smaller than the number of attempts for its target. -/
  retry_lt_count : ∀ a ∈ s.attempts, a.retry < (attemptsFor s a.target).length
  /-- An attempt is NEVER both `refused` and `mismatch`. -/
  refused_disjoint_mismatch : ∀ a ∈ s.attempts, ¬(a.refused = true ∧ a.mismatch = true)
  /-- Every target in `sentTargets` has an attempt in `s.attempts` that is NOT a definite unsent refusal. -/
  sent_is_fenced : ∀ t ∈ s.sentTargets,
    ∃ a ∈ s.attempts, a.target = t ∧ isDefiniteUnsentRefusal a = false
  /-- If `pending = some p`, then `(p.target, p.retry)` exists in `s.attempts`
      and NO matching attempt in `s.attempts` has `refused = true`. -/
  pending_exists_not_refused : ∀ p, s.pending = some p →
    (∃ a ∈ s.attempts, a.target = p.target ∧ a.retry = p.retry) ∧
    (∀ a ∈ s.attempts, a.target = p.target → a.retry = p.retry → a.refused = false)
  /-- While `liveUnsent = true`, `pending` is `some p` whose matching attempts have `mismatch = false`
      and whose target is NOT in `sentTargets` (because `previouslyAttempted` was false at arm time). -/
  live_implies_fresh : s.liveUnsent = true →
    ∃ p, s.pending = some p ∧
      p.target ∉ s.sentTargets ∧
      ∀ a ∈ s.attempts, a.target = p.target → a.retry = p.retry → a.mismatch = false
  /-- For every target, attempt count never exceeds `MERGE_ATTEMPT_LIMIT`. -/
  bounded_attempts : ∀ t, (attemptsFor s t).length ≤ MERGE_ATTEMPT_LIMIT

theorem attemptsFor_append_eq (xs : List AttemptRecord) (r : AttemptRecord) (t : Target)
    (heq : r.target = t) :
    (xs ++ [r]).filter (fun a => a.target == t) =
    xs.filter (fun a => a.target == t) ++ [r] := by
  simp [List.filter_append, heq]

theorem attemptsFor_append_ne (xs : List AttemptRecord) (r : AttemptRecord) (t : Target)
    (hne : r.target ≠ t) :
    (xs ++ [r]).filter (fun a => a.target == t) =
    xs.filter (fun a => a.target == t) := by
  have hbeq : (r.target == t) = false := beq_false_of_ne hne
  simp [List.filter_append, hbeq]

theorem attemptsFor_update_len (s : HostState) (p : Target) (r : Nat)
    (f : AttemptRecord → AttemptRecord) (hf : ∀ a, (f a).target = a.target) (t : Target) :
    ((updateAttempt s p r f).filter (fun a => a.target == t)).length =
    (attemptsFor s t).length := by
  unfold updateAttempt attemptsFor
  induction s.attempts with
  | nil => rfl
  | cons x xs ih =>
    simp only [List.map_cons, List.filter_cons]
    have htg : (if x.target == p && x.retry == r then f x else x).target = x.target := by
      split
      · exact hf x
      · rfl
    rw [htg]
    cases (x.target == t)
    · simp only [Bool.false_eq_true, ↓reduceIte, ih]
    · simp only [↓reduceIte, List.length_cons, ih]

theorem good_init : GoodState HostState.init := by
  constructor
  · intro a ha; simp [HostState.init] at ha
  · intro a ha; simp [HostState.init] at ha
  · intro t ht; simp [HostState.init] at ht
  · intro p hp; simp [HostState.init] at hp
  · intro h; simp [HostState.init] at h
  · intro t; simp [HostState.init, attemptsFor, MERGE_ATTEMPT_LIMIT]

theorem previouslyAttempted_false_implies_lt_limit {s : HostState} {t : Target}
    (h : previouslyAttempted s t = false) :
    (attemptsFor s t).length < MERGE_ATTEMPT_LIMIT := by
  unfold previouslyAttempted at h
  dsimp only at h
  cases hEmpty : (attemptsFor s t).isEmpty
  · simp [hEmpty] at h
    omega
  · simp [List.isEmpty_iff] at hEmpty
    simp [hEmpty, MERGE_ATTEMPT_LIMIT]

theorem fenced_implies_previouslyAttempted {s : HostState} {t : Target}
    (h : ∃ a ∈ s.attempts, a.target = t ∧ isDefiniteUnsentRefusal a = false) :
    previouslyAttempted s t = true := by
  rcases h with ⟨a, ha, hat, hnr⟩
  have hMem : a ∈ attemptsFor s t := by
    unfold attemptsFor
    exact List.mem_filter.mpr ⟨ha, beq_iff_eq.mpr hat⟩
  unfold previouslyAttempted
  dsimp only
  have hNotEmpty : (attemptsFor s t).isEmpty = false := by
    cases hE : (attemptsFor s t) with
    | nil => simp [hE] at hMem
    | cons x xs => rfl
  have hAllFalse : (attemptsFor s t).all isDefiniteUnsentRefusal = false := by
    exact List.all_eq_false.mpr ⟨a, hMem, by simp [hnr]⟩
  simp [hNotEmpty, hAllFalse]

theorem good_step {s : HostState} (hg : GoodState s) (ev : Event) :
    GoodState (step s ev).1 := by
  cases ev with
  | arm t =>
    unfold step
    dsimp only
    split
    · exact hg
    · rename_i hnot
      have hpa : previouslyAttempted s t = false := by
        cases h : previouslyAttempted s t
        · rfl
        · exfalso; apply hnot; simp [h]
      have hlt : (attemptsFor s t).length < MERGE_ATTEMPT_LIMIT :=
        previouslyAttempted_false_implies_lt_limit hpa
      have hNotSent : t ∉ s.sentTargets := by
        intro hIn
        have hpaT := fenced_implies_previouslyAttempted (hg.sent_is_fenced t hIn)
        rw [hpa] at hpaT
        contradiction
      constructor
      · intro a ha
        simp only [List.mem_append, List.mem_singleton] at ha
        unfold attemptsFor; dsimp only
        rcases ha with ha | rfl
        · by_cases heq : t = a.target
          · rw [attemptsFor_append_eq _ _ _ heq]
            simp only [List.length_append, List.length_singleton]
            have := hg.retry_lt_count a ha
            unfold attemptsFor at this
            omega
          · rw [attemptsFor_append_ne _ _ _ heq]
            exact hg.retry_lt_count a ha
        · dsimp only
          unfold attemptsFor
          simp only [List.filter_append, List.filter_cons, beq_self_eq_true, ↓reduceIte,
                     List.filter_nil, List.length_append, List.length_cons, List.length_nil]
          omega
      · intro a ha
        simp only [List.mem_append, List.mem_singleton] at ha
        rcases ha with ha | rfl
        · exact hg.refused_disjoint_mismatch a ha
        · simp
      · intro t' ht'
        rcases hg.sent_is_fenced t' ht' with ⟨a, ha, hat, hnr⟩
        exact ⟨a, List.mem_append_left _ ha, hat, hnr⟩
      · intro p hp
        simp only [Option.some.injEq] at hp
        subst hp
        refine ⟨⟨{ target := t, retry := (attemptsFor s t).length },
          List.mem_append_right _ (List.mem_singleton_self _), rfl, rfl⟩, ?_⟩
        intro a ha hat hret
        dsimp only at hat hret
        simp only [List.mem_append, List.mem_singleton] at ha
        rcases ha with ha | rfl
        · have hlt' := hg.retry_lt_count a ha
          rw [hat] at hlt'
          omega
        · rfl
      · intro _
        refine ⟨{ target := t, retry := (attemptsFor s t).length, reason := none, stopped := false },
          rfl, hNotSent, ?_⟩
        intro a ha hat hret
        dsimp only at hat hret
        simp only [List.mem_append, List.mem_singleton] at ha
        rcases ha with ha | rfl
        · have hlt' := hg.retry_lt_count a ha
          rw [hat] at hlt'
          omega
        · rfl
      · intro t'
        unfold attemptsFor; dsimp only
        by_cases heq : t = t'
        · rw [attemptsFor_append_eq _ _ _ heq]
          simp only [List.length_append, List.length_singleton]
          rw [← heq]; exact hlt
        · rw [attemptsFor_append_ne _ _ _ heq]
          exact hg.bounded_attempts t'

  | refuseUnsent =>
    unfold step
    dsimp only
    cases hp : s.pending with
    | none => exact hg
    | some p =>
      dsimp only
      split
      · exact hg
      · rename_i hnot
        have hLive : s.liveUnsent = true := by
          cases hl : s.liveUnsent
          · exfalso; apply hnot; simp [hl]
          · rfl
        rcases hg.live_implies_fresh hLive with ⟨p', hp', hNotSent, hNoMis⟩
        rw [hp] at hp'
        simp only [Option.some.injEq] at hp'
        subst hp'
        constructor
        · intro a ha
          simp only [updateAttempt, List.mem_map] at ha
          rcases ha with ⟨b, hb, rfl⟩
          unfold attemptsFor; dsimp only
          rw [attemptsFor_update_len s p.target p.retry (fun x => { x with refused := true }) (fun _ => rfl)]
          split <;> exact hg.retry_lt_count b hb
        · intro a ha
          simp only [updateAttempt, List.mem_map] at ha
          rcases ha with ⟨b, hb, rfl⟩
          split
          · rename_i hmatch
            simp only [Bool.and_eq_true, beq_iff_eq] at hmatch
            have hmis := hNoMis b hb hmatch.1 hmatch.2
            simp [hmis]
          · exact hg.refused_disjoint_mismatch b hb
        · intro t' ht'
          rcases hg.sent_is_fenced t' ht' with ⟨b, hb, hbt, hnr⟩
          have hne : b.target ≠ p.target := by
            intro heq; rw [hbt] at heq; subst heq; exact hNotSent ht'
          have hbf : (b.target == p.target) = false := beq_false_of_ne hne
          refine ⟨if b.target == p.target && b.retry == p.retry then { b with refused := true } else b,
            List.mem_map.mpr ⟨b, hb, rfl⟩,
            by split <;> exact hbt,
            by simp only [hbf, Bool.false_and, Bool.false_eq_true, ↓reduceIte, hnr]⟩
        · intro p0 hp0; simp at hp0
        · intro h; simp at h
        · intro t'
          unfold attemptsFor; dsimp only
          rw [attemptsFor_update_len s p.target p.retry (fun x => { x with refused := true }) (fun _ => rfl)]
          exact hg.bounded_attempts t'

  | sendAndVerifyOk =>
    unfold step
    dsimp only
    cases hp : s.pending with
    | none => exact hg
    | some p =>
      dsimp only
      split
      · exact hg
      · rename_i hnot
        have hpMem := hg.pending_exists_not_refused p hp
        constructor
        · intro a ha
          simp only [updateAttempt, List.mem_map] at ha
          rcases ha with ⟨b, hb, rfl⟩
          unfold attemptsFor; dsimp only
          rw [attemptsFor_update_len s p.target p.retry (fun x => { x with merged := true }) (fun _ => rfl)]
          split <;> exact hg.retry_lt_count b hb
        · intro a ha
          simp only [updateAttempt, List.mem_map] at ha
          rcases ha with ⟨b, hb, rfl⟩
          split <;> exact hg.refused_disjoint_mismatch b hb
        · intro t' ht'
          simp only [List.mem_append, List.mem_singleton] at ht'
          rcases ht' with ht' | rfl
          · rcases hg.sent_is_fenced t' ht' with ⟨b, hb, hbt, hnr⟩
            refine ⟨if b.target == p.target && b.retry == p.retry then { b with merged := true } else b,
              List.mem_map.mpr ⟨b, hb, rfl⟩, ?_, ?_⟩
            · split <;> exact hbt
            · split
              · simp [isDefiniteUnsentRefusal]
              · exact hnr
          · rcases hpMem.1 with ⟨b, hb, hbt, hbr⟩
            refine ⟨if b.target == p.target && b.retry == p.retry then { b with merged := true } else b,
              List.mem_map.mpr ⟨b, hb, rfl⟩, ?_, ?_⟩
            · simp [hbt, hbr]
            · simp [hbt, hbr, isDefiniteUnsentRefusal]
        · intro p0 hp0; simp at hp0
        · intro h; simp at h
        · intro t'
          unfold attemptsFor; dsimp only
          rw [attemptsFor_update_len s p.target p.retry (fun x => { x with merged := true }) (fun _ => rfl)]
          exact hg.bounded_attempts t'

  | sendAndMismatch pauseWriteOk =>
    unfold step
    dsimp only
    cases hp : s.pending with
    | none => exact hg
    | some p =>
      dsimp only
      split
      · exact hg
      · rename_i hnot
        have hpMem := hg.pending_exists_not_refused p hp
        constructor
        · intro a ha
          simp only [updateAttempt, List.mem_map] at ha
          rcases ha with ⟨b, hb, rfl⟩
          unfold attemptsFor; dsimp only
          rw [attemptsFor_update_len s p.target p.retry (fun x => { x with mismatch := true }) (fun _ => rfl)]
          split <;> exact hg.retry_lt_count b hb
        · intro a ha
          simp only [updateAttempt, List.mem_map] at ha
          rcases ha with ⟨b, hb, rfl⟩
          split
          · rename_i hmatch
            simp only [Bool.and_eq_true, beq_iff_eq] at hmatch
            have hnr := hpMem.2 b hb hmatch.1 hmatch.2
            simp [hnr]
          · exact hg.refused_disjoint_mismatch b hb
        · intro t' ht'
          simp only [List.mem_append, List.mem_singleton] at ht'
          rcases ht' with ht' | rfl
          · rcases hg.sent_is_fenced t' ht' with ⟨b, hb, hbt, hnr⟩
            refine ⟨if b.target == p.target && b.retry == p.retry then { b with mismatch := true } else b,
              List.mem_map.mpr ⟨b, hb, rfl⟩, ?_, ?_⟩
            · split <;> exact hbt
            · split
              · simp [isDefiniteUnsentRefusal]
              · exact hnr
          · rcases hpMem.1 with ⟨b, hb, hbt, hbr⟩
            have hbnr := hpMem.2 b hb hbt hbr
            refine ⟨if b.target == p.target && b.retry == p.retry then { b with mismatch := true } else b,
              List.mem_map.mpr ⟨b, hb, rfl⟩, ?_, ?_⟩
            · simp [hbt, hbr]
            · simp [hbt, hbr, isDefiniteUnsentRefusal, hbnr]
        · intro p0 hp0
          simp only [Option.some.injEq] at hp0
          subst hp0
          refine ⟨?_, ?_⟩
          · rcases hpMem.1 with ⟨b, hb, hbt, hbr⟩
            refine ⟨if b.target == p.target && b.retry == p.retry then { b with mismatch := true } else b,
              List.mem_map.mpr ⟨b, hb, rfl⟩, ?_, ?_⟩
            · simp [hbt, hbr]
            · simp [hbt, hbr]
          · intro a ha hat hret
            dsimp only at hat hret
            simp only [updateAttempt, List.mem_map] at ha
            rcases ha with ⟨b, hb, rfl⟩
            split
            · rename_i hmatch
              simp only [Bool.and_eq_true, beq_iff_eq] at hmatch
              exact hpMem.2 b hb hmatch.1 hmatch.2
            · rename_i hnm
              simp only [hnm] at hat hret
              exact hpMem.2 b hb hat hret
        · intro h; simp at h
        · intro t'
          unfold attemptsFor; dsimp only
          rw [attemptsFor_update_len s p.target p.retry (fun x => { x with mismatch := true }) (fun _ => rfl)]
          exact hg.bounded_attempts t'

  | crashWhilePending sent =>
    unfold step
    dsimp only
    cases hp : s.pending with
    | none => exact hg
    | some p =>
      dsimp only
      split
      · exact hg
      · have hpMem := hg.pending_exists_not_refused p hp
        constructor
        · exact hg.retry_lt_count
        · exact hg.refused_disjoint_mismatch
        · intro t' ht'
          dsimp only at ht'
          cases sent with
          | false =>
            simp only [Bool.false_eq_true, ↓reduceIte] at ht'
            exact hg.sent_is_fenced t' ht'
          | true =>
            simp only [↓reduceIte, List.mem_append, List.mem_singleton] at ht'
            rcases ht' with ht' | rfl
            · exact hg.sent_is_fenced t' ht'
            · rcases hpMem.1 with ⟨b, hb, hbt, hbr⟩
              have hbnr := hpMem.2 b hb hbt hbr
              exact ⟨b, hb, hbt, by simp [isDefiniteUnsentRefusal, hbnr]⟩
        · intro p0 hp0
          dsimp only at hp0
          rw [← hp] at hp0
          exact hg.pending_exists_not_refused p0 hp0
        · intro h; simp at h
        · exact hg.bounded_attempts

  | recoverTick _repoSlug pauseWriteOk =>
    unfold step
    dsimp only
    split
    · exact hg
    · rename_i hNotLive
      have hLiveF : s.liveUnsent = false := by cases b : s.liveUnsent <;> simp_all
      cases hp : s.pending with
      | none => exact hg
      | some p =>
        dsimp only
        split
        · exact { hg with
            pending_exists_not_refused := by intro p0 hp0; simp at hp0,
            live_implies_fresh := by intro hl; simp [hLiveF] at hl }
        · have hpMem := hg.pending_exists_not_refused p hp
          cases hps : p.stopped with
          | true =>
            simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte]
            exact { hg with
              pending_exists_not_refused := by
                intro p0 hp0
                simp only [Option.some.injEq] at hp0
                subst hp0
                exact hpMem,
              live_implies_fresh := by intro hl; simp [hLiveF] at hl }
          | false =>
            simp only [Bool.not_false, ↓reduceIte]
            constructor
            · intro a ha
              simp only [updateAttempt, List.mem_map] at ha
              rcases ha with ⟨b, hb, rfl⟩
              unfold attemptsFor; dsimp only
              rw [attemptsFor_update_len s p.target p.retry (fun x => { x with mismatch := true }) (fun _ => rfl)]
              split <;> exact hg.retry_lt_count b hb
            · intro a ha
              simp only [updateAttempt, List.mem_map] at ha
              rcases ha with ⟨b, hb, rfl⟩
              split
              · rename_i hmatch
                simp only [Bool.and_eq_true, beq_iff_eq] at hmatch
                have hnr := hpMem.2 b hb hmatch.1 hmatch.2
                simp [hnr]
              · exact hg.refused_disjoint_mismatch b hb
            · intro t' ht'
              rcases hg.sent_is_fenced t' ht' with ⟨b, hb, hbt, hnr⟩
              refine ⟨if b.target == p.target && b.retry == p.retry then { b with mismatch := true } else b,
                List.mem_map.mpr ⟨b, hb, rfl⟩, ?_, ?_⟩
              · split <;> exact hbt
              · split
                · simp [isDefiniteUnsentRefusal]
                · exact hnr
            · intro p0 hp0
              simp only [Option.some.injEq] at hp0
              subst hp0
              refine ⟨?_, ?_⟩
              · rcases hpMem.1 with ⟨b, hb, hbt, hbr⟩
                refine ⟨if b.target == p.target && b.retry == p.retry then { b with mismatch := true } else b,
                  List.mem_map.mpr ⟨b, hb, rfl⟩, ?_, ?_⟩
                · simp [hbt, hbr]
                · simp [hbt, hbr]
              · intro a ha hat hret
                dsimp only at hat hret
                simp only [updateAttempt, List.mem_map] at ha
                rcases ha with ⟨b, hb, rfl⟩
                split
                · rename_i hmatch
                  simp only [Bool.and_eq_true, beq_iff_eq] at hmatch
                  exact hpMem.2 b hb hmatch.1 hmatch.2
                · rename_i hnm
                  simp only [hnm] at hat hret
                  exact hpMem.2 b hb hat hret
            · intro hl; simp [hLiveF] at hl
            · intro t'
              unfold attemptsFor; dsimp only
              rw [attemptsFor_update_len s p.target p.retry (fun x => { x with mismatch := true }) (fun _ => rfl)]
              exact hg.bounded_attempts t'

  | operatorRemovePause => exact { hg with }
  | pauseReadError unreadable => exact { hg with }

/-- Every reachable state satisfies `GoodState`. -/
theorem reachable_good {s : HostState} (hr : Reachable s) : GoodState s := by
  induction hr with
  | init => exact good_init
  | step _ ev ih => exact good_step ih ev

/-! ## Headline Safety Theorems (Unbounded over ALL Traces) -/

/-- Theorem 1: While a pending verification exists, `arm` NEVER succeeds for any target. -/
theorem no_arm_while_pending (s : HostState) (p : PendingVerification) (t : Target)
    (hp : s.pending = some p) :
    (step s (.arm t)).2 = false := by
  simp [step, hp]

/-- Theorem 2: Once a merge mutation is sent (or may have been sent before a crash),
    that `(slug, pr, head)` can NEVER be armed again in any reachable future state —
    even after the operator deletes `merge.pause` and releases the host interlock! -/
theorem sent_target_never_rearmed {s : HostState} (hr : Reachable s)
    {t : Target} (hsent : t ∈ s.sentTargets) :
    previouslyAttempted s t = true ∧ (step s (.arm t)).2 = false := by
  have hg := reachable_good hr
  have hpa := fenced_implies_previouslyAttempted (hg.sent_is_fenced t hsent)
  exact ⟨hpa, by simp [step, hpa]⟩

/-- Theorem 3: If writing `merge.pause` fails during a mismatch (and no pause file already existed),
    the host remains blocked: `pending` stays armed with `stopped = false`, a recovery tick still
    cannot release it even though `pauseFile = false`, and no merge can be armed. -/
theorem failed_pause_write_keeps_host_blocked (s : HostState) (p : PendingVerification)
    (hp : s.pending = some p) (hlive : s.liveUnsent = true)
    (hnstop : p.stopped = false) (hnrea : p.reason = none)
    (hnpause : s.pauseFile = false) (t : Target) :
    let s1 := (step s (.sendAndMismatch false)).1
    s1.pauseFile = false ∧
    (∃ p1, s1.pending = some p1 ∧ p1.stopped = false) ∧
    (step s1 (.arm t)).2 = false ∧
    ((step s1 (.recoverTick "other/repo" false)).1).pending.isSome = true := by
  simp [step, hp, hlive, hnstop, hnrea, hnpause]

/-- Theorem 4: For EVERY reachable state and EVERY target, attempts never exceed `MERGE_ATTEMPT_LIMIT` (3). -/
theorem bounded_retries_all_reachable {s : HostState} (hr : Reachable s) (t : Target) :
    (attemptsFor s t).length ≤ MERGE_ATTEMPT_LIMIT :=
  (reachable_good hr).bounded_attempts t

/-- Theorem 5: For EVERY reachable state, `refused` and `mismatch` never coexist on any attempt.
    TS `previouslyAttempted` excludes `"mismatch"` as well, so the fence stands on its own;
    this invariant states the separate single-writer assumption it relies on. -/
theorem refused_and_mismatch_never_coexist {s : HostState} (hr : Reachable s)
    (a : AttemptRecord) (ha : a ∈ s.attempts) :
    ¬(a.refused = true ∧ a.mismatch = true) :=
  (reachable_good hr).refused_disjoint_mismatch a ha

/-- Theorem 6: `recoverTick` clears `pending` ONLY when `merge.pause` was already recorded (`p.stopped = true`),
    the pause file has been removed (`pauseFile = false`), and reading it did not error (`pauseFileUnreadable = false`). -/
theorem release_only_after_acknowledged_stop (s : HostState) (p : PendingVerification)
    (repoSlug : String) (pauseWriteOk : Bool)
    (hp : s.pending = some p)
    (hCleared : ((step s (.recoverTick repoSlug pauseWriteOk)).1).pending = none) :
    p.stopped = true ∧ s.pauseFile = false ∧ s.pauseFileUnreadable = false := by
  unfold step at hCleared
  dsimp only at hCleared
  cases hl : s.liveUnsent with
  | true => simp [hl, hp] at hCleared
  | false =>
    simp only [hl, hp, Bool.false_eq_true, ↓reduceIte] at hCleared
    split at hCleared
    · rename_i hcond
      simp only [Bool.and_eq_true, Bool.not_eq_true', hostStopped, Bool.or_eq_false_iff] at hcond
      exact ⟨hcond.1, hcond.2.1, hcond.2.2⟩
    · cases hps : p.stopped <;> simp [hps] at hCleared

end JigFormal.DelegatedMerge.Journal
