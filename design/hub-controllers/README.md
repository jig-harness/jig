# Test-only controllers for the hosted Hub

The hosted Hub answers calls on four listeners (webhooks, host, feed and
auth). This folder maps the protocol's signatures to their listeners and
evidence. The test-only route skeleton exercises their placement using
recorded messages. Its fixtures cannot answer in production, so a pass here
is no evidence for the handlers the server runs. The
[installed Hub's own check](../../tools/packages/hub-shipped-routes.test.ts)
compares the routes, tools and handlers that ship with the same registry.

The branch serves host enrollment and identity, viewer sessions and tokens,
signed source webhooks and private intake, the offer feed and work claims,
lease renewal and release, effect reservation, consumption and settlement,
work results, and scoped viewer reads and commands, including retry. The
[coverage map](coverage.md#batches) records batch completion separately
from partial deliveries and tracks the evidence still due.

## What the map records

[`coverage.md`](coverage.md) has one row for each operation and each
suboperation in the [registry](../hub-protocol/schemas/registry.json), keyed
the way the [storage map](../hub-storage/operations.md) keys them. A row
records where the call is served, its status, its owner from the
[catalog](../hub-protocol/catalog.md), the later batch that builds it, its
retry class, the [independent contract cases](../../GLOSSARY.md#independent-contract-case)
that exist for it, and the proof and replay the
[verification matrix](../hub-protocol/verification-matrix.md) requires.

The map separates a call a Hub listener answers from the other boundaries:

- `hub`: webhooks, host, feed and auth, including deliveries the Hub sends.
- `admin`: the Hub server's local administration channel, never a network
  listener.
- `worker`: the standard input and output between a dispatcher, harness or
  person and a worker.
- `outbound`: a call the Hub makes to, or receives from, an external system
  over a connection it opens. A call that names the host audience but whose
  route is outbound belongs here.
- `internal`: work that stays inside the Hub.
- `retired`: a route that must stay absent.

A signature is `cutover`, `deferred` (registry scope `later`) or `retired`.
It is built only from a registry entry whose fields have their declared
types: an operation carries its kind, route, audience, direction, integer
version, `cutover` or `later` scope and retry class, and a suboperation
its route, audience, direction and retry class. The `OP-HOST-18` legacy routes and capability stay absent in every mode.

The check fails when the map disagrees with the registry, the catalog, the
storage map, the matrix, the contract cases or the
[Lean](../../GLOSSARY.md#lean) model. It names each
difference: an omitted, extra or duplicate row; a wrong version, listener,
direction, route or tool; a wrong boundary, status, owner or storage class; an
unknown batch, or a cutover row without one; and a case, proof or replay a
row claims that does not exist, or that exists and is not claimed. A merged
batch must have cases for its cutover Hub rows. Production replay is tracked
separately. A replay reads `owed` until the verifier can check replay evidence,
or `deferred` on a deferred row.

Routes come from the registry. From the catalog the check compares each
operation's kind, scope, retry class and owner, not its route column. The
catalog names some deferred routes the registry does not hold yet:
`POST /v1/slot/end` and `POST /v1/slot/sync` (`OP-EXT-07`),
`POST /auth/logout`, `POST /auth/logout-all` and `POST /auth/hosts/revoke`
(`OP-EXT-10`), `POST /auth/enroll/approve` and `POST /auth/enroll/deny`
(`OP-EXT-11`), and `POST /v1/inbox` (`OP-EXT-12`). The batch that builds each operation adds its route to the
registry first.

## The skeleton's rules

The [skeleton](../../tools/design/hub-controllers/skeleton.ts) builds a
route table by mounting handlers, each made as a fixture or as a production
handler, in a mode, `test` or `production`.

- In production mode a fixture handler is never mounted. Its route stays
  unregistered and answers the protocol's `not-found` refusal, and the
  skeleton does not advertise it. Only `productionHandler` makes a handler
  production's, so a copy that says `production` is still a fixture, and it
  refuses a fixture's own answer function.
- Mounting a deferred or retired signature, a signature outside the hub
  boundary, a signature on a listener the registry does not give it, or an
  unknown signature is refused in every mode.
- What the skeleton advertises is derived from what is mounted. A capability
  the map declares but nothing serves is reported as a false claim, naming
  the operation.
- A request is read and a reply or delivery written with the generated
  audience bindings. A request a binding refuses answers with the binding's
  own code, and every status the skeleton gives must match the protocol's
  [coded failure catalog](../hub-protocol/README.md#coded-failure-catalog).
- A webhook is acknowledged with no body, or answered with an error envelope
  that passes the generated error validator.
- A reply that is not one of the route's declared messages is never sent. It
  becomes `internal-defect`.
- An unimplemented route stays unregistered. The skeleton invents no wire
  outcome: a fixture answers a recorded sample, a webhook is acknowledged
  with the `202` and no body the catalog names, and a call with no wire
  message of its own (`feed.watch`) is checked only by its shared locator.
  Its `watchRecord` is a local `jig hub watch` output, not a wire message,
  so the check does not claim its message was round-tripped.
- An absent signature's request is sent with its own message kind, so a
  listener refuses it by name even when a cutover request shares its
  locator; the probe is skipped only when a cutover signature serves that
  same request.

The [contract cases](../hub-contract-cases/README.md#the-subject) mount the
stand-in's handlers on the same skeleton. They route by the registry and
check that a reply's kind is declared and its status goes with it, not its
fields, so the generator is not part of that fast check and the judge sees a
faulty field as written.

## Replacing a fixture with a handler

When a batch finishes its production handlers, record its status and fill
its case rows. The verifier reports outstanding case rows from open batches
and fails when a merged batch owes a cutover Hub case. It lists the
documented exception for the CLI watch output. Update proof and replay
cells when the corresponding evidence can be checked.

The evidence readers are code, not discovery over the tree: the check
reads contract cases under `design/hub-contract-cases/cases` (each resolved
to a registry signature when the case's kind, audience and route agree with
it; a retired route-absence case names a route no endpoint has) and
Lean-covered operations from
`EVENT_SHAPES` in `formal/hub-admission-types.ts`, and has no replay
reader yet. A batch that records replay evidence, or adds a proof, a case
shape, an owner or a storage entry the readers do not yet see, extends
`tools/design/hub-controllers/controller-evidence.ts` (and `expectedFor`,
`proofFor`, `casesCell` or `replayIssues` in `inventory.ts` when the rule
changes) in the same pull request; until then a row that claims evidence
the readers cannot see fails.

Two checks keep a fixture out of production: production mode mounts no
handler that `productionHandler` did not make, and no shipped file under
`packages/` or `plugin/` may import these modules, directly or through any
file it loads. The isolation check
(`tools/design/hub-controllers/isolation.ts`, also the gate
`scripts/check-controller-isolation.ts`) does not model every way a runtime
can load a module. It follows the forms shipped code uses, and refuses the
rest:

- **Followed:** `import … from`, `export … from` and `import(…)` with a
  literal path that is relative, or a workspace package's entry whose
  `exports` names one plain file. Built-in and installed packages end the
  walk. `new Worker(new URL("./file.ts", import.meta.url))` with a literal
  relative path is followed like an import; its options may be `workerData`
  and `transferList` only, and `node:worker_threads` may be imported for it by
  the few names the check lists. A file that starts a worker may name `URL`
  only to construct it or as a type, and `import.meta` only as the
  `import.meta.url` handed to a constructor, so neither can mean another file.
  Generated files are followed when the build has written them; the gate
  prepares the protocol bindings first.
- **Refused:** a computed path; `require` and `createRequire`, whatever they
  are read from; any other use of `Worker`; importing `bun:test`,
  `node:module` or `node:vm`, or anything else from `node:worker_threads`; a `#name` subpath, path alias,
  conditional or wildcard export, URL, absolute path or HTML page; and a
  file that is missing, is a link or does not parse.
- **Refused wherever it stands:** a string in shipped code, or text in a
  shipped file other than Markdown, that names a test-only module.

A batch that needs a refused form teaches the check that form, with a test,
in the same pull request. The check reads names, so it cannot see a loader
reached by a name built at run time, or another program a shipped file starts
whose own imports reach these modules; review covers those. Test files under
`__tests__` or named as tests do not ship and are not roots.

The code cannot tell whether a new handler merely repeats a sample, so each
batch's own contract cases and review must show its handler does the work.

## How to run it

```sh
bun tools/design/verify-hub-controllers.ts
bun test tools/design/verify-hub-controllers.test.ts
```

The command checks that the map joins cleanly; every cutover Hub signature
is exercised end to end on each endpoint it has, and every delivery is
written and read; every signature sent to a listener that does
not serve it is refused; the same route table in production mode answers no
success and advertises nothing; deferred, retired and non-Hub signatures are
absent in both modes; and nothing under `packages/` or `plugin/` imports
these modules. It prints the counts, the evidence each batch still owes, each
phase's time and the time to the first failure. `--json` prints the same
report as JSON. `--root <dir>` checks another tree's design documents; the
generated bindings and recorded samples always come from this checkout, and
the protocol generator runs only when its output is missing or its content
no longer matches the input digest: the package task's generation key, which
holds the lockfile and toolchain pins, and the formatter configuration.
