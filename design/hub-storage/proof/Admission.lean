import Init

/- One launch reservation. Counters only observe events. No guard reads them. -/
namespace HubAdmission

structure State where
  logged : Bool := false       -- external consume decision
  applied : Bool := false      -- locally committed
  original : Bool := false     -- volatile right to answer the first request
  packet : Bool := false       -- authenticated reply, possibly duplicated
  alive : Bool := true         -- the original host invocation still exists
  spent : Bool := false        -- durable handoff-started journal entry
  ready : Bool := false        -- volatile continuation after the journal write
  issues : Nat := 0
  launches : Nat := 0

inductive Event where
  | consume | commit | reply | lose | hubCrash | recover
  | recordHandoff | hostCrash | launch

open Event

-- Refusals leave this slice unchanged. Recovery may run repeatedly.
def transition (regrant : Bool) (s : State) : Event → State
  | consume => if s.logged then s else {s with logged := true, original := true}
  | commit => if s.original then {s with applied := true} else s
  | reply =>
    if s.original && s.applied then
      {s with original := false, packet := true, issues := s.issues + 1}
    else s
  | lose => {s with packet := false}
  | hubCrash => {s with applied := false, original := false}
  | recover => {s with applied := s.logged, original := regrant && s.logged}
  | recordHandoff =>
    if s.alive && s.packet && !s.spent then {s with spent := true, ready := true} else s
  | hostCrash => {s with alive := false, packet := false, ready := false}
  | launch =>
    if s.ready then {s with ready := false, launches := s.launches + 1} else s

def step := transition false

def run (trace : List Event) := trace.foldl step ({} : State)

def lostReply := [consume, commit, reply, lose, hubCrash, recover, consume, commit, reply]
example : (run lostReply).issues = 1 ∧ (run lostReply).packet = false := by decide

-- Deliberate fault. Reconstructing the authority to reply from the log
-- lets the same trace issue a second usable receipt.
def mutant := lostReply.foldl (transition true) ({} : State)
example : mutant.issues = 2 ∧ mutant.packet = true := by decide

def successful := [consume, commit, reply, recordHandoff, launch]
example : (run successful).launches = 1 := by decide
example : (run [consume, hubCrash, recover, commit, reply]).applied = true ∧
          (run [consume, hubCrash, recover, commit, reply]).issues = 0 := by decide
example : (run [consume, commit, reply, recordHandoff, hostCrash, launch]).launches = 0 :=
  by decide

example : (run [consume, commit, hostCrash, reply, recordHandoff, launch]).launches = 0 :=
  by decide

def Safe (s : State) : Prop :=
  s.issues ≤ 1 ∧ s.launches ≤ s.issues ∧
  (s.issues > 0 → s.logged = true ∧ s.original = false) ∧
  (s.original = true → s.logged = true) ∧
  (s.packet = true → s.issues > 0) ∧
  (s.ready = true → s.spent = true ∧ s.launches = 0) ∧
  (s.spent = true → s.issues > 0) ∧
  (s.launches > 0 → s.spent = true)

theorem initial : Safe {} := by simp [Safe]

theorem preserves (s : State) (e : Event) (h : Safe s) : Safe (step s e) := by
  cases e <;> simp [Safe, step, transition] at * <;> grind

theorem anyTrace (trace : List Event) :
    (run trace).launches ≤ (run trace).issues ∧ (run trace).issues ≤ 1 := by
  have invariant (events : List Event) (start : State) (h : Safe start) :
      Safe (events.foldl step start) := by
    induction events generalizing start with
    | nil => exact h
    | cons e rest ih => exact ih _ (preserves start e h)
  have ok := invariant trace {} initial
  exact ⟨ok.2.1, ok.1⟩

-- Even if the crash preceded the first reply, no suffix can issue one
-- from the recovered decision. An existing in-flight packet is separate.
theorem noRegrant (s : State) (logged : s.logged = true) (suffix : List Event) :
    (suffix.foldl step (step s recover)).issues = s.issues := by
  have closed (events : List Event) (start : State) (hl : start.logged = true)
      (ho : start.original = false) :
      (events.foldl step start).issues = start.issues := by
    induction events generalizing start with
    | nil => rfl
    | cons e rest ih =>
      have keep : (step start e).logged = true ∧ (step start e).original = false ∧
          (step start e).issues = start.issues := by
        cases e <;> simp [step, transition, hl, ho] <;> grind
      exact (ih _ keep.1 keep.2.1).trans keep.2.2
  exact closed suffix (step s recover) logged rfl

#print axioms anyTrace
#print axioms noRegrant
end HubAdmission
