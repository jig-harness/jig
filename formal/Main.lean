/-
  Executable Conformance Vector Generator
  Evaluates the machine-checked Lean 4 models and emits deterministic JSON
  vectors, one suite per argument: the delegated-merge and Drive-PR lease
  suites replay against Jig's TypeScript implementation in Bun, and the
  hub-admission suite records typed examples of the hosted hub's admission
  and settlement model, which Bun checks independently until the hub has an
  implementation.
-/
import JigFormal.DelegatedMerge.Policy
import JigFormal.DelegatedMerge.Journal
import JigFormal.DrivePr.Vectors
import JigFormal.HubAdmission.Vectors

open JigFormal.DelegatedMerge.Policy
open JigFormal.DelegatedMerge.Journal

/-! ## Minimal JSON serializer (zero dependencies) -/

def jsonHex4 (n : Nat) : String :=
  let digits := Nat.toDigits 16 n
  String.ofList (List.replicate (4 - digits.length) '0' ++ digits)

def jsonEscape (s : String) : String :=
  let chars := s.toList.flatMap fun c =>
    match c with
    | '"' => ['\\', '"']
    | '\\' => ['\\', '\\']
    | '\n' => ['\\', 'n']
    | '\r' => ['\\', 'r']
    | '\t' => ['\\', 't']
    | '\x08' => ['\\', 'b']
    | '\x0c' => ['\\', 'f']
    -- Every remaining control character is escaped too: emitted bare, it
    -- makes the document invalid JSON for the replay harness.
    | _ =>
      if c.toNat < 0x20 || c.toNat == 0x7f then
        ("\\u" ++ jsonHex4 c.toNat).toList
      else [c]
  "\"" ++ String.ofList chars ++ "\""

def jsonBool (b : Bool) : String := if b then "true" else "false"
def jsonNat (n : Nat) : String := toString n
def jsonList (xs : List String) : String := "[" ++ String.intercalate ", " xs ++ "]"
def jsonObj (kvs : List (String × String)) : String :=
  "{" ++ String.intercalate ", " (kvs.map fun (k, v) => jsonEscape k ++ ": " ++ v) ++ "}"
def jsonOpt (f : α → String) : Option α → String
  | none => "null"
  | some x => f x

/-! ## Policy test fixtures & vector generation -/

def HEAD_A : String := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
def HEAD_B : String := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
def REVIEW_APP : String := "example-review"

def defaultClass : MergeClass :=
  { name := "small-unflagged"
    authors := ["own"]
    commits := ["fix", "chore(dispatch)"]
    maxSize := .small
    maxChangedLines := 200
    refuseLabels := ["hitl", "security"]
    refusePaths := ["migrations", "infra"]
    requiredChecks := ["gates"]
    reviewerCheck := "AI review"
    method := .squash }

def defaultPolicy : MergePolicy :=
  { classes := [defaultClass]
    reviewerApp := REVIEW_APP
    ciRequiredChecks := []
    ciHoldLabel := some "ci:hold"
    hitlLabel := "hitl"
    protectedPaths := ["security-policy"] }

def okChecks : List HeadCheck :=
  [ { name := "gates", app := some "checks", required := true, state := .success, id := some 10, startedAt := some 100, completedAt := some 110 }
  , { name := "AI review", app := some REVIEW_APP, required := false, state := .success, id := some 20, startedAt := some 100, completedAt := some 115 } ]

def baseFacts : ForgeFacts :=
  { head := HEAD_A
    base := some "main"
    draft := false
    mergeable := "MERGEABLE"
    mergeState := "CLEAN"
    mergeQueue := false
    reviewDecision := none
    author := some "example-maintainer"
    authorAssociation := "MEMBER"
    crossRepository := some false
    labels := []
    labelsPartial := false
    unresolvedThreads := 0
    checks := okChecks
    methods := { squash := true, merge := false, rebase := false }
    partialMsg := none }

def baseInput : MergeInput :=
  { facts := baseFacts
    defaultBranch := "main"
    certificate := some { head := HEAD_A, headValid := true, atValid := true }
    listedHead := HEAD_A
    killed := false
    holdLabels := ["jig:hold", "jig:merge-hold"]
    tracker := .linked [] (some "xs")
    files := some ["src/report.ts"]
    filesValid := true
    changedLines := some 60
    commits := some ["fix(dispatch): report a missing session"] }

