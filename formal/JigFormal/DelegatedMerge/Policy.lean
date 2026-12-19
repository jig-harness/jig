/-
  Delegated Merge Admission Policy Model (ADR-0030)
  Pure Lean 4 specification of `merge-policy.ts` and
  `merge-policy-checks.ts` of the dispatcher in the released plugin on `main`.
  Zero external dependencies (Init only).
-/
namespace JigFormal.DelegatedMerge.Policy

inductive MergeRefusal where
  | hostPaused
  | uncertifiedHead
  | movedHead
  | forgeUnreadable
  | fork
  | wrongBase
  | held
  | forgeBlocked
  | trackerUnreadable
  | pathsUnreadable
  | protectedPath
  | noClass
  | commitsUnreadable
  | automationUnreadable
  | excludedLabel
  | excludedPath
  | size
  | mergeMethod
  | requiredCheck
  | reviewerCheck
  | draftReview
  deriving Repr, DecidableEq

def MergeRefusal.toCode : MergeRefusal → String
  | .hostPaused => "host-paused"
  | .uncertifiedHead => "uncertified-head"
  | .movedHead => "moved-head"
  | .forgeUnreadable => "forge-unreadable"
  | .fork => "fork"
  | .wrongBase => "wrong-base"
  | .held => "held"
  | .forgeBlocked => "forge-blocked"
  | .trackerUnreadable => "tracker-unreadable"
  | .pathsUnreadable => "paths-unreadable"
  | .protectedPath => "protected-path"
  | .noClass => "no-class"
  | .commitsUnreadable => "commits-unreadable"
  | .automationUnreadable => "automation-unreadable"
  | .excludedLabel => "excluded-label"
  | .excludedPath => "excluded-path"
  | .size => "size"
  | .mergeMethod => "merge-method"
  | .requiredCheck => "required-check"
  | .reviewerCheck => "reviewer-check"
  | .draftReview => "draft-review"

inductive MergeMethod where
  | squash | merge | rebase
  deriving Repr, DecidableEq

def MergeMethod.toCode : MergeMethod → String
  | .squash => "squash"
  | .merge => "merge"
  | .rebase => "rebase"

inductive MergeSize where
  | xs | small | medium | large | xl
  deriving Repr, DecidableEq

def MergeSize.rank : MergeSize → Nat
  | .xs => 0
  | .small => 1
  | .medium => 2
  | .large => 3
  | .xl => 4

def MergeSize.toCode : MergeSize → String
  | .xs => "xs"
  | .small => "small"
  | .medium => "medium"
  | .large => "large"
  | .xl => "xl"

def parseSize (s : String) : Option MergeSize :=
  match s.trimAscii.toString.toLower with
  | "xs" => some .xs
  | "small" => some .small
  | "medium" => some .medium
  | "large" => some .large
  | "xl" => some .xl
  | _ => none

inductive CheckState where
  | pending | success | neutral | skipped | failure
  deriving Repr, DecidableEq

def CheckState.toCode : CheckState → String
  | .pending => "pending"
  | .success => "success"
  | .neutral => "neutral"
  | .skipped => "skipped"
  | .failure => "failure"

structure HeadCheck where
  name : String
  app : Option String
  required : Bool
  state : CheckState
  id : Option Nat
  startedAt : Option Nat
  completedAt : Option Nat
  deriving Repr, DecidableEq

inductive TrackerState where
  | unreadable
  | none
  | linked (labels : List String) (size : Option String)
  deriving Repr, DecidableEq

structure Certificate where
  head : String
  headValid : Bool
  atValid : Bool
  deriving Repr, DecidableEq

structure AllowedMethods where
  squash : Bool
  merge : Bool
  rebase : Bool
  deriving Repr, DecidableEq

def AllowedMethods.allows (m : AllowedMethods) : MergeMethod → Bool
  | .squash => m.squash
  | .merge => m.merge
  | .rebase => m.rebase

