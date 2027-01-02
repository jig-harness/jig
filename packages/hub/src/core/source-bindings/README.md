# Source bindings

A repository, the branch a pull request comes from and a tracker namespace
each need one writer at a time: either people working locally with no hub,
or exactly one [hub instance](../../../../../GLOSSARY.md#hub-instance). If
the answer lived in the repository's own files, a fresh clone, a policy file
reverted to an older version or a rival hub could each claim the source and
publish conflicting changes. So the answer, the
[source binding](../../../../../GLOSSARY.md#source-binding), lives outside every
checkout.

By default the hub keeps it in
[its own store](../../../README.md#binding-a-source), which takes one command and
does not exclude another hub. For an owner who wants that enforced, it lives
outside every hub backup too, in a registry the owner controls: a protected Git
repository whose history can only grow. Both hold the same records. This module reads and changes that registry, and decides whether a
publication may go ahead. It implements `OP-ID-11` `mode.verify` of the
[protocol catalog](../../../../../design/hub-protocol/catalog-identity-and-sources.md)
under the rules of [who may publish](../../../../../design/hosted-hub.md#who-may-publish)
and [changing mode](../../../../../design/hosted-hub.md#changing-mode-and-recovering-authority),
and step 2 of [starting an independent hub](../../../../../design/hub-storage/cutover.md).

It belongs to the hub's portable core: it reaches the registry only through
the `GitRefStore` [port](../../../../../GLOSSARY.md#port-and-adapter), and
`scripts/check-portability.ts` holds it to the core's rules.

## The registry

Each forge namespace (an organization or a user) keeps its own registry. A
registry records two kinds of subject:

- a repository, `{ kind: "repository", forgeId, ownerId, repoId }`, where
  `ownerId` is the stable ID of the namespace that owns it;
- a tracker namespace, `{ kind: "tracker", trackerInstanceId,
  trackerNamespace }`. A tracker item is verified through its namespace.

The registry is found from trusted configuration only, never from the
checkout (`resolveRegistryLocation`). In order of precedence: the operator's
configuration, the forge's custom property `jig_authority_registry`, and the
convention `<owner>/.jig-hub-authority` on its default branch. A location of
any other origin is ignored; two trusted locations that name different
registries prove nothing. A location names the forge (`forgeId`), the
namespace it covers by name and stable ID (`owner`, `ownerId`), the registry
`repository` and `branch`, and `trackerInstanceIds`: the tracker instances
whose namespaces this registry holds, possibly none, compared as a set.

A registry holds the repositories of its own namespace on its own forge, and
the namespaces of the tracker instances it lists; every other subject is
refused as `outside-registry`. A registry's silence about a subject it does
not hold never proves that subject unmanaged.

Only operator configuration or the forge property may list tracker
instances; a convention location that lists any is refused, because the
convention says nothing about who owns a tracker. A tracker namespace needs
an explicit record: one registry's silence cannot prove it unmanaged, because
another registry configured elsewhere for the same instance might hold its
binding. The tracker owner must give every participant the same registry
location. `checkPublicationAcross` refuses multiple covering registries among
the ones it consults. A record describes the binding within its registry.
It does not establish that all participants use that registry.

Before any read is trusted, the registry branch must block both
non-fast-forward updates and deletion, which makes its history append-only.
Records are keyed by stable IDs, never by names, so renaming a source or its
owner keeps its binding:

- `repos/<repoId>.json` for a repository;
- `trackers/<hash>.json` for a whole tracker namespace, where `<hash>` is the
  lowercase hex SHA-256 of `` `${trackerInstanceId}\n${trackerNamespace}` ``;
- `org-default.json` at the root, an optional declaration that the owner's
  repositories were never enrolled;
- [`checkpoint.json`](../../../../../GLOSSARY.md#checkpoint) at the root,
  an optional signed snapshot of every subject record and the namespace
  declaration at a named commit, or the manifest for that snapshot when split
  across numbered `checkpoint-part-<n>.txt` files.

An ID that is empty, longer than 256 characters, or holds a path separator,
`..` or a control character is refused, so a key cannot leave its directory.
A branch name, the registry's or a publication's, must also pass Git's own
rules for ref names (`git check-ref-format --branch`), so revision syntax
such as `main~1` or `main@{1}` never names another commit.

A record is one line of JSON with a fixed key order and a final newline:

```json
{"schemaVersion":1,"mode":"managed","pinnedInstanceId":"hub-a","authorityGeneration":1,"updatedAtMs":1700000000000,"priorDigest":null}
```

`pinnedInstanceId` is set exactly when the mode is `managed`.
`authorityGeneration` is the [authority generation](../../../../../GLOSSARY.md#authority-generation).
`priorDigest` is the SHA-256 of the previous version's exact bytes, `null`
only on the first. A change from managed to unmanaged also carries
`drainedRemoval: { authorizedBy, drainedAtMs }`. A tracker's record can name
the repositories its issues are worked in, as
`trackerBinding: { targetRepository, moreRepositories, namespaceKey, namespaceName }`.
`targetRepository` is the one a person confirmed first. `moreRepositories` holds
the others in the order they were confirmed, and each repository is named once.
A record has it only when there is a second one, and exactly then its
`schemaVersion` is `2`. Every other record keeps `1`, which every release reads.
A release that knows only `1` calls a `2` corrupt. The declaration is
`{"schemaVersion":1,"mode":"unmanaged","neverEnrolled":true,"updatedAtMs":…,"priorDigest":…}`.
A version with an unknown key, a wrong type, an unsafe integer or any other
layout is corrupt.

## What a verification proves

Every verification asks for the branch's protection and its head again; the
core answers nothing from a cache. An adapter may keep the content of a commit,
which the commit's ID fixes. A batch verification (`verifyMany`) asks for the
protection, the head, its checkpoint and the namespace declaration once and
verifies each subject's own history against that one head, four at a time, so
checking several sources of a registry costs one shared read instead of one
full pass each. When the branch head carries a checkpoint, the reader verifies
the snapshot and walks only the commits after its `atCommit`. Without a
checkpoint, it walks the first-parent chain back to the root.

Each segment is bounded at 10,000 distinct commits. Binding changes, including
imports that add several commits at once, reserve the final 100 commits for
checkpoint recovery. A change that would cross the 9,900-commit threshold is
refused with `checkpoint-required-soon`. A change that would cross the hard bound
is refused with `checkpoint-required`. Segments up to the hard bound can still
be read and checkpointed. A longer segment fails verification with
`history-unreadable`. After a successful checkpoint, binding changes can resume
and verification walks only the new segment. The registry has no lifetime
commit limit.

Verification fails closed when a commit or a file cannot be read, a merge
commit appears, a record or checkpoint was deleted, a version does not carry
its predecessor's digest, the generation goes down, the pinned instance or the
mode changes without a higher generation, a managed binding is removed without
a drained removal, or a time goes back. A service also remembers the last head
it verified and refuses a head that does not descend from it—checking the
walked segment directly, or `isAncestor` against the checkpoint's `atCommit`
when a checkpoint landed since the remembered head—which catches a rewritten
branch even across checkpoints.

A managed record proves who may publish. A source is proven unmanaged in one
of these ways:

- an explicit `unmanaged` record;
- the declaration, for a repository with no record of its own when the forge
  can rule out a transfer. A namespace that declares itself never enrolled
  refuses every managed activation and contradicts any repository record
  that was ever managed;
- verified absence: a readable, protected registry branch where neither the
  repository's record nor the declaration ever existed, and the forge shows
  no transfer of that repository from another namespace.

A tracker namespace needs an explicit record; neither verified absence nor
the declaration proves it unmanaged. A missing registry branch, a denied
lookup, an unprotected registry, or a forge that cannot show a repository's
transfer history never proves absence.

## Checkpoints: authority and [continuity proof](../../../../../GLOSSARY.md#continuity-proof)

Because any hub instance with write access to the registry branch can append
binding commits, a checkpoint cannot be trusted merely because it lives on the
protected branch.

**[Checkpoint authority](../../../../../GLOSSARY.md#checkpoint-authority).**
Only the registry owner's checkpoint authority may sign the checkpoint payload.
The reader identifies the authority by one or more
[Ed25519](../../../../../GLOSSARY.md#ed25519) public keys supplied
out-of-band in `createSourceBindings({ …, checkpointKeys })` alongside the
trusted registry location—never from the repository checkout or an unsigned
file in the registry. Each key carries a stable `keyId` and a 32-byte raw
Ed25519 public key in unpadded URL-safe base64 (`base64url`). A checkpoint
signed by an unknown or
retired key, with an invalid signature, bound to a different registry or
branch, or present when no `checkpointKeys` are configured is refused with
`403 authority-unverified` (`checkpoint-untrusted`) and never trusted or
silently skipped. To rotate keys, add the new key beside the old one, write a
successor checkpoint with the new key, and then retire the old key; a reader
configured with only the new key still verifies the latest checkpoint and its
structural link to the predecessor while refusing any later checkpoint signed
by the retired key.

**What a checkpoint records.** A checkpoint is one line of canonical JSON
with a fixed key order, lexicographically sorted `subjects` keys and a final
newline. Its signed payload names `schemaVersion` (`1`), monotonic `sequence`,
`registry` (`forgeId`, `ownerId`, `repository`, `branch`), `rootCommit`,
`atCommit` (the parent of the checkpoint commit), 1-based `commitHeight`,
`createdAtMs`, `priorCheckpoint` (`null` on sequence 1, otherwise
`{ sequence, commitOid, atCommit, digest }` hashing the exact bytes of the
previous `checkpoint.json`), `declaration` (`org-default.json` and its digest,
or `null`), and `subjects`: every `repos/<repoId>.json` and
`trackers/<hash>.json` present at `atCommit` with its exact `digest`, canonical
`record` and `everManaged` flag (so a repository managed and later removed
before a checkpoint still contradicts a later `org-default.json`). The
`authority` block holds `{ keyId, algorithm: "ed25519", signature }` over the
domain-separated UTF-8 bytes
`` `jig-source-binding-checkpoint-v1\n${keyId}\ned25519\n${canonicalPayload}` ``.

**How it is stored.** A checkpoint of up to 500,000 UTF-8 bytes is stored
directly in `checkpoint.json`. A larger checkpoint is split at UTF-8 character
boundaries into numbered files, each at most 500,000 bytes. In that case
`checkpoint.json` is a canonical manifest with the SHA-256 digest of each part
in order. All files are written in one commit. A reader asks for the named
parts together, checks each against its digest, joins the parts, and verifies
the canonical document and its signature. The GitHub adapter reads the part
IDs in shared pages of commits and reuses their text by content ID. The digest
in the next checkpoint's link covers the exact bytes of `checkpoint.json`,
including the ordered part digests when split.
Files beyond the range named by the manifest can remain from a previous
checkpoint and are ignored. Readers must support split checkpoints before
a writer publishes one.

**Continuity proof.** Writing and verifying together ensure a reader starting
from a checkpoint reaches the same binding as a reader that walked from the
root:

- **When writing (`checkpoint`).** Before signing, the authority verifies the
  entire registry from the previous verifiable checkpoint (or the root) to
  `head`: every subject path appearing in any commit of the segment (catching
  subjects created and deleted between checkpoints) and `org-default.json`,
  plus clock monotonicity and namespace-declaration consistency. It verifies
  the signature produced by its `CheckpointSigner` against its configured
  public key before committing, then lands the commit through a conditional
  reference update and readback. The GitHub adapter takes each record's content
  ID from the commit's regular-file listing, reads the blobs in bounded batches,
  and reuses their exact text as long as it is cached. The writer still checks
  each subject through every commit in the segment.
- **When verifying.** Every reader independently checks:
  1. canonical format, `registry` match against `location`, and Ed25519
     signature against `checkpointKeys`;
  2. the checkpoint commit has `atCommit` as its sole parent, and
     `checkpoint.json` and every part named by its manifest stay identical
     from the checkpoint commit through `head`;
  3. `rootCommit` has no parents, `atCommit` has one parent at
     `commitHeight > 1` (equal to `rootCommit` if and only if
     `commitHeight === 2`), and for a sequence-1 checkpoint at
     `commitHeight > 2`, `isAncestor(rootCommit, atCommit)` proves linear
     first-parent ancestry from `rootCommit` with no merge commits;
  4. when a prior checkpoint existed at `atCommit`, `priorCheckpoint` matches
     its exact SHA-256 digest, `sequence`, `atCommit`, `rootCommit` and
     `commitOid` (verified to have `prior.atCommit` as sole parent, hold those
     exact bytes and any named parts, and be a first-parent ancestor of
     `atCommit`), and every subject and `org-default.json` obeys the
     append-only transition rules across the pair (no dropped subject or declaration, no lowered generation,
     no mode or pin change without a higher generation, no undrained removal,
     no cleared `everManaged`, no time moving back);
  5. the actual Git tree at `atCommit` agrees byte-for-byte with the checkpoint
     for the verified subject and `org-default.json`;
  6. every commit after `atCommit` through `head` obeys all append-only rules
     starting from the checkpoint's baseline digest, record and `everManaged`
     state; and
  7. any previously verified head remembered by this service is on the walked
     segment or proven a first-parent ancestor of `atCommit` via `isAncestor`.

## Operations

`createSourceBindings({ store, location, nowMs, checkpointKeys })` returns the
operations (`checkpointKeys` defaults to `[]`, refusing any checkpoint until
trusted authority keys are configured). Each returns a refusal as a value,
`403 authority-unverified` or `409 stale-generation`, and its `reason` names
the class first (`history-disputed: …`). Every verification bounds each read to
5,000 ms and the whole pass to 15,000 ms, checked on the injected clock; a read
that fails transiently is tried once more, and a write never is. A
verification given a stop signal is refused (`stopped: …`) as soon as the
signal aborts, also while a read has not settled; it reads nothing more. A
batch verification is one pass too: its subjects share the one per-read and
total deadline, and a subject the deadline does not reach is refused.

| Operation | What it does | Refuses |
| --- | --- | --- |
| `covers` | Says whether this registry holds a subject, from its location alone, with no read. | Returns `false` instead. |
| `verify` | Proves one subject's binding from the latest verifiable checkpoint (or root) to head. | 403 on any failure listed above. |
| `verifyMany` | Proves a list of subjects in one pass of the registry's head, reading four of their histories at a time, and returns each result or refusal in the input's order. | 403 on any failure listed above, per subject; a registry-level failure answers every in-scope subject alike. |
| `inspectTrackerEnrollment` | Reads the verified tracker history before a registry writer enrolls it. Returns null when no record exists. | 403 when the history or registry cannot be verified. |
| `activate` | Records a managed binding at the next generation. A writer may create the first tracker record in its configured registry using the same conditional update. | 403 with unresolved sends, under a never-enrolled declaration, or when a repository's binding cannot be verified. 409 when already managed, the generation is stale, or a rival won. |
| `transfer` | Moves a drained binding to another instance (the same one to advance a generation). | 403 with an unresolved send, without a drain or from an instance not bound; 409 on a stale expected generation. |
| `remove` | Returns a managed binding to unmanaged at the next generation, with the owner's drained removal. | As `transfer`, and 403 without a drained removal. |
| `history` | Gives every verified version of one subject's record since the root or latest checkpoint, oldest first. An empty list describes this registry's history for migration. | 403 if the registry or history cannot be verified, including known repository transfers without an explicit record. |
| `extend` | Brings in the versions that a hub recorded in [its own store](../../../README.md#tighten-security-later). It writes one commit for each step and moves the branch once, so all of them land or none. A second call adds only what is missing. | 403 when the registry holds a version that the given history lacks (`registry-disagrees`), and as `activate` under a never-enrolled declaration. |
| `checkpoint` | Verifies every subject and `org-default.json` from the previous checkpoint (or root) to head, signs the snapshot with a trusted `CheckpointSigner`, and lands it via conditional update and readback. | 403 on an untrusted signer, broken signature, disputed history, clock behind registry, or exhausted retries. |
| `checkPublication` | Verifies every source a publication affects: the destination repository, the repository that holds the real source branch, and each tracker namespace. | See below. |

A change writes one commit on the verified head and moves the branch only if
it still points at that head. Each mutation accepts an optional abort signal
as its last argument. Adapter calls carry the signal and the time left in
the pass. If a conditional ref update loses its answer, including when the
signal stops it, the service reads back with a fresh deadline. A stopped
mutation never starts another update. It can still report success when the
readback confirms the write. A rival's binding is refused with `409` and the binding
the reread found (`observed`). A change to another subject's record also
moves the head; the service then retries, as it does after an update that
failed without landing, up to 3 updates in all. When the last of them lost
to another subject the change is refused as `registry-contended`; when it
failed without an answer, as `registry-update-failed`, naming that failure.

A publication whose sources are all unmanaged needs no hub configuration,
and a local enrollment or a repository policy that names a hub is refused.
Once any source is managed, the local enrollment and the repository policy
must both name the instance the registry pins: a fresh clone (no enrollment)
or a policy reverted to before enrollment is refused with `403`, a generation
behind the registry's with `409`, and one ahead of it with `403`. All managed
sources must pin the same instance. An unresolved send refuses a
publication whose sources are all unmanaged (`unresolved-send`); it does
not refuse a managed one.

One service's `checkPublication` refuses any affected source its registry
does not hold. A pull request from a fork in another namespace, or one that
touches a tracker namespace held elsewhere, goes through
`checkPublicationAcross({ registries, input, nowMs })` instead. It checks the
input as `checkPublication` does, then verifies each affected source through
the one registry that `covers` it, and decides as above. A source that no
registry consulted holds is refused with `registry-uncovered`, and one that
more than one holds with `registry-ambiguous`, both `403`.

## Ports and adapters

`GitRefStore` exposes branch protection, ref reads, commit parents, file reads,
tree file listing (`listFiles`, used when creating checkpoints), first-parent
ancestry checks (`isAncestor`, used to verify checkpoint links and continuity
across checkpoints), repository transfer history (`repositoryTransferred`,
used before accepting absence), commit writes, and conditional ref updates.
Each call carries the pass's stop signal and its remaining time in optional
`CallBounds`, which every adapter enforces and caps with its own default.

- `MemoryGitRefStore` (in the core) is a content-addressed registry in memory
  whose `updateRef` is a true compare-and-swap. Its extra methods switch
  protection, deny or break reads, mark repository transfers and rewrite the
  branch, for tests.
- `LocalGitRefStore` (`packages/hub/src/adapters/source-bindings/`) runs the
  `git` command on a local bare repository: `git update-ref <ref> <new> <old>`
  is the conditional update, `git ls-tree -r -z --full-tree` lists regular
  files, and `git merge-base --is-ancestor` with `git rev-list --first-parent`
  proves linear first-parent ancestry. It turns off replacement objects and
  grafts, so it reads only the objects the branch names, and it refuses a
  shallow repository, whose history ends early. It is for development and
  tests only and reports no protection: the `receive.*` settings govern what
  `git push` may do, and not a program that writes the repository's refs
  directly, as this adapter does, so it can never make a registry trusted.
  It also reports no repository transfer history. Each command is stopped
  when its call's signal aborts or its time runs out.
- `GitHubRefStore` (in the same directory) reaches a registry repository on
  github.com. The next section describes it.

The in-memory and GitHub stores pass one suite of cases,
`__tests__/ref-store-contract.ts`; the local store passes it through a
test-only protected view of the Git operations, since the local adapter
itself reports no protection. Each case starts a branch of its own and only
moves it forward, so the suite can also run against a live repository. A separate
[trace recorder](../../../../../tools/packages/README.md#source-bindings-on-github)
checks activation races and branch protection on a disposable GitHub repository.

## The GitHub registry

`new GitHubRefStore({ api, registry, nowMs })` reads and writes one registry
repository. `api` is the [governed transport](../../../../../GLOSSARY.md#governed-transport)
to GitHub, which the caller hands it, so that the hub package itself imports
nothing outside `packages/`. The started Hub uses the read-only
[`createRegistryApi`](../../adapters/sources/registry-api.ts). Tools outside the
packages use `githubFetchTransport` in `plugin/shared/outbound/github-fetch.ts`.
`registry` is one entry of the operator's configuration, which
`parseRegistryConfiguration` reads from JSON. The Hub takes the same entries in
the [`sources` field](../../../README.md#configuring-the-sources) of its
configuration, and the standalone harness loads such a file for its
[local runs](../../../../README.md#without-a-hub). The dispatcher does not yet.

```json
{
  "registries": [
    {
      "forgeId": "github.com",
      "owner": "example-owner",
      "ownerId": "9001",
      "repository": ".jig-hub-authority",
      "repositoryId": "4004",
      "branch": "main",
      "trackerInstanceIds": ["tracker-1"],
      "rulesetAttestations": [
        { "id": 70, "updatedAt": "2026-01-02T03:04:05.678Z" }
      ]
    }
  ]
}
```

The last two fields may be left out. A configuration with an unknown key, an
invalid location, or two registries for one namespace or one tracker instance
is refused whole.

What the adapter proves before it answers:

- **The repository is the registry.** GitHub must give the repository at that
  name the configured `repositoryId`, and its owner the configured `ownerId`.
  Every operation that asks GitHub anything checks this again. The adapter
  does not follow a renamed repository, and a repository the credential may
  not see proves nothing.
- **A recordless repository's identity is checked by ID.** The adapter checks
  the repository ID and current owner ID. GitHub does not expose complete
  transfer history, so a repository with no explicit record cannot prove it
  is unmanaged, even with a namespace declaration. An owner with registry
  write permission can import existing history with `extend` or provide a
  first explicit record after confirming the source's authority.
- **The branch can only grow.** A rule counts only when it comes from an
  active [ruleset](../../../../../GLOSSARY.md#ruleset), of the repository or
  of its organization, that nobody may bypass. The adapter reads the
  ruleset, lists the branch's rules, and reads the ruleset again: a rule
  counts only when that list holds it and the ruleset was not edited between
  the two readings, so a bypass added in the meantime is seen. The older kind
  of branch protection is not read.
- **Updates are conditional.** GitHub moves the branch only from the commit
  the update expects, and the adapter never forces a move. Only an explicit
  success from GitHub counts as `updated`. After an operation error, the
  adapter reads the branch. It reports a conflict if the branch moved and
  the adapter cannot find the proposed commit in the history it checks.
  Otherwise it returns the error, because two callers can propose the same
  commit. The service gives each attempt a unique ID in the commit message.
  It can therefore check its own commit and binding by reading them back,
  even when the answer was lost.
- **A missing file is missing.** GitHub answers the same for a file that does
  not exist, for a commit it does not have and for a submodule. So each commit
  is asked for beside its files, and a file GitHub gives nothing for counts as
  absent only once the commit's own list of entries shows nothing at its path,
  and its directory is one, or is absent in the same way.
  Where no commit up to that one ever touched the path, one such answer covers
  them all. A submodule, a directory, a binary file, or a text that arrives
  cut short is an error.

### Who may bypass the ruleset

GitHub shows a ruleset's bypass list only to a credential that may also edit
the ruleset. Readers and writers of the registry should not hold one: they
could lift the rules they rely on. For their credentials the configuration
carries a [ruleset attestation](../../../../../GLOSSARY.md#ruleset-attestation).
A person who administers the registry reads the ruleset:

```sh
gh api --hostname github.com "repos/<owner>/<repository>/rulesets/<id>" \
  --jq '{id, enforcement, bypass_actors, updated_at}'
```

When `enforcement` is `active` and `bypass_actors` is `[]`, they record `id`
and `updated_at` as the entry's `id` and `updatedAt`. A `bypass_actors` of
`null` means that this credential may not see the list: record nothing, and
read it again with one that may. Once the ruleset's `updated_at` differs from
the recorded one, the attestation no longer counts. Until a person checks the
list again and records the new time, verification is refused with a reason that
names the ruleset.

| Who | Repository permissions | Why |
| --- | --- | --- |
| Reader: verifies sources and checks publications | Metadata and Contents, read | Reads the rules, the branch, its history and its records. |
| Writer: activates, transfers and removes | Metadata, read; Contents, write | Also creates commits and moves the branch. |
| Provisioning operator: a person, not a hub or a host | Administration, write (or the right to manage the organization's rulesets) | Creates the repository with a first commit, since GitHub takes no Git objects into an empty one; creates the ruleset; records its attestation. |

### Reading ahead

The adapter reads history in pages of 100 commits. An individual file read can
read ahead over 400 commits in parallel pages of 25. Checkpoint creation reads
tree listings one 25-commit page at a time and verifies the subjects in commit
order, keeping only the latest verified record for each subject. The adapter
fetches subject text by its content ID and reuses texts it has cached. A
checkpoint stays the same in every commit after it, so the adapter asks each
commit for its content ID and reads its text once. It caches immutable commit
data up to a bound. It reads the branch head and protection every time.

Each operation takes at most 4 s unless the caller sets another `timeoutMs`.
The pages of a history come one after the other, each in somewhat less than a
second, so the first verification of a very long segment since the latest
checkpoint can pass the core's 15 s pass deadline and be refused. The next one
by the same adapter goes on from what the first one read. `checkpoint` takes a
`deadlineMs` of its own, because it reads every record of the segment.

Whether one commit descends from another takes at most three requests, however
far apart they are: the newer one's last 100 commits, how many commits each of
the two has, and the commit that stands as many first parents back as the newer
one has more. When that commit is the older one, every commit between them is
on the chain. A merge that brings in a commit the older one lacks is refused; a
second parent that the older one already has stays unseen, and the checkpoint's
authority refuses such a merge when it walks the segment.

### Limits

- An administrator of the repository, or an owner of its organization, can
  still edit or delete the ruleset and then rewrite the branch. Every
  verification reads the rules again and refuses once they are gone. Rules
  that were lifted and put back between two verifications show only as an
  ended attestation, or as a head that does not descend from the last one
  this service verified.
- An attestation depends on GitHub changing `updated_at` whenever the bypass
  list changes. In the [live trace](../../../../../tools/packages/source-bindings/registry-trace.json),
  adding administrators to the list changed the timestamp and the adapter
  reported no protection until the ruleset was restored. A bypass added
  without a timestamp change could still go undetected.
- GitHub gives the first 512 kB of a file's text. The adapter limits each
  write to 500,000 bytes per file. A checkpoint can span up to 32 files of
  that size plus its manifest. The GitHub adapter test covers 5,000 subjects.
  Subject capacity depends on the encoded size of the records. A checkpoint
  that needs more than 32 parts is refused with `checkpoint-too-large` before
  the branch moves.
- Checkpoint creation verifies every subject across the segment. Listing
  requests grow with the number of commits, and reading new or evicted record
  texts costs additional requests. Write checkpoints well before the
  9,900-commit threshold. If a checkpoint exceeds
  the configured pass deadline, it is refused with `deadline-passed` and can
  be retried with a larger `deadlineMs`.
- The adapter requires `forgeId` to be `github.com`. It rejects any other
  forge before sending a request. GitHub Enterprise Server is not supported.

## Left out

- The third proof of unmanaged status in `OP-ID-11`, from forge installation
  metadata that shows unrestricted visibility of the namespace. Before a
  [local run](../../../../README.md#without-a-hub) the standalone harness finds
  the registry itself and verifies it with this core; where it finds none, it
  takes the operator's word that the owner has none.
- The other callers: the Hub verifies the sources it reads. The dispatcher and
  the Hub call these checks before every grant, launch and publication in later
  steps of the
  [build order](../../../../../design/hosted-hub.md#build-order).
- A claim per source. The local enrollment and the repository policy each
  carry one generation, so a publication that touches managed sources at
  different generations is refused.
