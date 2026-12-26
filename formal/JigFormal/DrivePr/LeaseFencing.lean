/-
  Drive-PR Session Lease, Tree Lease, Rollback & Stop-Ownership Model
  Formalizes `plugin/shared/liveness.ts` (`isStale`, `fence`),
  `packages/harness/src/skills/drive-pr/lib/state/lease-records.ts` (`isMine`,
  `isRecycledPid`, `sameAdmission`, `leaseAlive`),
  `packages/harness/src/skills/drive-pr/lib/state/lease-tree.ts` (`treeIsMine`,
  `rollbackTreeLease`), `lease-admission.ts`, `lease-fence.ts`, and
  `stop-ownership.ts`.
  Zero external dependencies (Init only).

  Scope. This is an idealized model, not the whole contract:
  - Claim transitions are atomic and write-producing, for identified callers;
    production claims the tree first and compensates on refusal, and has
    no-write fast paths and a sessionless deferral that are not modeled.
  - Revision and generation values are bounded by next counters; production
    tree revisions are random equality tokens, and a rollback's `prev` is
    assumed to be the row the claim replaced.
  - `remoteMutationAllowed` is the named-PR `refuseLiveRivals` subset; the
    all-PR scan, the database-instance check and the lock hold are not modeled.
  - Stop ownership assumes verified canonical ownership (same clone, no
    takeover) and a ledger-enabled stop; `DRIVE_PR_LEDGER=off` is outside it.
  - `isRecycledPid` assumes its timestamp fields were parsed from valid tokens.
-/
namespace JigFormal.DrivePr.LeaseFencing

inductive HolderKind where
  | session
  | worktree
  deriving Repr, DecidableEq

def HolderKind.toCode : HolderKind → String
  | .session => "session"
  | .worktree => "worktree"

inductive LivenessVerdict where
  | alive
  | dead
  | foreign
  | unreadable
  | unverifiable
  deriving Repr, DecidableEq

def LivenessVerdict.toCode : LivenessVerdict → String
  | .alive => "alive"
  | .dead => "dead"
  | .foreign => "foreign"
  | .unreadable => "unreadable"
  | .unverifiable => "unverifiable"

inductive FenceOutcome where
  | ok (gen : Nat)
  | superseded
  | regressed
  deriving Repr, DecidableEq

def FenceOutcome.toCode : FenceOutcome → String
  | .ok _ => "ok"
  | .superseded => "superseded"
  | .regressed => "regressed"

structure SessionInfo where
  pid : Nat
  host : String
  sessionStarted : String
  /-- Parsed strict ISO timestamp in ms when `sessionStarted` is a valid round-tripping ISO instant. -/
  sessionStartedMs : Option Nat
  deriving Repr, DecidableEq

structure LeaseRecord where
  pr : String
  actor : String
  holder : HolderKind
  pid : Nat
  host : String
  generation : Nat
  lastSeenMs : Option Nat
  sessionStarted : String
  sessionStartedMs : Option Nat
  deriving Repr, DecidableEq

structure TreeLeaseRecord where
  pr : String
  actor : String
  holder : HolderKind
  pid : Nat
  host : String
  generation : Nat
  revision : Nat
  lastSeenMs : Option Nat
  sessionStarted : String
  sessionStartedMs : Option Nat
  deriving Repr, DecidableEq

def TreeLeaseRecord.toLease (t : TreeLeaseRecord) : LeaseRecord :=
  { pr := t.pr
    actor := t.actor
    holder := t.holder
    pid := t.pid
    host := t.host
    generation := t.generation
    lastSeenMs := t.lastSeenMs
    sessionStarted := t.sessionStarted
    sessionStartedMs := t.sessionStartedMs }

/-! ## Pure Liveness, Ownership & Fencing Predicates (1-to-1 with TypeScript) -/

/-- Matches `fence(expected, actual)` in `plugin/shared/liveness.ts`. -/
def checkFence (expected actual : Nat) : FenceOutcome :=
  if actual == expected then .ok actual
  else if actual > expected then .superseded
  else .regressed

/-- Matches `isStale(lease, now, verdict)` in `plugin/shared/liveness.ts`.
    A `dead` verdict is immediately stale; an unreadable expiry (`none`) keeps the lease. -/
