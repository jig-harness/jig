# The pilot's two procedures

A change that edits one file can start every test, and a reference can go on
naming a default the code gave up. Someone who looks into either once learns
the answer for one change. These two [procedures](../../../GLOSSARY.md#jig-procedure)
ask the same questions of any past change, so a later study can see whether a
model's second opinion adds anything to a repeatable check. They are examples
for the manual pilot, run over past changes only, and are **experimental**. They
change no test selection, no setting and no document.

The [pilot protocol](../../../docs/procedure-pilot.md) sets the rules,
[ADR-0032](../../../docs/adr/ADR-0032-procedure-permissions.md) the
permissions and the [replay library](../README.md) the isolation and the
limits. There is no command for a study yet.

## What each one asks

| Instance | Where it comes from | What it reports |
| --- | --- | --- |
| `service-tests` | [`catalog/`](catalog/ci/efficiency/README.md), an example of a shared catalog, pinned to a commit | A changed path without a test owner, which makes every test run, and a selected suite that no job runs |
| `machine-defaults` | [`study/`](study/study.yaml), a repository's own check and prompt | A documented default the code does not have, an option that is ignored and not described so, and wording that leaves the answer open |

Both go through the same steps. The evidence is frozen first. The check reads
it in the sandbox, and its report is frozen before the judge is asked, also
when it found nothing. The judge gets the same evidence, decides on every
finding of the check and may add its own. An answer that leaves a finding out
or cites evidence the case does not hold is refused, and the check's report
stays as it was.

## Which tests a change selects

The readers run this repository's own routing functions over the catalog, the
files and the code of the past commit. That is sound only while the routing
rules are the same, so the rules of that commit are compared with the
installed ones. An edition that differs is accepted only when
`routing-rules.ts` lists it as selecting alike, with the reason. After an edit
to one of those files, past cases are incomplete until somebody has compared
the two editions and listed both.

**A selection is a simulation, and says nothing of what ran.** The evidence
names every reason that would be enough alone for a whole run, so a file that
every test loads is not hidden behind a missing owner. A condition of the
workflow that the reader does not understand leaves its suite `unknown`.

A run counts as having happened only with its archived records: the event,
the base and head of the pull request, the merge that was tested, the workflow
with its revision and every job's result, all matching the change.
`ci-run-archive.ts` gives their form and the rules for a match. The host
collects them, and nothing here fetches one. Without them, or with one that does not
match, the execution is unknown. What a smaller selection would have saved is
unknown in either case.

## What a setting does

`settings-map.ts` is the host's list of the settings that are probed, each
with its entry in the reference, the function that reads it, the values to
supply and a consumer that shows its effect. A change that edits none of those
entries or functions is no case.

The past code runs only in the sandbox. Each setting is left out, supplied
with fixed values and supplied with the default its entry states, all at the
commit under review. The evidence keeps two things apart: what the reader of
the setting passes on, and what a consumer then did. A value that is accepted
is not yet one that works, and without a consumer the check does not say that
it does.

| What the evidence shows | What becomes of it |
| --- | --- |
| The reference and the code agree | No finding |
| They disagree | A finding of kind `default` or `ignored-option` |
| The wording is open, or an effect was looked for and not seen | A finding of kind `question`, for a person |
| A piece is missing or could not be observed | The case is incomplete |

## Limits worth knowing

- **Few changes are cases for the settings.** With the four settings mapped
  now, 6 of the 500 changes on `main` before this was written qualify. The
  protocol asks for 20 complete pairs, so a study needs more settings in the
  map or ends with a request for more evidence.
- **A large change does not fit in one request.** A change of more than about a
  hundred files can be over the protocol's limit. It is reported as too large.
- **The reference is read by a few fixed rules.** A default has to be the first
  clause of its table cell. Anything else is a question, not a contradiction.

## Files

| File | What it does |
| --- | --- |
| `routing.ts`, `routing-rules.ts`, `routing-ownership.ts` | Work out a past change's test selection again |
| `routing-readers.ts` | The `test_ownership` and `validation_plan` evidence |
| `workflow-jobs.ts`, `workflow-conditions.ts`, `workflow-reader.ts` | The `workflow_scope` evidence |
| `ci-run-archive.ts` | Matches the archived records of a run to a change |
| `settings-map.ts` | The settings that are probed |
| `settings-entry.ts`, `settings-reference.ts` | The `configuration_reference` evidence |
| `settings-closure.ts`, `settings-observed.ts`, `settings-behavior.ts` | The `setting_behavior` evidence |
| `settings-probe.ts`, `settings-probe-review.ts`, `settings-probe-steward.ts` | The programs that call the past code in the sandbox |
