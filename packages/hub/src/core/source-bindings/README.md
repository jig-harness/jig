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
  repositories were never enrolled.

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

Every verification asks for the branch's protection and its head again and
walks the whole history; the core answers nothing from a cache. An adapter may
keep the content of a commit, which the commit's ID fixes, and nothing else.
The walk follows the branch's first-parent chain from its head to the root and
collects each version of the subject's record and of the declaration. It fails
closed when a commit or a file cannot be read, a record was deleted, a version
does not carry its predecessor's digest, the generation goes down, the pinned
instance or the mode changes without a higher generation, a managed binding is
removed without a drained removal, or a time goes back. A service also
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

- `MemoryGitRefStore` (in the core) is a content-addressed registry in memory
  whose `updateRef` is a true compare-and-swap. Its extra methods switch
  protection, deny or break reads and rewrite the branch, for tests.
- `LocalGitRefStore` (`packages/hub/src/adapters/source-bindings/`) runs the
  `git` command on a local bare repository: `git update-ref <ref> <new> <old>`
  is the conditional update, and `receive.denyNonFastForwards` with
  `receive.denyDeletes` are its protection. It turns off replacement objects
  and grafts, so it reads only the objects the branch names, and it refuses
  a shallow repository, whose history ends early. It is for development and
  tests only: those two settings govern what `git push` may do, and not a
  program that writes the repository's refs directly, as this adapter does.
- `GitHubRefStore` (in the same directory) reaches a registry repository on
  github.com. The next section describes it.

All three pass one suite of cases, `__tests__/ref-store-contract.ts`. Each
case starts a branch of its own and only moves it forward, so the suite can
also run against a live repository. A separate
[trace recorder](../../../../../tools/packages/README.md#source-bindings-on-github)
checks activation races and branch protection on a disposable GitHub repository.

## The GitHub registry

`new GitHubRefStore({ api, registry, nowMs })` reads and writes one registry
repository. `api` is the [governed transport](../../../../../GLOSSARY.md#governed-transport)
to GitHub (`githubFetchTransport` in `plugin/shared/outbound/github-fetch.ts`),
which the caller hands it because a package imports nothing outside
`packages/`. `registry` is one entry of the operator's configuration, which
`parseRegistryConfiguration` reads from JSON. No caller loads such a file yet.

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

The core asks for one commit and one file at a time. The adapter answers from
what it reads ahead: 100 commits a request, and a file in up to 400 commits,
25 to a request and those requests side by side. It keeps what it read by
commit ID, up to a bound, because the content of a commit never changes. It
never keeps the branch's head or its protection. A later verification
therefore asks only for those and for the commits that are new.

Each operation takes at most 4 s unless the caller sets another `timeoutMs`.
The pages of a history come one after the other, each in somewhat less than a
second, so the first verification of more than a few hundred commits can pass
the core's 5 s deadline and be refused. The next one by the same adapter goes
on from what the first one read.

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
- The adapter requires `forgeId` to be `github.com`. It rejects any other
  forge before sending a request. GitHub Enterprise Server is not supported.

## Left out

- The third proof of unmanaged status in `OP-ID-11`, from forge installation
  metadata that shows unrestricted visibility of the namespace.
- The callers: the standalone harness, the dispatcher and the hub call these
  checks before every grant, launch and publication in later steps of the
  [build order](../../../../../design/hosted-hub.md#build-order).
- A bound on the history a verification walks, such as a checkpoint. Every
  new process starts again from the branch's first commit.
- Aborting a call in flight. The deadline is checked between adapter calls,
  so the adapter must bound each call itself, and a pass that is out of time
  still waits for the call it made.
- A claim per source. The local enrollment and the repository policy each
  carry one generation, so a publication that touches managed sources at
  different generations is refused.
- Following a repository transferred into another namespace. Its new
  namespace's registry has no record of it, so it reads as verified absence
  there, and no adapter checks the repository's transfer history. This is a
  known fail-open gap that must be closed before any live use.
- One registry per tracker instance across all configuration. Two trusted
  locations that each list the same tracker instance can each record a
  binding for one of its namespaces, and a service given only one of them
  reads the other's binding as verified absence. `parseRegistryConfiguration`
  refuses this within one configuration, but nothing makes every entry point
  read that same one. This is a known fail-open gap: before any live use, the
  tracker owner's choice of registry must come from one place every entry
  point reads, or a tracker namespace must need an explicit record instead of
  verified absence.
