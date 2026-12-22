import JigFormal.HubAdmission.Model

/-!
# Named histories and negative controls for the hub admission model

Each scenario is a concrete history over hosts 1, 2 and 3, attempts 1 and 2,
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
    once, report start evidence, settle as applied on the exit evidence,
    release, and let the next attempt claim. -/
def successfulLaunch : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0, launch 0,
   reconcile 0 7 1 .launchStarted, reconcile 0 7 1 .launchExited, release 0 1 1,
   claim 2 1 1]

/-- The receipt is lost, the hub crashes and recovers, and a replayed
    consume is refused. The host burns the unused invocation and settles
    it absent with the burn attestation. -/
def lostReplyCrashRecover : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, loseReply 0, hubCrash, recover,
   consume 0 8, reply 0, burn 0 7, recordHandoff 0, reconcile 0 7 1 .localBurnAttestation]

/-- One receipt arrives twice: the second handoff and the second launch are
    refused. -/
def duplicateReceipt : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0, recordHandoff 0,
   launch 0, launch 0]

/-- The six-step stale-grant race: a reservation checked under revision 1
    is consumed after revocation and a regrant at revision 2. The stale
    consume is refused; a fresh claim and request under revision 2 is
    admitted. -/
def staleGrantRace : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, grantRevoke 1, grantIssue 1, consume 0 7,
   claim 2 1 2, reserve 2 1 2 .launch, consume 1 8]

/-- A revocation drops the lease claimed under the old revision, so a
    reservation under the regranted revision cannot ride on it. -/
def revokedLeaseCannotReserve : List Event :=
  [claim 1 1 1, grantRevoke 1, grantIssue 1, reserve 1 1 2 .launch, consume 0 7]

/-- A reservation under a widened grant is refused while the lease still
    carries the superseded revision. -/
def reserveUnderWidenedGrant : List Event :=
  [claim 1 1 1, grantIssue 1, reserve 1 1 2 .launch, consume 0 7]

/-- A reservation made under a released lease is not revived by a new claim
    that reuses the attempt number: the new lease has a new identifier, so a
    delayed release or renewal under the old one is refused. -/
def reclaimedAttemptNumber : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, release 0 1 1, claim 1 2 1, renew 1 1 1 0,
   release 0 1 1, consume 0 7]

/-- A higher revision is enabled while the lease and reservation checked
    under the old one are still live; the consume is refused. -/
def widenedGrantLiveLease : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, grantIssue 1, consume 0 7]

/-- `host.hello` advances the incarnation; a consume, a renewal and a
    release from the previous incarnation are refused. -/
def incarnationFence : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, hostHello 1, consume 0 7, renew 1 1 1 0,
   release 0 1 1]

/-- While the restore fence is closed the consume is refused. Opening is
    refused while the reservation has no durable disposition; once it is
    abandoned and the lease released, the fence opens and a fresh claim and
    consume are admitted. -/
def quarantine : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, restoreFence, consume 0 7, restoreOpen,
   abandon 0, release 0 1 1, restoreOpen, claim 2 1 1, reserve 2 1 1 .launch,
   consume 1 8]

/-- Opening the restore fence while a reservation is still outstanding is
    refused `recovery-paused`; after abandoning it and releasing the lease,
    the fence opens. -/
def prematureRestoreOpen : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, restoreFence, restoreOpen, abandon 0,
   release 0 1 1, restoreOpen]

/-- A rival attempt cannot claim the held lease, and of two invocations racing
    to consume one reservation only the first is admitted. -/
def competingAttempts : List Event :=
  [claim 1 1 1, claim 2 2 1, reserve 1 1 1 .launch, consume 0 7, consume 0 8]

/-- One attempt reserves twice; the second reservation is refused while the
    first still holds provisional exclusivity, and a consume for it is
    refused. -/
def twoEffectsOneAttempt : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, reserve 1 1 1 .launch, consume 0 7,
   consume 1 8]

/-- A second reservation is refused while an admitted effect is unsettled. -/
def reserveAfterConsume : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reserve 1 1 1 .launch]

/-- The holder's lease expires while its handed-off send is unresolved. A
    rival claim is still refused. -/
def rivalAfterLeaseExpiry : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0, launch 0,
   expire, claim 2 2 1]

/-- A handed-off effect stays uncertain: a bare absence read is refused and
    the rival claim with it. -/
