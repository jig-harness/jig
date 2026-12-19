/-- Evidence kept for each assertion a replay and proof replace. -/
structure Retirement where
  assertion : String
  replay : String
  mutationCheck : String

/-- The expected proposition is a separate definition so the checker can
    compare its elaborated body with the compiled theorem statement. -/
structure Obligation where
  property : Lean.Name
  expected : Lean.Name
  assumptions : List Lean.Name
  dependencies : List Lean.Name
  retirements : List Retirement
