# Running a study

Trying a check on past changes settles nothing when the changes are picked
after seeing the results, when a model is asked again until its answer looks
right, or when whoever grades the advice knows which side gave it. This
command runs the [pilot protocol](../../../docs/procedure-pilot.md) from end to
end so that none of these can happen. It chooses the changes first and seals the
choice, makes every attempt once, and hands a grader the advice without saying
where it came from.

It replays the [pilot's procedures](../pilot/README.md) over past changes of one
repository, each first as a check alone and then with a model as the
[judge](../../../GLOSSARY.md#jig-procedure) of its findings. It is
**experimental** and ships with no release. A verdict recommends a next step
to a person and turns nothing on.

## The steps

```sh
bun tools/procedures/replay.ts prepare --study <private study.yaml>
bun tools/procedures/replay.ts run     --study-id <id>
bun tools/procedures/replay.ts verify  --study-id <id>
bun tools/procedures/replay.ts grade   --study-id <id> --verdicts <grades.json>
bun tools/procedures/replay.ts report  --study-id <id>
bun tools/procedures/replay.ts recheck --study-id <id> --case <case> --corrected <commit>
```

Each prints one JSON object. Exit 0 means done. Exit 1 means refused, with
`{"ok": false, "code", "reason"}` on stderr. Exit 2 is a usage error. Only `run`
asks a model anything.

1. **Write the study file.** Copy [`../pilot/study/`](../pilot/study/) to a
   private directory outside every Git working tree, and append its
   `study.template.yaml` to the copy of `study.yaml`. The template holds the
   numbers and commits the protocol fixes. Fill in the commit the catalog is
   pinned to, where it and the repository lie, who grades, the last day the judge
   model may know of, the changes with a known answer, and the values of this
   machine that may not leave it, such as its host name. The home directory, the
   Jig home and the paths in the file are added for you. A key nobody knows is
   refused.
2. **`prepare`** selects the cases from what each change edits, then looks at the
   host, freezes the evidence of every case and seals the study. When something
   is missing it seals nothing, and still prints the selection with every
   `blocker` it found: `isolation`, `inference`, `budget`, `grader`, `procedure`
   or `evidence`. The same study prepared twice is one study.
3. **`run`** builds every case again, refuses a study that is no longer the
   sealed one, and makes each check and each request once. Stop it with Ctrl-C or
   by removing the grant, and take it up again with the same command: nobody is
   asked twice, and a request that was cut short stays the first attempt. It
   ends by writing `packet.json` for the grader.
4. **`verify`** builds every case again, runs each completed check again and
   compares both with what was frozen. It records no attempt.
5. **`grade`** takes the grader's file. The first grades stand, and a graded study
   takes no more attempts.
6. **`report`** writes `report.json` and `report.md`. It works at any time, also
   after a run that was cut short and before anybody graded.
7. **`recheck`** compares a past case of a machine setting with the commit that
   corrected it: leaving the setting out and supplying it must each agree with the
   entry as it is now and behave as before. With `--intervention <key>` the result
   is recorded in the [findings store](../store/README.md) as a historical replay,
   which never closes a finding.

## What the host must grant

`prepare`, `run`, `verify` and `recheck` all need every procedure of the study
granted in `procedures/host.yaml`, and a machine that
[confines a check](../README.md#can-this-machine-run-a-check). Run the command
from a checkout that does not contain the host's credential command. What a grant
says is in [Granting a replay](../README.md#granting-a-replay). Grant only what
you would let the study spend: `prepare` prints the most each procedure can cost
as `costs`, and a run ends once a request no longer fits the procedure's ceiling
or the account's day.

A study belongs to the route it was sealed under. Another model, price or limit
is refused as `route-drift`, and any change of the study file, a procedure, the
protocol or the rubric as `changed`. Either needs a new study.

## How to grade

The grader is the person the study file names, who wrote neither report. Give
them `packet.json` and nothing else of the study's directory: `key.json` says
which report each item came from, and `report.md` counts the items by it. The
packet holds the two commits and the evidence of every case, what was observed,
what was advised, and the rubric. Evidence whose `text` is `null` was too long to
keep or has expired, and is in the two commits all the same.

Their file names the packet's digest, themselves and their time, and gives every
item exactly one grade. `confirmed` and `refuted` name the evidence, and `unknown`
says what is missing.

```json
{
  "version": 1,
  "packet": "<the packet's digest>",
  "grader": "<the name in the study file>",
  "produced_neither_report": true,
  "started_at": "2026-12-20T09:00:00Z",
  "finished_at": "2026-12-20T10:30:00Z",
  "minutes": 85,
  "observations": [
    { "item": "o-…", "verdict": "confirmed", "evidence": ["the head commit"] }
  ],
  "recommendations": [
    { "item": "r-…", "verdict": "unknown", "evidence": [], "reason": "…" },
    { "item": "r-…", "verdict": "refuted", "evidence": ["…"], "same_as": "r-…" }
  ]
}
```

`same_as` is for advice that asks for the same as another item about the same
cause in other words. Grading is due a week after the last attempt. The report
says whether it was in time.

## What stays private

Everything a study keeps is in `studies/<id>/` of the repository's findings
store, under the Jig home. Publish none of it.

| File | What it holds |
| --- | --- |
| `sealed.json` | The cases, the exclusions and the digest of every input. No evidence text |
| `run.json` | When each procedure last ran, and why a case was not begun or not sent |
| `packet.json` | What the grader reads, claims and evidence included |
| `key.json` | Which report each item is in, without its text |
| `grades.json` | The grades as they were first taken |
| `report.json`, `report.md` | What the study came to. They quote no claim |

The store's [`expire`](../store/README.md#expiry) clears the evidence and the
claims, and removes every packet. Grade before that: a packet whose words have
expired cannot be made again. The counts, the digests and the grades stay.

## What a verdict rests on

Only ordinary cases decide, and the protocol's rules apply in order. Incidents and
controls are counted apart, and so are cases whose CI run is on record and those
that only simulate one. When a procedure has ordinary cases of both kinds, those
with more complete pairs decide and the report shows the other as well.

- **No saving is claimed.** Nothing here measures runner-minutes.
- **The judge may remember.** The report lists every case that is no newer than
  the last day its model may know of, or every case while nobody states that day.
- **What both reports missed is not known**, and no count says otherwise.

## Files

| File | What it does |
| --- | --- |
| `study-file.ts` | Reads the private study file |
| `commits.ts`, `examine.ts`, `select.ts`, `choose.ts` | Draw the cases from the range |
| `host.ts`, `blockers.ts`, `prepare.ts`, `freeze.ts` | Look at the host and freeze the cases |
| `plan.ts`, `seal.ts`, `files.ts` | Seal a study and find it again |
| `execute.ts`, `settle.ts`, `pairs.ts` | Run and verify it, and keep what came of it |
| `packet.ts`, `grades.ts`, `score.ts`, `verdict.ts` | The packet, its grades and what they say |
| `conclude.ts`, `model.ts`, `markdown.ts` | Take the grades and write the report |
| `recheck.ts`, `probes.ts` | Look at a corrected commit |
