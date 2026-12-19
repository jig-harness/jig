# Source bindings

A repository, the branch a pull request comes from and a tracker namespace
each need one writer at a time: either people working locally with no hub,
or exactly one [hub instance](../../../../../GLOSSARY.md#hub-instance). If
the answer lived in the repository's own files, a fresh clone, a policy file
reverted to an older version or a rival hub could each claim the source and
publish conflicting changes. So the answer lives outside every checkout and
every hub backup, in a registry the source's owner controls: a protected Git
repository whose history can only grow. A
[source binding](../../../../../GLOSSARY.md#source-binding) is one entry in
it. This module reads and changes that registry, and decides whether a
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
convention says nothing about who owns a tracker. The tracker's owner names
one authoritative registry for each tracker instance in that trusted
configuration. The core cannot see a second registry configured elsewhere
for the same instance; among the registries one check consults,
`checkPublicationAcross` refuses a subject that more than one of them holds.

Before any read is trusted, the registry branch must block both
non-fast-forward updates and deletion, which makes its history append-only.
Records are keyed by stable IDs, never by names, so renaming a source or its
owner keeps its binding:

- `repos/<repoId>.json` for a repository;
- `trackers/<hash>.json` for a whole tracker namespace, where `<hash>` is the
  lowercase hex SHA-256 of `` `${trackerInstanceId}\n${trackerNamespace}` ``;
- `org-default.json` at the root, an optional declaration that the owner's
  repositories were never enrolled;
- `checkpoint.json` at the root, an optional signed snapshot of every subject
  record and the namespace declaration at a named commit, bounding how much
  history each verification reads.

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
`drainedRemoval: { authorizedBy, drainedAtMs }`. The declaration is
`{"schemaVersion":1,"mode":"unmanaged","neverEnrolled":true,"updatedAtMs":…,"priorDigest":…}`.
A version with an unknown key, a wrong type, an unsafe integer or any other
layout is corrupt.

## What a verification proves

Every verification reads the registry again; nothing is cached. When the branch
head carries a signed `checkpoint.json`, the reader verifies that checkpoint
and walks only the commits after its `atCommit`; when no checkpoint exists, it
walks the first-parent chain back to the root. Each uncheckpointed segment is
bounded at 10,000 distinct commits so a cycle or runaway chain fails closed,
while checkpointed registries carry no lifetime limit on total commits and keep
verification cost proportional to the tail since the latest checkpoint rather
than total history length. A segment that has reached the bound still verifies
and takes a checkpoint, but a binding change is refused with
`checkpoint-required`: one more commit would leave a history that neither a
reader nor a checkpoint could walk.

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
- the declaration, for a repository with no record of its own. A namespace
  that declares itself never enrolled refuses every managed activation, so
  the declaration stays true for as long as the registry lives, and it
  contradicts any repository record that was ever managed;
- verified absence: a readable, protected registry branch where neither the
  subject's record nor the declaration ever existed.

A tracker namespace with no record under a declaration proves nothing: the
declaration covers repositories only. A missing registry branch, a denied
lookup or an unprotected registry never proves absence.

## Checkpoints: authority and continuity proof

Because any hub instance with write access to the registry branch can append
binding commits, a checkpoint cannot be trusted merely because it lives on the
protected branch.

**Checkpoint authority.** Only the registry owner's checkpoint authority may
sign `checkpoint.json`, identified by one or more
[Ed25519](../../../../../GLOSSARY.md) public keys supplied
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

**What a checkpoint records.** `checkpoint.json` is one line of canonical JSON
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
  reference update and readback.
- **When verifying.** Every reader independently checks:
  1. canonical format, `registry` match against `location`, and Ed25519
     signature against `checkpointKeys`;
  2. `checkpoint.json` was introduced directly on `atCommit` (as its sole
     parent) and stayed identical at every commit from the checkpoint commit
     through `head` (catching deletions and rollbacks to older checkpoints);
  3. `rootCommit` has no parents, `atCommit` has one parent at
     `commitHeight > 1` (equal to `rootCommit` if and only if
     `commitHeight === 2`), and for a sequence-1 checkpoint at
     `commitHeight > 2`, `isAncestor(rootCommit, atCommit)` proves linear
     first-parent ancestry from `rootCommit` with no merge commits;
  4. when a prior checkpoint existed at `atCommit`, `priorCheckpoint` matches
     its exact SHA-256 digest, `sequence`, `atCommit`, `rootCommit` and
     `commitOid` (verified to have `prior.atCommit` as sole parent, hold those
     exact bytes, and be a first-parent ancestor of `atCommit`), and every
     subject and `org-default.json` obeys the append-only transition rules
     across the pair (no dropped subject or declaration, no lowered generation,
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
the class first (`history-disputed: …`). Every verification has a 5,000 ms
deadline, checked on the injected clock; a read that fails transiently is tried
once more, and a write never is.

| Operation | What it does | Refuses |
| --- | --- | --- |
| `covers` | Says whether this registry holds a subject, from its location alone, with no read. | Returns `false` instead. |
| `verify` | Proves one subject's binding from the latest verifiable checkpoint (or root) to head. | 403 on any failure listed above. |
| `activate` | Records the first managed binding against the last verified state, absence included, at the next generation. | 403 with an unresolved send or under a never-enrolled declaration; 409 when the subject is already managed, the requested generation is not the next, or a rival won. |
| `transfer` | Moves a drained binding to another instance (the same one to advance a generation). | 403 with an unresolved send, without a drain or from an instance not bound; 409 on a stale expected generation. |
| `remove` | Returns a managed binding to unmanaged at the next generation, with the owner's drained removal. | As `transfer`, and 403 without a drained removal. |
| `checkpoint` | Verifies every subject and `org-default.json` from the previous checkpoint (or root) to head, signs `checkpoint.json` with a trusted `CheckpointSigner`, and lands it via conditional update and readback. | 403 on an untrusted signer, broken signature, disputed history, clock behind registry, or exhausted retries. |
| `checkPublication` | Verifies every source a publication affects: the destination repository, the repository that holds the real source branch, and each tracker namespace. | See below. |

A change writes one commit on the verified head and moves the branch only if
it still points at that head. When the update loses or fails without an
answer, the service reads back: the change is reported only once the record
read back names it. A rival's binding is refused with `409` and the binding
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
across checkpoints), commit writes, and conditional ref updates.

- `MemoryGitRefStore` (in the core) is a content-addressed registry in memory
  whose `updateRef` is a true compare-and-swap. Its extra methods switch
  protection, deny or break reads and rewrite the branch, for tests.
- `LocalGitRefStore` (`packages/hub/src/adapters/source-bindings/`) runs the
  `git` command on a local bare repository: `git update-ref <ref> <new> <old>`
  is the conditional update, `git ls-tree -r -z --full-tree` lists regular
  files, `git merge-base --is-ancestor` with `git rev-list --first-parent`
  proves linear first-parent ancestry, and `receive.denyNonFastForwards` with
  `receive.denyDeletes` are its protection. It turns off replacement objects
  and grafts, so it reads only the objects the branch names, and it refuses
  a shallow repository, whose history ends early.

## Left out

- The third proof of unmanaged status in `OP-ID-11`, from forge installation
  metadata that shows unrestricted visibility of the namespace.
- A live forge adapter and any forge call: protection would come from the
  forge's branch rules, and the conditional update from its ref update with
  an expected old value.
- The callers: the standalone harness, the dispatcher and the hub call these
  checks before every grant, launch and publication in later steps of the
  [build order](../../../../../design/hosted-hub.md#build-order).
- Batched reads within an uncheckpointed segment. Signed checkpoints bound
  verification to the tail since the latest checkpoint regardless of total
  history length; batching reads inside that tail remains a forge-adapter
  optimization.
- Aborting a call in flight. The deadline is checked between adapter calls,
  so each adapter bounds its calls itself.
- A claim per source. The local enrollment and the repository policy each
  carry one generation, so a publication that touches managed sources at
  different generations is refused.
- Following a repository transferred into another namespace. Its new
  namespace's registry has no record of it, so it reads as verified absence
  there until a forge adapter checks the repository's transfer history. This
  is a known fail-open gap, and the forge adapter must close it before any
  live use.
- One registry per tracker instance across all configuration. Two trusted
  locations that each list the same tracker instance can each record a
  binding for one of its namespaces, and a service given only one of them
  reads the other's binding as verified absence. This is a known fail-open
  gap: before any live use, the tracker owner's choice of registry must come
  from one place every entry point reads, or a tracker namespace must need
  an explicit record instead of verified absence.
