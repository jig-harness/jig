-- Compiled after the project imports, projectModules and violationExitCode.
private def rejectProof (message : String) : Lean.Elab.Command.CommandElabM α := do
  let some path ← IO.getEnv "JIG_PROOF_VIOLATION_FILE" |
    throwError "proof check has no violation output path"
  IO.FS.writeFile path message
  IO.Process.exit violationExitCode

-- Unicode White_Space, including nonbreaking and typographic spaces.
private def evidenceSpace (c : Char) : Bool :=
  let n := c.toNat
  (n >= 0x09 && n <= 0x0D) || (n >= 0x2000 && n <= 0x200A) ||
    [0x20, 0x85, 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000].contains n

def checkObligations : Lean.Elab.Command.CommandElabM Unit := do
  let env ← getEnv
  let inProject := fun name =>
    ((env.getModuleIdxFor? name).bind fun idx =>
      env.header.moduleNames[idx.toNat]?).any fun mod => projectModules.contains mod.toString
  let mut unproved : Array Name := #[]
  for (name, _) in env.constants.toList do
    unless inProject name do continue
    let axioms ← Lean.collectAxioms name
    if axioms.contains `sorryAx then
      unproved := unproved.push name
  unless unproved.isEmpty do
    rejectProof s!"proof(s) depend on the sorryAx axiom: {unproved.toList.map Name.toString}"

  let mut seen : List Name := []
  if obligations.isEmpty then
    rejectProof s!"proof obligation register is empty"
  for entry in obligations do
    let name := entry.property
    if seen.contains name then
      rejectProof s!"duplicate proof obligation {name}"
    seen := name :: seen
    let some (.thmInfo thm) := env.find? name | rejectProof s!"missing proof obligation {name}"
    unless inProject name do
      rejectProof s!"proof obligation {name} is outside the project"
    let some (.defnInfo expected) := env.find? entry.expected |
      rejectProof s!"proof obligation {name} needs an expected proposition"
    unless thm.type == expected.value do
      rejectProof s!"proof obligation {name} has changed type, expected {repr expected.value}, got {repr thm.type}"
    for assumption in entry.assumptions do
      let some (.axiomInfo _) := env.find? assumption |
        rejectProof s!"proof obligation {name} has invalid allowed axiom {assumption}"
    for assumption in ← Lean.collectAxioms name do
      unless entry.assumptions.contains assumption do
        rejectProof s!"proof obligation {name} uses unapproved axiom {assumption}"
    let dependencies := (ConstantInfo.thmInfo thm).getUsedConstantsAsSet.toList.filter inProject
    unless dependencies.all entry.dependencies.contains && entry.dependencies.all dependencies.contains do
      rejectProof s!"proof obligation {name} has changed dependencies, got {dependencies.map Name.toString}"
    for record in entry.retirements do
      if [record.assertion, record.replay, record.mutationCheck].any (fun field => field.toList.all evidenceSpace) then
        rejectProof s!"proof obligation {name} lacks retirement evidence"
