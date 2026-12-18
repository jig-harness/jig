import JigFormal.HubAdmission.Model

/-!
# Named histories and negative controls for the hub admission model

Each scenario is a concrete history over hosts 1 and 2, attempts 1 and 2,
reservations 0 and 1 and invocations 7 and 8. The examples below check
what the real transition decides, and the vector generator replays the
same histories into `formal/vectors/hub-admission.json`.

The negative controls run a history through a deliberately faulty
transition (`Fault`) and show the reached state breaks `ResInv` or the
one-holder rule, while the real transition refuses the step that would get
there.
-/

namespace JigFormal.HubAdmission.Scenarios

open JigFormal.HubAdmission.Model
open Event

/-- Fold a history over a transition that may carry a fault. -/
def runWith (f : Fault) (trace : List Event) : State :=
  trace.foldl (fun s e => (stepWith f s e).1) init

/-- The decision of the last event in a history. -/
def lastDecision (f : Fault) (trace : List Event) : Decision :=
  match trace.reverse with
  | [] => .ack
  | e :: rest => (stepWith f (runWith f rest.reverse) e).2

/-! ## Scenarios -/

/-- Claim, reserve, consume, receive the receipt, record the handoff, launch
    once, settle as applied, release, and let the next attempt claim. -/
def successfulLaunch : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, recordHandoff 0, launch 0,
   reconcile 0 7 1 .confirmedApplied, release 1, claim 2 1 1]

/-- The receipt is lost, the hub crashes and recovers, and a replayed
    consume is refused. The host burns the unused invocation and settles
    it absent with the burn attestation. -/
def lostReplyCrashRecover : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, loseReply 0, hubCrash, recover,
   consume 0 8, reply 0, burn 0, recordHandoff 0, reconcile 0 7 1 .localBurnAttestation]

/-- One receipt arrives twice: the second handoff and the second launch are
    refused. -/
def duplicateReceipt : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, recordHandoff 0, recordHandoff 0,
   launch 0, launch 0]

/-- The six-step stale-grant race: a reservation checked under revision 1
    is consumed after revocation and a regrant at revision 2. The stale
    consume is refused; a fresh claim and request under revision 2 is
    admitted. -/
def staleGrantRace : List Event :=
  [claim 1 1 1, reserve 1 1 1, grantRevoke 1, grantIssue 1, consume 0 7,
   claim 2 1 2, reserve 2 1 2, consume 1 8]

/-- A revocation drops the lease claimed under the old revision, so a
    reservation under the regranted revision cannot ride on it. -/
def revokedLeaseCannotReserve : List Event :=
  [claim 1 1 1, grantRevoke 1, grantIssue 1, reserve 1 1 2, consume 0 7]

/-- A reservation made under a released lease is not revived by a new claim
    that reuses the attempt number: the new lease has a new identifier. -/
def reclaimedAttemptNumber : List Event :=
  [claim 1 1 1, reserve 1 1 1, release 1, claim 1 2 1, consume 0 7]

/-- A higher revision is enabled while the lease and reservation checked
    under the old one are still live; the consume is refused. -/
def widenedGrantLiveLease : List Event :=
  [claim 1 1 1, reserve 1 1 1, grantIssue 1, consume 0 7]

/-- `host.hello` advances the incarnation; a consume and a renewal from the
    previous incarnation are refused. -/
def incarnationFence : List Event :=
  [claim 1 1 1, reserve 1 1 1, hostHello 1, consume 0 7, renew 1]

/-- While the restore fence is closed the consume is refused; once it opens
    the same consume is admitted. -/
def quarantine : List Event :=
  [claim 1 1 1, reserve 1 1 1, restoreFence, consume 0 7, restoreOpen, consume 0 7]

/-- A rival attempt cannot claim the held lease, and of two invocations racing
    to consume one reservation only the first is admitted. -/
def competingAttempts : List Event :=
  [claim 1 1 1, claim 2 2 1, reserve 1 1 1, consume 0 7, consume 0 8]

/-- One attempt reserves twice; the second consume is refused while the
    first effect is unsettled. -/
def twoEffectsOneAttempt : List Event :=
  [claim 1 1 1, reserve 1 1 1, reserve 1 1 1, consume 0 7, consume 1 8]

/-- The holder's lease expires while its handed-off send is unresolved. A
    rival claim is still refused. -/
def rivalAfterLeaseExpiry : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, recordHandoff 0, launch 0,
   expire, claim 2 2 1]