structure MergeClass where
  name : String
  authors : List String
  commits : List String
  maxSize : MergeSize
  maxChangedLines : Nat
  refuseLabels : List String
  refusePaths : List String
  requiredChecks : List String
  reviewerCheck : String
  method : MergeMethod
  deriving Repr, DecidableEq

structure MergePolicy where
  classes : List MergeClass
  reviewerApp : String
  ciRequiredChecks : List String
  ciHoldLabel : Option String
  hitlLabel : String
  protectedPaths : List String
  deriving Repr, DecidableEq

structure ForgeFacts where
  head : String
  base : Option String
  draft : Bool
  mergeable : String
  mergeState : String
  mergeQueue : Bool
  reviewDecision : Option String
  author : Option String
  authorAssociation : String
  crossRepository : Option Bool
  labels : List String
  labelsPartial : Bool
  unresolvedThreads : Nat
  checks : List HeadCheck
  methods : AllowedMethods
  partialMsg : Option String
  deriving Repr, DecidableEq

structure MergeInput where
  facts : ForgeFacts
  defaultBranch : String
  certificate : Option Certificate
  listedHead : String
  killed : Bool
  holdLabels : List String
  tracker : TrackerState
  files : Option (List String)
  filesValid : Bool
  changedLines : Option Nat
  commits : Option (List String)
  deriving Repr, DecidableEq

structure MergeAdmission where
  className : String
  head : String
  method : MergeMethod
  deriving Repr, DecidableEq

inductive Decision where
  | admitted (grant : MergeAdmission)
  | refused (code : MergeRefusal)
  deriving Repr, DecidableEq

def immediatelyMergeable (s : String) : Bool :=
  s == "CLEAN" || s == "HAS_HOOKS" || s == "UNSTABLE"

def ownAuthor (assoc : String) : Bool :=
  assoc == "MEMBER" || assoc == "OWNER" || assoc == "COLLABORATOR"

def endsWithBot (login : String) : Bool :=
  login.endsWith "[bot]"

def hasPrefixDir (path dir : String) : Bool :=
  let p := path.toLower
  let d := dir.toLower
  p == d || p.startsWith (d ++ "/")

def isWorkflowPath (path : String) : Bool :=
  hasPrefixDir path ".github/workflows"

def isProtectedPath (policy : MergePolicy) (path : String) : Bool :=
  policy.protectedPaths.any (fun p => hasPrefixDir path p) ||
  hasPrefixDir path ".config" ||
  hasPrefixDir path ".claude/skills" ||
  hasPrefixDir path ".github/actions"

def isRefusedPath (cls : MergeClass) (path : String) : Bool :=
  cls.refusePaths.any (fun p => hasPrefixDir path p)

/-- Ordering for non-app commit statuses, matching `startedAfter` in `merge-policy-checks.ts`. -/
def startedAfter (newer earlier : HeadCheck) : Bool :=
  match newer.startedAt, earlier.startedAt with
  | some ns, some es =>
    if ns != es then ns > es
    else match newer.completedAt, earlier.completedAt with
      | some nc, some ec => nc > ec
      | _, _ => false
  | _, _ => false

/-- Group-level latest filter, matching `latest` in `merge-policy-checks.ts`. -/
def latestGroup (group : List HeadCheck) : List HeadCheck :=
  let byId := group.all (fun c => c.id.isSome)
  let isApp := match group with
    | c :: _ => c.app.isSome
    | [] => false
  if !byId && isApp then
    group
  else
    group.filter fun c =>
      !group.any fun other =>
        if byId then
          other.id.getD 0 > c.id.getD 0
        else
          startedAfter other c

def groupKey (c : HeadCheck) : String × Option String := (c.name, c.app)

def distinctKeys : List HeadCheck → List (String × Option String)
  | [] => []
  | c :: cs =>
    let k := groupKey c
    let rest := distinctKeys cs
    if rest.contains k then rest else k :: rest