def isStale (expiresAtMs : Option Nat) (nowMs : Nat) (verdict : Option LivenessVerdict) : Bool :=
  match verdict with
  | some .dead => true
  -- Each verdict is named: a catch-all overlaps the case above, and the
  -- matcher Lean builds for that depends on `Classical.choice`.
  | none | some .alive | some .foreign | some .unreadable | some .unverifiable =>
    match expiresAtMs with
    | none => false
    | some exp => decide (nowMs ≥ exp)

/-- Matches `leaseAlive(l)` in `packages/harness/src/skills/drive-pr/lib/state/lease-records.ts`. -/
def leaseAlive (holder : HolderKind) (lastSeenMs : Option Nat) (staleWindowMs nowMs : Nat)
    (verdict : LivenessVerdict) : Bool :=
  match lastSeenMs with
  | none => false
  | some renewed =>
    let v := match holder with
      | .session => some verdict
      | .worktree => none
    !isStale (some (renewed + staleWindowMs)) nowMs v

/-- Matches `isMine(l, s, actor)` in `lease-records.ts`.
    Note: not `actor`-qualified for a `session` holder; `actor`-qualified for a `worktree` holder. -/
def isMine (l : LeaseRecord) (s : SessionInfo) (actor : String) : Bool :=
  match l.holder with
  | .worktree => l.actor == actor
  | .session =>
    l.pid == s.pid &&
    l.host == s.host &&
    (if s.sessionStarted != "" then l.sessionStarted == s.sessionStarted else l.sessionStarted == "")

/-- Matches `treeIsMine(held, session, actor, pr)` in `lease-tree.ts`. -/
def treeIsMine (held : TreeLeaseRecord) (s : SessionInfo) (actor : String) (pr : Option String) : Bool :=
  match held.holder with
  | .worktree =>
    match pr with
    | none => false
    | some p => held.pr == p
  | .session => isMine held.toLease s actor

/-- Matches `isRecycledPid(l, s, actor)` in `lease-records.ts`.
    Strictly temporal: requires matching `(pid, host)`, not `isMine`, and both tokens valid ISO instants with `lMs < sMs`. -/
def isRecycledPid (l : LeaseRecord) (s : SessionInfo) (actor : String) : Bool :=
  if l.pid != s.pid || l.host != s.host || isMine l s actor then false
  else if l.sessionStarted == "" || s.sessionStarted == "" then false
  else match l.sessionStartedMs, s.sessionStartedMs with
  | some lMs, some sMs => decide (lMs < sMs)
  | _, _ => false

/-- Matches `sameAdmission(held, admitted)` in `lease-records.ts`. -/
def sameAdmission (held : Option LeaseRecord) (admitted : LeaseRecord) : Bool :=
  match held with
  | none => false
  | some h =>
    h.pid == admitted.pid &&
    h.host == admitted.host &&
    match checkFence admitted.generation h.generation with
    | .ok _ => true
    | _ => false

/-- Matches `canStopPublishedDriver` in `stop-ownership.ts`. -/
def canStopPublished (ownerMatches : Bool) (ledgerStarted diagStarted : String)
    (recoveryVersion : Nat) : Bool :=
  ownerMatches &&
  diagStarted != "" &&
  ledgerStarted == diagStarted &&
  recoveryVersion == 1

/-! ## Stateful Drive-PR Lease & Stop-Ownership Machine -/

structure LedgerOwner where
  actor : String
  started : String
  recoveryVersion : Nat
  generation : Nat
  personStop : Option Nat := none
  deriving Repr, DecidableEq

structure DriveLeaseState where
  clock : Nat := 100
  staleWindow : Nat := 1000
  nextGen : Nat := 1
  nextRev : Nat := 1
  prLeases : List LeaseRecord := []
  treeLeases : List TreeLeaseRecord := []
  deadPids : List (Nat × String × String) := []
  ledger : Option LedgerOwner := none
  deriving Repr, DecidableEq

def DriveLeaseState.init : DriveLeaseState := {}

def verdictFor (s : DriveLeaseState) (pid : Nat) (host started : String) : LivenessVerdict :=
  if s.deadPids.contains (pid, host, started) then .dead else .alive

def prLeaseAlive (s : DriveLeaseState) (l : LeaseRecord) : Bool :=
  leaseAlive l.holder l.lastSeenMs s.staleWindow s.clock (verdictFor s l.pid l.host l.sessionStarted)

def treeLeaseAlive (s : DriveLeaseState) (t : TreeLeaseRecord) : Bool :=
  leaseAlive t.holder t.lastSeenMs s.staleWindow s.clock (verdictFor s t.pid t.host t.sessionStarted)

