/-
  Typed example emitter for `JigFormal.HubAdmission.Model`.
  Replays every named history in `JigFormal.HubAdmission.Scenarios` through
  the real transition and records, for each step, the event with its
  catalog operation, the decision and a compact summary of the next state.
  The negative controls replay their histories through the faulty
  transitions, so a checker can show it catches each fault.
  There is no hub implementation yet; `tools/formal/hub-admission-vectors.test.ts`
  checks the recorded safety facts independently of Lean.
-/
import JigFormal.Json
import JigFormal.HubAdmission.Scenarios

namespace JigFormal.HubAdmission.Vectors

open JigFormal.Json
open JigFormal.HubAdmission.Model
open JigFormal.HubAdmission.Scenarios

private def str (s : String) : String := jsonEscape s

/-- The hosts one event names. -/
def eventHosts : Event → List Nat
  | .grantRevoke h | .grantIssue h | .hostHello h | .hostCrash h => [h]
  | .claim _ h _ | .reserve _ h _ _ => [h]
  | _ => []

def insertNat (x : Nat) : List Nat → List Nat
  | [] => [x]
  | y :: ys => if x < y then x :: y :: ys else y :: insertNat x ys

def sortNats : List Nat → List Nat
  | [] => []
  | x :: xs => insertNat x (sortNats xs)

def dedupNats : List Nat → List Nat
  | [] => []
  | x :: xs => if xs.contains x then dedupNats xs else x :: dedupNats xs

/-- The hosts a history mentions, sorted and deduplicated. -/
def hostList (trace : List Event) : List Nat :=
  dedupNats (sortNats (trace.flatMap eventHosts))

/-! ## Events -/

def evidenceCode : Evidence → String
  | .confirmedApplied => "confirmed-applied"
  | .definiteRefusal => "definite-refusal"
  | .launchStarted => "launch-started"
  | .launchExited => "launch-exited"
  | .localBurnAttestation => "local-burn-attestation"
  | .runtimeFence => "runtime-fence"
  | .destinationFenced => "destination-fenced-guarantee"
  | .bareAbsenceRead => "bare-absence-read"
  | .operatorResolved => "operator-resolved"

def kindCode : EffectKind → String
  | .launch => "launch"
  | .externalWrite => "external-write"

/-- The event's operation name, its catalog identifier (or `null` for a
    step no hub request carries) and its arguments. -/
def eventFields : Event → String × Option String × List (String × String)
  | .grantRevoke h => ("grant.revoke", some "OP-EFF-07", [("host", jsonNat h)])
  | .grantIssue h => ("grant.issue", some "OP-EFF-07", [("host", jsonNat h)])
  | .hostHello h => ("host.hello", some "OP-ID-06", [("host", jsonNat h)])
  | .restoreFence => ("restore.fence", none, [])
  | .restoreOpen => ("restore.open", none, [])
  | .claim a h v =>
    ("work.claim", some "OP-HOST-04",
      [("attempt", jsonNat a), ("host", jsonNat h), ("grantRevision", jsonNat v)])
  | .renew a h inc leaseId =>
    ("lease.renew", some "OP-HOST-05",
      [("attempt", jsonNat a), ("host", jsonNat h), ("incarnation", jsonNat inc),
       ("leaseId", jsonNat leaseId)])
  | .release leaseId h inc =>
    ("lease.release", some "OP-HOST-06",
      [("leaseId", jsonNat leaseId), ("host", jsonNat h), ("incarnation", jsonNat inc)])
  | .expire => ("lease.expire", none, [])
  | .reserve a h v kind =>
    ("effect.reserve", some "OP-EFF-01",
      [("attempt", jsonNat a), ("host", jsonNat h), ("grantRevision", jsonNat v),
       ("effectKind", str (kindCode kind))])
  | .consume r i =>
    ("effect.consume", some "OP-EFF-02", [("reservation", jsonNat r), ("invocation", jsonNat i)])
  | .reply r => ("effect.admitted", some "OP-EFF-02", [("reservation", jsonNat r)])
  | .loseReply r => ("network.lose-reply", none, [("reservation", jsonNat r)])
  | .hubCrash => ("hub.crash", none, [])
  | .recover => ("hub.recover", none, [])
  | .recordHandoff r => ("host.record-handoff", none, [("reservation", jsonNat r)])
  | .burn r i =>
    ("host.burn-unused", none, [("reservation", jsonNat r), ("invocation", jsonNat i)])
  | .hostCrash h => ("host.crash", none, [("host", jsonNat h)])
  | .launch r => ("host.launch", none, [("reservation", jsonNat r)])
  | .runtimeFence r i =>
    ("host.runtime-fence", none, [("reservation", jsonNat r), ("invocation", jsonNat i)])
  | .senderExclude r i =>
    ("hub.verify-sender-exclusion", none,
      [("reservation", jsonNat r), ("invocation", jsonNat i)])
  | .destinationExclude r i =>
    ("hub.verify-destination-exclusion", none,
      [("reservation", jsonNat r), ("invocation", jsonNat i)])
  | .confirmAuthoritativeAbsent r i =>
    ("hub.confirm-authoritative-absent", none,
      [("reservation", jsonNat r), ("invocation", jsonNat i)])
  | .confirmAuthoritativeApplied r i =>
    ("hub.confirm-authoritative-applied", none,
      [("reservation", jsonNat r), ("invocation", jsonNat i)])
  | .reconcile r i a ev =>
    ("effect.reconcile", some "OP-EFF-04",
      [("reservation", jsonNat r), ("invocation", jsonNat i), ("attempt", jsonNat a),
       ("evidence", str (evidenceCode ev))])
  | .escalate r i =>
    ("effect.escalate", some "OP-EFF-09", [("reservation", jsonNat r), ("invocation", jsonNat i)])
  | .abandon r => ("effect.abandon", some "OP-EFF-08", [("reservation", jsonNat r)])
  | .adminResolve r .applied =>
    ("admin.effect.resolve", some "OP-EFF-04",
      [("reservation", jsonNat r), ("decision", str "applied")])
  | .adminResolve r .absent =>
    ("admin.effect.resolve", some "OP-EFF-04",
      [("reservation", jsonNat r), ("decision", str "absent")])