def withFacts (f : ForgeFacts → ForgeFacts) (i : MergeInput := baseInput) : MergeInput :=
  { i with facts := f i.facts }

def policyCases : List (String × MergeInput) :=
  [ ("admit_baseline", baseInput)
  , ("admit_approved_unstable", withFacts (fun f => { f with mergeState := "UNSTABLE", reviewDecision := some "APPROVED" }))
  , ("admit_has_hooks", withFacts (fun f => { f with mergeState := "HAS_HOOKS" }))
  , ("admit_breaking_commit_selector", { baseInput with commits := some ["fix!: breaking fix"] })
  , ("admit_scoped_chore_dispatch", { baseInput with commits := some ["chore(dispatch): tighten lock"] })
  , ("admit_no_tracker_within_lines", { baseInput with tracker := .none, changedLines := some 200 })
  -- The separator is the first `": "` and the subject after it begins with a
  -- non-space character, so a second `": "` belongs to the subject.
  , ("admit_subject_after_separator", { baseInput with commits := some ["fix: : subject"] })
  -- A separator followed by a space is not the production grammar's separator.
  , ("refuse_commit_subject_after_blank", { baseInput with commits := some ["fix:  padded"] })
  -- The type token is lowercase letters only.
  , ("refuse_commit_type_uppercase", { baseInput with commits := some ["Fix: subject"] })
  , ("admit_newer_check_id_overrides_old_failure",
      withFacts (fun f => { f with checks :=
        [ { name := "gates", app := some "checks", required := true, state := .failure, id := some 5, startedAt := some 90, completedAt := some 95 }
        , { name := "gates", app := some "checks", required := true, state := .success, id := some 10, startedAt := some 80, completedAt := some 85 }
        , { name := "AI review", app := some REVIEW_APP, required := false, state := .success, id := some 20, startedAt := some 100, completedAt := some 115 } ] }))
  , ("admit_required_legacy_status_trusted",
      withFacts (fun f => { f with checks :=
        [ { name := "gates", app := none, required := true, state := .success, id := none, startedAt := some 100, completedAt := some 110 }
        , { name := "AI review", app := some REVIEW_APP, required := false, state := .success, id := some 20, startedAt := some 100, completedAt := some 115 } ] }))
  , ("refuse_host_paused", { baseInput with killed := true })
  , ("refuse_missing_certificate", { baseInput with certificate := none })
  , ("refuse_invalid_cert_head", { baseInput with certificate := some { head := "not-a-sha", headValid := false, atValid := true } })
  , ("refuse_invalid_cert_time", { baseInput with certificate := some { head := HEAD_A, headValid := true, atValid := false } })
  , ("refuse_moved_head_facts", withFacts (fun f => { f with head := HEAD_B }))
  , ("refuse_moved_head_listed", { baseInput with listedHead := HEAD_B })
  , ("refuse_partial_forge", withFacts (fun f => { f with partialMsg := some "checks truncated" }))
  , ("refuse_partial_labels", withFacts (fun f => { f with labelsPartial := true }))
  , ("refuse_missing_author", withFacts (fun f => { f with author := none }))
  , ("refuse_fork_true", withFacts (fun f => { f with crossRepository := some true }))
  , ("refuse_fork_unknown", withFacts (fun f => { f with crossRepository := none }))
  , ("refuse_wrong_base", withFacts (fun f => { f with base := some "release" }))
  , ("refuse_hold_label", withFacts (fun f => { f with labels := ["JIG:HOLD"] }))
  , ("refuse_ci_hold_label", withFacts (fun f => { f with labels := ["ci:hold"] }))
  , ("refuse_draft", withFacts (fun f => { f with draft := true }))
  , ("refuse_unresolved_threads", withFacts (fun f => { f with unresolvedThreads := 1 }))
  , ("refuse_merge_queue", withFacts (fun f => { f with mergeQueue := true }))
  , ("refuse_conflicting", withFacts (fun f => { f with mergeable := "CONFLICTING" }))
  , ("refuse_merge_state_behind", withFacts (fun f => { f with mergeState := "BEHIND" }))
  , ("refuse_review_required", withFacts (fun f => { f with reviewDecision := some "REVIEW_REQUIRED" }))
  , ("refuse_changes_requested", withFacts (fun f => { f with reviewDecision := some "CHANGES_REQUESTED" }))
  , ("refuse_tracker_unreadable", { baseInput with tracker := .unreadable })
  , ("refuse_files_none", { baseInput with files := none })
  , ("refuse_files_empty", { baseInput with files := some [] })
  , ("refuse_files_invalid", { baseInput with filesValid := false })
  , ("refuse_protected_config", { baseInput with files := some [".config/jig.yaml"] })
  , ("refuse_protected_custom", { baseInput with files := some ["security-policy/rules.yaml"] })
  , ("refuse_workflow_path", { baseInput with files := some [".github/workflows/ci.yml"] })
  , ("refuse_author_external", withFacts (fun f => { f with authorAssociation := "CONTRIBUTOR" }))
  , ("refuse_author_bot_not_own", withFacts (fun f => { f with author := some "helper[bot]" }))
  , ("refuse_commits_none", { baseInput with commits := none })
  , ("refuse_commits_mismatch_scope", { baseInput with commits := some ["chore(other): unrelated"] })
  , ("refuse_hitl_pr_label", withFacts (fun f => { f with labels := ["hitl"] }))
  , ("refuse_hitl_prefix_tracker", { baseInput with tracker := .linked ["HITL:design"] (some "xs") })
  , ("refuse_class_refuse_label_tracker", { baseInput with tracker := .linked ["Security"] (some "xs") })
  , ("refuse_excluded_path", { baseInput with files := some ["migrations/001.sql"] })
  , ("refuse_size_large", { baseInput with tracker := .linked [] (some "large") })
  , ("refuse_size_unknown", { baseInput with tracker := .linked [] (some "gigantic") })
  , ("refuse_size_lines_over", { baseInput with tracker := .none, changedLines := some 201 })
  , ("refuse_merge_method_disallowed", withFacts (fun f => { f with methods := { squash := false, merge := true, rebase := true } }))
  , ("refuse_untrusted_legacy_status",
      withFacts (fun f => { f with checks :=
        [ { name := "gates", app := none, required := false, state := .success, id := none, startedAt := some 100, completedAt := some 110 }
        , { name := "AI review", app := some REVIEW_APP, required := false, state := .success, id := some 20, startedAt := some 100, completedAt := some 115 } ] }))
  , ("refuse_ambiguous_app_check_ids_fail_closed",
      withFacts (fun f => { f with checks :=
        [ { name := "gates", app := some "checks", required := true, state := .failure, id := none, startedAt := some 90, completedAt := some 95 }
        , { name := "gates", app := some "checks", required := true, state := .success, id := some 10, startedAt := some 100, completedAt := some 110 }
        , { name := "AI review", app := some REVIEW_APP, required := false, state := .success, id := some 20, startedAt := some 100, completedAt := some 115 } ] }))
  , ("refuse_extra_forge_required_check_failing",
      withFacts (fun f => { f with checks :=
        okChecks ++ [{ name := "build", app := some "checks", required := true, state := .failure, id := some 30, startedAt := some 100, completedAt := some 110 }] }))
  , ("refuse_reviewer_wrong_app",
      withFacts (fun f => { f with checks :=
        [ { name := "gates", app := some "checks", required := true, state := .success, id := some 10, startedAt := some 100, completedAt := some 110 }
        , { name := "AI review", app := some "other-app", required := false, state := .success, id := some 20, startedAt := some 100, completedAt := some 115 } ] }))
  ]

