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
every test loads is not hidden behind a missing owner. A condition, a command
or a step of the workflow that the reader does not understand leaves its suite
`unknown`. The exception is a command it does not know in a job that never
fetches the repository's files: that one has no test to run.

A run counts as having happened only with its archived records: the event,
the base and head of the pull request, the merge that was tested, the workflow
with its revision, and one result for every expected job and for each part a
job is split into (a matrix leg), all from one attempt of one run and all
matching the change.
`ci-run-archive.ts` gives their form and the rules for a match. The host
collects them, and nothing here fetches one. Without them, or with one that does not
match, the execution is unknown. What a smaller selection would have saved, and
whether somebody made the run full on purpose, is unknown in either case.

## What a setting does

`settings-map.ts` is the host's list of the settings that are probed, each
with its entry in the reference, the function that reads it, the values to
supply and a function that uses the value, which shows its effect. A change that
edits none of those entries or of the files that read them is no case.

The past code runs only in the sandbox. Each setting is left out, supplied
with fixed values and supplied with the default its entry states, all at the
commit under review. Each of these runs is a process of its own, and the run
without the setting is made twice: an answer that changes between the two says
nothing of the setting. The evidence keeps two things apart: what the reader of
the setting passes on, and what the function that uses it then did. A value that
is accepted is not yet one that works, and where no such function is mapped the
check does not say that it does.

| What the evidence shows | What becomes of it |
| --- | --- |
| The reference and the code agree | No finding |
| They disagree | A finding of kind `default` or `ignored-option` |
| The wording is open, two forms of a default may or may not amount to the same, or a value is passed on and nothing shows its effect | A finding of kind `question`, for a person |
| A piece is missing or could not be observed | The case is incomplete |

## Limits worth knowing

- **Few changes are cases for the settings.** In the range the protocol fixes,
  6 of 500 changes touch a mapped setting. The protocol asks for 20 complete
  pairs, so a study needs more settings in the map or ends with a request for
  more evidence.
- **A large change does not fit in one request.** A change of more than about
  fifty files can be over the protocol's limit, and so can a smaller one with
  many findings. It is reported as too large.
- **Past code is believed about itself.** The sandbox confines it, but code
  written to lie about what it did cannot be told from code that did it.
- **A file that code reads beside itself is not there.** A reader of a setting
  that asks for its own place is a gap. A module it imports is not checked for
  that, and neither is a path relative to the working directory.
- **The reference is read by a few fixed rules.** A default has to be the first
  clause of its table cell. Anything else is a question, not a contradiction.
  Most real entries add a condition or an example that the rules do not read.
  The check then asks about an option that is ignored, also where a person
  would call it a contradiction. The judge, who sees the words, may say so.
  Words of the kind "retired" or "ignored" in the heading or the paragraphs
  around a table have the same result, and the evidence quotes the row alone.
- **Silence is no proof of good wording.** Words the rules do not know, on a
  setting that works, give no finding.

## Files

| File | What it does |
| --- | --- |
| `routing.ts`, `routing-rules.ts`, `routing-ownership.ts` | Work out a past change's test selection again |
| `routing-readers.ts` | The `test_ownership` and `validation_plan` evidence |
| `workflow-jobs.ts`, `workflow-commands.ts`, `workflow-conditions.ts`, `workflow-legs.ts`, `workflow-reader.ts` | The `workflow_scope` evidence |
| `ci-run-archive.ts` | Matches the archived records of a run to a change |
| `settings-map.ts` | The settings that are probed |
| `settings-entry.ts`, `settings-reference.ts` | The `configuration_reference` evidence |
| `settings-closure.ts`, `settings-observed.ts`, `settings-behavior.ts` | The `setting_behavior` evidence |
| `settings-probe.ts`, `settings-probe-review.ts`, `settings-probe-steward.ts` | The programs that call the past code in the sandbox |