def latestChecks (checks : List HeadCheck) : List HeadCheck :=
  (distinctKeys checks).flatMap fun k =>
    latestGroup (checks.filter (fun c => groupKey c == k))

def passedChecks (checks : List HeadCheck) : Bool :=
  !checks.isEmpty && checks.all (fun c => c.state == .success)

def checkVerifiedHead (input : MergeInput) : Except MergeRefusal Certificate :=
  if input.killed then .error .hostPaused
  else match input.certificate with
  | none => .error .uncertifiedHead
  | some cert =>
    if !cert.headValid || !cert.atValid then .error .uncertifiedHead
    else if cert.head != input.facts.head || cert.head != input.listedHead then .error .movedHead
    else .ok cert

def isHoldLabel (policy : MergePolicy) (input : MergeInput) (label : String) : Bool :=
  let low := label.toLower
  input.holdLabels.any (fun h => h.toLower == low) ||
  match policy.ciHoldLabel with
  | some h => h.toLower == low
  | none => false

def checkForgeBlock (facts : ForgeFacts) : Bool :=
  facts.draft ||
  facts.unresolvedThreads != 0 ||
  facts.mergeQueue ||
  facts.mergeable != "MERGEABLE" ||
  !immediatelyMergeable facts.mergeState ||
  (facts.reviewDecision.isSome && facts.reviewDecision != some "APPROVED")

def checkForgeReady (policy : MergePolicy) (input : MergeInput) : Except MergeRefusal String :=
  let f := input.facts
  if f.partialMsg.isSome || f.labelsPartial then .error .forgeUnreadable
  else match f.author with
  | none => .error .forgeUnreadable
  | some a =>
    if a == "" then .error .forgeUnreadable
    else if f.crossRepository != some false then .error .fork
    else if input.defaultBranch == "" || f.base != some input.defaultBranch then .error .wrongBase
    else if f.labels.any (isHoldLabel policy input) then .error .held
    else if checkForgeBlock f then .error .forgeBlocked
    else .ok a.trimAscii.toString.toLower

def authorMatches (cls : MergeClass) (input : MergeInput) (login : String) : Bool :=
  let named := login != "own" && login != "trusted-automation" && cls.authors.contains login
  if cls.authors.isEmpty || named then true
  else if cls.authors.contains "own" && !endsWithBot login && ownAuthor input.facts.authorAssociation then true
  else false

/-- The production grammar's type token: one or more lowercase letters. -/
def isTypeToken (s : String) : Bool :=
  !s.isEmpty && s.toList.all Char.isLower

/-- The production grammar's scope: a first character that is neither a space
    nor a parenthesis, then characters that are neither parenthesis nor a line
    break. -/
def isScopeToken (s : String) : Bool :=
  match s.toList with
  | [] => false
  | first :: rest =>
    !first.isWhitespace && first != '(' && first != ')' &&
    rest.all (fun c => c != '(' && c != ')' && c != '\n' && c != '\r')

/-- The part before the separator: `type`, `type(scope)`, optionally `!`. -/
def commitHeader (before : String) : Option (String × Option String) :=
  let bare := if before.endsWith "!" then (before.dropEnd 1).toString else before
  match bare.splitOn "(" with
  | [t] => if isTypeToken t then some (t, none) else none
  | [t, restScope] =>
    if !isTypeToken t || !restScope.endsWith ")" then none
    else
      let scope := (restScope.dropEnd 1).toString
      if isScopeToken scope then some (t, some scope) else none
  | _ => none

/-- Matches the production `SUBJECT` regex `^([a-z]+)(?:\(([^()\s][^()\r\n]*)\))?!?: \S`:
    the separator is the first `": "`, and it must be followed by a
    non-whitespace character. -/