def serializeCheck (c : HeadCheck) : String :=
  jsonObj
    [ ("name", jsonEscape c.name)
    , ("app", jsonOpt jsonEscape c.app)
    , ("required", jsonBool c.required)
    , ("state", jsonEscape c.state.toCode)
    , ("id", jsonOpt jsonNat c.id)
    , ("startedAt", jsonOpt jsonNat c.startedAt)
    , ("completedAt", jsonOpt jsonNat c.completedAt) ]

def serializeTracker : TrackerState → String
  | .unreadable => jsonEscape "unreadable"
  | .none => "null"
  | .linked ls sz => jsonObj [("labels", jsonList (ls.map jsonEscape)), ("size", jsonOpt jsonEscape sz)]

def serializeDecision : Decision → String
  | .admitted g => jsonObj
      [ ("ok", "true")
      , ("className", jsonEscape g.className)
      , ("head", jsonEscape g.head)
      , ("method", jsonEscape g.method.toCode) ]
  | .refused code => jsonObj
      [ ("ok", "false")
      , ("code", jsonEscape code.toCode) ]

def serializePolicyCase (name : String) (inp : MergeInput) : String :=
  let decision := evaluatePolicy defaultPolicy inp
  jsonObj
    [ ("name", jsonEscape name)
    , ("input", jsonObj
        [ ("killed", jsonBool inp.killed)
        , ("defaultBranch", jsonEscape inp.defaultBranch)
        , ("listedHead", jsonEscape inp.listedHead)
        , ("holdLabels", jsonList (inp.holdLabels.map jsonEscape))
        , ("certificate", jsonOpt (fun c => jsonObj
            [ ("head", jsonEscape c.head)
            , ("headValid", jsonBool c.headValid)
            , ("atValid", jsonBool c.atValid) ]) inp.certificate)
        , ("tracker", serializeTracker inp.tracker)
        , ("files", jsonOpt (fun fs => jsonList (fs.map jsonEscape)) inp.files)
        , ("filesValid", jsonBool inp.filesValid)
        , ("changedLines", jsonOpt jsonNat inp.changedLines)
        , ("commits", jsonOpt (fun cs => jsonList (cs.map jsonEscape)) inp.commits)
        , ("facts", jsonObj
            [ ("head", jsonEscape inp.facts.head)
            , ("base", jsonOpt jsonEscape inp.facts.base)
            , ("draft", jsonBool inp.facts.draft)
            , ("mergeable", jsonEscape inp.facts.mergeable)
            , ("mergeState", jsonEscape inp.facts.mergeState)
            , ("mergeQueue", jsonBool inp.facts.mergeQueue)
            , ("reviewDecision", jsonOpt jsonEscape inp.facts.reviewDecision)
            , ("author", jsonOpt jsonEscape inp.facts.author)
            , ("authorAssociation", jsonEscape inp.facts.authorAssociation)
            , ("crossRepository", jsonOpt jsonBool inp.facts.crossRepository)
            , ("labels", jsonList (inp.facts.labels.map jsonEscape))
            , ("labelsPartial", jsonBool inp.facts.labelsPartial)
            , ("unresolvedThreads", jsonNat inp.facts.unresolvedThreads)
            , ("checks", jsonList (inp.facts.checks.map serializeCheck))
            , ("methods", jsonObj
                [ ("squash", jsonBool inp.facts.methods.squash)
                , ("merge", jsonBool inp.facts.methods.merge)
                , ("rebase", jsonBool inp.facts.methods.rebase) ])
            , ("partial", jsonOpt jsonEscape inp.facts.partialMsg) ]) ])
    , ("expected", serializeDecision decision) ]