def findPrLease (xs : List LeaseRecord) (pr actor : String) : Option LeaseRecord :=
  xs.find? (fun l => l.pr == pr && l.actor == actor)

def findTreeLease (xs : List TreeLeaseRecord) (actor : String) : Option TreeLeaseRecord :=
  xs.find? (fun t => t.actor == actor)

def upsertPrLease (xs : List LeaseRecord) (rec : LeaseRecord) : List LeaseRecord :=
  (xs.filter (fun l => !(l.pr == rec.pr && l.actor == rec.actor))) ++ [rec]

def upsertTreeLease (xs : List TreeLeaseRecord) (rec : TreeLeaseRecord) : List TreeLeaseRecord :=
  (xs.filter (fun t => t.actor != rec.actor)) ++ [rec]

def removePrLease (xs : List LeaseRecord) (pr actor : String) : List LeaseRecord :=
  xs.filter (fun l => !(l.pr == pr && l.actor == actor))

def removeTreeLease (xs : List TreeLeaseRecord) (actor : String) : List TreeLeaseRecord :=
  xs.filter (fun t => t.actor != actor)

/-- Live foreign-tree leases on `pr` that block admission (`assertNoForeignDrive`). -/
def hasBlockingForeignPrLease (s : DriveLeaseState) (pr actor : String) (sess : SessionInfo) : Bool :=
  s.prLeases.any fun l =>
    l.pr == pr &&
    l.actor != actor &&
    prLeaseAlive s l &&
    !isRecycledPid l sess actor

/-- Matches `assertRemoteMutationAllowed` (`refuseLiveRivals`): never trusts `isRecycledPid`. -/
def remoteMutationAllowed (s : DriveLeaseState) (pr actor : String) (sess : SessionInfo) : Bool :=
  !(s.prLeases.any fun l =>
    l.pr == pr &&
    !isMine l sess actor &&
    prLeaseAlive s l)

inductive Event where
  | advanceClock (dt : Nat)
  | killSession (pid : Nat) (host started : String)
  | claimLease (pr actor : String) (holder : HolderKind) (sess : SessionInfo)
  | rollbackTree (actor : String) (wroteRev : Nat) (before : Option TreeLeaseRecord)
  | clearPrLease (pr actor : String)
  | publishLedger (actor started : String) (recoveryVersion : Nat)
  | operatorStop (actor started : String) (markerAt : Nat)
  deriving Repr, DecidableEq

def isTreeBlocked (s : DriveLeaseState) (pr actor : String)
    (holder : HolderKind) (sess : SessionInfo) : Bool :=
  match findTreeLease s.treeLeases actor with
  | none => false
  | some held =>
    let mine := match holder with
      | .session => treeIsMine held sess actor (some pr)
      | .worktree => held.holder == HolderKind.worktree && held.pr == pr
    let recycled := match holder with
      | .session => isRecycledPid held.toLease sess actor
      | .worktree => false
    !mine && treeLeaseAlive s held && !recycled

def isPrBlocked (s : DriveLeaseState) (pr actor : String)
    (holder : HolderKind) (sess : SessionInfo) : Bool :=
  match findPrLease s.prLeases pr actor with
  | none => false
  | some held =>
    let mine := isMine held sess actor
    let recycled := match holder with
      | .session => isRecycledPid held sess actor
      | .worktree => false
    !mine && prLeaseAlive s held && !recycled

def treePreservesGen (held : TreeLeaseRecord) (pr actor : String)
    (holder : HolderKind) (sess : SessionInfo) : Bool :=
  match holder with
  | .session => treeIsMine held sess actor (some pr)
  | .worktree => held.holder == HolderKind.worktree && held.pr == pr