def uncertainBareRead : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0, launch 0,
   expire, reconcile 0 7 1 .bareAbsenceRead, claim 2 2 1]

/-- A runtime fence placed after the launch ran cannot settle the effect as
    absent. -/
def runtimeFenceAfterLaunch : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0, launch 0,
   runtimeFence 0 7, reconcile 0 7 1 .runtimeFence]

/-- A runtime fence placed before the continuation ran bars the launch and
    settles the effect as absent. -/
def runtimeFenceBeforeLaunch : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0,
   runtimeFence 0 7, launch 0, reconcile 0 7 1 .runtimeFence]

/-- The host crashes after the handoff and escalates. The host route cannot
    claim an operator resolution and releasing the lease keeps exclusivity.
    An administrator is refused until a sender exclusion, a destination
    exclusion and authoritative absence are each verified; then the external
    write settles and the rival may claim. -/
def escalateOperatorResolution : List Event :=
  [claim 1 1 1, reserve 1 1 1 .externalWrite, consume 0 7, reply 0, recordHandoff 0,
   hostCrash 1, escalate 0 7, reconcile 0 7 1 .operatorResolved, release 0 1 1,
   claim 2 2 1, adminResolve 0 .absent, senderExclude 0 7, adminResolve 0 .absent,
   destinationExclude 0 7, adminResolve 0 .absent, confirmAuthoritativeAbsent 0 7,
   adminResolve 0 .absent, claim 2 2 1]

/-- The hub records the unconditionally started launch as `possibly-started`.
    Start evidence offered before the call is refused, exit evidence before
    start evidence is refused, and the launch reaches `running` only on
    accepted start evidence and settles on its exit evidence. -/
def launchStartedEvidence : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0,
   reconcile 0 7 1 .launchStarted, launch 0, reconcile 0 7 1 .launchExited,
   reconcile 0 7 1 .launchStarted, reconcile 0 7 1 .launchExited, release 0 1 1]

/-- A launch that already ran cannot be classified absent: authoritative
    absence confirmation and an administrator's absent decision are both
    refused after the recorded launch. -/
def postLaunchAbsentRefused : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0, launch 0,
   senderExclude 0 7, destinationExclude 0 7, confirmAuthoritativeAbsent 0 7,
   escalate 0 7, adminResolve 0 .absent]

/-- The host crashes after its runtime call and before reporting start
    evidence. The launch stays `possibly-started`, its exit evidence is
    refused, and it escalates without ever reaching `running`. -/
def launchStartedReportLost : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0, launch 0,
   hostCrash 1, reconcile 0 7 1 .launchExited, escalate 0 7]

/-- Attempt 1 settles and releases; attempt 2 takes over. A late result
    bound to attempt 1's invocation cannot settle attempt 2's effect. -/
def lateResultOlderAttempt : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, burn 0 7,
   reconcile 0 7 1 .localBurnAttestation, release 0 1 1, claim 2 1 1,
   reserve 2 1 1 .launch, consume 1 8, reply 1, recordHandoff 1, launch 1,
   reconcile 1 8 2 .launchStarted, reconcile 1 7 1 .launchExited,
   reconcile 1 8 2 .launchExited]

/-- An external write settles as applied on its typed applied proof. -/
def externalWriteApplied : List Event :=
  [claim 1 1 1, reserve 1 1 1 .externalWrite, consume 0 7, reply 0, recordHandoff 0,
   reconcile 0 7 1 .confirmedApplied, release 0 1 1, claim 2 1 1]

/-- A handed-off external write refuses runtime-fence evidence, refuses a
    destination fence without authoritative absence, and settles absent on
    both a verified destination exclusion and authoritative absence. -/
def externalWriteDestinationFence : List Event :=
  [claim 1 1 1, reserve 1 1 1 .externalWrite, consume 0 7, reply 0, recordHandoff 0,
   runtimeFence 0 7, reconcile 0 7 1 .runtimeFence, destinationExclude 0 7,
   reconcile 0 7 1 .destinationFenced, confirmAuthoritativeAbsent 0 7,
   reconcile 0 7 1 .destinationFenced, release 0 1 1]

/-- A launch on host 3 completes and releases, so the emitted host list is
    derived from the trace rather than fixed to hosts 1 and 2. -/
