# Find unnecessary full test runs

A change should run the tests it can break. A test selection that cannot tell which tests those are runs every test instead. That is safe, and it is slow. One common reason is a missing owner: no area of the repository says which tests belong to a changed file.

This procedure looks at one past change and reports two things:

- **A changed path without a test owner.** Every test is selected for it. The report says whether anything else in the change asks for every test too. When something does, giving the path an owner is still worthwhile, and the report does not advise fewer tests for this change.
- **A selected test suite that no job runs.** The plan asks for the suite, and the workflow skips it or has no job for it. Where the record of the real run is stored, a suite also counts as not run when that run skipped every job that could run it. A run that was held back, or that only repeated the result of another, does not count.

A full run with another reason, such as a file that every test loads, is explained in the evidence and is not reported.

## What it needs

It asks the host for two permissions:

- `snapshot.read`: to read the evidence recorded for the change.
- `judge.send`: to have the host send that evidence and the report to one model, the one the host approved, for a second opinion.

Asking is not having: the host grants both or the procedure does not run. The procedure itself runs no test, changes no file and reaches no network.

The evidence has four parts:

| Name              | What it holds                                                    |
| ----------------- | ---------------------------------------------------------------- |
| `changed_paths`   | The files of the change, both names of a renamed file            |
| `test_ownership`  | The changed paths by the area that owns their tests              |
| `validation_plan` | The tests the repository's rules select, and every reason for it |
| `workflow_scope`  | The workflow jobs that run the selected suites                   |

## Settings

`paths` is a list of path patterns. A missing owner is reported for a whole directory, when a changed file anywhere in it matches a pattern. Use `["**"]` for the whole repository.

## What it cannot say

- **What ran.** The selection is worked out again from the rules as they were at that commit. It is a simulation. Only the stored record of the real run shows what ran, and without that record the report says nothing about it.
- **Whether a full run was asked for on purpose.** No record says so.
- **Whether a suite runs, when the workflow does not show it.** A step with a command the procedure does not know may run any test, and a step may run in only some of the parts a suite is split into. A job that was skipped because an earlier one failed or was cancelled proves nothing either. Such a suite is no finding, and the report does not mention it, so a report without a finding does not say that every suite runs. The `workflow_scope` evidence names the suite with what is known of it, and the judge is told to look there.
- **What a smaller selection saves.** It claims no saved time and no saved money.
- **Whether a test is good.** It sees who owns the tests of a path, not what they assert.

When part of the evidence is missing or has an unknown form, the report is marked incomplete, and standard error names the part with the unknown form. It is never an empty report that looks like a clean one.