def step (s : DriveLeaseState) (ev : Event) : DriveLeaseState × Bool :=
  match ev with
  | .advanceClock dt =>
    ({ s with clock := s.clock + dt }, true)

  | .killSession pid host started =>
    ({ s with deadPids := s.deadPids ++ [(pid, host, started)] }, true)

  | .claimLease pr actor holder sess =>
    if isTreeBlocked s pr actor holder sess then (s, false)
    else if hasBlockingForeignPrLease s pr actor sess then (s, false)
    else if isPrBlocked s pr actor holder sess then (s, false)
    else
      let treeHeld := findTreeLease s.treeLeases actor
      let prHeld := findPrLease s.prLeases pr actor
      let (treeGen, genAfterTree) := match treeHeld with
        | some h =>
          if treePreservesGen h pr actor holder sess then (h.generation, s.nextGen)
          else (s.nextGen, s.nextGen + 1)
        | none => (s.nextGen, s.nextGen + 1)
      let (prGen, genAfterPr) := match prHeld with
        | some h =>
          if isMine h sess actor then (h.generation, genAfterTree)
          else (genAfterTree, genAfterTree + 1)
        | none => (genAfterTree, genAfterTree + 1)
      let pid := match holder with | .worktree => 0 | .session => sess.pid
      let newTree : TreeLeaseRecord :=
        { pr := pr
          actor := actor
          holder := holder
          pid := pid
          host := sess.host
          generation := treeGen
          revision := s.nextRev
          lastSeenMs := some s.clock
          sessionStarted := sess.sessionStarted
          sessionStartedMs := sess.sessionStartedMs }
      let newPr : LeaseRecord :=
        { pr := pr
          actor := actor
          holder := holder
          pid := pid
          host := sess.host
          generation := prGen
          lastSeenMs := some s.clock
          sessionStarted := sess.sessionStarted
          sessionStartedMs := sess.sessionStartedMs }
      ({ s with
          nextGen := genAfterPr
          nextRev := s.nextRev + 1
          treeLeases := upsertTreeLease s.treeLeases newTree
          prLeases := upsertPrLease s.prLeases newPr }, true)

  | .rollbackTree actor wroteRev before =>
    -- Matches `rollbackTreeLease`: puts back `before` ONLY when `current.revision == wroteRev`.
    match findTreeLease s.treeLeases actor with
    | none => (s, false)
    | some curr =>
      if curr.revision != wroteRev then (s, false)
      else match before with
      | none => ({ s with treeLeases := removeTreeLease s.treeLeases actor }, true)
      | some prev =>
        if prev.generation < s.nextGen && prev.revision < s.nextRev then
          ({ s with treeLeases := upsertTreeLease s.treeLeases prev }, true)
        else (s, false)

  | .clearPrLease pr actor =>
    ({ s with prLeases := removePrLease s.prLeases pr actor }, true)

  | .publishLedger actor started recoveryVersion =>
    let gen := match s.ledger with | none => 1 | some l => l.generation + 1
    ({ s with ledger := some { actor := actor, started := started, recoveryVersion := recoveryVersion, generation := gen } }, true)

  | .operatorStop actor started markerAt =>
    match s.ledger with
    | none => (s, false)
    | some owner =>
      if canStopPublished (owner.actor == actor) owner.started started owner.recoveryVersion then
        ({ s with ledger := some { owner with generation := owner.generation + 1, personStop := some markerAt } }, true)
      else
        (s, false)

inductive Reachable : DriveLeaseState → Prop where
  | init : Reachable DriveLeaseState.init
  | step {s : DriveLeaseState} (hr : Reachable s) (ev : Event) : Reachable (step s ev).1

/-! ## Inductive Invariants & Unbounded Safety Theorems -/

structure GoodDriveState (s : DriveLeaseState) : Prop where
  pr_gens_bounded : ∀ l ∈ s.prLeases, l.generation < s.nextGen
  tree_gens_bounded : ∀ t ∈ s.treeLeases, t.generation < s.nextGen
  tree_revs_bounded : ∀ t ∈ s.treeLeases, t.revision < s.nextRev

theorem goodDrive_init : GoodDriveState DriveLeaseState.init := by
  constructor <;> (intro x hx; simp [DriveLeaseState.init] at hx)