def thirdHostLaunch : List Event :=
  [claim 1 3 1, reserve 1 3 1 .launch, consume 0 7, reply 0, recordHandoff 0, launch 0,
   reconcile 0 7 1 .launchStarted, reconcile 0 7 1 .launchExited, release 0 3 1]

/-- The holder's grant is revoked before it reserves anything. The revocation
    drops the lease, so a rival on another host may claim. -/
def claimAfterRevocation : List Event :=
  [claim 1 1 1, grantRevoke 1, claim 2 2 1]

/-- The holder's lease expires before it reserves anything, so a rival on
    another host may claim. -/
def claimAfterExpiry : List Event :=
  [claim 1 1 1, expire, claim 2 2 1]

/-- The host burns its unused invocation and its grant is then revoked. The
    burn attestation still settles the admitted effect as absent. -/
def settleAfterRevocation : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, burn 0 7, grantRevoke 1,
   reconcile 0 7 1 .localBurnAttestation]

/-- The host is granted access again after the revocation and settles the
    effect it burned before. -/
def settleAfterRegrant : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, burn 0 7, grantRevoke 1,
   grantIssue 1, reconcile 0 7 1 .localBurnAttestation]

/-- An effect escalates once; a second escalation is refused and the effect
    stays escalated. -/
def escalateTwice : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, escalate 0 7, escalate 0 7]

/-- An escalated external write refuses a bare absence read and still settles
    on its typed applied proof. -/
def escalatedThenApplied : List Event :=
  [claim 1 1 1, reserve 1 1 1 .externalWrite, consume 0 7, reply 0, recordHandoff 0,
   hostCrash 1, escalate 0 7, reconcile 0 7 1 .bareAbsenceRead,
   reconcile 0 7 1 .confirmedApplied, release 0 1 1, claim 2 1 1]

/-- A launch escalates before its runtime call. A burn is refused, and the
    runtime fence still settles it as absent. -/
def escalatedThenFenced : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0,
   hostCrash 1, escalate 0 7, reconcile 0 7 1 .localBurnAttestation,
   runtimeFence 0 7, reconcile 0 7 1 .runtimeFence]

/-- A burn attestation that names another attempt is refused; the same
    evidence under the reservation's own attempt settles it. -/
def reconcileWrongAttempt : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, burn 0 7,
   reconcile 0 7 2 .localBurnAttestation, reconcile 0 7 1 .localBurnAttestation]

/-- A burn settles the effect while the holder's lease is still live: the
    target stays with the holder, so a rival claim is refused. -/
def rivalAfterSettlementLiveLease : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, burn 0 7,
   reconcile 0 7 1 .localBurnAttestation, claim 2 2 1]

/-- The holder's grant is revoked while its effect is uncertain. The effect
    still escalates. -/
def escalateAfterRevocation : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, grantRevoke 1, escalate 0 7]

/-- The launch history the interleavings build on. -/
def baseLaunch : List Event :=
  [claim 1 1 1, reserve 1 1 1 .launch, consume 0 7, reply 0, recordHandoff 0, launch 0]

/-- The base launch history with `extra` inserted after its first `pos`
    events. -/
def interleave (pos : Nat) (extra : List Event) : List Event :=
  baseLaunch.take pos ++ extra ++ baseLaunch.drop pos

/-- One environment event (or pair) inserted into the base launch history
    after each of reserve, consume, reply and the handoff record. -/
def interleavings : List (String × List Event) :=
  [("expire", [expire]), ("revoke", [grantRevoke 1]), ("hub_crash", [hubCrash, recover]),
   ("host_crash", [hostCrash 1])].flatMap fun (what, extra) =>
    [("reserve", 2), ("consume", 3), ("reply", 4), ("handoff", 5)].map fun (after, pos) =>
      (s!"interleave_{what}_after_{after}", interleave pos extra)

