-- Compiled after the project imports and projectModules declaration.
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
    throwError m!"proof(s) depend on the sorryAx axiom: {unproved}"

  let mut seen : List Name := []
  if obligations.isEmpty then
    throwError "[proof-obligation] proof obligation register is empty"
  for entry in obligations do
    let name := entry.property
    if seen.contains name then
      throwError "[proof-obligation] duplicate proof obligation {name}"
    seen := name :: seen
    let some (.thmInfo thm) := env.find? name | throwError "[proof-obligation] missing proof obligation {name}"
    unless inProject name do
      throwError "[proof-obligation] proof obligation {name} is outside the project"
    let some (.defnInfo expected) := env.find? entry.expected |
      throwError "[proof-obligation] proof obligation {name} needs an expected proposition"
    unless thm.type == expected.value do
      throwError "[proof-obligation] proof obligation {name} has changed type, expected {expected.value}, got {thm.type}"
    for assumption in ← Lean.collectAxioms name do
      unless entry.assumptions.contains assumption do
        throwError "[proof-obligation] proof obligation {name} uses unapproved axiom {assumption}"
    let dependencies := (ConstantInfo.thmInfo thm).getUsedConstantsAsSet.toList.filter inProject
    unless dependencies.all entry.dependencies.contains && entry.dependencies.all dependencies.contains do
      throwError "[proof-obligation] proof obligation {name} has changed dependencies, got {dependencies}"
    for record in entry.retirements do
      if [record.assertion, record.replay, record.mutationCheck].any (·.trimAscii.isEmpty) then
        throwError "[proof-obligation] proof obligation {name} lacks retirement evidence"