def serializeEvent (e : Event) : String :=
  let (op, catalogId, args) := eventFields e
  jsonObj ([("op", str op), ("catalogId", jsonOpt str catalogId)] ++ args)

/-! ## Decisions -/

/-- The catalog state and settlement evidence an outcome records. -/
def outcomeFields : Outcome → String × String
  | .confirmedApplied => ("confirmed-applied", "confirmed-applied")
  | .definiteRefusal => ("definite-refusal", "definite-refusal")
  | .absentByBurn => ("confirmed-absent", "local-burn-attestation")
  | .absentByFence => ("confirmed-absent", "runtime-fence")
  | .absentByDestination => ("confirmed-absent", "destination-fenced-guarantee")
  | .operatorApplied => ("operator-resolved", "applied-evidence")
  | .operatorAbsent => ("operator-resolved", "sender-and-destination-exclusion")

def serializeDecision : Decision → String
  | .ack => jsonObj [("kind", str "ack")]
  | .claimed => jsonObj [("kind", str "claimed")]
  | .renewed => jsonObj [("kind", str "renewed")]
  | .released held => jsonObj [("kind", str "released"), ("exclusivityStillHeld", jsonBool held)]
  | .reserved r => jsonObj [("kind", str "reserved"), ("reservation", jsonNat r)]
  | .admitted i => jsonObj [("kind", str "admitted"), ("invocation", jsonNat i)]
  | .receiptIssued => jsonObj [("kind", str "receipt-issued")]
  | .handoffStarted => jsonObj [("kind", str "handoff-started")]
  | .launched => jsonObj [("kind", str "launched")]
  | .launchStarted => jsonObj [("kind", str "launch-started")]
  | .burned => jsonObj [("kind", str "burned-unused")]
  | .abandoned => jsonObj [("kind", str "abandoned")]
  | .settled o =>
    let (state, evidence) := outcomeFields o
    jsonObj [("kind", str "settled"), ("state", str state), ("evidence", str evidence)]
  | .escalated => jsonObj [("kind", str "escalated")]
  | .refused c =>
    jsonObj [("kind", str "refused"), ("code", str c.code), ("catalogCode", jsonBool c.catalog)]

/-! ## State summaries -/

def journalCode : Journal → String
  | .empty => "undecided"
  | .handoffStarted => "handoff-started"
  | .burnedUnused => "burned-unused"

def phaseFields : Phase → String × Option String
  | .free => ("free", none)
  | .reserved => ("reserved", none)
  | .abandoned => ("abandoned", none)
  | .possiblyStarted => ("possibly-started", none)
  | .possiblySent => ("possibly-sent", none)
  | .running => ("running", none)
  | .escalated => ("escalated", none)
  | .settled o => ((outcomeFields o).1, some (outcomeFields o).2)