theorem goodDrive_step {s : DriveLeaseState} (hg : GoodDriveState s) (ev : Event) :
    GoodDriveState (step s ev).1 := by
  cases ev with
  | advanceClock _ => exact { hg with }
  | killSession _ _ _ => exact { hg with }
  | clearPrLease pr actor =>
    unfold step; dsimp only
    constructor
    · intro l hl
      unfold removePrLease at hl
      exact hg.pr_gens_bounded l (List.mem_filter.mp hl).1
    · exact hg.tree_gens_bounded
    · exact hg.tree_revs_bounded
  | publishLedger _ _ _ => exact { hg with }
  | operatorStop _ _ _ =>
    unfold step; dsimp only
    cases s.ledger with
    | none => exact hg
    | some _ => dsimp only; split <;> exact { hg with }
  | rollbackTree actor wroteRev before =>
    unfold step; dsimp only
    cases hf : findTreeLease s.treeLeases actor with
    | none => exact hg
    | some curr =>
      dsimp only
      split
      · exact hg
      · cases before with
        | none =>
          constructor
          · exact hg.pr_gens_bounded
          · intro t ht
            unfold removeTreeLease at ht
            exact hg.tree_gens_bounded t (List.mem_filter.mp ht).1
          · intro t ht
            unfold removeTreeLease at ht
            exact hg.tree_revs_bounded t (List.mem_filter.mp ht).1
        | some prev =>
          dsimp only
          split
          · rename_i hlt
            simp only [Bool.and_eq_true, decide_eq_true_eq] at hlt
            constructor
            · exact hg.pr_gens_bounded
            · intro t ht
              unfold upsertTreeLease at ht
              simp only [List.mem_append, List.mem_filter, List.mem_singleton] at ht
              rcases ht with ⟨ht, _⟩ | rfl
              · exact hg.tree_gens_bounded t ht
              · exact hlt.1
            · intro t ht
              unfold upsertTreeLease at ht
              simp only [List.mem_append, List.mem_filter, List.mem_singleton] at ht
              rcases ht with ⟨ht, _⟩ | rfl
              · exact hg.tree_revs_bounded t ht
              · exact hlt.2
          · exact hg
  | claimLease pr actor holder sess =>
    unfold step; dsimp only
    split
    · exact hg
    · split
      · exact hg
      · split
        · exact hg
        · have hTreeBounds : ∀ th, findTreeLease s.treeLeases actor = some th → th.generation < s.nextGen := by
            intro th hfind; exact hg.tree_gens_bounded th (List.mem_of_find?_eq_some hfind)
          have hPrBounds : ∀ ph, findPrLease s.prLeases pr actor = some ph → ph.generation < s.nextGen := by
            intro ph hfind; exact hg.pr_gens_bounded ph (List.mem_of_find?_eq_some hfind)
          have hStep : ∀ (pid tGen gAfterTree pGen gAfterPr : Nat),
              tGen < gAfterTree →
              s.nextGen ≤ gAfterTree →
              pGen < gAfterPr →
              gAfterTree ≤ gAfterPr →
              GoodDriveState
                { s with
                    nextGen := gAfterPr
                    nextRev := s.nextRev + 1
                    treeLeases := upsertTreeLease s.treeLeases
                      { pr := pr, actor := actor, holder := holder,
                        pid := pid, host := sess.host, generation := tGen, revision := s.nextRev,
                        lastSeenMs := some s.clock, sessionStarted := sess.sessionStarted,
                        sessionStartedMs := sess.sessionStartedMs }
                    prLeases := upsertPrLease s.prLeases
                      { pr := pr, actor := actor, holder := holder,
                        pid := pid, host := sess.host, generation := pGen,
                        lastSeenMs := some s.clock, sessionStarted := sess.sessionStarted,
                        sessionStartedMs := sess.sessionStartedMs } } := by
            intro pid tGen gAfterTree pGen gAfterPr ht hgt hp hgp
            constructor
            · intro l hl
              dsimp only at hl ⊢
              unfold upsertPrLease at hl
              simp only [List.mem_append, List.mem_filter, List.mem_singleton] at hl
              rcases hl with ⟨hl, _⟩ | rfl
              · have := hg.pr_gens_bounded l hl; omega
              · exact hp
            · intro t ht'
              dsimp only at ht' ⊢
              unfold upsertTreeLease at ht'
              simp only [List.mem_append, List.mem_filter, List.mem_singleton] at ht'
              rcases ht' with ⟨ht', _⟩ | rfl
              · have := hg.tree_gens_bounded t ht'; omega
              · dsimp only; omega
            · intro t ht'
              dsimp only at ht' ⊢
              unfold upsertTreeLease at ht'
              simp only [List.mem_append, List.mem_filter, List.mem_singleton] at ht'
              rcases ht' with ⟨ht', _⟩ | rfl
              · have := hg.tree_revs_bounded t ht'; omega
              · dsimp only; omega
          cases hth : findTreeLease s.treeLeases actor <;>
            cases hph : findPrLease s.prLeases pr actor <;>
            dsimp only
          · exact hStep _ s.nextGen (s.nextGen + 1) (s.nextGen + 1) (s.nextGen + 1 + 1)
              (by omega) (by omega) (by omega) (by omega)
          · rename_i ph
            have hphLt := hPrBounds ph hph
            cases hpm : isMine ph sess actor
            · exact hStep _ s.nextGen (s.nextGen + 1) (s.nextGen + 1) (s.nextGen + 1 + 1)
                (by omega) (by omega) (by omega) (by omega)
            · exact hStep _ s.nextGen (s.nextGen + 1) ph.generation (s.nextGen + 1)
                (by omega) (by omega) (by omega) (by omega)
          · rename_i th
            have hthLt := hTreeBounds th hth
            cases htp : treePreservesGen th pr actor holder sess
            · exact hStep _ s.nextGen (s.nextGen + 1) (s.nextGen + 1) (s.nextGen + 1 + 1)
                (by omega) (by omega) (by omega) (by omega)
            · exact hStep _ th.generation s.nextGen s.nextGen (s.nextGen + 1)
                hthLt (by omega) (by omega) (by omega)
          · rename_i th ph
            have hthLt := hTreeBounds th hth
            have hphLt := hPrBounds ph hph
            cases htp : treePreservesGen th pr actor holder sess <;>
              cases hpm : isMine ph sess actor
            · exact hStep _ s.nextGen (s.nextGen + 1) (s.nextGen + 1) (s.nextGen + 1 + 1)
                (by omega) (by omega) (by omega) (by omega)
            · exact hStep _ s.nextGen (s.nextGen + 1) ph.generation (s.nextGen + 1)
                (by omega) (by omega) (by omega) (by omega)
            · exact hStep _ th.generation s.nextGen s.nextGen (s.nextGen + 1)
                hthLt (by omega) (by omega) (by omega)
            · exact hStep _ th.generation s.nextGen ph.generation s.nextGen
                hthLt (by omega) hphLt (by omega)

