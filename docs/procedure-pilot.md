# Does a judge improve maintenance checks?

This is the frozen protocol for the manual [Jig Procedures](../GLOSSARY.md#jig-procedure)
pilot. Compare a check alone with the same check plus a model (the judge).
Decide separately for continuous integration (CI) test selection and documented
machine settings. These are study instructions and synthetic examples.
[ADR-0032](adr/ADR-0032-procedure-permissions.md) governs both sources.

The [Procedures](../design/procedures.md#review) and
[Exchange](../design/exchange.md#review) records hold the reviews of both
designs. The build row for Exchange evaluation contributions needs an
independent review, or a recorded disposition, before the work it touches is
cleared. After this protocol,
resolution with offline preview, isolation and local storage can proceed
independently. The checks need resolution and isolation. The study needs
all of them. Directory experiments remain separate.

## What goes into a case

Take the [trusted study example](../design/procedures.md#a-repository-uses-the-procedure)
independently of the history under test. For the pilot use `plugin/**` for
machine settings and set the shared procedure's required `paths` to
`["**"]` for repository-wide test routing. Keep the 5-minute timeout
override. The examples below use short labels for full identifiers. The
table, pin and responses are illustrative. Concrete assets, reader versions,
revisions and digests are frozen when the fixtures exist.

| Instance           | Source and assets                                                                                              | What the host resolves                                                                                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine-defaults` | Inline `docs/defaults` in trusted `study.yaml`, with adjacent `defaults.ts` and `defaults.md`                  | Manual version 1 check, named snapshot readers, Bun runtime, `investigator` instructions, local report. No listing needed.                                                                                                                    |
| `service-tests`    | `engineering/ci/efficiency` at fixture `example/maintenance` commit `0123456789abcdef0123456789abcdef01234567` | Verify the local tree, `catalog.yaml` mapping and [definition](../design/procedures.md#a-procedure-an-organization-maintains), including `check.ts` and `judge.md`. Bind the typed path list and only the declared `budget.timeout` override. |

Record canonical source, pin, supplied and resolved values, grants and
SHA-256 digests of the definition and **every consumed asset** by relative
path, including imports, prompts and preview files. Changing only
`defaults.md` changes the inline identity even with identical study text.
Separately hash canonical execution settings and executable inputs, including
prompt bytes. Equivalent definitions can match across origins. A topic edit
changes provenance alone.

A private [Exchange](../GLOSSARY.md#jig-exchange) preview of that pin shows
“Find unnecessary full test runs”, procedure interface 1, requested
`snapshot.read`, local output, `investigator`, and unknown measured cost.
Show grants separately. Ignore claims of extra access in the summary.
Validate documentation and example paths within the verified package.
Reject a missing example with its field and location. Expect zero invocations,
marker files or external calls, even with a check that writes a marker.

## Select before looking at results

Use the 500 first-parent changes ending at Jig commit
`798f8b3f1c6648dcc5431ab5128c7ddee6328eda` inclusive. Record the end and
its 500th first-parent ancestor
`d0658a99a7cc0878c174fb8d9dcaa511cd42940d` as exclusive base.
Stop if the ancestry range cannot be enumerated.
Each case compares a commit to its first parent, including after a squash.
Keep both names on renames and all paths even when one path selects the case.
Record exclusions with reasons before running either arm.

- Set aside development cases, known incidents and matched clean controls
  by endpoint in advance. Take incidents in first-parent order, oldest
  first. Pair each with the nearest earlier unused verified clean change
  for the same procedure, within the range, whose set of change areas
  equals the incident's under the change-area catalog at the range end.
  Mark unmatched incidents separately.
  Keep development cases out of scoring. Report
  controls separately, including global dependencies and path-list fallbacks,
  a matching default, an accepted but ignored setting and a synthetic mismatch.
- For machine settings, the sealed study maps each probed setting to its
  configuration reference entry and reader files. A case covers every mapped
  setting whose entry or reader its change edits. Exclude a change that
  affects none, with that reason, before ranking.
- Exclude proven path misses and, for CI, known deliberate full runs, held
  and mirrored jobs. Missing paths, revisions or routing
  inputs leave eligibility unknown. Keep such cases in the pool as incomplete.
  Hold and mirror status and deliberate full runs need matching archived
  event evidence. Without it, keep the CI case as a simulation of selection,
  mark those facts unknown and count it apart from event-verified cases in
  the paired denominator.
  Rank remaining changes per procedure by ascending SHA-256 of UTF-8
  `pilot-v1/<instance>/<full head hash>`, breaking ties by head hash.
  Take the first 30 or all if fewer. Never replace a failed pair.
- Seal the ordered lists, scope, exclusions, reader and procedure versions,
  asset hashes, evidence manifests, host profile, budgets and grader rubric
  under a study digest before either arm runs. A change starts a new study.
  Hide selection reasons, controls, later fixes and grading material from both
  arms. Keep all real records private outside every checkout.

## Run the pair

Match on study, repository, instance, base, head, scope and snapshot digest.
Each manifest input carries a reader version, repository, revision, scope,
observation time, sanitized content hash, coverage and any gap. For example,
these rows share the Jig repository and observation time 2026-12-16T00:00Z.
Each letter after a reader identifies an evidence record with a distinct
content digest.

| Case and scope                         | Version 1 manifest inputs at the head of the comparison                          | Coverage                                                                  |
| -------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| D, d0 to d1, `receipts`                | changed_paths P, configuration_reference R, setting_behavior S                   | Complete                                                                  |
| T, t0 to t1, `services/example`        | changed_paths F, test_ownership O, validation_plan V, workflow_scope W           | Complete for simulated selection                                          |
| U, u0 to u1, same service              | changed_paths G, test_ownership H, validation_plan I, workflow_scope unavailable | Missing historical workflow. Preserve U as incomplete and skip inference. |

Freeze the validated, sanitized check response first. For example, D uses
an intentionally altered reference and probes both omission and explicit
enablement through the reader, which is where the observation ends since
the setting has no consumer to exercise it.

```json
{
  "version": 1,
  "case": "D",
  "status": "complete",
  "findings": [
    {
      "id": "A",
      "kind": "default",
      "scope": "receipts",
      "cause": "stale-default",
      "evidence": ["R", "S"],
      "claim": "The reference says on. Omission reads receipts as off.",
      "recommendation": "Document the default as off."
    }
  ]
}
```

Give the judge the same snapshot and frozen response as untrusted data,
even for an empty list. Require a disposition per baseline identifier.
D's judge response is
`{"version":1,"case":"D","status":"complete","dispositions":[{"id":"A","decision":"uncertain","evidence":["R","S"],"reason":"The reference may describe another layer."}],"additions":[]}`.

For negative control T the historical plan selects every test, and the check attributes
that to missing ownership (B). Its frozen response is
`{"version":1,"case":"T","status":"complete","findings":[{"id":"B","kind":"full-suite","scope":"services/example","cause":"missing-test-owner","evidence":["F","O"],"claim":"No area covering the change owns its tests.","recommendation":"Narrow the selection."}]}`.
The judge returns

```json
{
  "version": 1,
  "case": "T",
  "status": "complete",
  "dispositions": [
    {
      "id": "B",
      "decision": "dismiss",
      "evidence": ["F", "V", "W"],
      "reason": "A shared dependency independently requires every test."
    }
  ],
  "additions": [
    {
      "id": "C",
      "kind": "coverage",
      "scope": "services/example",
      "cause": "missing-test",
      "evidence": ["F", "O", "V"],
      "claim": "A required test for another changed path is absent from the suite.",
      "recommendation": "Restore the missing test to the suite."
    }
  ]
}
```

Additions use the check finding shape. Reject malformed, duplicate,
wrong-case, missing or ungrounded responses, including references outside
the case. Preserve the baseline on judge failure. Record partial evidence,
timeouts and failed redaction as incomplete wherever required facts are lost.
A pair requires both first attempts to produce valid, complete reports on
the same complete required inputs.
Only the first scheduled attempt per arm counts. List incomplete pairs,
reasons, retries and their costs separately, outside paired counts.

### Admission and stopping

Use one host-approved `investigator` binding across both procedures. Freeze
the exact provider, account, model revision, effort, runtime, isolation and
limits locally. Verify actual routing on each fresh, tool-free session.
Only the host may send the approved sanitized inference request. Stop on
route drift, failed confinement probes, revoked grants or a policy violation.
Recheck before launch and send. Never fall back or retry automatically.

Run serially. For each procedure, run the ordinary pairs first in ranked
order, then incidents and controls in incident order, with the check before
the judge in each pair. Before each send, durably record the attempt and its
reservation. On resumption, an attempt with that record and no settled
result counts as the first attempt. Never resend it. Keep it incomplete,
its charge recorded as unresolved and its reservation held until provider
usage is reconciled. Limit each check and each judge session to 5 minutes, each
request to 16,000 input and 4,000 total generated tokens including reasoning,
and each procedure to **US$20** including controls, retries and failures.
Reserve the enforceable worst-case charge through the
[shared budget](adr/ADR-0021-outbound-calls-are-governed.md) before sending.
Stop that procedure if the bound is unenforceable or will not fit. Retain
unsettled reservations. Cancel the entire process tree on timeout. Record
elapsed time and actual charges for every attempt. Keep stopped studies open.

## Grade once, then compare

Retain confirmations and uncertainties, remove explicit dismissals and
include additions. Seal both reports before revealing later evidence.
Normalize equivalent claims, remove authorship, arm, disposition and
selection clues, then shuffle the union. An independent grader who produced
neither report grades each observation and each actionable claim separately,
once, with evidence. Require reproducible support for confirmed, contrary
evidence for refuted and use unknown otherwise. Absence of a fix proves
nothing. Lock grades before restoring arm labels.

Match across arms by case, normalized scope and cause, and match each
distinct recommendation within that group by equivalence. Grade each
distinct recommendation independently. Keep factual grades visible. An
observation without advice earns no action credit.

Compare recommendation by recommendation, treating absence separately from
unknown. A confirmed one only in the assisted report is a gain and one only
in the baseline is a loss, even if another confirmed action remains. A
refuted one only in the assisted report introduces an alarm and one only in
the baseline avoids one. One present in both arms retains its status,
whatever its grade. An unknown one present in only one arm is an unknown
difference. Count each of these outcomes at most once per group. For
example, replacing refuted advice to narrow selection with confirmed advice
to assign an owner for the same gap yields one confirmed gain and one
avoided alarm in a single paired group. Count that gain once toward the
additions threshold.

| Synthetic finding                           | Judge     | Independent grade                                          | Paired effect                              |
| ------------------------------------------- | --------- | ---------------------------------------------------------- | ------------------------------------------ |
| D/A, wrong documented default               | Uncertain | Confirmed by R and S                                       | Valid retained                             |
| T/B, missing owner, recommend narrowing     | Dismiss   | Ownership gap confirmed by O, narrowing refuted by V and W | One false alarm avoided, zero valid losses |
| T/C, another path lacks a required test     | Add       | Confirmed by plan and ownership                            | Valid addition                             |
| Separate control E, wording may mislead     | Confirm   | Unknown, ambiguous promise                                 | Unknown retained                           |
| Separate control F, disputed recommendation | Dismiss   | Unknown                                                    | Unknown removed, no credit                 |

A, B and C illustrate retention, dismissal and addition. D tallies one
valid retention. T tallies one avoided alarm and one gain, with no loss and
no introduced alarm, only in the control report. None of these
synthetic examples enters the ordinary sample.
If B's recommendation were confirmed, count a valid loss. If unknown, count
only uncertainty. A refuted addition introduces a false alarm.

Review once within 7 days after the last scheduled case or a stop. Report
paired denominators, disagreements, unknowns, total blind grading time and
cost per procedure. Flag possible model memorization of later fixes.
Never infer missed defects or reviewer time saved.
Apply these rules in order to ordinary cases alone.

1. A stop, fewer than 20 complete pairs, missing grades or an unknown
   difference between arms calls for collecting missing evidence.
2. Any valid loss or more than one introduced false alarm keeps checks alone.
3. Evaluate the judge further only with at least two confirmed additions
   and at least as many avoided as introduced false alarms. Otherwise keep
   checks alone. These pilot thresholds authorize no automation.

## Recheck separately

Group recurrences by version 1 identity, for example
`(Jig, machine-defaults, receipts, stale-default)`. Preserve
study, case, arm and attempt on each observation. For D/A record the
maintainer's decision, reason, date and correction reference once. Recheck
within 7 days of the correction. At the corrected revision, run both
original probes, omission and explicit enablement. Each must match its
corrected statement and behave as it did originally. Only a complete
same-scope recheck can resolve the finding. Missing evidence leaves
the outcome pending, overdue after the deadline. Reopen on recurrence.
Replay cannot close a live finding.

For CI replay the same paths with corrected routing and compare required
coverage. Claim execution only with matching archived event, endpoints,
workflow and job results. Claim savings only from comparable nonoverlapping
runner-minute measurements per merge with coverage preserved and no sign
of reduced failure detection. Otherwise report selection changes alone.