def commitTypeOf (subject : String) : Option (String × Option String) :=
  let rec scan (acc : List Char) : List Char → Option (String × String)
    | ':' :: ' ' :: rest =>
      match rest with
      | [] => none
      | c :: _ =>
        if c.isWhitespace then none
        else some (String.ofList acc.reverse, String.ofList rest)
    | c :: rest => scan (c :: acc) rest
    | [] => none
  match scan [] subject.toList with
  | none => none
  | some (before, _after) => commitHeader before

def commitMatches (subject : String) (selectors : List String) : Bool :=
  match commitTypeOf subject with
  | none => false
  | some (t, scope) =>
    selectors.any fun sel =>
      sel == t ||
      match scope with
      | some sc => sel == s!"{t}({sc})"
      | none => false

def selectClass (policy : MergePolicy) (input : MergeInput) (login : String)
    : Except MergeRefusal MergeClass :=
  let rec go : List MergeClass → Except MergeRefusal MergeClass
    | [] => throw .noClass
    | cls :: rest =>
      if !authorMatches cls input login then go rest
      else if cls.commits.isEmpty then return cls
      else match input.commits with
        | none => throw .commitsUnreadable
        | some [] => throw .commitsUnreadable
        | some cs =>
          if cs.all (fun s => commitMatches s cls.commits) then return cls
          else go rest
  go policy.classes

def isHitlLabel (hitlLabel label : String) : Bool :=
  let h := hitlLabel.trimAscii.toString.toLower
  let f := label.trimAscii.toString.toLower
  f == h || f.startsWith (h ++ ":")

def sizeFits (cls : MergeClass) (input : MergeInput) : Bool :=
  let trackerSize := match input.tracker with
    | .linked _ sz => sz
    | _ => none
  match trackerSize with
  | some s =>
    match parseSize s with
    | some sz => sz.rank ≤ cls.maxSize.rank
    | none => false
  | none =>
    match input.changedLines with
    | some n => n ≤ cls.maxChangedLines
    | none => false

def checkExcluded (policy : MergePolicy) (cls : MergeClass) (input : MergeInput)
    (paths : List String) : Except MergeRefusal Unit :=
  let trackerLabels := match input.tracker with
    | .linked ls _ => ls
    | _ => []
  let evidenceLabels := input.facts.labels ++ trackerLabels
  if evidenceLabels.any (isHitlLabel policy.hitlLabel) then .error .excludedLabel
  else if evidenceLabels.any (fun l => cls.refuseLabels.any (fun r => r.toLower == l.toLower)) then .error .excludedLabel
  else if paths.any (isRefusedPath cls) then .error .excludedPath
  else if !sizeFits cls input then .error .size
  else if !input.facts.methods.allows cls.method then .error .mergeMethod
  else .ok ()

def requiredCheckNames (policy : MergePolicy) (cls : MergeClass)
    (checks : List HeadCheck) : List String :=
  cls.requiredChecks ++ policy.ciRequiredChecks ++ (checks.filter (·.required)).map (·.name)

def checkMergeChecks (policy : MergePolicy) (cls : MergeClass)
    (checks : List HeadCheck) : Except MergeRefusal Unit :=
  let current := latestChecks checks
  let required := requiredCheckNames policy cls checks
  let allRequiredOk := required.all fun name =>
    let evidence := current.filter (fun c => c.name == name)
    passedChecks evidence && evidence.any (fun c => c.required || c.app.isSome)
  if !allRequiredOk then .error .requiredCheck
  else
    let review := current.filter (fun c => c.app == some policy.reviewerApp && c.name == cls.reviewerCheck)
    if !passedChecks review then .error .reviewerCheck
    else .ok ()

