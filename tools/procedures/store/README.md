# The Procedures pilot's private findings store

A repeated run of a maintenance check can report the same cause again and
again, or lose the reason a person once rejected it. A merged fix says
nothing about whether the problem went away. This store keeps one private,
transactional record per repository, so a repeat observation updates one
cause, a decision keeps its reason, and an intervention keeps the baseline,
due date and rule for reopening it. It serves the manual pilot in
[the frozen protocol](../../../docs/procedure-pilot.md) and implements the
record in [Jig Procedures](../../../design/procedures.md#findings-and-follow-up).

These are **not plugin records**. Nothing here ships in the `jig` plugin. If
they ever do, they must first be registered in
[plugin/RECORDS.md](../../../plugin/RECORDS.md) with their schemas, ownership
and retention. A [Jig Exchange](../../../GLOSSARY.md#jig-exchange) preview,
a delivery handoff, live tracking, remote storage and automated filing are
out of scope.

## Usage

```sh
bun tools/procedures/store/cli.ts record --repository example/app --file study.json
bun tools/procedures/store/cli.ts report --repository example/app [--as-of 2026-12-31T00:00:00Z]
bun tools/procedures/store/cli.ts expire --repository example/app --retention-days 90 [--as-of <instant>]
```

`record` takes one versioned record (`"version": 1` and a `type`). It prints
`{"ok":true,"type":…,"id":…,"created":…}`; `created: false` means the fact
was already stored, so a caller never resends it. A settlement also prints
`reportDigest`, the [digest](../../../GLOSSARY.md) of its report, which the
[judge](../../../GLOSSARY.md)'s settlement names as `checkReportDigest`.
Exit 0 means done, 1 means the store refused (the stable code is on stderr),
2 is a usage error.

## Principle

Store immutable facts and derive every state on read. A record is never
edited by a later one, so the order facts arrive in cannot change a report.
The same content again is a no-op and different content under the same key is
a `conflict`: the first result stands. A record that refers to something the
store does not hold (a mistyped key, or a fact that arrived early) is refused
with nothing written; deliver it again once the other is stored. Failures are
`Outcome` values with stable codes.

## Location and safety

The store is `<jig home>/procedures/<slug>-<16 hex of sha256(repository)>/`
(`JIG_HOME`, default `~/.jig`), holding `state.sqlite`, `report.json` and
`report.md`. The database records its repository and refuses another.

- Before creating anything, and on every open, the destination is resolved
  through links (a dangling link is refused). It is refused as
  `inside-working-tree` when it or any ancestor holds a `.git` entry, a
  directory or a linked worktree's file. It is refused, never relocated.
- Directories are `0700` and files `0600`. A link or non-regular file at
  `state.sqlite`, its `-wal`, `-shm` or `-journal`, and a symlinked store
  directory, are refused.
- Reports are written to an exclusive temporary file and renamed, so an
  existing link is replaced, never followed. Both are written under the store's
  write lock, after sweeping what an interrupted write left behind.

## Records

Every record is a closed object with bounded sizes. Text that redaction would
change is refused as `unsanitized`. Instants are read in any ISO 8601 form and
stored as UTC milliseconds.

| `type` | What it records |
| --- | --- |
| `study` | Protocol reference and digest, source revisions, per-instance definition, asset, settings, input and profile digests, the ordered cases (instance, case, cohort, basis, base, head, head commit time, snapshot digest, manifest inputs with coverage and gap) and exclusions with reasons. The id is the digest of the content without `sealedAt`; the first seal time stands. |
| `bundle` | Sanitized snapshot or excerpt text, keyed by study and digest. The digest is verified on write and on read. Records with the same text share one copy, kept for the latest of their times. |
| `reservation` | Written before anything is sent. Study, instance, case, arm (`check` or `judge`), attempt number, start time (not before the study's seal) and the reserved charge in whole millionths of a US dollar (`reservedMicroUsd`). Number 1 is the first scheduled attempt whatever the arrival order. |
| `settlement` | Once per reserved attempt: `complete` or `incomplete` with a reason, finish time (not before the reservation's start), elapsed milliseconds, charge (null while unresolved) and the arm's report in the protocol's shape. A judge also carries the digest of the check report it was given. |
| `reconciliation` | The provider's usage for a reserved attempt, once. It stands over the settlement's own charge, whichever arrived first. |
| `disposition` | A finding, the observation it is about, `accepted`, `rejected` or `deferred`, the reason, the date and the condition for revisiting. |
| `revisit` | That condition was met, when, and the evidence. |
| `intervention` | A finding, `{repository, change, at}`, a [delivery goal](../../../GLOSSARY.md#delivery-goal) in its closed, bounded shape, validated by [`checkCapture`](../../outcome-check/handoff.ts) and for the finding's own scope, the corrected revision, required probes and the reopening rule. The key is the finding plus the outcome record key, so a replay creates nothing. |
| `recheck` | An intervention's recheck: time, revision, scope, source (`live` or `historical-replay`), coverage and gap, probe results (`pass`, `fail` or `cause-found`) with evidence, and an optional measurement whose window has ended. |

A settlement keeps structure and digests. The long text of a claim,
recommendation or judge reason lives in a bundle, so expiry can remove it
while the digests stay. A settlement is refused for the wrong case, duplicate
finding ids, or evidence outside that case's manifest.

## Identity

Version 1 of a finding's identity is the digest of the version, the normalized
repository, the instance, the normalized scope and the normalized cause. The
rules are in [identity.ts](identity.ts): repository is lowercased without a
scheme, user, trailing slash or `.git`, and without `github.com`, while any
other host stays part of the name; scope has slashes and `./` normalized
and keeps its case; cause is lowercased with runs of spaces, underscores and
hyphens as one `-`. A new rule needs a new version and a mapping.

## Derived state

- **Pairs** are counted per study, instance, cohort and basis and never
  pooled. A pair is complete only when both number-1 attempts completed, every
  required input has complete coverage, the judge's check-report digest matches
  the settled check report, the judge started after the check ended, its
  dispositions cover each baseline id exactly once and none of its additions
  repeats a baseline id. Retained, uncertain, dismissed and added are counted
  once per distinct scope, cause and recommendation; advice the judge both
  dismissed and gave itself is in both reports, so it counts as retained. Incomplete pairs and retries (with
  their costs) are listed apart. A reserved attempt with no settlement is
  incomplete with an unresolved charge. Nothing is graded here.
- **Finding status** folds a finding's events sorted by evidence time, rank
  and id, ignoring events after `asOf`: `outstanding`, `rejected` (until
  revisited, reason kept), `awaiting-recheck`, `resolved`, `reopened`. Only a
  live, complete, same-scope recheck at the corrected revision with every
  required probe passing resolves, and only for the latest intervention.
  Nothing from a replay ever resolves. After resolution a live recheck that
  finds the cause, or an observation on a case whose head commit is later,
  reopens it, and resolving it again takes a new intervention. At equal times presence beats absence.
- **Novelty** is separate: `new`, `changed` or `recurring` by comparing kind,
  claim and recommendation digests between the latest study that ran for the
  instance and the previous study that saw the cause; `carried` when the latest
  did not see it.
- **Outcome verdict**: `pending`, or `overdue` once the due date passes,
  until a live same-scope recheck at the corrected revision, with complete
  coverage and every required probe reported, carries a measurement; then
  `improved`, `regressed` or `inconclusive` (not comparable, another unit, a
  window other than the goal's, or within tolerance), using the comparison
  rule shared with [the outcome check](../../outcome-check/verdict.ts).

## Expiry

`expire` deletes the report files and clears the bundle bytes older than the
retention (0 to 36500 whole days) in one transaction, then truncates the
write-ahead log and regenerates the report. SQLite's `secure_delete` is on
from the store's first write, so no earlier copy of a moved row survives in
free space. The result says when the log could not be truncated. A replayed
bundle or settlement never restores expired bytes; only a later record of the
same text does. The report names every missing, expired or damaged bundle (bytes that
no longer match their digest) and the comparisons that can no longer be
reproduced.

## Layout

| File | Responsibility |
| --- | --- |
| `location.ts`, `identity.ts` | Where the store lives and its safety checks; cause identity |
| `records.ts`, `schema.ts`, `ingest.ts` | Record shapes, the database schema, idempotent writes |
| `facts.ts`, `pairs.ts`, `findings.ts`, `outcomes.ts` | Facts as of an instant and the states derived from them |
| `report.ts`, `markdown.ts` | The one report model and its Markdown |
| `expiry.ts`, `store.ts`, `cli.ts` | Expiry, the open store, the command |
