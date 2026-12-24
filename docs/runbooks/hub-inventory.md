# Taking stock before a second host runs Hub work

**What problem this solves.** Two machines can hold clones of the same
repository, and each may still run automation from before the Hub. If a second
machine starts work before anyone has compared them, both can publish the same
change, or one can publish with the wrong account. This procedure lists every
repository, says which may start and gives a reason for each that must wait.

Run it before you let a second host take work, and again whenever a host, a
repository, a publisher or a [source binding](../../GLOSSARY.md#source-binding)
changes. It changes nothing: you read from each source, write one private file
and let a program compare it.

## Keep the file private

The file names your machines, repositories, accounts and payers. Keep it
outside every repository, readable by you alone (`chmod 600`), with the
program's output beside it. Use names for accounts and payers, never a token
or a key. The [example](../../tools/hub-install/inventory-example.json) uses
made-up names and is safe to copy from.

## Write down what is there

Identify a repository by its forge and the ID that the forge gives it, because
a rename or a second clone keeps that ID:
`gh api repos/<owner>/<name> --jq .id` prints it on GitHub.

1. **Checkouts.** On each host, list the clones that its agents' account can
   reach, and look up the ID of each `origin`. Write them under `hosts`. Write
   a second clone on the same host as a second entry.
2. **Earlier registrations.** On each host, read which repositories its
   earlier dispatcher served. Write them under `registrations`. Set `stopped`
   to `true` only after you saw that its timers and launchers are off, its
   running work has ended and its write access is revoked.
3. **Bindings.** A repository is one source, and a Linear team whose issues it
   works on is another. Each has a binding of its own, so write an entry under
   `bindings` for each. Give both the repository's ID. `source` is
   `"repository"` for the first and the tracker's `instance` and `namespace`
   for the second.

   On the Hub, run
   [`bind-source hub.json list --json`](../../packages/hub/README.md#binding-a-source).
   It answers in one of two forms:
   - **Each source has a `state`.** `served` means that this Hub holds it, and
     `another-hub` that the Hub in `otherHub` does. Leave out one with any
     other state. `bindings` says where the binding is kept. For `hub`, the
     generation is the `authorityGeneration` that a second `bind` of a served
     source prints; that `bind` changes nothing. For `registry`, never bind to
     find out: read the source's
     [record in the registry](../../packages/hub/src/core/source-bindings/README.md#the-registry),
     which has `authorityGeneration` and the holder as `pinnedInstanceId`.
   - **Each source has a `mode`.** Every source is in a registry then. Take
     those that are `managed`, with their `pinnedInstanceId` and
     `authorityGeneration`. Leave out one with a `drift` or an `archivedAt`
     and repair it first.

   In either form, compare the generations of the bindings that a registry
   keeps. A repository, its tracker, the enrollment on the host and the
   repository's policy must all name the same Hub at the same generation, or
   the Hub refuses to publish
   ([the rule](../../packages/hub/src/core/source-bindings/README.md#operations)).
   That holds for a repository that uses its own issues too. When one differs,
   leave the repository's bindings out and repair it first. The comparison
   below doesn't check this for you.

   For a tracker, also run `bind-source hub.json check` with the team and the
   repository. It only reads, and says when the binding is for another
   repository or the team was archived. Leave such a binding out and repair it
   first. It can miss that a team was renamed, so use the team's ID as the
   `namespace`, here and in step 4: a new name doesn't change it.

   Write the holder as `hub`, also when it isn't yours: the comparison then
   holds the repository. `verifiedAt` is the time you read it, in UTC. Take the
   publisher from the
   [publisher's settings](../../packages/hub/README.md#publish-what-an-attempt-made)
   on the host.
4. **Repositories you want served.** Write each under `repositories`, also one
   that no host has yet. Take this list from what the team works on, not from
   the clones. Give the tracker its own instance and namespace, because one
   project can span several repositories. For issues in the repository itself,
   the instance is the forge and the namespace is the repository's ID. Name the publisher, the hosts that
   may run its work, the account that runs it and who pays. Name one
   `initialWriter`, a small `trialScope` for the first run and the
   `rollbackOwner` who can take it back. For one that isn't decided, give the
   reason in `wait` instead.
5. **People.** Under `people`, write for each person the repositories that the
   Hub [grants](../../packages/hub/README.md#let-a-viewer-in) them, the
   grant's `capabilities` and the repositories they chose to work on.

`hub` is your Hub's instance ID, which `list` prints in its registry form and
`hub.json` holds as `instanceId`. `bindingMaxAgeHours` is how long ago
you may have read a binding when you compare; 24 is a good start.

## Compare

From a Jig checkout:

```sh
bun --no-env-file tools/hub-install/inventory.ts /path/to/inventory.json
```

It exits 0 when every repository is `ready` or `waits` with your reason, 1
while one is on `hold` or a person chose one outside their grant, and 2 when it
can't read the file. `--json` prints the same as data.

| Hold | What to do |
| --- | --- |
| `not-in-inventory` | A host, a registration or a binding has a repository that you didn't list. Add it, with a `wait` reason if it shouldn't be served. |
| `binding-missing:repository`, `binding-missing:tracker` | Bind that source, or give a `wait` reason. |
| `binding-conflict` | One source has two bindings, or a binding names another Hub, publisher or tracker. Find out which is right before anything else. |
| `binding-stale` | You read it too long ago. Read it again and write the new time; an approval stays valid if nothing else changed. |
| `earlier-writer:<host>` | Stop that host's earlier automation, as in [Change the active installation](hub.md#change-the-active-installation). |
| `checkout-missing:<host>`, `host-missing`, `host-unknown:<host>` | Clone it there, list the host's checkouts, or take the host off the list. |
| `<field>-missing`, `initialWriter-ineligible` | Fill in the field. The initial writer must be one of the `hosts`. |
| `not-approved`, `approval-outdated` | See the next section. |

Having a clone never lets a person see a repository. The second part of the
output lists what each person may discover and what they work on. It comes from
the grants alone, and only a grant with the capability `work.read` shows work.
`outside the grant` marks a choice that no such grant covers.

## Approve the first run

Each row has a revision: a short code over your entry and everything you read
about that repository, with the number of clones on each host. When its other holds are gone, check the `confirm` lines
of the row yourself, then write the revision into `approvedRevision` and run
the program again. If a binding, a host or an earlier registration changes
later, the revision changes too, and the approval ends.

Then activate one repository at a time: only its initial writer, only its trial
scope. The `first run` and `way back` parts of the output say what to try and
who can undo it. If the first run does anything you didn't expect, hold that
repository and follow [Recover managed work](hub.md#recover-managed-work).

## What this doesn't prove

The program compares what you wrote down. It can't see a clone you didn't list
or a timer you believed was off. It also doesn't show that a second host takes
over safely when the first fails. That needs its own
[test on the installation](../../design/post-hub-operations.md#run-and-recover-an-attempt).