/-- A handed-off effect stays uncertain: a bare absence read is refused and
    the rival claim with it. -/
def uncertainBareRead : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, recordHandoff 0, launch 0,
   expire, reconcile 0 7 1 .bareAbsenceRead, claim 2 2 1]

/-- A runtime fence placed after the launch ran cannot settle the effect as
    absent. -/
def runtimeFenceAfterLaunch : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, recordHandoff 0, launch 0,
   runtimeFence 0, reconcile 0 7 1 .runtimeFence]

/-- A runtime fence placed before the continuation ran bars the launch and
    settles the effect as absent. -/
def runtimeFenceBeforeLaunch : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, recordHandoff 0, runtimeFence 0,
   launch 0, reconcile 0 7 1 .runtimeFence]

/-- The host crashes after the handoff and escalates. The host route cannot
    claim an operator resolution and releasing the lease keeps exclusivity.
    An administrator is refused until both a sender exclusion and a
    destination exclusion are verified; then the effect settles and the
    rival may claim. -/
def escalateOperatorResolution : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, recordHandoff 0, launch 0,
   hostCrash 1, escalate 0 7, reconcile 0 7 1 .operatorResolved, release 1, claim 2 2 1,
   adminResolve 0 .absent, senderExclude 0, adminResolve 0 .absent, destinationExclude 0,
   adminResolve 0 .absent, claim 2 2 1]

/-- Attempt 1 settles and releases; attempt 2 takes over. A late result
    bound to attempt 1's invocation cannot settle attempt 2's effect. -/
def lateResultOlderAttempt : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, burn 0,
   reconcile 0 7 1 .localBurnAttestation, release 1, claim 2 1 1, reserve 2 1 1,
   consume 1 8, reply 1, recordHandoff 1, launch 1, reconcile 1 7 1 .confirmedApplied,
   reconcile 1 8 2 .confirmedApplied]

/-- Every named history, in the order the vectors list them. -/
def all : List (String × List Event) :=
  [ ("successful_launch", successfulLaunch)
  , ("lost_reply_crash_recover", lostReplyCrashRecover)
  , ("duplicate_receipt", duplicateReceipt)
  , ("stale_grant_race", staleGrantRace)
  , ("revoked_lease_cannot_reserve", revokedLeaseCannotReserve)
  , ("reclaimed_attempt_number", reclaimedAttemptNumber)
  , ("widened_grant_live_lease", widenedGrantLiveLease)
  , ("incarnation_fence", incarnationFence)
  , ("quarantine", quarantine)
  , ("competing_attempts", competingAttempts)
  , ("two_effects_one_attempt", twoEffectsOneAttempt)
  , ("rival_after_lease_expiry", rivalAfterLeaseExpiry)
  , ("uncertain_bare_read", uncertainBareRead)
  , ("runtime_fence_after_launch", runtimeFenceAfterLaunch)
  , ("runtime_fence_before_launch", runtimeFenceBeforeLaunch)
  , ("escalate_operator_resolution", escalateOperatorResolution)
  , ("late_result_older_attempt", lateResultOlderAttempt) ]

/-! ## What the real transition decides -/

example : (run successfulLaunch).launches 0 = 1 ∧
    (run successfulLaunch).phase 0 = .settled .confirmedApplied ∧
    lastDecision {} successfulLaunch = .claimed := by decide

example : (run lostReplyCrashRecover).issues 0 = 1 ∧
    (run lostReplyCrashRecover).handoffs 0 = 0 ∧
    (run lostReplyCrashRecover).phase 0 = .settled .absentByBurn := by decide

example : (run duplicateReceipt).handoffs 0 = 1 ∧ (run duplicateReceipt).launches 0 = 1 := by
  decide

example : lastDecision {} (staleGrantRace.take 5) = .refused .grantStale ∧
    (run (staleGrantRace.take 5)).phase 0 = .reserved ∧
    lastDecision {} staleGrantRace = .admitted 8 := by decide

example : lastDecision {} (revokedLeaseCannotReserve.take 4) = .refused .leaseLost ∧
    lastDecision {} revokedLeaseCannotReserve = .refused .invalidRequest := by decide

example : lastDecision {} reclaimedAttemptNumber = .refused .leaseLost ∧
    (run reclaimedAttemptNumber).phase 0 = .reserved := by decide