/-! ## Journal trace scenarios -/

def T1 : Target := { slug := "owner/repo", pr := 101, head := HEAD_A }
def T2 : Target := { slug := "owner/repo", pr := 102, head := HEAD_A }

def serializeEvent : JigFormal.DelegatedMerge.Journal.Event → String
  | .arm t => jsonObj [("op", jsonEscape "arm"), ("slug", jsonEscape t.slug), ("pr", jsonNat t.pr), ("head", jsonEscape t.head)]
  | .refuseUnsent => jsonObj [("op", jsonEscape "refuseUnsent")]
  | .sendAndVerifyOk => jsonObj [("op", jsonEscape "sendAndVerifyOk")]
  | .sendAndMismatch ok => jsonObj [("op", jsonEscape "sendAndMismatch"), ("pauseWriteOk", jsonBool ok)]
  | .crashWhilePending sent => jsonObj [("op", jsonEscape "crashWhilePending"), ("sent", jsonBool sent)]
  | .recoverTick repo ok => jsonObj [("op", jsonEscape "recoverTick"), ("repo", jsonEscape repo), ("pauseWriteOk", jsonBool ok)]
  | .operatorRemovePause => jsonObj [("op", jsonEscape "operatorRemovePause")]
  | .pauseReadError u => jsonObj [("op", jsonEscape "pauseReadError"), ("unreadable", jsonBool u)]