/-- Every named history, in the order the vectors list them. -/
def all : List (String × List Event) :=
  [ ("successful_launch", successfulLaunch)
  , ("lost_reply_crash_recover", lostReplyCrashRecover)
  , ("duplicate_receipt", duplicateReceipt)
  , ("stale_grant_race", staleGrantRace)
  , ("revoked_lease_cannot_reserve", revokedLeaseCannotReserve)
  , ("reserve_under_widened_grant", reserveUnderWidenedGrant)
  , ("reclaimed_attempt_number", reclaimedAttemptNumber)
  , ("widened_grant_live_lease", widenedGrantLiveLease)
  , ("incarnation_fence", incarnationFence)
  , ("quarantine", quarantine)
  , ("premature_restore_open", prematureRestoreOpen)
  , ("competing_attempts", competingAttempts)
  , ("two_effects_one_attempt", twoEffectsOneAttempt)
  , ("reserve_after_consume", reserveAfterConsume)
  , ("rival_after_lease_expiry", rivalAfterLeaseExpiry)
  , ("uncertain_bare_read", uncertainBareRead)
  , ("runtime_fence_after_launch", runtimeFenceAfterLaunch)
  , ("runtime_fence_before_launch", runtimeFenceBeforeLaunch)
  , ("launch_started_evidence", launchStartedEvidence)
  , ("post_launch_absent_refused", postLaunchAbsentRefused)
  , ("launch_started_report_lost", launchStartedReportLost)
  , ("escalate_operator_resolution", escalateOperatorResolution)
  , ("late_result_older_attempt", lateResultOlderAttempt)
  , ("external_write_applied", externalWriteApplied)
  , ("external_write_destination_fence", externalWriteDestinationFence)
  , ("third_host_launch", thirdHostLaunch)
  , ("claim_after_revocation", claimAfterRevocation)
  , ("claim_after_expiry", claimAfterExpiry)
  , ("settle_after_revocation", settleAfterRevocation)
  , ("settle_after_regrant", settleAfterRegrant)
  , ("escalate_twice", escalateTwice)
  , ("reconcile_wrong_attempt", reconcileWrongAttempt)
  , ("rival_after_settlement_live_lease", rivalAfterSettlementLiveLease)
  , ("escalate_after_revocation", escalateAfterRevocation)
  , ("escalated_then_applied", escalatedThenApplied)
  , ("escalated_then_fenced", escalatedThenFenced) ] ++ interleavings

/-! ## What the real transition decides -/

example : (run successfulLaunch).launches 0 = 1 ∧
    (run successfulLaunch).phase 0 = .settled .confirmedApplied ∧
    lastDecision {} (successfulLaunch.take 6) = .launched ∧
    (run (successfulLaunch.take 6)).phase 0 = .possiblyStarted ∧
    lastDecision {} (successfulLaunch.take 7) = .launchStarted ∧
    (run (successfulLaunch.take 7)).phase 0 = .running ∧
    lastDecision {} successfulLaunch = .claimed := by decide

example : (run lostReplyCrashRecover).issues 0 = 1 ∧
    (run lostReplyCrashRecover).handoffs 0 = 0 ∧
    (run lostReplyCrashRecover).phase 0 = .settled .absentByBurn ∧
    lastDecision {} (lostReplyCrashRecover.take 8) = .refused .alreadyConsumed ∧
    lastDecision {} (lostReplyCrashRecover.take 9) = .refused .noReplyRight ∧
    lastDecision {} (lostReplyCrashRecover.take 10) = .burned ∧
    lastDecision {} (lostReplyCrashRecover.take 11) = .refused .receiptUnusable := by decide

example : (run duplicateReceipt).handoffs 0 = 1 ∧ (run duplicateReceipt).launches 0 = 1 ∧
    lastDecision {} (duplicateReceipt.take 6) = .refused .receiptUnusable ∧
    lastDecision {} (duplicateReceipt.take 7) = .launched ∧
    lastDecision {} duplicateReceipt = .refused .noContinuation := by decide

example : lastDecision {} (staleGrantRace.take 5) = .refused .grantStale ∧
    (run (staleGrantRace.take 5)).phase 0 = .reserved ∧
    lastDecision {} staleGrantRace = .admitted 8 := by decide

example : lastDecision {} (revokedLeaseCannotReserve.take 4) = .refused .leaseLost ∧
    lastDecision {} revokedLeaseCannotReserve = .refused .invalidRequest := by decide

example : lastDecision {} (reserveUnderWidenedGrant.take 3) = .refused .grantStale ∧
    lastDecision {} reserveUnderWidenedGrant = .refused .invalidRequest := by decide

