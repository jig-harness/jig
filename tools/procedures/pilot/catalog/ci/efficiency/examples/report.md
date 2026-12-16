# Example report

An invented change edits two files, `bunfig.toml` and `services/example/main.ts`. Every test run loads the first one. No area names the tests of the second.

## Findings

### `owner-1`: no test owner for `services/example/main.ts`

- **What is so:** No area of `services/example/main.ts` (services) names its own tests. In the simulated plan that selects every test. So does another reason: every test run loads `bunfig.toml`.
- **What to do:** Give `services/example/main.ts` an area that names its tests, or a prose area where nothing is to be tested. Keep every test for this change, which has another reason to run them all.
- **Evidence:** `changed_paths`, `test_ownership`, `validation_plan`

### `suite-1`: the suite `browser` does not run

- **What is so:** The simulated plan selects the suite `browser`, and its job `browser-suite` waits for area `docs`, which the change does not affect.
- **What to do:** Let a job run `browser` whenever the plan selects it.
- **Evidence:** `validation_plan`, `workflow_scope`

## What this report leaves open

The plan is a simulation. No record of the real run was stored, so the report does not say which jobs ran or how long they took.