def runTrace (evs : List JigFormal.DelegatedMerge.Journal.Event)
    : List (JigFormal.DelegatedMerge.Journal.Event × Bool × HostState) :=
  let rec go (s : HostState) : List JigFormal.DelegatedMerge.Journal.Event → List (JigFormal.DelegatedMerge.Journal.Event × Bool × HostState)
    | [] => []
    | e :: es =>
      let (s', ok) := step s e
      (e, ok, s') :: go s' es
  go HostState.init evs

def journalScenarios : List (String × List JigFormal.DelegatedMerge.Journal.Event) :=
  [ ("bounded_three_unsent_refusals",
      [ .arm T1, .refuseUnsent
      , .arm T1, .refuseUnsent
      , .arm T1, .refuseUnsent
      , .arm T1 ])
  , ("unsent_refusal_then_success_fences_target",
      [ .arm T1, .refuseUnsent
      , .arm T1, .sendAndVerifyOk
      , .arm T1
      , .arm T2 ])
  , ("mismatch_pause_release_keeps_target_fenced_unblocks_other",
      [ .arm T1
      , .sendAndMismatch true
      , .arm T2
      , .recoverTick "owner/repo" true
      , .arm T2
      , .operatorRemovePause
      , .recoverTick "owner/repo" true
      , .arm T1
      , .arm T2 ])
  , ("failed_pause_write_stays_blocked_until_written_and_removed",
      [ .arm T1
      , .sendAndMismatch false
      , .arm T2
      , .recoverTick "other/repo" false
      , .arm T2
      , .recoverTick "other/repo" true
      , .arm T2
      , .operatorRemovePause
      , .recoverTick "other/repo" true
      , .arm T1
      , .arm T2 ])
  , ("crash_after_arm_recovers_pauses_and_fences_target",
      [ .arm T1
      , .crashWhilePending true
      , .arm T2
      , .recoverTick "owner/repo" true
      , .arm T2
      , .operatorRemovePause
      , .recoverTick "owner/repo" true
      , .arm T1
      , .arm T2 ])
  ]

def serializeJournalScenario (name : String) (evs : List JigFormal.DelegatedMerge.Journal.Event) : String :=
  let trace := runTrace evs
  let stepsJson := trace.map fun (ev, ok, st) =>
    jsonObj
      [ ("event", serializeEvent ev)
      , ("accepted", jsonBool ok)
      , ("pending", jsonBool st.pending.isSome)
      , ("pendingStopped", jsonBool (match st.pending with | some p => p.stopped | none => false))
      , ("pauseFile", jsonBool st.pauseFile)
      , ("t1PreviouslyAttempted", jsonBool (previouslyAttempted st T1))
      , ("t2PreviouslyAttempted", jsonBool (previouslyAttempted st T2)) ]
  jsonObj
    [ ("name", jsonEscape name)
    , ("steps", jsonList stepsJson) ]

def main (args : List String) : IO Unit := do
  match args with
  | [] | ["delegated-merge"] =>
    let out := jsonObj
      [ ("policyCases", jsonList (policyCases.map fun (n, i) => serializePolicyCase n i))
      , ("journalScenarios", jsonList (journalScenarios.map fun (n, es) => serializeJournalScenario n es)) ]
    IO.println out
  | ["drive-pr-lease"] =>
    IO.println JigFormal.DrivePr.Vectors.emitJson
  | ["hub-admission"] =>
    IO.println JigFormal.HubAdmission.Vectors.emitJson
  | _ =>
    IO.eprintln s!"unknown vector suite: {String.intercalate " " args}"
    IO.Process.exit 2