example : lastDecision {} (reclaimedAttemptNumber.take 3) = .released false ∧
    lastDecision {} (reclaimedAttemptNumber.take 5) = .refused .leaseLost ∧
    lastDecision {} (reclaimedAttemptNumber.take 6) = .refused .notFound ∧
    lastDecision {} reclaimedAttemptNumber = .refused .leaseLost ∧
    (run reclaimedAttemptNumber).phase 0 = .reserved := by decide

example : lastDecision {} widenedGrantLiveLease = .refused .grantStale := by decide

example : lastDecision {} (incarnationFence.take 4) = .refused .incarnationFenced ∧
    lastDecision {} (incarnationFence.take 5) = .refused .incarnationFenced ∧
    lastDecision {} incarnationFence = .refused .incarnationFenced := by decide

example : lastDecision {} (quarantine.take 4) = .refused .quarantineActive ∧
    lastDecision {} (quarantine.take 5) = .refused .recoveryPaused ∧
    lastDecision {} (quarantine.take 6) = .abandoned ∧
    lastDecision {} (quarantine.take 7) = .released false ∧
    lastDecision {} (quarantine.take 8) = .ack ∧
    lastDecision {} quarantine = .admitted 8 := by decide

example : lastDecision {} (prematureRestoreOpen.take 4) = .refused .recoveryPaused ∧
    lastDecision {} prematureRestoreOpen = .ack := by decide

example : lastDecision {} (competingAttempts.take 2) = .refused .exclusivityHeld ∧
    lastDecision {} competingAttempts = .refused .alreadyConsumed ∧
    (run competingAttempts).invocation 0 = some 7 := by decide

example : lastDecision {} (twoEffectsOneAttempt.take 3) = .refused .exclusivityHeld ∧
    (run (twoEffectsOneAttempt.take 3)).phase 1 = .free ∧
    lastDecision {} twoEffectsOneAttempt = .refused .invalidRequest := by decide

example : lastDecision {} reserveAfterConsume = .refused .exclusivityHeld := by decide

example : lastDecision {} rivalAfterLeaseExpiry = .refused .exclusivityHeld := by decide

example : lastDecision {} (uncertainBareRead.take 8) = .refused .reconciliationProofInvalid ∧
    (run uncertainBareRead).phase 0 = .possiblyStarted ∧
    lastDecision {} uncertainBareRead = .refused .exclusivityHeld := by decide

example : lastDecision {} runtimeFenceAfterLaunch = .refused .reconciliationProofInvalid ∧
    (run runtimeFenceAfterLaunch).phase 0 = .possiblyStarted := by decide

example : lastDecision {} (runtimeFenceBeforeLaunch.take 7) = .refused .noContinuation ∧
    (run runtimeFenceBeforeLaunch).phase 0 = .settled .absentByFence ∧
    (run runtimeFenceBeforeLaunch).launches 0 = 0 := by decide

example : lastDecision {} (escalateOperatorResolution.take 8) = .refused .invalidRequest ∧
    lastDecision {} (escalateOperatorResolution.take 9) = .released true ∧
    lastDecision {} (escalateOperatorResolution.take 10) = .refused .exclusivityHeld ∧
    lastDecision {} (escalateOperatorResolution.take 11) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} (escalateOperatorResolution.take 13) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} (escalateOperatorResolution.take 15) =
      .refused .reconciliationProofInvalid ∧
    (run escalateOperatorResolution).phase 0 = .settled .operatorAbsent ∧
    lastDecision {} escalateOperatorResolution = .claimed := by decide

example : lastDecision {} (launchStartedEvidence.take 6) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} (launchStartedEvidence.take 7) = .launched ∧
    (run (launchStartedEvidence.take 7)).phase 0 = .possiblyStarted ∧
    lastDecision {} (launchStartedEvidence.take 8) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} (launchStartedEvidence.take 9) = .launchStarted ∧
    (run (launchStartedEvidence.take 9)).phase 0 = .running ∧
    (run launchStartedEvidence).phase 0 = .settled .confirmedApplied := by decide

example : lastDecision {} (postLaunchAbsentRefused.take 9) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} postLaunchAbsentRefused =
      .refused .reconciliationProofInvalid ∧
    (run postLaunchAbsentRefused).phase 0 = .escalated ∧
    (run postLaunchAbsentRefused).launches 0 = 1 := by decide

example : lastDecision {} (launchStartedReportLost.take 8) =
      .refused .reconciliationProofInvalid ∧
    (run launchStartedReportLost).phase 0 = .escalated ∧
    (run launchStartedReportLost).launches 0 = 1 := by decide

