import JigFormal.HubAdmission.Model

/-!
# Named histories and negative controls for the hub admission model

Each scenario is a concrete history over hosts 1 and 2, attempts 1 and 2,
reservations 0 and 1 and invocations 7 and 8. The examples below check
what the real transition decides, and the vector generator replays the
same histories into `formal/vectors/hub-admission.json`.

The negative controls run a history through a deliberately faulty
transition (`Fault`) and show it reaching a state `Safe` forbids, while the
real transition refuses the step that would get there.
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
    consume is refused; a fresh request under revision 2 is admitted. -/
def staleGrantRace : List Event :=
  [claim 1 1 1, reserve 1 1 1, grantRevoke 1, grantIssue 1, consume 0 7,
   release 1, claim 2 1 2, reserve 2 1 2, consume 1 8]

/-- `host.hello` advances the incarnation; a consume and a renewal from the
    previous incarnation are refused. -/
def incarnationFence : List Event :=
  [claim 1 1 1, reserve 1 1 1, hostHello 1, consume 0 7, renew 1]

/-- While the restore fence is closed the consume is refused; once it opens
    the same consume is admitted. -/
def quarantine : List Event :=
  [claim 1 1 1, reserve 1 1 1, restoreFence, consume 0 7, restoreOpen, consume 0 7]

/-- A rival attempt cannot claim the held lease, and two invocations racing
    to consume one reservation leave only the first admitted. -/
def competingAttempts : List Event :=
  [claim 1 1 1, claim 2 2 1, reserve 1 1 1, consume 0 7, consume 0 8]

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

/-- The host crashes after the handoff and escalates. The host route cannot
    claim an operator resolution, releasing the lease keeps exclusivity, an
    administrator without both exclusion proofs is refused, and with both
    the effect settles and the rival may claim. -/
def escalateOperatorResolution : List Event :=
  [claim 1 1 1, reserve 1 1 1, consume 0 7, reply 0, recordHandoff 0, launch 0,
   hostCrash 1, escalate 0 7, reconcile 0 7 1 .operatorResolved, release 1, claim 2 2 1,
   adminResolve 0 (.absent true false), adminResolve 0 (.absent true true), claim 2 2 1]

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
  , ("incarnation_fence", incarnationFence)
  , ("quarantine", quarantine)
  , ("competing_attempts", competingAttempts)
  , ("rival_after_lease_expiry", rivalAfterLeaseExpiry)
  , ("uncertain_bare_read", uncertainBareRead)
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

example : lastDecision {} (incarnationFence.take 4) = .refused .incarnationFenced ∧
    lastDecision {} incarnationFence = .refused .incarnationFenced := by decide

example : lastDecision {} (quarantine.take 4) = .refused .quarantineActive ∧
    lastDecision {} quarantine = .admitted 7 := by decide

example : lastDecision {} (competingAttempts.take 2) = .refused .exclusivityHeld ∧
    lastDecision {} competingAttempts = .refused .alreadyConsumed ∧
    (run competingAttempts).invocation 0 = some 7 := by decide

example : lastDecision {} rivalAfterLeaseExpiry = .refused .exclusivityHeld := by decide

example : lastDecision {} (uncertainBareRead.take 8) = .refused .reconciliationProofInvalid ∧
    (run uncertainBareRead).phase 0 = .possiblySent ∧
    lastDecision {} uncertainBareRead = .refused .exclusivityHeld := by decide

example : lastDecision {} (escalateOperatorResolution.take 9) = .refused .invalidRequest ∧
    lastDecision {} (escalateOperatorResolution.take 10) = .released true ∧
    lastDecision {} (escalateOperatorResolution.take 11) = .refused .exclusivityHeld ∧
    lastDecision {} (escalateOperatorResolution.take 12) =
      .refused .reconciliationProofInvalid ∧
    (run escalateOperatorResolution).phase 0 = .settled .operatorAbsent ∧
    lastDecision {} escalateOperatorResolution = .claimed := by decide

example : lastDecision {} (lateResultOlderAttempt.take 14) =
      .refused .reconciliationProofInvalid ∧
    (run lateResultOlderAttempt).phase 1 = .settled .confirmedApplied := by decide

/-! ## Negative controls -/

/-- Checking only that some grant is enabled admits the stale consume, and
    the admission fails its audit. -/
example : lastDecision { anyGrant := true } (staleGrantRace.take 5) = .admitted 7 ∧
    (runWith { anyGrant := true } (staleGrantRace.take 5)).auditOk 0 = false := by decide

/-- Letting a rival claim once the lease is gone, while a send is
    unresolved, gives the lease to attempt 2 while attempt 1's effect still
    holds exclusivity: two holders. -/
example :
    let s := runWith { rivalAfterExpiry := true } rivalAfterLeaseExpiry
    s.lease.map Lease.attempt = some 2 ∧ s.phase 0 = .possiblySent ∧ s.resAttempt 0 = 1 := by
  decide

/-- Restoring the right to answer on recovery issues a second usable receipt
    on the same lost-reply history. -/
example : (runWith { regrantOnRecover := true } lostReplyCrashRecover).issues 0 = 2 ∧
    (run lostReplyCrashRecover).issues 0 = 1 := by decide

/-- Settling from a bare absence read records an absent outcome for a
    handed-off, launched and unfenced effect, and frees the rival claim. -/
example :
    let s := runWith { bareReadSettles := true } uncertainBareRead
    s.phase 0 = .settled .absentByFence ∧ s.handoffs 0 = 1 ∧ s.launches 0 = 1 ∧
      s.fenced 0 = false ∧ lastDecision { bareReadSettles := true } uncertainBareRead = .claimed := by
  decide

end JigFormal.HubAdmission.Scenarios
