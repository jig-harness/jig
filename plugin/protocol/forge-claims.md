# Forge claims: takeover and merge-ready

Version 1 · stable

Several sessions and machines can act on one pull request at once: the
[drive](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#pr-drive-loop) that
runs its review rounds, and a second driver in another clone of the repository.
Without a record on the pull request that both read, two drivers would drive
it at once, and a head could be announced safe to merge twice, or still be
announced once it no longer is. A
[forge claim](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
is that record: a comment on the pull request that says who took which
piece of work, decided by one rule that every reader applies the same way.

This chapter covers these:

- **The takeover claim** (`drive-takeover-claim`): a driver in another
  clone claims the drive of the pull request, either to
  [take it over](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
  from a driver whose
  [ledger](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#drive-ledger)
  heartbeat is older than the [lease window](https://github.com/jig-harness/jig/blob/hub-1.0/GLOSSARY.md#lease-window) or whose run the claiming host
  shows ended, or to start where no driver of
  its clone held it. The drive's own scripts write and read it.
- **The merge-ready announcement** (`drive-merge-ready`): a driver
  announces that one head of the pull request is converged, green, mergeable
  and clean. It stays only while that holds, and is withdrawn when it stops
  holding.

The follow-up claim, which claims a merged pull request's follow-up, is a
forge claim too, with a chapter of its own:
[the follow-up claim and its result](followup-claim.md). Besides Jig's own
scripts, the claims are read by any program that needs to know which clone
holds a drive or whether a head was announced safe to merge.

## How a claim is written and read

A claim is a comment on the pull request. It opens with its kind's own line,
holds its record in the second marker, in the record envelope's marker form,
and ends with text a person reads:

- a takeover claim opens with `<!-- drive-pr-takeover-claim -->`, its record
  in `<!-- drive-pr-takeover-claim-data … -->`;
- an announcement opens with the line
  `**Safe to merge from the driver's perspective.**`, its record in
  `<!-- drive-pr-merge-ready-data … -->`, and ends with
  `<!-- drive-pr-merge-ready: <head> -->`. Its record's key and that last
  marker name the same head, or it does not read.

A comment that holds a claim's marker without opening with its line is no
claim: a person quoting one is not read as one.
[The hidden comment markers' chapter](comment-markers.md#the-envelope-and-the-markers-form)
gives the envelope and the marker form; each claim's own fields are below.

A claim counts only from a trusted author: the reader's own forge login, or
an author GitHub verifies has write access to the repository. A driver reads an announcement by that association alone,
whatever login posted it, so two drivers signed in as different accounts
still see each other's. A comment whose author the read cannot settle fails
the whole read closed, since ignoring it could let a competing claim win
while its authority is unknown. A GitHub App bot is the exception: its
permission cannot be read by any credential other than its own, so it is
never a claim the reader acts on as its own, and it stays in the listing
with its authority unverified, never failing the read that no other
credential could ever settle. It is weighed for every kind, a one-key kind's
included: its record holds the key and generation it names against a claim
any credential posts, since ignoring it would let that credential post and
then act on what the app holds, beside the app's run or again after it. A
lapse window, a takeover past the wedged driver it replaces, or a person
reconciles it. Of the claims weighed on one key and generation, the earliest
comment wins. A claim whose forge creation time does not read is refused,
not ordered:

- **Takeover**: the key is `takeover:<generation>`, the ledger generation the
  claimant read. A driver that finds a claim in force from another clone,
  newer than its own, stops at its next [ledger beat](https://github.com/jig-harness/jig/blob/hub-1.0/GLOSSARY.md#ledger-beat) or round boundary, and
  leaves its own comment as the record of the claim it lost. A claim whose
  comment creation time is more than the lease window after the winner's
  replaces it, so an abandoned claim never holds the drive for good.
- **Merge-ready**: the key is `merge-ready:<head>`. Of the announcements of
  one head the earliest stands and the others are withdrawn, and an
  announcement of a head the pull request moved past is withdrawn too.

The forge cannot create a comment only if none exists, and its listing can
lag behind a post, so a claimant reads its claim back after posting it and
again before each act the claim guards. Two claims whose read-backs each lag
past the other's comment can both read themselves the winner; the earlier
comment still wins at the first read that lists both, and the losers stand
down then.
[RECORDS.md](../RECORDS.md#on-the-forge-and-the-tracker) has the rule and
what it cannot close in full.

## What a reader does with a claim that does not read

A claim does not read when its record breaks the envelope's strict form, its
version is newer than the one listed below, it names a value this chapter
does not list for a closed field, or a field does not have the type and
form its schema gives it. A reader never guesses what such a claim meant:

- a trusted takeover claim that does not read counts for nothing;
- a trusted announcement that does not read names no head: no driver
  removes it as an announcement of another head, and a driver that would
  announce refuses instead, for a person to settle.

A field this chapter does not list is not read, and a reader keeps reading
the rest of the claim.

Earlier forms still read: a takeover claim written before claims carried
the envelope, whose data marker holds `actor`, `clone`, `generation` and
`at` with no `kind`; and an announcement written before it carried a record,
which only ends with its head marker.

## The records

<!-- protocol:generated source=plugin/shared/records/registry.ts#RECORD_KINDS -->

| Kind | Medium | Markers | Version | Key | Meaning |
| --- | --- | --- | --- | --- | --- |
| `drive-takeover-claim` | forge | `drive-pr-takeover-claim`, `drive-pr-takeover-claim-data` | 1 | `^takeover:\d+$` | A driver's claim to take a drive over from another clone's stopped driver, one per ledger generation: of the claims on one generation the earliest trusted one wins, and the others stand down. |
| `drive-merge-ready` | forge | `drive-pr-merge-ready`, `drive-pr-merge-ready-data` | 1 | `^merge-ready:[0-9a-f]{7,64}$` | A driver's announcement that one head of the pull request is converged, green, mergeable and clean, posted only while that holds and withdrawn when it stops holding. |

<!-- /protocol:generated -->

## The claims' fields

Beside the envelope's, Jig's writers write these fields into a claim's
record, and no other. "Always" and "sometimes" say whether every claim of
the kind carries a field or only some. The merge-ready
announcement carries no field beside the envelope's: its key names the
head.

<!-- protocol:generated source=plugin/shared/records/forge-claim-values.ts#FORGE_CLAIM_FIELDS -->

| Claim | Field | Type | Carried | Meaning |
| --- | --- | --- | --- | --- |
| `drive-takeover-claim` | `generation` | integer | always | The ledger generation the claimant read before it claimed: the claim's key is `takeover:<generation>`, and of the trusted claims on one generation the earliest wins. |
| `drive-takeover-claim` | `actor` | string | always | The claiming driver's session, as the drive ledger names its driver: the driver that takes the drive over. |
| `drive-takeover-claim` | `clone` | string | always | The clone the claiming driver runs in: a driver that finds a claim in force from another clone stops at its next check, at most one ledger beat later. |
| `drive-takeover-claim` | `beatSeconds` | integer | sometimes | How often, in seconds, the claiming driver will renew its ledger's heartbeat. A claim that names it and whose owner never writes the ledger lapses after three of those beats; a claim without it keeps the long lease window. |

<!-- /protocol:generated -->

## JSON Schemas

Each claim's record, as its data marker holds it, has a schema generated
from the description its reader validates against:
[the takeover claim](schemas/drive-takeover-claim.json), which also
describes the form written before the envelope;
and [the merge-ready announcement](schemas/drive-merge-ready.json). What a
schema cannot say, the reader still checks: that a takeover claim's key
repeats its generation, and that an announcement's record and its head marker name the same
head.

The claims, their markers and fields, for a program in any
language: [data/forge-claims.json](data/forge-claims.json).
