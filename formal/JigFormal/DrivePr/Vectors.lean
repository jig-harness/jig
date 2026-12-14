/-
  Executable Conformance Vector Emitter for `JigFormal.DrivePr.LeaseFencing`.
  Emits deterministic JSON cases evaluated by Lean 4 to be replayed against
  `plugin/shared/liveness.ts`, `lease-records.ts`, and `lease-tree.ts`.
-/
import JigFormal.DrivePr.LeaseFencing

namespace JigFormal.DrivePr.Vectors

open JigFormal.DrivePr.LeaseFencing

private def hexDigit (n : Nat) : Char :=
  match n % 16 with
  | 0 => '0' | 1 => '1' | 2 => '2' | 3 => '3'
  | 4 => '4' | 5 => '5' | 6 => '6' | 7 => '7'
  | 8 => '8' | 9 => '9' | 10 => 'a' | 11 => 'b'
  | 12 => 'c' | 13 => 'd' | 14 => 'e' | _ => 'f'

private def jsonEscape (s : String) : String :=
  let chars := s.toList.flatMap fun c =>
    match c with
    | '"' => ['\\', '"']
    | '\\' => ['\\', '\\']
    | '\n' => ['\\', 'n']
    | '\r' => ['\\', 'r']
    | '\t' => ['\\', 't']
    | _ =>
      let code := c.toNat
      if code < 0x20 then
        ['\\', 'u', '0', '0', hexDigit (code / 16), hexDigit (code % 16)]
      else
        [c]
  "\"" ++ String.ofList chars ++ "\""

private def jsonBool (b : Bool) : String := if b then "true" else "false"
private def jsonNat (n : Nat) : String := toString n
private def jsonList (xs : List String) : String := "[" ++ String.intercalate ", " xs ++ "]"
private def jsonObj (kvs : List (String × String)) : String :=
  "{" ++ String.intercalate ", " (kvs.map fun (k, v) => jsonEscape k ++ ": " ++ v) ++ "}"
private def jsonOpt (f : α → String) : Option α → String
  | none => "null"
  | some x => f x

/-! ## 1. Fence vectors (`plugin/shared/liveness.ts#fence`) -/

def fenceCases : List (String × Nat × Nat) :=
  [ ("fence_equal_gen", 3, 3)
  , ("fence_superseded", 3, 4)
  , ("fence_regressed", 3, 2)
  , ("fence_zero_to_one", 0, 1)
  , ("fence_one_to_zero", 1, 0)
  , ("fence_zero_equal", 0, 0) ]

def serializeFenceCase (name : String) (expected actual : Nat) : String :=
  let res := checkFence expected actual
  jsonObj
    [ ("name", jsonEscape name)
    , ("expectedGen", jsonNat expected)
    , ("actualGen", jsonNat actual)
    , ("outcome", jsonEscape res.toCode) ]

/-! ## 2. Stale / liveness vectors (`plugin/shared/liveness.ts#isStale`) -/

def staleCases : List (String × Option Nat × Nat × Option LivenessVerdict) :=
  [ ("stale_dead_before_expiry", some 2000, 1000, some .dead)
  , ("stale_dead_unreadable_expiry", none, 1000, some .dead)
  , ("fresh_alive_before_expiry", some 2000, 1000, some .alive)
  , ("stale_alive_at_exact_expiry", some 2000, 2000, some .alive)
  , ("stale_alive_past_expiry", some 2000, 2500, some .alive)
  , ("fresh_foreign_before_expiry", some 2000, 1000, some .foreign)
  , ("stale_foreign_past_expiry", some 2000, 2001, some .foreign)
  , ("fresh_unreadable_before_expiry", some 2000, 1000, some .unreadable)
  , ("fresh_unverifiable_before_expiry", some 2000, 1000, some .unverifiable)
  , ("fresh_unreadable_expiry_alive", none, 5000, some .alive)
  , ("fresh_no_verdict_before_expiry", some 2000, 1999, none)
  , ("stale_no_verdict_at_expiry", some 2000, 2000, none) ]

