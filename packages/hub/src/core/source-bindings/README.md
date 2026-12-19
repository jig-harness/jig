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

Before any read is trusted, the registry branch must block both
non-fast-forward updates and deletion, which makes its history append-only.
Records are keyed by stable IDs, never by names, so renaming a source or its
owner keeps its binding:

- `repos/<repoId>.json` for a repository;
- `trackers/<hash>.json` for a whole tracker namespace, where `<hash>` is the
  lowercase hex SHA-256 of `` `${trackerInstanceId}\n${trackerNamespace}` ``;
- `org-default.json` at the root, an optional declaration that the owner's
  repositories were never enrolled.

An ID that is empty, longer than 256 characters, or holds a path separator,
`..` or a control character is refused, so a key cannot leave its directory.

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

Every verification reads the whole history again; nothing is cached. It
walks the branch's first-parent chain from its head to the root and collects
each version of the subject's record and of the declaration. It fails closed
when a commit or a file cannot be read, a record was deleted, a version does
not carry its predecessor's digest, the generation goes down, the pinned
instance or the mode changes without a higher generation, a managed binding
is removed without a drained removal, or a time goes back. A service also
remembers the last head it verified and refuses a head that does not descend
from it, which catches a rewritten branch.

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

## Operations

`createSourceBindings({ store, location, nowMs })` returns the operations.
Each returns a refusal as a value, `403 authority-unverified` or
`409 stale-generation`, and its `reason` names the class first
(`history-disputed: …`). Every verification has a 5,000 ms deadline, checked
on the injected clock; a read that fails transiently is tried once more, and
a write never is.

| Operation | What it does | Refuses |
| --- | --- | --- |
| `covers` | Says whether this registry holds a subject, from its location alone, with no read. | Returns `false` instead. |
| `verify` | Proves one subject's binding. | 403 on any failure listed above. |
| `activate` | Records the first managed binding against the last verified state, absence included, at the next generation. | 403 with an unresolved send or under a never-enrolled declaration; 409 when the subject is already managed, the requested generation is not the next, or a rival won. |
| `transfer` | Moves a drained binding to another instance (the same one to advance a generation). | 403 with an unresolved send, without a drain or from an instance not bound; 409 on a stale expected generation. |
| `remove` | Returns a managed binding to unmanaged at the next generation, with the owner's drained removal. | As `transfer`, and 403 without a drained removal. |
| `checkPublication` | Verifies every source a publication affects: the destination repository, the repository that holds the real source branch, and each tracker namespace. | See below. |

A change writes one commit on the verified head and moves the branch only if
it still points at that head. When the update loses or fails without an
answer, the service reads back: the change is reported only once the record
read back names it. A rival's binding is refused with `409` and the binding
the reread found (`observed`). A change to another subject's record also
moves the head; the service then retries, up to 3 updates in all.

A publication whose sources are all unmanaged needs no hub configuration,
and a local enrollment or a repository policy that names a hub is refused.
Once any source is managed, the local enrollment and the repository policy
must both name the instance the registry pins: a fresh clone (no enrollment)
or a policy reverted to before enrollment is refused with `403`, a generation
behind the registry's with `409`, and one ahead of it with `403`. All managed
sources must pin the same instance. An unresolved send does not block a
publication check.

One service's `checkPublication` refuses any affected source its registry
does not hold. A pull request from a fork in another namespace, or one that
touches a tracker namespace held elsewhere, goes through
`checkPublicationAcross({ registries, input, nowMs })` instead. It checks the
input as `checkPublication` does, then verifies each affected source through
the one registry that `covers` it, and decides as above. A source that no
registry consulted holds is refused with `registry-uncovered`, and one that
more than one holds with `registry-ambiguous`, both `403`.

## Ports and adapters

- `MemoryGitRefStore` (in the core) is a content-addressed registry in memory
  whose `updateRef` is a true compare-and-swap. Its extra methods switch
  protection, deny or break reads and rewrite the branch, for tests.
- `LocalGitRefStore` (`packages/hub/src/adapters/source-bindings/`) runs the
  `git` command on a local bare repository: `git update-ref <ref> <new> <old>`
  is the conditional update, and `receive.denyNonFastForwards` with
  `receive.denyDeletes` are its protection.

## Left out

- The third proof of unmanaged status in `OP-ID-11`, from forge installation
  metadata that shows unrestricted visibility of the namespace.
- A live forge adapter and any forge call: protection would come from the
  forge's branch rules, and the conditional update from its ref update with
  an expected old value.
- The callers: the standalone harness, the dispatcher and the hub call these
  checks before every grant, launch and publication in later steps of the
  [build order](../../../../../design/hosted-hub.md#build-order).
- Carrying a binding with a repository transferred to another namespace.
  The transfer takes the repository out of its old registry, and its new
  namespace's registry holds no record of it until that owner writes one, so
  verified absence there reads it as unmanaged.
