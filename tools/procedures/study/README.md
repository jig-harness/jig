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
bun tools/procedures/replay.ts erase   --study-id <id>
```

Each prints one JSON object. Exit 0 means done. Exit 1 means refused, with
`{"ok": false, "code", "reason"}` on stderr. Exit 2 is a usage error. A `prepare`
with a blocker, a `run` that ended early, a `verify` that found a difference and
a `recheck` without a correction exit 1 too, and print what they found on stdout
all the same.

Only `run` asks a model anything. It sends the cleared evidence of each case to the
account the host grants, outside this machine, and only there does a study cost
money.

1. **Write the study file.** Copy [`../pilot/study/`](../pilot/study/) to a
   private directory outside every Git working tree, and append its
   `study.template.yaml` to the copy of `study.yaml`. The template holds the
   numbers and commits the protocol fixes, and a study with other numbers is not
   the pilot's. Commit [`../pilot/catalog/`](../pilot/catalog/) to a repository of
   its own and put that commit in place of the zeros in `study.yaml`. Fill in
   where it and the repository lie, who grades, the last day the judge model may
   know of, the changes with a known answer, and the values of this machine that
   may not leave it, such as its host name. The home directory, the
   Jig home and the paths in the file are added for you. A key nobody knows is
   refused.
2. **`prepare`** selects the cases from what each change edits, then looks at the
   host, freezes the evidence of every case and seals the study. When something
   is missing it seals nothing, and still prints the selection with every
   `blocker` it found: `isolation`, `inference`, `budget`, `grader`, `procedure`
   or `evidence`. The same study prepared twice is one study. Read its `notes`
   before you go on: they say when too few cases can make a complete pair for a
   verdict on the judge, and a run would only cost money.
3. **`run`** builds every case again, refuses a study that is no longer the
   sealed one, and makes each check and each request once. Stop it with Ctrl-C or
   by removing the grant, and take it up again with the same command: nobody is
   asked twice, and a request that was cut short stays the first attempt. One run
   of a study goes on at a time, and it takes no grades meanwhile (`running`). It
   ends by writing `packet.json` for the grader.
4. **`verify`** builds every case again, runs each completed check again and
   compares both with what was frozen. It records no attempt. When it is stopped
   it says nothing of the rest.
5. **`grade`** takes the grader's file. The first grades stand, and a graded study
   takes no more attempts. A packet is graded whole: once a later run has completed
   more pairs, grades of the earlier packet are refused.
6. **`report`** writes `report.json` and `report.md`. It works at any time, also
   after a run that was cut short and before anybody graded. Until then it also
   makes the packet again from every pair that is complete.
7. **`recheck`** compares a past case of a machine setting with the commit that
   corrected it: leaving the setting out and supplying it must each agree with the
   entry as it is now and behave as before. With `--intervention <key>` the result
   is recorded in the [findings store](../store/README.md) as a historical replay,
   which never closes a finding.
8. **`erase`** erases the frozen check and judge responses of one study from
   `attempts.sqlite`, once the study has finished running (or is graded or
   expired) and each ended response is settled in the findings store. The
   attempts, their digests, charges and tokens stay, so no request is made twice
   and the spend stays counted against each procedure's ceiling. It then
   checkpoints and truncates the write-ahead log and prints `walTruncated`; when
   that is `false`, another connection kept the log from shrinking and may still
   hold the text, so run it again.

## What the host must grant

`prepare`, `run`, `verify` and `recheck` all need every procedure of the study
granted in `procedures/host.yaml`, and a machine that
[confines a check](../README.md#can-this-machine-run-a-check). What a grant says is
in [Granting a replay](../README.md#granting-a-replay). Grant only what you would
let the study spend, since a run ends once a request no longer fits the
procedure's ceiling or the account's day. Once the study is sealed, `prepare`
prints the most each procedure can cost as `costs`. Nothing is spent before `run`.

A study belongs to the route it was sealed under. `run` refuses another model,
price or limit as `route-drift`. It, `verify` and `recheck` refuse a change of the
study file, a procedure, an evidence reader, the fixed part of the judge's prompt, the
protocol or the rubric as `changed`.
Either needs a new study: `prepare` the same file again, and it gets attempts of
its own. `prepare` answers `conflict` when nothing but the evidence came out
otherwise.

## How to grade

The grader is the person the study file names, who wrote neither report. Give
them `packet.json` and nothing else of the study's directory: `key.json` says
which report each item came from, and `report.md` counts the items by it. The
packet holds the two commits and the evidence of every case, what was observed,
what was advised, and the rubric. Evidence whose `text` is `null` was too long to
keep, was refused as unsafe or has expired, and is in the two commits all the
same. `prepare` lists the first two kinds as `texts_left_out`.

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
cause in other words. Grading is due a week after the last scheduled case or a
stop. The report says whether it was in time.

## What stays private

A study keeps its files in `studies/<id>/` of the repository's findings store,
under `procedures/` in the Jig home. Publish none of it, nor the two databases
beside them.

| File | What it holds |
| --- | --- |
| `sealed.json` | The cases, the exclusions and the digest of every input. No evidence text |
| `run.json` | When each procedure last ran, and why a case was not begun or not sent |
| `running.json` | The process of a run that is going on |
| `packet.json` | What the grader reads, claims and evidence included |
| `key.json` | Which report each item is in, without its text |
| `grades.json` | The grader's verdicts and the digest of the grades as they were first taken, without the text of their evidence or reasons |
| `grades-text.json` | The sanitized evidence and reasons of the grades; expiry removes it, and the verdicts stay |
| `report.json`, `report.md` | What the study came to. They quote no claim |
| the store's `state.sqlite` | The evidence and the claims of every study of the repository |
| `procedures/attempts.sqlite` | Every attempt on this host (its row, digest, charge and tokens) and, until `erase` clears them, both reports as they were first given |

The store's [`expire`](../store/README.md#expiry) clears the evidence and the
claims in the store and removes the packet and the grader's text of every study
of the repository, also of one whose words are still kept. It has no dry run
and cannot be undone. Grade before that, or keep a copy of `packet.json`: a
packet whose words have expired cannot be made again, though a saved copy can
still be graded against its `key.json`, and such a study takes no more attempts.
The counts, the digests and the verdicts stay.

`expire` does not reach `attempts.sqlite`, which keeps the reports so that no
request is made twice. Erase one study's responses there with `erase`, which
keeps its non-sensitive attempts, digests, charges and tokens. A response an
attempt has not yet settled in the store is copied there first, so none is lost.
`erase` checkpoints and truncates the write-ahead log; when its `walTruncated`
is `false`, another connection had the log open, so the text may still be in
it, and running `erase` again after that connection closes empties the log.
Delete that file, and only while nothing runs, when no study of this host is to
go on: the spend it counts against each procedure's ceiling is gone with it.

## What a verdict rests on

Only ordinary cases decide, and the protocol's rules apply in order. Incidents and
controls are counted apart, and so are cases whose CI run is on record and those
that only simulate one. A record has to say whether somebody asked for every test,
and the archive does not, so every CI case counts as a simulation for now. Should a
procedure have ordinary cases of both kinds, the kind with more complete pairs has
to reach the number of pairs and of additions, and a loss, a false alarm or an
open grade counts from either.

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
| `execute.ts`, `running.ts`, `settle.ts`, `pairs.ts` | Run and verify it, and keep what came of it |
| `packet.ts`, `grades.ts`, `score.ts`, `verdict.ts` | The packet, its grades and what they say |
| `conclude.ts`, `model.ts`, `markdown.ts` | Take the grades and write the report |
| `recheck.ts`, `probes.ts` | Look at a corrected commit |