def evaluatePolicyExcept (policy : MergePolicy) (input : MergeInput)
    : Except MergeRefusal MergeAdmission :=
  match checkVerifiedHead input with
  | .error e => .error e
  | .ok cert =>
    match checkForgeReady policy input with
    | .error e => .error e
    | .ok login =>
      if input.tracker == .unreadable then .error .trackerUnreadable
      else match input.files with
      | none => .error .pathsUnreadable
      | some [] => .error .pathsUnreadable
      | some ps =>
        if !input.filesValid then .error .pathsUnreadable
        else if ps.any (isProtectedPath policy) then .error .protectedPath
        else match selectClass policy input login with
        | .error e => .error e
        | .ok selected =>
          if ps.any isWorkflowPath then .error .protectedPath
          else match checkExcluded policy selected input ps with
          | .error e => .error e
          | .ok () =>
            match checkMergeChecks policy selected input.facts.checks with
            | .error e => .error e
            | .ok () => .ok { className := selected.name, head := cert.head, method := selected.method }

def evaluatePolicy (policy : MergePolicy) (input : MergeInput) : Decision :=
  match evaluatePolicyExcept policy input with
  | .ok grant => .admitted grant
  | .error code => .refused code

/-! ## Unbounded Safety Theorems -/

theorem checkVerifiedHead_ok_implies {input : MergeInput} {cert : Certificate}
    (h : checkVerifiedHead input = .ok cert) :
    input.killed = false ∧
    input.certificate = some cert ∧
    cert.headValid = true ∧
    cert.atValid = true ∧
    cert.head = input.facts.head ∧
    cert.head = input.listedHead := by
  unfold checkVerifiedHead at h
  split at h
  · cases h
  · cases hc : input.certificate with
    | none => simp [hc] at h
    | some c =>
      simp only [hc] at h
      split at h
      · cases h
      · split at h
        · cases h
        · rename_i hk hval hne
          simp only [Except.ok.injEq] at h
          subst h
          have hkF : input.killed = false := by cases b : input.killed <;> simp_all
          have hvalF : (!c.headValid || !c.atValid) = false := by
            cases b : (!c.headValid || !c.atValid) <;> simp_all
          have hneF : (c.head != input.facts.head || c.head != input.listedHead) = false := by
            cases b : (c.head != input.facts.head || c.head != input.listedHead) <;> simp_all
          simp only [Bool.or_eq_false_iff, Bool.not_eq_false', bne_eq_false_iff_eq] at hvalF hneF
          exact ⟨hkF, rfl, hvalF.1, hvalF.2, hneF.1, hneF.2⟩

theorem checkForgeReady_ok_implies {policy : MergePolicy} {input : MergeInput} {login : String}
    (h : checkForgeReady policy input = .ok login) :
    input.facts.partialMsg = none ∧
    input.facts.labelsPartial = false ∧
    input.facts.crossRepository = some false ∧
    input.facts.base = some input.defaultBranch ∧
    input.defaultBranch ≠ "" ∧
    input.facts.draft = false ∧
    input.facts.unresolvedThreads = 0 ∧
    input.facts.mergeQueue = false ∧
    input.facts.mergeable = "MERGEABLE" ∧
    immediatelyMergeable input.facts.mergeState = true ∧
    input.facts.labels.any (isHoldLabel policy input) = false := by
  unfold checkForgeReady at h
  dsimp only at h
  split at h
  · cases h
  · rename_i hpart
    cases ha : input.facts.author with
    | none => simp [ha] at h
    | some a =>
      simp only [ha] at h
      split at h
      · cases h
      · split at h
        · cases h
        · split at h
          · cases h
          · split at h
            · cases h
            · split at h
              · cases h
              · rename_i haEmpty hcr hbase hhold hblock
                have hpartF : (input.facts.partialMsg.isSome || input.facts.labelsPartial) = false := by
                  cases b : (input.facts.partialMsg.isSome || input.facts.labelsPartial) <;> simp_all
                simp only [Bool.or_eq_false_iff, Option.isSome_eq_false_iff, Option.isNone_iff_eq_none] at hpartF
                have hcrF : (input.facts.crossRepository != some false) = false := by
                  cases b : (input.facts.crossRepository != some false) <;> simp_all
                have hcrEq : input.facts.crossRepository = some false := bne_eq_false_iff_eq.mp hcrF
                have hbaseF : (input.defaultBranch == "" || input.facts.base != some input.defaultBranch) = false := by
                  cases b : (input.defaultBranch == "" || input.facts.base != some input.defaultBranch) <;> simp_all
                simp only [Bool.or_eq_false_iff, beq_eq_false_iff_ne, bne_eq_false_iff_eq] at hbaseF
                have hholdF : input.facts.labels.any (isHoldLabel policy input) = false := by
                  cases b : input.facts.labels.any (isHoldLabel policy input) <;> simp_all
                have hblockF : checkForgeBlock input.facts = false := by
                  cases b : checkForgeBlock input.facts <;> simp_all
                unfold checkForgeBlock at hblockF
                simp only [Bool.or_eq_false_iff, Bool.not_eq_false', bne_eq_false_iff_eq] at hblockF
                exact ⟨hpartF.1, hpartF.2, hcrEq, hbaseF.2, hbaseF.1,
                       hblockF.1.1.1.1.1, hblockF.1.1.1.1.2, hblockF.1.1.1.2,
                       hblockF.1.1.2, hblockF.1.2, hholdF⟩

/-- Theorem 1: Admission guarantees host is not paused and head is certified and pinned. -/
theorem admit_certified_pinned_head {policy : MergePolicy} {input : MergeInput}
    {grant : MergeAdmission} (h : evaluatePolicy policy input = .admitted grant) :
    input.killed = false ∧
    (∃ cert, input.certificate = some cert ∧
      cert.head = grant.head ∧
      cert.head = input.facts.head ∧
      cert.head = input.listedHead) := by
  unfold evaluatePolicy at h
  cases he : evaluatePolicyExcept policy input with
  | error e => simp [he] at h
  | ok g =>
    simp only [he, Decision.admitted.injEq] at h
    subst h
    unfold evaluatePolicyExcept at he
    cases hvh : checkVerifiedHead input with
    | error e => simp [hvh] at he
    | ok cert =>
      simp only [hvh] at he
      have hCert := checkVerifiedHead_ok_implies hvh
      refine ⟨hCert.1, cert, hCert.2.1, ?_, hCert.2.2.2.2.1, hCert.2.2.2.2.2⟩
      cases hfr : checkForgeReady policy input with
      | error e => simp [hfr] at he
      | ok login =>
        simp only [hfr] at he
        split at he
        · cases he
        · cases hf : input.files with
          | none => simp [hf] at he
          | some ps =>
            cases ps with
            | nil => simp [hf] at he
            | cons p ps' =>
              simp only [hf] at he
              split at he
              · cases he
              · split at he
                · cases he
                · cases hsc : selectClass policy input login with
                  | error e => simp [hsc] at he
                  | ok sel =>
                    simp only [hsc] at he
                    split at he
                    · cases he
                    · cases hex : checkExcluded policy sel input (p :: ps') with
                      | error e => simp [hex] at he
                      | ok u =>
                        simp only [hex] at he
                        cases hmc : checkMergeChecks policy sel input.facts.checks with
                        | error e => simp [hmc] at he
                        | ok u2 =>
                          simp only [hmc, Except.ok.injEq] at he
                          rw [← he]

/-- Theorem 2: Admission guarantees same-repo, default-branch, non-draft, zero unresolved threads, and no hold labels. -/
theorem admit_forge_safety {policy : MergePolicy} {input : MergeInput}
    {grant : MergeAdmission} (h : evaluatePolicy policy input = .admitted grant) :
    input.facts.crossRepository = some false ∧
    input.facts.base = some input.defaultBranch ∧
    input.facts.draft = false ∧
    input.facts.unresolvedThreads = 0 ∧
    input.facts.mergeQueue = false ∧
    input.facts.mergeable = "MERGEABLE" ∧
    immediatelyMergeable input.facts.mergeState = true ∧
    input.facts.labels.any (isHoldLabel policy input) = false := by
  unfold evaluatePolicy at h
  cases he : evaluatePolicyExcept policy input with
  | error e => simp [he] at h
  | ok g =>
    unfold evaluatePolicyExcept at he
    cases hvh : checkVerifiedHead input with
    | error e => simp [hvh] at he
    | ok cert =>
      simp only [hvh] at he
      cases hfr : checkForgeReady policy input with
      | error e => simp [hfr] at he
      | ok login =>
        have hF := checkForgeReady_ok_implies hfr
        exact ⟨hF.2.2.1, hF.2.2.2.1, hF.2.2.2.2.2.1, hF.2.2.2.2.2.2.1,
               hF.2.2.2.2.2.2.2.1, hF.2.2.2.2.2.2.2.2.1,
               hF.2.2.2.2.2.2.2.2.2.1, hF.2.2.2.2.2.2.2.2.2.2⟩

/-- Theorem 3: Admission never allows unreadable tracker, unreadable/empty files, protected paths, or workflow paths. -/
theorem admit_paths_and_tracker_safe {policy : MergePolicy} {input : MergeInput}
    {grant : MergeAdmission} (h : evaluatePolicy policy input = .admitted grant) :
    input.tracker ≠ .unreadable ∧
    (∃ paths, input.files = some paths ∧
      paths ≠ [] ∧
      input.filesValid = true ∧
      paths.any (isProtectedPath policy) = false ∧
      paths.any isWorkflowPath = false) := by
  unfold evaluatePolicy at h
  cases he : evaluatePolicyExcept policy input with
  | error e => simp [he] at h
  | ok g =>
    unfold evaluatePolicyExcept at he
    cases hvh : checkVerifiedHead input with
    | error e => simp [hvh] at he
    | ok cert =>
      simp only [hvh] at he
      cases hfr : checkForgeReady policy input with
      | error e => simp [hfr] at he
      | ok login =>
        simp only [hfr] at he
        split at he
        · cases he
        · rename_i htr
          have htrNe : input.tracker ≠ .unreadable := by
            intro heq; apply htr; simp [heq]
          cases hf : input.files with
          | none => simp [hf] at he
          | some ps =>
            cases ps with
            | nil => simp [hf] at he
            | cons p ps' =>
              simp only [hf] at he
              split at he
              · cases he
              · rename_i hfv
                have hfvT : input.filesValid = true := by
                  cases b : input.filesValid <;> simp_all
                split at he
                · cases he
                · rename_i hprot
                  have hprotF : (p :: ps').any (isProtectedPath policy) = false := by
                    cases b : (p :: ps').any (isProtectedPath policy) <;> simp_all
                  cases hsc : selectClass policy input login with
                  | error e => simp [hsc] at he
                  | ok sel =>
                    simp only [hsc] at he
                    split at he
                    · cases he
                    · rename_i hwf
                      have hwfF : (p :: ps').any isWorkflowPath = false := by
                        cases b : (p :: ps').any isWorkflowPath <;> simp_all
                      exact ⟨htrNe, p :: ps', rfl, by simp, hfvT, hprotF, hwfF⟩

/-- Theorem 4: Passing `checkExcluded` guarantees no HITL label, no class-refused label/path, valid size, and allowed merge method. -/
theorem checkExcluded_ok_implies {policy : MergePolicy} {cls : MergeClass}
    {input : MergeInput} {paths : List String}
    (h : checkExcluded policy cls input paths = .ok ()) :
    let trackerLabels := match input.tracker with | .linked ls _ => ls | _ => []
    let evidenceLabels := input.facts.labels ++ trackerLabels
    evidenceLabels.any (isHitlLabel policy.hitlLabel) = false ∧
    evidenceLabels.any (fun l => cls.refuseLabels.any (fun r => r.toLower == l.toLower)) = false ∧
    paths.any (isRefusedPath cls) = false ∧
    sizeFits cls input = true ∧
    input.facts.methods.allows cls.method = true := by
  unfold checkExcluded at h
  dsimp only at h ⊢
  generalize (input.facts.labels ++ match input.tracker with | .linked ls _ => ls | _ => []) = evLabels at h ⊢
  cases h1 : evLabels.any (isHitlLabel policy.hitlLabel)
  case true => simp [h1] at h
  case false =>
    simp only [h1, Bool.false_eq_true, ↓reduceIte] at h
    cases h2 : evLabels.any (fun l => cls.refuseLabels.any (fun r => r.toLower == l.toLower))
    case true => simp [h2] at h
    case false =>
      simp only [h2, Bool.false_eq_true, ↓reduceIte] at h
      cases h3 : paths.any (isRefusedPath cls)
      case true => simp [h3] at h
      case false =>
        simp only [h3, Bool.false_eq_true, ↓reduceIte] at h
        cases h4 : sizeFits cls input
        case false => simp [h4] at h
        case true =>
          simp only [h4, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at h
          cases h5 : input.facts.methods.allows cls.method
          case false => simp [h5] at h
          case true => exact ⟨rfl, rfl, rfl, rfl, rfl⟩

/-- Theorem 5: Passing `checkMergeChecks` guarantees every required check passed with a trusted producer AND the reviewer app check passed. -/
theorem checkMergeChecks_ok_implies {policy : MergePolicy} {cls : MergeClass}
    {checks : List HeadCheck}
    (h : checkMergeChecks policy cls checks = .ok ()) :
    let current := latestChecks checks
    (∀ name ∈ requiredCheckNames policy cls checks,
      let evidence := current.filter (fun c => c.name == name)
      passedChecks evidence = true ∧ evidence.any (fun c => c.required || c.app.isSome) = true) ∧
    passedChecks (current.filter (fun c => c.app == some policy.reviewerApp && c.name == cls.reviewerCheck)) = true := by
  unfold checkMergeChecks at h
  dsimp only at h ⊢
  cases hreq : (requiredCheckNames policy cls checks).all (fun name =>
      let evidence := (latestChecks checks).filter (fun c => c.name == name)
      passedChecks evidence && evidence.any (fun c => c.required || c.app.isSome))
  case false => simp only [hreq, Bool.not_false, ↓reduceIte] at h; cases h
  case true =>
    simp only [hreq, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at h
    cases hrev : passedChecks ((latestChecks checks).filter (fun c => c.app == some policy.reviewerApp && c.name == cls.reviewerCheck))
    case false => simp only [hrev, Bool.not_false, ↓reduceIte] at h; cases h
    case true =>
      refine ⟨?_, rfl⟩
      intro name hmem
      exact Bool.and_eq_true_iff.mp (List.all_eq_true.mp hreq name hmem)

/-- Theorem 6: Fail-closed ordering — an app check group with any missing ID retains ALL runs (so a failing run cannot be hidden). -/
theorem latestGroup_ambiguous_app_retains_all (group : List HeadCheck)
    (hNonEmpty : group ≠ [])
    (hApp : ∀ c, group.head? = some c → c.app.isSome = true)
    (hMissingId : group.any (fun c => c.id.isNone) = true) :
    latestGroup group = group := by
  unfold latestGroup
  cases group with
  | nil => contradiction
  | cons c cs =>
    have hcApp : c.app.isSome = true := hApp c rfl
    have hNotAll : (c :: cs).all (fun x => x.id.isSome) = false := by
      simp only [List.any_eq_true, Option.isNone_iff_eq_none] at hMissingId
      rcases hMissingId with ⟨x, hxMem, hxNone⟩
      simp only [List.all_eq_false]
      exact ⟨x, hxMem, by simp [hxNone]⟩
    simp [hNotAll, hcApp]

end JigFormal.DelegatedMerge.Policy