example : lastDecision {} (lateResultOlderAttempt.take 15) =
      .refused .reconciliationProofInvalid ∧
    (run lateResultOlderAttempt).phase 1 = .settled .confirmedApplied ∧
    lastDecision {} lateResultOlderAttempt = .settled .confirmedApplied := by decide

example : (run externalWriteApplied).phase 0 = .settled .confirmedApplied ∧
    (run externalWriteApplied).launches 0 = 0 ∧
    lastDecision {} externalWriteApplied = .claimed := by decide

example : lastDecision {} (externalWriteDestinationFence.take 6) =
      .refused .invalidRequest ∧
    lastDecision {} (externalWriteDestinationFence.take 7) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} (externalWriteDestinationFence.take 9) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} (externalWriteDestinationFence.take 11) =
      .settled .absentByDestination ∧
    lastDecision {} externalWriteDestinationFence = .released false := by decide

example : (run thirdHostLaunch).phase 0 = .settled .confirmedApplied ∧
    (run thirdHostLaunch).resHost 0 = 3 := by decide

example : lastDecision {} claimAfterRevocation = .claimed ∧
    lastDecision {} claimAfterExpiry = .claimed := by decide

example : lastDecision {} settleAfterRevocation = .settled .absentByBurn ∧
    lastDecision {} settleAfterRegrant = .settled .absentByBurn := by decide

example : lastDecision {} (escalateTwice.take 4) = .escalated ∧
    lastDecision {} escalateTwice = .refused .invalidRequest ∧
    (run escalateTwice).phase 0 = .escalated := by decide

example : lastDecision {} (escalatedThenApplied.take 8) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} (escalatedThenApplied.take 9) = .settled .confirmedApplied ∧
    lastDecision {} escalatedThenApplied = .claimed := by decide

example : lastDecision {} (escalatedThenFenced.take 8) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} escalatedThenFenced = .settled .absentByFence := by decide

example : lastDecision {} (reconcileWrongAttempt.take 5) =
      .refused .reconciliationProofInvalid ∧
    lastDecision {} reconcileWrongAttempt = .settled .absentByBurn := by decide

example : lastDecision {} (rivalAfterSettlementLiveLease.take 5) = .settled .absentByBurn ∧
    lastDecision {} rivalAfterSettlementLiveLease = .refused .exclusivityHeld := by decide

example : lastDecision {} escalateAfterRevocation = .escalated := by decide

/-- The lease expires after the reservation: the consume is refused. -/
example : lastDecision {} ((interleave 2 [expire]).take 4) = .refused .leaseLost := by decide

/-- The grant is revoked after the reservation: the consume is refused. -/
example : lastDecision {} ((interleave 2 [grantRevoke 1]).take 4) = .refused .grantStale := by
  decide

/-- The hub crashes after the consume: the reply has lost its right to answer. -/
example : lastDecision {} ((interleave 3 [hubCrash, recover]).take 6) = .refused .noReplyRight := by
  decide

/-- The host crashes after the handoff record: the launch has no continuation. -/
example : lastDecision {} (interleave 5 [hostCrash 1]) = .refused .noContinuation := by decide

/-! ## Negative controls -/

/-- Checking only that some grant is enabled admits the consume checked under
    the superseded revision, and the admission breaks `ResInv`'s audit
    clause. -/
example : lastDecision { anyGrant := true } widenedGrantLiveLease = .admitted 7 ∧
    ¬ ResInv (runWith { anyGrant := true } widenedGrantLiveLease) 0 := by
  refine ⟨by decide, fun h => ?_⟩
  have hc : ((runWith { anyGrant := true } widenedGrantLiveLease).phase 0).consumed = true :=
    by decide
  have ha : (runWith { anyGrant := true } widenedGrantLiveLease).auditOk 0 = false := by decide
  have had := (h.2.2.2.2.2.2.2.2.2.2.2.1 hc).1
  rw [ha] at had
  simp at had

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
  have hp : (runWith { bareReadSettles := true } uncertainBareRead).phase 0 =
      .settled .absentByFence := by decide
  have hf : (runWith { bareReadSettles := true } uncertainBareRead).fenced 0 = false := by decide
  unfold ResInv at h
  grind

end JigFormal.HubAdmission.Scenarios