def serializeReservation (s : State) (r : Nat) : String :=
  let (state, evidence) := phaseFields (s.phase r)
  jsonObj
    [ ("id", jsonNat r)
    , ("attempt", jsonNat (s.resAttempt r))
    , ("host", jsonNat (s.resHost r))
    , ("grantRevision", jsonNat (s.resRev r))
    , ("incarnation", jsonNat (s.resInc r))
    , ("lease", jsonNat (s.resLease r))
    , ("effectKind", str (kindCode (s.resKind r)))
    , ("state", str state)
    , ("evidence", jsonOpt str evidence)
    , ("invocation", jsonOpt jsonNat (s.invocation r))
    , ("auditOk", jsonBool (s.auditOk r))
    , ("replyRight", jsonBool (s.pending r))
    , ("ready", jsonBool (s.ready r))
    , ("dead", jsonBool (s.dead r))
    , ("receiptsIssued", jsonNat (s.issues r))
    , ("receiptInFlight", jsonBool (s.packet r))
    , ("journal", str (journalCode (s.journal r)))
    , ("fenced", jsonBool (s.fenced r))
    , ("senderExcluded", jsonBool (s.senderExcluded r))
    , ("destinationExcluded", jsonBool (s.destinationExcluded r))
    , ("authoritativeAbsent", jsonBool (s.authoritativeAbsent r))
    , ("authoritativeApplied", jsonBool (s.authoritativeApplied r))
    , ("handoffs", jsonNat (s.handoffs r))
    , ("launches", jsonNat (s.launches r)) ]

def serializeState (hosts : List Nat) (s : State) : String :=
  jsonObj
    [ ("hosts", jsonList (hosts.map fun h => jsonObj
        [ ("host", jsonNat h)
        , ("enabledRevision", jsonOpt jsonNat (s.grant h))
        , ("issuedRevision", jsonNat (s.issued h))
        , ("incarnation", jsonNat (s.incarnation h)) ]))
    , ("quarantine", jsonBool s.quarantine)
    , ("lease", jsonOpt (fun l => jsonObj
        [ ("id", jsonNat l.id)
        , ("attempt", jsonNat l.attempt)
        , ("host", jsonNat l.host)
        , ("incarnation", jsonNat l.inc)
        , ("grantRevision", jsonNat l.rev) ]) s.lease)
    , ("reservations", jsonList ((List.range s.next).map (serializeReservation s))) ]

/-! ## Scenarios -/

def serializeSteps (hosts : List Nat) (f : Fault) (trace : List Event) : String :=
  let rec go (s : State) : List Event → List String
    | [] => []
    | e :: rest =>
      let (s', d) := stepWith f s e
      jsonObj
        [ ("event", serializeEvent e)
        , ("decision", serializeDecision d)
        , ("state", serializeState hosts s') ] :: go s' rest
  jsonList (go init trace)

def serializeScenario (name : String) (trace : List Event) : String :=
  let hosts := hostList trace
  jsonObj
    [ ("name", str name)
    , ("initial", serializeState hosts init)
    , ("steps", serializeSteps hosts {} trace) ]

/-- Each negative control: its name, the fault, and the history it replays. -/
def controls : List (String × String × Fault × List Event) :=
  [ ("any_enabled_grant_admits_stale_consume", "anyGrant", { anyGrant := true },
      widenedGrantLiveLease)
  , ("rival_claims_after_expiry_with_unresolved_send", "rivalAfterExpiry",
      { rivalAfterExpiry := true }, rivalAfterLeaseExpiry)
  , ("recovery_restores_right_to_answer", "regrantOnRecover", { regrantOnRecover := true },
      lostReplyCrashRecover)
  , ("bare_absence_read_settles_handed_off_effect", "bareReadSettles",
      { bareReadSettles := true }, uncertainBareRead) ]

def serializeControl (c : String × String × Fault × List Event) : String :=
  let (name, fault, f, trace) := c
  let hosts := hostList trace
  jsonObj
    [ ("name", str name)
    , ("fault", str fault)
    , ("initial", serializeState hosts init)
    , ("steps", serializeSteps hosts f trace) ]

def emitJson : String :=
  jsonObj
    [ ("model", str "JigFormal.HubAdmission.Model")
    , ("scenarios", jsonList (Scenarios.all.map fun (n, t) => serializeScenario n t))
    , ("negativeControls", jsonList (controls.map serializeControl)) ]

end JigFormal.HubAdmission.Vectors
