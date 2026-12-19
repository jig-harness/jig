import JigFormal.Obligation
import JigFormal.DrivePr.LeaseFencing

open JigFormal.DrivePr.LeaseFencing

def deadVerdictExpected : Prop :=
  ∀ (exp : Option Nat) (now : Nat), isStale exp now (some .dead) = true

def obligations : List Obligation := [
  { property := `JigFormal.DrivePr.LeaseFencing.dead_verdict_always_stale
    expected := `deadVerdictExpected
    assumptions := [`propext]
    dependencies := [`JigFormal.DrivePr.LeaseFencing.isStale,
                     `JigFormal.DrivePr.LeaseFencing.LivenessVerdict,
                     `JigFormal.DrivePr.LeaseFencing.LivenessVerdict.dead]
    retirements := [] }
]
