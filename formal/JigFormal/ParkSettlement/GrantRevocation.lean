/-
  Dual-Authority Grant Revocation & Handshake Serialization Model (Item 42 Stage 2)
  Formalizes `design/plan.md` §42 (laptop + hub grant revisions, instance retirement,
  serialized handshakes, monotonic revision checks, and bounded revocation expiry).
  Zero external dependencies (Init only).
-/
namespace JigFormal.ParkSettlement.GrantRevocation

inductive Authority where
  | laptop
  | hub
  deriving Repr, DecidableEq

structure AuthorityGrant where
  activeInstance : Nat := 1
  retiredInstances : List Nat := []
  appliedRevision : Nat := 0
  expiry : Nat := 0
  liveHandshakeGen : Nat := 0
  allowedRepos : List String := []
  active : Bool := false
  deriving Repr, DecidableEq

structure ResponseBinding where
  instanceId : Nat
  revision : Nat
  expiry : Nat
  deriving Repr, DecidableEq

structure CachedRow where
  repo : String
  hubBacked : Bool
  laptopBinding : ResponseBinding
  hubBinding : Option ResponseBinding
  deriving Repr, DecidableEq

structure BrowserState where
  clock : Nat := 0
  laptop : AuthorityGrant := {}
  hub : AuthorityGrant := {}
  cache : List CachedRow := []
  deriving Repr, DecidableEq

def BrowserState.init : BrowserState := {}

def getGrant (s : BrowserState) : Authority → AuthorityGrant
  | .laptop => s.laptop
  | .hub => s.hub

def setGrant (s : BrowserState) (auth : Authority) (g : AuthorityGrant) : BrowserState :=
  match auth with
  | .laptop => { s with laptop := g }
  | .hub => { s with hub := g }

def bindingMatches (g : AuthorityGrant) (clock : Nat) (b : ResponseBinding) : Bool :=
  g.active &&
  clock < g.expiry &&
  clock < b.expiry &&
  b.instanceId == g.activeInstance &&
  b.revision ≥ g.appliedRevision

def rowAuthorized (s : BrowserState) (row : CachedRow) : Bool :=
  let lapOk := bindingMatches s.laptop s.clock row.laptopBinding &&
               s.laptop.allowedRepos.contains row.repo
  if !row.hubBacked then
    lapOk
  else
    match row.hubBinding with
    | none => false
    | some hb =>
      lapOk &&
      bindingMatches s.hub s.clock hb &&
      s.hub.allowedRepos.contains row.repo

/-- What the browser renders: cached rows filtered by live dual-authority bindings and clock. -/
def visibleRows (s : BrowserState) : List CachedRow :=
  s.cache.filter (rowAuthorized s)

inductive Event where
  | startHandshake (auth : Authority)
  | applyConfirmation (auth : Authority) (instanceId revision expiry handshakeGen : Nat)
      (repos : List String)
  | revokeGrant (auth : Authority)
  | deliverRow (row : CachedRow)
  | advanceClock (delta : Nat)
  deriving Repr, DecidableEq

