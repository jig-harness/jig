# The Procedures pilot's private findings store

A repeated run of a maintenance check can report the same cause again and
again, or lose the reason a person once rejected it. A merged fix says
nothing about whether the problem went away. This store keeps one private,
transactional record per repository, so a repeat observation updates one
[finding](../../../GLOSSARY.md#finding), a person's decision (its
[disposition](../../../GLOSSARY.md#disposition)) keeps its reason, and an
[intervention](../../../GLOSSARY.md#intervention) keeps the baseline,
due date and rule for reopening it, for a later
[recheck](../../../GLOSSARY.md#recheck). It serves the manual pilot in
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
bun tools/procedures/store/cli.ts report --repository example/app
bun tools/procedures/store/cli.ts expire --repository example/app --retention-days 90
```

`report` and `expire` read the store as of now, or of `--as-of <instant>`. Each
command prints one JSON object when done (exit 0). Exit 1 means the store refused,
with one JSON object and its stable code on stderr; 2 is a usage error, in
plain text. **`expire` deletes text for good**: read [Expiry](#expiry) first.

- `record` takes one versioned record (`"version": 1` and a `type`) and prints
  its `type`, its `id` and whether it was `created`; `false` means the fact was
  already stored, so a caller never resends it. A settlement also prints
  `reportDigest`, the [digest](../../../GLOSSARY.md#digest) of its report, which
  the [judge's](../../../GLOSSARY.md#judge) settlement names as
  `checkReportDigest`. Only a study that names the repository creates its store.
- `report` writes `report.json` and `report.md` from one model and prints their
  paths (`json`, `markdown`), the store's `revision` and the `asOf` instant.
- `expire` clears one repository's old evidence text. 90 days is only an
  example.

Anything else for a repository without a store is refused as `no-store`, so a
mistyped name cannot look like one with nothing to report.

## Principle

Store immutable facts and derive every state on read. A record is never
edited by a later one, so the order facts arrive in cannot change a report's
findings, verdicts or counts. `storeRevision` is bookkeeping, the number of
writes that changed the store, and can depend on that order.
The same content again is a no-op and different content under the same key is
a `conflict`: the first result stands. A record that refers to something the
store does not hold (a mistyped key, or a fact that arrived early) is refused
with nothing written; deliver it again once the other is stored. A refusal
carries a stable code ([ADR-0012](../../../docs/adr/ADR-0012-failures-as-values.md)).

## Location and safety

The store is `<jig home>/procedures/<slug>-<16 hex of sha256(repository)>/`
(`JIG_HOME`, default `~/.jig`), holding `state.sqlite`, `report.json` and
`report.md`, and in `studies/<id>/` the files of each study that the
[study command](../study/README.md#what-stays-private) sealed. The database
records its repository and refuses another.

- Before creating anything, and on every open, the destination is resolved
  through links (a dangling link is refused). It is refused as
  `inside-working-tree` when it or any ancestor holds a `.git` entry, a
  directory or a linked worktree's file. It is refused, never relocated.
- Directories are `0700` and files `0600`. A link or non-regular file at
  `state.sqlite`, its `-wal`, `-shm` or `-journal`, and a symlinked store
  directory, are refused.
- Reports are written to an exclusive temporary file and renamed, so an
  existing link is replaced, never followed. Both are written under the store's
  write lock, after sweeping what an interrupted write left behind. The old
  `report.md` is removed first, so an interrupted write can leave it missing
  but never older than `report.json`.

## Records

Every record is a closed object with bounded sizes. Instants are read in any
ISO 8601 form and stored as UTC text with milliseconds.

**Sanitize text before recording it.** The store only refuses, as
`unsanitized`, what it can recognise: e-mail addresses, account identifiers
and tokens in a known vendor's form. It does not recognise a password, a
private key or any other secret. Name a repository `example/app`: its SSH
address reads as an e-mail address.

| `type` | What it records |
| --- | --- |
| `study` | Protocol reference and digest, source revisions, per-instance definition, asset, settings, input and profile digests, the ordered cases (instance, case, cohort, basis, base, head, head commit time (not after the seal), snapshot digest, manifest inputs with coverage and gap, and null content when unavailable) and exclusions with reasons. The id is the digest of the content without `sealedAt`; of two copies, the earliest seal time stands. |
| `bundle` | Sanitized snapshot or excerpt text, keyed by study and digest. The digest is verified on write and on read. Records with the same text share one copy, kept for the latest of their times. |
| `reservation` | Written before anything is sent. Study, instance, case, arm (`check` or `judge`), attempt number, start time (not before the study's seal) and the reserved charge in whole millionths of a US dollar (`reservedMicroUsd`). Number 1 is the first scheduled attempt whatever the arrival order. |
| `settlement` | Once per reserved attempt: `complete` or `incomplete` with a reason, finish time (not before the reservation's start), elapsed milliseconds, charge (null while unresolved) and the arm's report in the protocol's shape. A judge also carries the digest of the check report it was given. |
| `reconciliation` | The provider's usage for a reserved attempt, once. It stands over the settlement's own charge, whichever arrived first. |
| `disposition` | A person's decision about a finding: the finding, the observation it is about, `accepted`, `rejected` or `deferred`, the reason, the date (not before that observation ended, and one decision an instant) and the condition for revisiting. |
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
rules are in [identity.ts](identity.ts): repository loses its
scheme, user, port, trailing slash or `.git`; a GitHub name is lowercased
without `github.com`, while any other host stays part of the name and keeps its
path's case; scope has slashes and `.` segments normalized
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
  dismissed and gave itself is in both reports, so it counts as retained.
  Incomplete pairs and retries (with their costs) are listed apart. A reserved
  attempt with no settlement is incomplete with an unresolved charge. Nothing
  is graded here.
- **Finding status** folds a finding's events sorted by evidence time, rank
  and id, ignoring events after `asOf`: `outstanding`, `rejected` (until
  revisited), `awaiting-recheck`, `resolved`, `reopened`. An observation's time
  is its case's head commit's. Only a live, complete, same-scope recheck at the
  corrected revision that ran every required probe, with every probe it ran
  passing, resolves, and only for the latest intervention. Nothing from a
  replay ever resolves.
- **Recurrence**: the cause seen after the latest intervention reopens the
  finding, whether or not it had been resolved: in a case whose head commit is
  no older than that change (by either arm, in a complete attempt or not), or
  by a live same-scope recheck of it at whatever revision it ran. After
  resolution a recheck of any earlier intervention reopens it too. Resolving it
  again takes a new intervention. At equal times presence beats absence.
- **Rejected** lasts until the decision's condition is met or another decision
  is made: no intervention, recheck or recurrence ends it. A decision about a
  finding that is resolved at that time changes no status.
- **Control cases** may be made up, so what they show never reopens a finding,
  and the report says so where only they showed one.
- **Decisions** are all listed with every condition met, so a reason outlives
  the revisit or recurrence that ended it.
- **Seen again** counts the cases that showed the cause in an attempt that
  ended after the standing decision, however old the case's commits are.
- **Novelty** is separate: `new`, `changed` or `recurring` by comparing kind,
  claim and recommendation digests between the latest study that ran for the
  instance and the previous study that saw the cause; `carried` when the latest
  did not see it.
- **Outcome verdict**: `pending`, or `overdue` once the due date passes,
  until a live same-scope recheck at the corrected revision, with complete
  coverage and every required probe reported, carries a measurement; then
  `improved`, `regressed` or `inconclusive` (not comparable, another unit, a
  window other than the goal's, or within tolerance). The latest such recheck
  decides, using the comparison
  rule shared with [the outcome check](../../outcome-check/verdict.ts). The
  verdict is about the measurement alone: a number can improve while the cause
  is still there, so the report lists every recheck with what it did to the
  finding and why.

## Expiry

**This cannot be undone, and there is no dry run.** `expire` clears the text
of every bundle dated at or before its cutoff: the snapshots, claims,
recommendations and judge reasons. The cutoff is `--retention-days` (0 to
36500 whole days) before now, or before the `--as-of` instant. So
`--retention-days 0` clears everything up to that instant, and an `--as-of` in
the future clears text that is still inside its retention today.

The report is no backup: it quotes only each finding's latest claim and
recommendation, and `expire` replaces it with one without them. To keep the
text, copy the whole store directory while nothing has it open. Digests,
evidence references, decisions, costs and every state stay. A report as of an
earlier instant leaves out text first recorded after it, but never shows
expired text as present. The report names
each missing, expired or damaged bundle (bytes that no longer match their
digest) with the comparisons that can no longer be reproduced.

The report files and every study's grading packet go first, then the bytes, in
one transaction. SQLite overwrites what it deletes (`secure_delete`, on from the
store's first write), so no earlier copy of a moved row survives in free space.
Then the write-ahead log, where SQLite keeps recent changes, is emptied and the
report written again. The command prints the store's `directory`,
`expiredBundles`, the number cleared, and `walTruncated`; when that is `false`
the log may still hold the text, because another process had the store open, so
run it again. The report it leaves describes the `--as-of` instant; run `report`
for the present.

The latest cutoff is remembered. A bundle or settlement dated at or before it
is stored without its bytes, however late it arrives, so neither a replay nor a
process writing during `expire` restores them; only a record dated after the
cutoff does. Recording a damaged bundle again repairs it.
Nothing but bundle text expires, so put no excerpt in an attempt's reason, a
decision or a recheck's evidence.

## Layout

| File | Responsibility |
| --- | --- |
| `location.ts`, `identity.ts` | Where the store lives and its safety checks; cause identity |
| `records.ts`, `schema.ts`, `ingest.ts` | Record shapes, the database schema, idempotent writes |
| `facts.ts`, `pairs.ts`, `findings.ts`, `outcomes.ts` | Facts as of an instant and the states derived from them |
| `report.ts`, `markdown.ts` | The one report model and its Markdown |
| `expiry.ts`, `store.ts`, `cli.ts` | Expiry, the open store, the command |
