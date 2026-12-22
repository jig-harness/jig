# Pull-request labels Jig writes and reads

Version 1 · stable

A repository can have Jig show on each pull request where its
[drive](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#pr-drive-loop) or its
follow-up after the merge stands, as a label, and can let a person tell the
[dispatcher](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) what
to do with a pull request by adding one. This chapter is for a program that
filters or acts on those labels: a dashboard, a board, a repository's own
automation.

The labels are off until the repository sets `dispatch.labels.enabled`, and
every name carries the repository's prefix, `dispatch.labels.prefix`
(`jig:` by default, which the tables below show). **Compatibility boundary:**
every `tick`-written projection in this chapter (reconciling state labels,
granting or withdrawing `jig:ready`, and acting on `jig:drive`) belongs to
`main`'s retired standalone dispatcher (`v0.442.5`). On `hub-1.0`, the
hosted Hub tracks merge readiness directly and does not run a host tick or
project `jig:ready`, so consumers on `hub-1.0` must not treat a legacy
`jig:ready` label as a current Hub merge-readiness signal. The dispatcher
on `main`'s release creates the set (`jig dispatch labels --yes`); this
release has no such command, so without one a person creates each label
on the [forge](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (the service that hosts the
repository and its pull requests), with each label's meaning as its description
([configuration](../CONFIGURATION.md#dispatch)).

## State labels

A state label says where a pull request's drive, or a merged pull request's
follow-up, stands. Each pull request Jig manages carries at most one. The
drive's ledger (the record a drive keeps of its rounds) is the truth: the
dispatcher's tick projects every managed pull request's ledger again and
corrects a state label that disagrees, one a person edited or one a killed
drive left behind included, so a reader treats a state label as a view of
the ledger, never as a command. The one exception is the
[readiness label](#readiness-label): granting it removes `parked`, `stale` and
`driving`, which then say less than the facts read on the pull request. A
drive and a follow-up each write only the
states they own, as soon as they change; `held` is the one open state no
ledger gives, carried by a pull request waiting its turn in a
[serialized area](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), an area of the repository the dispatcher drives one
pull request at a time. A reader that meets a
label with the prefix that neither table lists ignores it.

<!-- protocol:generated source=plugin/shared/pr-labels/projection.ts#STATE_LABELS -->

| Label | Written by | Meaning |
| --- | --- | --- |
| `jig:driving` | drive, tick | A drive runs on this pull request, or the dispatcher re-arms the one that stopped |
| `jig:converged` | drive, tick | The drive converged at the pull request's head: a person merges |
| `jig:parked` | drive, tick | The drive stopped on something only a person settles |
| `jig:stale` | tick | Its drive went stale once converged, or stopped where the dispatcher re-drives or re-arms it |
| `jig:held` | tick | Waits its turn in a serialized change area: the dispatcher drives it once it leads |
| `jig:followed-up` | followup, tick | Merged, and its follow-up is done |
| `jig:followup-failed` | followup, tick | Merged, and its follow-up failed: a person acts |

<!-- /protocol:generated -->

### Which stop earns which label

Where state labels are on, each stop of a drive is labelled by one table of
exits (`harness:skills/drive-pr/lib/status/exit-classes.ts`), which the
dispatcher's ledger classifier reads too. A recorded person's stop is parked
whatever its exit, so it takes precedence over the mapping below; for the rest
(the exit codes are the [drive-exits chapter's](drive-exits.md)):

- `0` is labelled converged, while the head is still the verified head;
- parked: the park `8`; a stop only a person settles (`1`, `2`, `6`, `7`,
  `22` and any code the registry does not name); a person's stop (`18`,
  `19`, and a recorded stop through `drives.ts`, which names no exit); and a
  stop the dispatcher re-drives (`9`, `12`, `14`, `15`, `21`, `23`, `24`), which a
  dispatcher's tick turns into stale where one runs;
- driving: `4` and `16`, which the dispatcher re-arms (a dispatcher's tick
  turns them into stale where one runs), and `11` and `13`, a second driver
  refused while another drives;
- nothing: `5`, a pull request no longer open; `20`, whose ledger is the
  successor's; and a stop with no exit and no person's stop recorded.

On a pull request a person holds (`hold`), the tick adds no state that
promises the dispatcher will act: no `stale`, and no `driving` that no live
drive backs. It still removes them, and still writes the readiness label.

## Readiness label

On `main`'s retired standalone dispatcher (`v0.442.5`), the readiness label
was the merge signal: a person merged a pull request that carried it, and
only the standalone dispatcher's tick wrote it from facts read on the pull
request's head, whatever route finished the pull request (a converged drive
or work finished by hand). On `hub-1.0`, the hosted Hub tracks merge
readiness without projecting `jig:ready` from a host tick. On `main`'s
release it sat beside a state label, so a pull request a drive finished could
carry `converged` and `ready`, and one finished by hand carried `ready`
alone. `converged` kept saying only that the drive converged.

<!-- protocol:generated source=plugin/shared/pr-labels/projection.ts#READINESS_LABELS -->

| Label | Written by | Meaning |
| --- | --- | --- |
| `jig:ready` | tick | No conflict, required checks green, no open thread, nothing waits on a person: a person merges |

<!-- /protocol:generated -->

On `main`'s release, the tick granted it where every one of these held on the head:

- the forge reports no conflict with the base;
- every required check completed green (required as the base branch's
  protection and rulesets say, or as `ci.required_checks` lists where it is
  set); a failing check that is not required does not withhold it;
- no review thread is unresolved;
- no park, line need or steward need on it waits on a person (a park on a
  review thread counts as settled once its thread is resolved);
- it is not a draft;
- where the repository names a reviewer app, the app's check on the head is
  neither missing nor failed; where it names none, no person's approval is
  required;
- no drive runs on it, on this clone or another.

A pull request that only fell behind its base kept the label, whether it
was the one to update next or waited behind that one. `hold` did not withhold
it; the CI hold label did. The tick withdrew it at the first tick at which
a fact stopped holding: a push to the head, a conflict, a failed required
check, a new unresolved thread, a new park, a return to draft, or a drive
that started. After a push, only a read of the new head that found the facts
holding again kept it: a new head whose checks still ran, or whose
mergeability the forge still computed, had not earned it. When the tick could not read the facts (the forge's budget was
kept for the drives, or the read failed), it granted nothing, withdrew the
label only on what its listing of pull requests showed (a moved head, a
conflict, a draft, an unresolved thread), and otherwise left it and reported
it as not read with the age of the last reading. Granting it removed
`parked`, `stale` and `driving`; `held` stayed. A merged pull request lost
it. The label changes nothing the dispatcher starts, and a delegated merge
never arms on it.

## Command labels

A command label is added by a person, and read by the dispatcher's tick;
no writer adds one. `drive` is carried out once the pull request has a
drive ledger, and is then replaced by its state label. `hold` stays until a
person removes it. While it is there, the dispatcher starts nothing on the
pull request and notifies nobody of it, and the drive's own label writes
stand down; the dispatcher's tick still keeps the pull request's state
label current, short of a state that promises the dispatcher will act, and
still writes the readiness label. `hold` means only "don't drive": it never
keeps a pull request from being ready to merge. A hold still on a pull
request when it merges, whether set before the merge or after it, stands
its follow-up down until a person releases it; the line and the dashboard
list it as a follow-up held, naming the merge, apart from the open pull
requests a hold keeps off.

<!-- protocol:generated source=plugin/shared/pr-labels/projection.ts#COMMAND_LABELS -->

| Label | Meaning |
| --- | --- |
| `jig:drive` | A person asks the dispatcher to drive this pull request |
| `jig:rearm` | A person asks the dispatcher to re-arm a stopped drive |
| `jig:hold` | A person stands the dispatcher and its follow-up down; its readiness still shows |

<!-- /protocol:generated -->

A rearm label binds the request to the stopped drive. It expires when the drive moves on or
the pull request closes.

How the dispatcher reads each label, and the settings that turn them on:
[the configuration reference](../CONFIGURATION.md#dispatch). The same
values, for a program in any language:
[data/pr-labels.json](data/pr-labels.json).