example : lastDecision {} widenedGrantLiveLease = .refused .grantStale := by decide

example : lastDecision {} (incarnationFence.take 4) = .refused .incarnationFenced ∧
    lastDecision {} incarnationFence = .refused .incarnationFenced := by decide

example : lastDecision {} (quarantine.take 4) = .refused .quarantineActive ∧
    lastDecision {} quarantine = .admitted 7 := by decide

example : lastDecision {} (competingAttempts.take 2) = .refused .exclusivityHeld ∧
    lastDecision {} competingAttempts = .refused .alreadyConsumed ∧
    (run competingAttempts).invocation 0 = some 7 := by decide

example : lastDecision {} twoEffectsOneAttempt = .refused .exclusivityHeld ∧
    (run twoEffectsOneAttempt).phase 1 = .reserved := by decide

example : lastDecision {} rivalAfterLeaseExpiry = .refused .exclusivityHeld := by decide

example : lastDecision {} (uncertainBareRead.take 8) = .refused .reconciliationProofInvalid ∧
    (run uncertainBareRead).phase 0 = .possiblySent ∧
    lastDecision {} uncertainBareRead = .refused .exclusivityHeld := by decide

example : lastDecision {} runtimeFenceAfterLaunch = .refused .reconciliationProofInvalid ∧
    (run runtimeFenceAfterLaunch).phase 0 = .possiblySent := by decide

example : lastDecision {} (runtimeFenceBeforeLaunch.take 7) = .refused .noContinuation ∧
    (run runtimeFenceBeforeLaunch).phase 0 = .settled .absentByFence ∧
    (run runtimeFenceBeforeLaunch).launches 0 = 0 := by decide

example : lastDecision {} (escalateOperatorResolution.take 9) = .refused .invalidRequest ∧
    lastDecision {} (escalateOperatorResolution.take 10) = .released true ∧
    lastDecision {} (escalateOperatorResolution.take 11) = .refused .exclusivityHeld ∧
    lastDecision {} (escalateOperatorResolution.take 12) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} (escalateOperatorResolution.take 14) =
      .refused .reconciliationProofInvalid ∧
    (run escalateOperatorResolution).phase 0 = .settled .operatorAbsent ∧
    lastDecision {} escalateOperatorResolution = .claimed := by decide

example : lastDecision {} (lateResultOlderAttempt.take 14) =
      .refused .reconciliationProofInvalid ∧
    (run lateResultOlderAttempt).phase 1 = .settled .confirmedApplied := by decide

/-! ## Negative controls -/

/-- Checking only that some grant is enabled admits the consume checked under
    the superseded revision, and the admission breaks `ResInv`'s audit
    clause. -/
example : lastDecision { anyGrant := true } widenedGrantLiveLease = .admitted 7 ∧
    ¬ ResInv (runWith { anyGrant := true } widenedGrantLiveLease) 0 := by
  refine ⟨by decide, fun h => ?_⟩
  have := (h.2.2.2.2.2.2.2.2.2.1 (by decide)).1
  revert this
  decide

/-- Letting a rival claim once the lease is gone, while a send is
    unresolved, gives attempt 2 the lease while attempt 1's effect still
    holds exclusivity: two holders. -/
example :
    let s := runWith { rivalAfterExpiry := true } rivalAfterLeaseExpiry
    Holds s 2 ∧ Holds s 1 := by
  exact ⟨Or.inl (by decide), Or.inr ⟨0, by decide, by decide⟩⟩

/-- Restoring the right to answer on recovery issues a second usable receipt
    on the same lost-reply history, breaking `ResInv`. -/
example : ¬ ResInv (runWith { regrantOnRecover := true } lostReplyCrashRecover) 0 ∧
    (run lostReplyCrashRecover).issues 0 = 1 := by
  refine ⟨fun h => ?_, by decide⟩
  have := h.2.1
  revert this
  decide

/-- Settling from a bare absence read records an absent outcome for a
    launched and unfenced effect, breaking `ResInv`, and frees the rival
    claim. -/
example : ¬ ResInv (runWith { bareReadSettles := true } uncertainBareRead) 0 ∧
    lastDecision { bareReadSettles := true } uncertainBareRead = .claimed := by
  refine ⟨fun h => ?_, by decide⟩
  have := (h.2.2.2.2.2.2.2.2.2.2.2.2.1 (by decide)).1
  revert this
  decide

end JigFormal.HubAdmission.Scenarios
