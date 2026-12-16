# What would get through without this check?

Use this local review to advise the person responsible for a check. It
changes no rules. The examples below are invented so you can repeat the
comparison by hand.

## Agree on the comparison first

Choose a decision owner, a fixed sample of changes and the checks in scope.
Record revisions, triggers, versions and the failure each check should catch.
Keep ordinary changes separate from known failures and similar clean
examples. Use the latter to test coverage, never to estimate how often
a failure happens. Have an independent
reviewer confirm which findings are real and which would block delivery.

Start with all checks. Replay each change locally with just the candidate
omitted, keeping everything else fixed. For independent checks you can
cross out one check’s findings in a complete run record. If one check
affects another, replay both paths in isolation. Keep live checks running.

- Use [M11’s instrument health rules](../M11-process-observability/#invariant).
  Count eligible changes from triggers independently of recorded runs. Check
  for fresh, complete results and a known failure reaching the record.
  Mark unsupported measurements **unknown**. Investigate missing evidence.
- Use [M8’s parity report](../M8-learning-loop/reference/parity-report/).
  Match findings by change and underlying defect. A confirmed catch is unique
  if, without the candidate, no check reports it or a defect it blocked is no
  longer blocked at the same enforcement point. An advisory report never
  stands in for a block. Otherwise it overlaps. Count a disproved finding as
  a false alarm. Keep unresolved findings separate.
- Keep unique protection. Consider demoting a noisy blocker to advice only
  if another blocker preserves the protection. Replace a check only after
  [M1’s side-by-side trial](README.md#core-pieces). Consider retirement only
  with positive evidence of equivalent coverage at the same enforcement
  point. Silence alone never warrants removal.

## Replay a small sample

The build maintainer owns these decisions. Every change qualifies for every
check. The required build includes the same format command as the separate
gate. Ordinary review and a [review lens](../../GLOSSARY.md#review-lens)
both look for incompatible changes. Only ordinary review switches models
from A to B. The hook’s result recorder is disconnected throughout.
Each check only covers its stated purpose. The hook cannot catch format
or compatibility defects.

In the last ten ordinary changes, the lens ran ten times and raised
nothing. That leaves its value unresolved. Now try the following fixed
examples separately. An unlisted check with a working recorder was clear.

| Change and confirmed expectation | Reports with all checks | Omit just the candidate |
| --- | --- | --- |
| Bad indentation must block | Build and format gate both block | Without format gate the build still blocks |
| Removing a required field must block | Lens blocks under both models. Ordinary review blocks only with A | Without lens, A blocks and B misses the blocker |
| Adding an optional field is safe | Ordinary review A objects in error. B and lens are clear | Without lens the false alarm remains with A |
| Stale generated file must block | Hook result unknown. Other checks clear | Without hook the file passes. Its contribution is unknown |

Count each model separately. These totals cover only the examples under B.
Time sums elapsed seconds per check across runs, so overlapping jobs need
not save that much waiting time. Cost uses available charges in US dollars.

| Check and purpose | Eligible | Runs | Unique | False alarms | Overlap | Seconds | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Format gate, enforce indentation | 4 | 4 | 0 | 0 | 1 | 12 | unknown |
| Build, enforce indentation | 4 | 4 | 0 | 0 | 1 | 20 | unknown |
| Lens, preserve required fields | 4 | 4 | 1 | 0 | 0 | 36 | 0.12 |
| Ordinary review B, check compatibility | 4 | 4 | 0 | 0 | 0 | 48 | 0.20 |
| Hook, catch stale files | 4 | unknown | unknown | unknown | unknown | unknown | unknown |

## Keep a local decision record

- **Retire the separate format gate** subject to the owner’s approval.
  The duplicate invocation and matched results support the
  [retirement entry](README.md#before-retiring-a-check). Keep the build.
- **Keep the lens.** Under B, dropping it loses the required-field blocker.
  There is no replacement. Repeat on the next model change. Looking only at
  the clean addition would show no lens findings and leave too little
  evidence to retire it.
- **Investigate ordinary review B.** Its silence hides a missed blocker.
  The lens catches that case but wider compatibility coverage is unknown.
  Keep review in place and replay more incompatible changes before deciding.
- **Investigate the hook.** Loss is unknown and no replacement is proven.
  Repair recording and replay the stale file before judging coverage.

Save each recommendation with the evidence references, owner, date, decision,
reason and [recheck condition](../M8-learning-loop/#when-to-revisit-a-check).
For a retirement, demotion or replacement, also save what replaces the check
(or that nothing does), the coverage lost and the condition for restoring it.
For example, the owner rejected dropping the lens under A because a single
overlap could not establish equivalent protection. Keep that refusal and
update the last observation without asking again on unchanged evidence.
Model B’s miss warrants a linked new decision. No recommendation expires or
takes effect on its own.
