import JigFormal.HubAdmission.Vectors

/-! Host revocation acts on every target the host holds. The admission
    model follows one shared target, so apply its phases pointwise across
    independent targets. Disabling a grant alone remains a separate event. -/
namespace JigFormal.HubAdmission.Revocation

open JigFormal.Json
open JigFormal.HubAdmission.Model

def revoke : Phase → Phase
  | .reserved | .possiblyStarted | .possiblySent | .running => .escalated
  | p => p

theorem revoke_idempotent (p : Phase) : revoke (revoke p) = revoke p := by
  cases p <;> rfl

/-- The administrator has verified the outcome of this target. -/
def resolve (outcome : Outcome) : Phase → Phase
  | .escalated => .settled outcome
  | p => p

def status (p : Phase) : String :=
  match p with
  | .settled .operatorAbsent | .settled .operatorApplied => "operator-resolved"
  | _ => (Vectors.phaseFields p).1

def snapshot (a b : Phase) : String :=
  jsonList [jsonEscape (status a), jsonEscape (status b)]

def emitJson : String :=
  let a := Phase.reserved
  let b := Phase.possiblyStarted
  let a' := revoke a
  let b' := revoke b
  let resolved := resolve .operatorAbsent a'
  jsonObj
    [ ("initial", snapshot a b)
    , ("revoked", snapshot a' b')
    , ("firstResolved", snapshot resolved b')
    , ("bothResolved", snapshot resolved (resolve .operatorApplied b')) ]

end JigFormal.HubAdmission.Revocation