def serializeStaleCase (name : String) (exp : Option Nat) (now : Nat)
    (v : Option LivenessVerdict) : String :=
  jsonObj
    [ ("name", jsonEscape name)
    , ("expiresAtSec", jsonOpt jsonNat exp)
    , ("nowSec", jsonNat now)
    , ("verdict", jsonOpt (fun x => jsonEscape x.toCode) v)
    , ("expectedStale", jsonBool (isStale exp now v)) ]

/-! ## 3. Ownership, recycled-PID & same-admission vectors (`lease-records.ts`, `lease-tree.ts`) -/

def TOK_OLD : String := "2026-12-05T12:00:00.000Z"
def TOK_NEW : String := "2026-12-05T12:05:00.000Z"
def TOK_NON_STRICT : String := "2026-12-05T12:00:00Z"

def baseTreeLease : TreeLeaseRecord :=
  { pr := "42"
    actor := "wt-a"
    holder := .session
    pid := 1234
    host := "host-a"
    generation := 5
    revision := 1
    lastSeenMs := some 1000
    sessionStarted := TOK_OLD
    sessionStartedMs := some 1000 }

def baseSession : SessionInfo :=
  { pid := 1234
    host := "host-a"
    sessionStarted := TOK_OLD
    sessionStartedMs := some 1000 }

structure OwnershipFixture where
  name : String
  lease : TreeLeaseRecord
  session : SessionInfo
  callerActor : String
  callerPr : Option String
  admitted : LeaseRecord

def ownershipCases : List OwnershipFixture :=
  [ { name := "session_exact_match"
      lease := baseTreeLease
      session := baseSession
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := baseTreeLease.toLease }
  , { name := "session_same_owner_different_tree"
      lease := baseTreeLease
      session := baseSession
      callerActor := "wt-b"
      callerPr := some "42"
      admitted := baseTreeLease.toLease }
  , { name := "session_recycled_pid_strictly_newer_token"
      lease := baseTreeLease
      session := { baseSession with sessionStarted := TOK_NEW, sessionStartedMs := some 2000 }
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := { baseTreeLease.toLease with generation := 4 } }
  , { name := "session_older_caller_token_not_recycled"
      lease := { baseTreeLease with sessionStarted := TOK_NEW, sessionStartedMs := some 2000 }
      session := baseSession
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := { baseTreeLease.toLease with generation := 6 } }
  , { name := "session_non_strict_iso_not_recycled"
      lease := { baseTreeLease with sessionStarted := TOK_NON_STRICT, sessionStartedMs := none }
      session := { baseSession with sessionStarted := TOK_NEW, sessionStartedMs := some 2000 }
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := baseTreeLease.toLease }
  , { name := "session_tokenless_both_mine"
      lease := { baseTreeLease with sessionStarted := "", sessionStartedMs := none }
      session := { baseSession with sessionStarted := "", sessionStartedMs := none }
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := baseTreeLease.toLease }
  , { name := "session_tokenless_caller_tokenized_lease_not_mine"
      lease := baseTreeLease
      session := { baseSession with sessionStarted := "", sessionStartedMs := none }
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := baseTreeLease.toLease }
  , { name := "session_tokenized_caller_tokenless_lease_not_mine"
      lease := { baseTreeLease with sessionStarted := "", sessionStartedMs := none }
      session := baseSession
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := baseTreeLease.toLease }
  , { name := "session_different_pid"
      lease := baseTreeLease
      session := { baseSession with pid := 9999 }
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := { baseTreeLease.toLease with pid := 9999 } }
  , { name := "session_different_host"
      lease := baseTreeLease
      session := { baseSession with host := "host-b" }
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := { baseTreeLease.toLease with host := "host-b" } }
  , { name := "worktree_same_actor_same_pr"
      lease := { baseTreeLease with holder := .worktree, pid := 0, sessionStarted := "", sessionStartedMs := none }
      session := { pid := 0, host := "host-a", sessionStarted := "", sessionStartedMs := none }
      callerActor := "wt-a"
      callerPr := some "42"
      admitted := { baseTreeLease.toLease with holder := .worktree, pid := 0, sessionStarted := "", sessionStartedMs := none } }
  , { name := "worktree_same_actor_different_pr"
      lease := { baseTreeLease with holder := .worktree, pid := 0, sessionStarted := "", sessionStartedMs := none }
      session := { pid := 0, host := "host-a", sessionStarted := "", sessionStartedMs := none }
      callerActor := "wt-a"
      callerPr := some "99"
      admitted := { baseTreeLease.toLease with holder := .worktree, pid := 0, sessionStarted := "", sessionStartedMs := none } }
  , { name := "worktree_no_pr_never_tree_mine"
      lease := { baseTreeLease with holder := .worktree, pid := 0, sessionStarted := "", sessionStartedMs := none }
      session := { pid := 0, host := "host-a", sessionStarted := "", sessionStartedMs := none }
      callerActor := "wt-a"
      callerPr := none
      admitted := { baseTreeLease.toLease with holder := .worktree, pid := 0, sessionStarted := "", sessionStartedMs := none } }
  , { name := "worktree_different_actor"
      lease := { baseTreeLease with holder := .worktree, pid := 0, sessionStarted := "", sessionStartedMs := none }
      session := { pid := 0, host := "host-a", sessionStarted := "", sessionStartedMs := none }
      callerActor := "wt-b"
      callerPr := some "42"
      admitted := { baseTreeLease.toLease with holder := .worktree, pid := 0, sessionStarted := "", sessionStartedMs := none } } ]

