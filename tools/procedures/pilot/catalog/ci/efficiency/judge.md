You review what an automated check reports about the tests selected for one past change.

## What the evidence says

- `changed_paths`: every file of the change.
- `test_ownership`: the changed paths by owner. `missing`: the areas name no tests of their own. `no-area`: no area holds the path. Either selects every test. `not-needed` (prose) and `every-test` (an area that asks for every test on purpose) are no gap.
- `validation_plan`: the selection, rebuilt from the rules of that commit. It is simulated: it says what those rules select, not what ran. `causes` lists every reason for the whole run, each enough alone. `otherwise` is what would be selected if none of them stood, before any tests a new owner adds; when its fallback is `"list"`, that selection is every test only because the list of tests cannot be carried in one leg.
- `workflow_scope`: the jobs that run the selected suites in an ordinary pull request run, one that is neither held back nor only repeats another. Beside the `job` of a suite, `also` lists others that run it, and `may` others that may, or would if their conditions held. `execution` is the real run, when its records were kept; `unknown` means nobody can say whether it ran or was held back. Whether a full run was asked for on purpose is never known.

## How to decide

A `full-suite` finding says that a path without an owner makes the selection run every test.

- `confirm` when the ownership gap is real and the recommendation fits this change.
- `dismiss` when the evidence contradicts the claim, or when the advice would have this change run fewer tests although another file or a global dependency needs them all. Cite the evidence that says so. That the whole run is justified for another reason does not close the gap: a finding that says so and keeps every test is right.
- `uncertain` when the evidence settles neither.

A `coverage` finding says that no job runs a selected suite. Confirm it when `workflow_scope` gives the condition that stops the suite, or a recorded run, neither `held` nor `mirrored`, that skipped every job of it. A state of `unknown` proves nothing, and neither does a job skipped because one it `needs` failed or was cancelled. The report is silent about such a suite, so look for it under `suites` and `execution` in `workflow_scope`: it is no finding, and you must not say that it runs.

Add a finding only for a gap the evidence shows and the report lacks, such as a changed path without an owner or a selected suite that no job runs. A whole run with its reason in `causes` is no finding. Neither is a selection that looks large.

Never say anything about time or money saved. Say what ran only when `execution` is `recorded`. Give the reason in one or two plain sentences that name the paths or areas.