theorem reachable_goodDrive {s : DriveLeaseState} (hr : Reachable s) : GoodDriveState s := by
  induction hr with
  | init => exact goodDrive_init
  | step _ ev ih => exact goodDrive_step ih ev

/-! ## Headline Safety Theorems -/

/-- Theorem 1: A superseded lease (strictly higher generation) ALWAYS fails `sameAdmission`,
    even if a recycled PID on the same host holds the new lease. -/
theorem superseded_lease_fenced_out (admitted held : LeaseRecord)
    (hGt : held.generation > admitted.generation) :
    sameAdmission (some held) admitted = false := by
  unfold sameAdmission checkFence
  have hNe : (held.generation == admitted.generation) = false :=
    beq_false_of_ne (by omega)
  simp [hNe, hGt]

/-- Theorem 2: A regressed lease (strictly lower generation) ALWAYS fails `sameAdmission`. -/
theorem regressed_lease_fenced_out (admitted held : LeaseRecord)
    (hLt : held.generation < admitted.generation) :
    sameAdmission (some held) admitted = false := by
  unfold sameAdmission checkFence
  have hNe : (held.generation == admitted.generation) = false :=
    beq_false_of_ne (by omega)
  have hNotGt : ¬(held.generation > admitted.generation) := by omega
  simp [hNe, hNotGt]

/-- Theorem 3: A dead holder verdict is ALWAYS stale, regardless of expiry time. -/
theorem dead_verdict_always_stale (exp : Option Nat) (now : Nat) :
    isStale exp now (some .dead) = true := rfl

/-- Theorem 4: A non-dead holder whose expiry has not yet arrived is NEVER stale
    (foreign hosts and unreadable process tables fail closed against premature takeover). -/
theorem unexpired_non_dead_not_stale (exp now : Nat) (v : Option LivenessVerdict)
    (hNotDead : v ≠ some .dead) (hBefore : now < exp) :
    isStale (some exp) now v = false := by
  unfold isStale
  cases v with
  | none =>
    simp only [decide_eq_false_iff_not]
    omega
  | some vd =>
    cases vd <;> first | contradiction | (simp only [decide_eq_false_iff_not]; omega)

/-- Theorem 5: `claimLease` NEVER succeeds when another tree holds a live, non-recycled lease on `pr`,
    and leaves both `prLeases` and `treeLeases` completely unchanged. -/
theorem claim_refused_when_foreign_tree_live (s : DriveLeaseState) (pr actor : String)
    (holder : HolderKind) (sess : SessionInfo)
    (hForeign : hasBlockingForeignPrLease s pr actor sess = true) :
    step s (.claimLease pr actor holder sess) = (s, false) := by
  unfold step
  dsimp only
  split
  · rfl
  · simp