def step (s : BrowserState) (ev : Event) : BrowserState × Bool :=
  match ev with
  | .startHandshake auth =>
    let g := getGrant s auth
    (setGrant s auth { g with liveHandshakeGen := g.liveHandshakeGen + 1 }, true)

  | .applyConfirmation auth inst rev exp gen repos =>
    let g := getGrant s auth
    -- Serialized handshakes: accept only the live handshake generation.
    if gen != g.liveHandshakeGen then (s, false)
    -- Retired instances can NEVER install a grant or restore access.
    else if g.retiredInstances.contains inst then (s, false)
    else if inst != g.activeInstance then
      -- Instance changed: retire prior instance, clear affected cache, install replacement grant.
      let g' : AuthorityGrant :=
        { activeInstance := inst
          retiredInstances := g.activeInstance :: g.retiredInstances
          appliedRevision := rev
          expiry := exp
          liveHandshakeGen := g.liveHandshakeGen
          allowedRepos := repos
          active := true }
      let s1 := setGrant s auth g'
      let cache' := s1.cache.filter (rowAuthorized s1)
      ({ s1 with cache := cache' }, true)
    else
      -- Same instance: monotonic revision — a late confirmation with older revision is rejected.
      if rev < g.appliedRevision then (s, false)
      else
        let g' : AuthorityGrant :=
          { g with
              appliedRevision := rev
              expiry := exp
              allowedRepos := repos
              active := true }
        let s1 := setGrant s auth g'
        let cache' := s1.cache.filter (rowAuthorized s1)
        ({ s1 with cache := cache' }, true)

  | .revokeGrant auth =>
    let g := getGrant s auth
    let g' := { g with active := false, allowedRepos := [], expiry := 0 }
    let s1 := setGrant s auth g'
    let cache' := s1.cache.filter (rowAuthorized s1)
    ({ s1 with cache := cache' }, true)

  | .deliverRow row =>
    if rowAuthorized s row then
      ({ s with cache := s.cache ++ [row] }, true)
    else
      (s, false)

  | .advanceClock delta =>
    ({ s with clock := s.clock + delta }, true)

inductive Reachable : BrowserState → Prop where
  | init : Reachable BrowserState.init
  | step {s : BrowserState} (hr : Reachable s) (ev : Event) : Reachable (step s ev).1

/-! ## Unbounded Safety Theorems -/

/-- Theorem 1: A late broader confirmation with an older revision (`rev < appliedRevision`)
    for the active instance is ALWAYS rejected and changes nothing. -/
theorem stale_revision_rejected (s : BrowserState) (auth : Authority)
    (rev exp gen : Nat) (repos : List String)
    (hStale : rev < (getGrant s auth).appliedRevision) :
    let inst := (getGrant s auth).activeInstance
    step s (.applyConfirmation auth inst rev exp gen repos) = (s, false) := by
  unfold step
  dsimp only
  simp only [bne_self_eq_false, Bool.false_eq_true, ↓reduceIte, hStale]
  split
  · rfl
  · split <;> rfl

/-- Theorem 2: A confirmation from a superseded handshake (`gen ≠ liveHandshakeGen`)
    is ALWAYS rejected and changes nothing. -/
theorem superseded_handshake_rejected (s : BrowserState) (auth : Authority)
    (inst rev exp gen : Nat) (repos : List String)
    (hNe : gen ≠ (getGrant s auth).liveHandshakeGen) :
    step s (.applyConfirmation auth inst rev exp gen repos) = (s, false) := by
  unfold step
  dsimp only
  have hBne : (gen != (getGrant s auth).liveHandshakeGen) = true := bne_iff_ne.mpr hNe
  simp [hBne]

/-- Theorem 3: A confirmation from a retired authority instance is ALWAYS rejected. -/
theorem retired_instance_confirmation_rejected (s : BrowserState) (auth : Authority)
    (inst rev exp gen : Nat) (repos : List String)
    (hRet : (getGrant s auth).retiredInstances.contains inst = true) :
    step s (.applyConfirmation auth inst rev exp gen repos) = (s, false) := by
  unfold step
  dsimp only
  simp only [hRet, ↓reduceIte]
  split <;> rfl

/-- Theorem 4: Once the laptop grant expires (`clock ≥ laptop.expiry`),
    ZERO cached protected rows are visible (even offline when the front is unreachable). -/
theorem laptop_expiry_hides_all_rows (s : BrowserState)
    (hExp : s.clock ≥ s.laptop.expiry) :
    visibleRows s = [] := by
  unfold visibleRows
  rw [List.filter_eq_nil_iff]
  intro row _
  unfold rowAuthorized bindingMatches
  have hNotLt : ¬(s.clock < s.laptop.expiry) := Nat.not_lt.mpr hExp
  have hDec : decide (s.clock < s.laptop.expiry) = false := decide_eq_false hNotLt
  cases row.hubBacked <;> cases row.hubBinding <;> simp [hDec]

/-- Theorem 5: Once the hub grant expires (`clock ≥ hub.expiry`),
    ZERO hub-backed rows are visible — enforcing `min(laptop.expiry, hub.expiry)`. -/
theorem hub_expiry_hides_hub_rows (s : BrowserState)
    (hExp : s.clock ≥ s.hub.expiry) (row : CachedRow) (hHub : row.hubBacked = true) :
    row ∉ visibleRows s := by
  intro hMem
  unfold visibleRows at hMem
  have hAuth := (List.mem_filter.mp hMem).2
  unfold rowAuthorized at hAuth
  simp only [hHub, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hAuth
  cases hb : row.hubBinding with
  | none => simp [hb] at hAuth
  | some b =>
    simp only [hb, bindingMatches] at hAuth
    have hNotLt : ¬(s.clock < s.hub.expiry) := Nat.not_lt.mpr hExp
    have hDec : decide (s.clock < s.hub.expiry) = false := decide_eq_false hNotLt
    simp [hDec] at hAuth

/-- Theorem 6: Revoking the laptop grant clears all visible rows; revoking the hub grant clears all hub-backed rows. -/
theorem revoke_laptop_clears_all_visible (s : BrowserState) :
    visibleRows (step s (.revokeGrant .laptop)).1 = [] := by
  unfold step setGrant getGrant visibleRows
  dsimp only
  rw [List.filter_eq_nil_iff]
  intro row _
  cases hhb : row.hubBacked <;> cases hb : row.hubBinding <;> simp [rowAuthorized, bindingMatches, hhb, hb]

theorem revoke_hub_hides_hub_rows (s : BrowserState) (row : CachedRow) (hHub : row.hubBacked = true) :
    row ∉ visibleRows (step s (.revokeGrant .hub)).1 := by
  intro hMem
  unfold step setGrant getGrant visibleRows at hMem
  dsimp only at hMem
  have hAuth := (List.mem_filter.mp hMem).2
  unfold rowAuthorized at hAuth
  simp only [hHub, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hAuth
  cases hb : row.hubBinding with
  | none => simp [hb] at hAuth
  | some b =>
    simp only [hb, bindingMatches] at hAuth
    simp at hAuth

/-- Theorem 7: Every visible row ALWAYS passes both its active grant's repo allowlist and clock bound. -/
theorem visible_row_always_in_scope (s : BrowserState) (row : CachedRow)
    (hVis : row ∈ visibleRows s) :
    s.laptop.active = true ∧
    s.clock < s.laptop.expiry ∧
    s.laptop.allowedRepos.contains row.repo = true ∧
    (row.hubBacked = true →
      s.hub.active = true ∧
      s.clock < s.hub.expiry ∧
      s.hub.allowedRepos.contains row.repo = true) := by
  unfold visibleRows at hVis
  have hAuth := (List.mem_filter.mp hVis).2
  unfold rowAuthorized at hAuth
  cases hhb : row.hubBacked with
  | false =>
    simp only [hhb, Bool.not_false, ↓reduceIte, bindingMatches, Bool.and_eq_true, decide_eq_true_eq] at hAuth
    exact ⟨hAuth.1.1.1.1.1, hAuth.1.1.1.1.2, hAuth.2, by intro h; cases h⟩
  | true =>
    simp only [hhb, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hAuth
    cases hb : row.hubBinding with
    | none => simp [hb] at hAuth
    | some b =>
      simp only [hb, bindingMatches, Bool.and_eq_true, decide_eq_true_eq] at hAuth
      exact ⟨hAuth.1.1.1.1.1.1.1, hAuth.1.1.1.1.1.1.2, hAuth.1.1.2,
             fun _ => ⟨hAuth.1.2.1.1.1.1, hAuth.1.2.1.1.1.2, hAuth.2⟩⟩

end JigFormal.ParkSettlement.GrantRevocation