def serializeOwnershipCase (c : OwnershipFixture) : String :=
  let l := c.lease.toLease
  jsonObj
    [ ("name", jsonEscape c.name)
    , ("lease", jsonObj
        [ ("pr", jsonEscape c.lease.pr)
        , ("actor", jsonEscape c.lease.actor)
        , ("holder", jsonEscape c.lease.holder.toCode)
        , ("pid", jsonNat c.lease.pid)
        , ("host", jsonEscape c.lease.host)
        , ("generation", jsonNat c.lease.generation)
        , ("sessionStarted", jsonEscape c.lease.sessionStarted) ])
    , ("session", jsonObj
        [ ("pid", jsonNat c.session.pid)
        , ("host", jsonEscape c.session.host)
        , ("sessionStarted", jsonEscape c.session.sessionStarted) ])
    , ("callerActor", jsonEscape c.callerActor)
    , ("callerPr", jsonOpt jsonEscape c.callerPr)
    , ("admitted", jsonObj
        [ ("pid", jsonNat c.admitted.pid)
        , ("host", jsonEscape c.admitted.host)
        , ("generation", jsonNat c.admitted.generation) ])
    , ("expected", jsonObj
        [ ("isMine", jsonBool (isMine l c.session c.callerActor))
        , ("treeIsMine", jsonBool (treeIsMine c.lease c.session c.callerActor c.callerPr))
        , ("isRecycledPid", jsonBool (isRecycledPid l c.session c.callerActor))
        , ("sameAdmission", jsonBool (sameAdmission (some l) c.admitted)) ]) ]

/-! ## 4. Stateful tree-lease rollback & claim traces (`lease-tree.ts`, `lease-admission.ts`) -/

def S_A : SessionInfo := { pid := 1001, host := "host-a", sessionStarted := TOK_OLD, sessionStartedMs := some 1000 }
def S_B : SessionInfo := { pid := 2002, host := "host-a", sessionStarted := TOK_NEW, sessionStartedMs := some 2000 }