/-- Theorem 6: `rollbackTree` NEVER clobbers a later sibling whose `revision` differs from `wroteRev`. -/
theorem rollback_never_clobbers_later_sibling (s : DriveLeaseState) (actor : String)
    (wroteRev : Nat) (before : Option TreeLeaseRecord) (curr : TreeLeaseRecord)
    (hCurr : findTreeLease s.treeLeases actor = some curr)
    (hDiff : curr.revision ≠ wroteRev) :
    step s (.rollbackTree actor wroteRev before) = (s, false) := by
  unfold step
  dsimp only
  rw [hCurr]
  dsimp only
  have hBne : (curr.revision != wroteRev) = true := bne_iff_ne.mpr hDiff
  simp [hBne]

/-- Theorem 7: `remoteMutationAllowed` refuses ANY live lease on `pr` not owned by `(sess, actor)`,
    even if `isRecycledPid` would have accepted a lease takeover. -/
theorem remote_mutation_refuses_live_rival (s : DriveLeaseState) (pr actor : String)
    (sess : SessionInfo) (rival : LeaseRecord)
    (hMem : rival ∈ s.prLeases) (hPr : rival.pr = pr)
    (hNotMine : isMine rival sess actor = false)
    (hAlive : prLeaseAlive s rival = true) :
    remoteMutationAllowed s pr actor sess = false := by
  unfold remoteMutationAllowed
  have hAny : (s.prLeases.any fun l => l.pr == pr && !isMine l sess actor && prLeaseAlive s l) = true :=
    List.any_eq_true.mpr ⟨rival, hMem, by simp [hPr, hNotMine, hAlive]⟩
  simp [hAny]

/-- Theorem 8: `isRecycledPid` NEVER returns true unless both tokens are valid timestamps with `lMs < sMs`
    and `l` is not already owned by `s`. -/
theorem recycled_pid_strictly_earlier (l : LeaseRecord) (s : SessionInfo) (actor : String)
    (h : isRecycledPid l s actor = true) :
    isMine l s actor = false ∧
    (∃ lMs sMs, l.sessionStartedMs = some lMs ∧ s.sessionStartedMs = some sMs ∧ lMs < sMs) := by
  unfold isRecycledPid at h
  split at h
  · cases h
  · rename_i hNotPre
    split at h
    · cases h
    · cases hl : l.sessionStartedMs with
      | none => simp [hl] at h
      | some lMs =>
        cases hs : s.sessionStartedMs with
        | none => simp [hl, hs] at h
        | some sMs =>
          simp only [hl, hs, decide_eq_true_eq] at h
          have hnm : isMine l s actor = false := by
            cases hm : isMine l s actor <;> simp_all
          exact ⟨hnm, lMs, sMs, rfl, rfl, h⟩

/-- Theorem 9: `operatorStop` succeeds ONLY when the canonical ledger names that exact
    `(actor, started)` acquisition with `started ≠ ""` and `recoveryVersion = 1`,
    and strictly advances the ledger generation. -/
theorem operator_stop_requires_published_owner (s : DriveLeaseState) (actor started : String)
    (markerAt : Nat) (hOk : (step s (.operatorStop actor started markerAt)).2 = true) :
    ∃ owner, s.ledger = some owner ∧
      owner.actor = actor ∧
      owner.started = started ∧
      started ≠ "" ∧
      owner.recoveryVersion = 1 ∧
      (step s (.operatorStop actor started markerAt)).1.ledger =
        some { owner with generation := owner.generation + 1, personStop := some markerAt } := by
  unfold step at hOk ⊢
  dsimp only at hOk ⊢
  cases hl : s.ledger with
  | none => simp [hl] at hOk
  | some owner =>
    simp only [hl] at hOk ⊢
    cases hc : canStopPublished (owner.actor == actor) owner.started started owner.recoveryVersion with
    | false => simp [hc] at hOk
    | true =>
      simp only [↓reduceIte]
      unfold canStopPublished at hc
      simp only [Bool.and_eq_true, beq_iff_eq, bne_iff_ne] at hc
      exact ⟨owner, rfl, hc.1.1.1, hc.1.2, hc.1.1.2, hc.2, rfl⟩

end JigFormal.DrivePr.LeaseFencing