def serializeTraceEvent : Event → String
  | .advanceClock dt => jsonObj [("op", jsonEscape "advanceClock"), ("dt", jsonNat dt)]
  | .killSession pid host st => jsonObj [("op", jsonEscape "killSession"), ("pid", jsonNat pid), ("host", jsonEscape host), ("started", jsonEscape st)]
  | .claimLease pr actor holder sess =>
      jsonObj
        [ ("op", jsonEscape "claimLease")
        , ("pr", jsonEscape pr)
        , ("actor", jsonEscape actor)
        , ("holder", jsonEscape holder.toCode)
        , ("pid", jsonNat sess.pid)
        , ("host", jsonEscape sess.host)
        , ("sessionStarted", jsonEscape sess.sessionStarted) ]
  | .rollbackTree actor wroteRev before =>
      jsonObj
        [ ("op", jsonEscape "rollbackTree")
        , ("actor", jsonEscape actor)
        , ("wroteRev", jsonNat wroteRev)
        , ("restoreBefore", jsonBool before.isSome) ]
  | .clearPrLease pr actor =>
      jsonObj [("op", jsonEscape "clearPrLease"), ("pr", jsonEscape pr), ("actor", jsonEscape actor)]
  | .publishLedger actor started rv =>
      jsonObj [("op", jsonEscape "publishLedger"), ("actor", jsonEscape actor), ("started", jsonEscape started), ("recoveryVersion", jsonNat rv)]
  | .operatorStop actor started atT =>
      jsonObj [("op", jsonEscape "operatorStop"), ("actor", jsonEscape actor), ("started", jsonEscape started), ("markerAt", jsonNat atT)]

def runDriveTrace (evs : List Event) : List (Event × Bool × DriveLeaseState) :=
  let rec go (s : DriveLeaseState) : List Event → List (Event × Bool × DriveLeaseState)
    | [] => []
    | e :: es =>
      let (s', ok) := step s e
      (e, ok, s') :: go s' es
  go DriveLeaseState.init evs

def driveScenarios : List (String × List Event) :=
  [ ("foreign_tree_blocks_claim_until_stale_or_killed",
      [ .claimLease "42" "wt-a" .session S_A
      , .claimLease "42" "wt-b" .session S_B
      , .killSession 1001 "host-a" TOK_OLD
      , .claimLease "42" "wt-b" .session S_B ])
  , ("rollback_restores_when_revision_matches_and_skips_when_superseded",
      [ .claimLease "42" "wt-a" .session S_A
      , .rollbackTree "wt-a" 99 none
      , .rollbackTree "wt-a" 1 none ])
  , ("operator_stop_requires_exact_published_owner",
      [ .operatorStop "wt-a" TOK_OLD 500
      , .publishLedger "wt-a" TOK_OLD 0
      , .operatorStop "wt-a" TOK_OLD 500
      , .publishLedger "wt-a" TOK_OLD 1
      , .operatorStop "wt-a" TOK_NEW 500
      , .operatorStop "wt-a" TOK_OLD 500 ]) ]

def serializeDriveScenario (name : String) (evs : List Event) : String :=
  let trace := runDriveTrace evs
  let stepsJson := trace.map fun (ev, ok, st) =>
    let treeA := findTreeLease st.treeLeases "wt-a"
    let pr42A := findPrLease st.prLeases "42" "wt-a"
    let pr42B := findPrLease st.prLeases "42" "wt-b"
    jsonObj
      [ ("event", serializeTraceEvent ev)
      , ("accepted", jsonBool ok)
      , ("treeAPresent", jsonBool treeA.isSome)
      , ("treeARev", jsonOpt (fun t => jsonNat t.revision) treeA)
      , ("pr42AGen", jsonOpt (fun l => jsonNat l.generation) pr42A)
      , ("pr42BGen", jsonOpt (fun l => jsonNat l.generation) pr42B)
      , ("remoteAllowedForB", jsonBool (remoteMutationAllowed st "42" "wt-b" S_B))
      , ("ledgerStopped", jsonBool (match st.ledger with | some l => l.personStop.isSome | none => false)) ]
  jsonObj
    [ ("name", jsonEscape name)
    , ("steps", jsonList stepsJson) ]

def emitJson : String :=
  jsonObj
    [ ("fenceCases", jsonList (fenceCases.map fun (n, e, a) => serializeFenceCase n e a))
    , ("staleCases", jsonList (staleCases.map fun (n, e, now, v) => serializeStaleCase n e now v))
    , ("ownershipCases", jsonList (ownershipCases.map serializeOwnershipCase))
    , ("driveScenarios", jsonList (driveScenarios.map fun (n, es) => serializeDriveScenario n es)) ]

end JigFormal.DrivePr.Vectors
