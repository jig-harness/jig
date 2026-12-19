# Workspace packages

This directory holds the packages for Jig's hosted hub work. The
[package checks](../tools/packages/README.md) enforce the boundaries between
the shared contract, its consumers and their release lines.

The harness includes the [Hub command line](harness/README.md).
The Hub exports the [viewer endpoints](hub/README.md#private-viewer-ingress),
the [independent recovery log](hub/README.md) and
[source bindings](hub/src/core/source-bindings/README.md). The workspace
also holds the hub's portable core and adapters (both in `hub`). Each
package can report its protocol and exercise its own bindings in the
install checks. The
[hosted hub design](../design/hosted-hub.md#what-each-installation-includes)
describes the complete installations.

| Package | Role | Release line |
| --- | --- | --- |
| `protocol` | The shared message contract: the hosted hub contract's declarations, and the stand-in messages the other packages print. Internal to the build; installs and releases nothing. | none |
| `harness` | The standalone local harness. | `harness-v` |
| `hub` | The hub server. | `hub-v` |
| `app` | The dashboard the hub serves. | `hub-v` |
| `dispatcher` | The dispatcher on each execution host. | `hub-v` |
| `integration` | The [private reporting poller](#private-reporting). | `hub-v` |

The plugin keeps its own line (`v`) and lives in `plugin/`. Nothing in
`plugin/` refers to these packages, and the plugin's artifact is built without
`packages/` (tested in `tools/packages/plugin-independent.test.ts`).

## How a package is laid out

- `package.json` names the package, lists `@jig/protocol` as a `workspace:*`
  dependency (the consumers) and defines scripts that run directly under Bun:
  `bun run typecheck`, `bun run build`, `bun run install-test` (and
  `bun run replay` for the dispatcher). [Turborepo](../GLOSSARY.md#turborepo) only orders them and reuses
  results; no script needs it.
- `protocol` has a `generate` step that writes `generated/messages.ts` from
  `schema/messages.json`, and the hosted hub contract and its audience
  bindings (next sections) under `generated/contract/`. Under Turborepo, `dependsOn: ["generate", "^generate"]`
  runs it once before any package's `typecheck`, `build` or `replay`; when a
  package script runs on its own outside Turborepo, `tools/packages/task.ts`
  still runs the generator first, and removes any file in `generated/` it no
  longer produces.
- `packages/bunfig.toml` configures package tests without the root suite's
  legacy preloads; package replays run in parallel with `--no-isolate` through
  the package gate alone (`bunfig.toml` leaves `packages/*/replay/**` out of
  the root test run so CI executes each replay once).
- Each consumer builds a self-contained artifact in `dist/`: one bundle
  (`main.js`, with the protocol inlined) and a manifest (`package.json`) with
  no scripts and no dependencies. The app also builds `relay.html`, `relay.js`
  and `styles.css` for the Hub to serve together on the viewer origin. Run
  `bun run --cwd packages/app build` from the repository root to produce
  them. Only those browser files belong on the viewer origin. Keep `main.js`
  for the installed binding checks. The install test copies the artifact to a fresh
  directory outside the checkout and runs it with no inherited environment and
  with the network, name lookups, shells, workers and child processes denied.
- The dispatcher's `src/handlers/route-work-order.ts` is a pure handler. Its
  proof mapping is the obligation `dispatcher.route-work-order` in
  `boundaries.json`, and its replay is `replay/route-work-order.test.ts`.

Outputs (`dist/`, `generated/`, `.evidence/`, Turborepo's `.turbo/`) are
ignored by git. They must stay ignored: an output that is tracked becomes an
input of the task that made it, and the cache stops matching.

## The hosted hub contract

`protocol/src/contract/` declares every message of the hosted hub's
protocol once, in [TypeBox](../GLOSSARY.md#typebox): one module per schema
document (`definitions/`, split into parts by size) and the operation
registry (`registry/`). The declarations use only builders that emit plain
Draft 2020-12 JSON Schema, plus two helpers in `portable.ts`: `OneOf`
(exactly one branch holds, which TypeBox's union does not say) and
`OpaqueMap` (keys that are data and pass through unchanged).

`generate` refuses the whole contract, before writing anything, on a
definition or field name that collides with another in the same scope,
breaks the lower camel case rule or takes a name the generated modules
declare (`Check`, `DefinitionName`), an object that admits unknown keys,
fields outside a closed object, a schema that declares no type and so
admits any value, a list without the schema of its items, an integer
without bounds inside the safe range (a larger value loses precision when
parsed, in a bound or in a literal), a keyword or TypeBox feature with no
JSON Schema meaning (a default, a codec, a refinement, a JavaScript-only
type), a keyword whose value is out of shape (a negative count, a
non-schema child), a refinement of a field its object does not declare, a
reference that resolves nowhere and a registry entry out of shape (a
message kind without its schema reference, or one that differs from the
kind its definition fixes). It then
writes, under `generated/contract/`:

- `schemas/`: one JSON Schema file per document, and `registry.json`;
- `validators/`: one module per definition, compiled ahead of time, so a
  reader validates without generating code at run time, and
  `validators.ts`, which indexes them and adds a type guard per definition;
- `types.ts`: one type per definition, where an optional field is `?:`
  and a nullable one also allows `null`, so omitted and null stay apart.
  A type holds each field's shape only: the correlations between fields
  (a key with its fingerprint, exactly one of several combinations) are
  enforced by the validators, so a value built from a type is checked with
  its validator before it is sent;
- `chapters/`: one Markdown chapter per document, listing the operations
  and shared frames whose messages it holds (requests, replies, alternate
  replies, feed events and sub-operations) and each definition's fields,
  presence and bounds, with a section per branch of an inline union.

Readers import `@jig/protocol/contract`. The declarations must reproduce
the frozen contract in [design/hub-protocol/schemas/](../design/hub-protocol/schemas/),
which `bun tools/design/verify-hub-contract.ts` checks: it regenerates
(the tracked tree must stay unchanged and every output, the generator's
whole inventory, must be ignored and match a second run), compares each
generated schema with the frozen one (the two file sets must match), and
runs the [fixtures](../design/hub-protocol/fixtures/), the trace examples
and samples derived from them through both the reviewed schemas (with Ajv)
and the generated validators, each on its own copy of the value. The two
must agree on every fixture and trace (a rejected fixture must fail for
its recorded keyword and path), refuse every hostile sample
(an unknown key beside or in place of a known one, an omitted required
field, null where it is not allowed, a number sent as a string, an integer
past its bound or 2^53) and accept opaque map keys without changing the
value. A definition no example holds gets a value built from its schema,
kept only when the reviewed schema accepts it.

To change the contract, edit the frozen schemas and the declarations
together, refresh the [contract input set](../GLOSSARY.md#contract-input-set)
with `bun tools/design/verify-hub-freeze.ts --write`, and run the contract
check.

## Audience bindings

An installed client must reach only the operations its boundary allows: a
browser build that carried the host's routes could be made to issue them.
So the contract generates one [audience binding](../GLOSSARY.md#audience-binding)
per kind of client, from the registry, under `generated/contract/bindings/`:

| Binding | Client | Routes | Built into |
| --- | --- | --- | --- |
| `browser` | The dashboard | Viewer and sign-in listeners (`feed`, `auth`) | `app` |
| `host` | A dispatcher on an enrolled host | The `host` listener, without the integration intake | `dispatcher` |
| `integration` | The integration runtime | Its enrollment on `host` and the source intake | `integration` |
| `cli` | `jig hub`, the viewer's command line | `feed` | `harness` |
| `mcp` | A private Model Context Protocol tool client | The `/mcp` tools | `harness` |
| `worker` | The dispatcher and the local worker it launches | The worker's standard input and output | `dispatcher`, `harness` |
| `admin` | The hub server's own administration commands | The local administration channel | `hub` |

`src/contract/bindings.ts` says which listeners, directions and operations
each binding admits, and which viewer capabilities admit a route on a viewer
listener, any one of them sufficing (reads need `work.read`, `fleet.read` or
`health.read`, the operator mutations `work.operate`). The registry does not
record who sends a route, so this is the one place that says it. A schema the
registry names without a message kind cannot be bound; `UNBOUND` lists each
such operation with the reason (the line `jig hub watch` prints is its own
output, not a message on the wire). `generate` refuses, before
writing anything, a binding that admits a listener it must never reach (the
browser and MCP bindings never reach `host`, `local` or `webhooks`), a
declaration naming an operation the registry does not hold, a route that
carries messages on a client's listener but that no binding admits, and two
routes of one binding sharing a name with different messages, and a schema
without a kind on a client's listener that `UNBOUND` does not list. A route
with several endpoints (the same call on `feed` and `auth`, or on two paths)
is one route with each endpoint listed, and a caller may choose the endpoint
by listener, path and direction. A call that sends no body (`GET /health`) has replies
and no request, and is read by its endpoint alone. Every call route with a
reply also accepts the error envelope as one, so a caller checks the reply's
kind. A notice (`worker.cancel`) declares no reply: its client takes an empty
answer as the acknowledgement and refuses any other (`invalid-reply`).

Each binding's module lists its routes and its calls' request and reply
types, and imports only the validators its routes name, so a client's bundle
holds no route, request kind or validator that only another audience uses. Readers import
`@jig/protocol/bindings/<binding>`, which adds the runtime in
`src/contract/binding-runtime.ts`. A client made with `createClient` refuses,
before its transport is called: a route its binding does not hold
(`not-found`, and a type error when the name is written in code), a version
the peer's handshake does not accept or a message of another version
(`version-incompatible`), a capability the caller was not granted
(`outside-scope`) and a request that fails its schema (`invalid-request`).
The responder's `readRequest` makes the same checks before any handler runs,
and finds the route by its endpoint and kind, so a request sent to the wrong
listener is refused. A side that takes only some directions of a binding (the
worker and the dispatcher share the `worker` binding) names them, to its
writer as the endpoint's direction and to `readRequest` as the directions it
reads, so the worker cannot send the dispatcher's commands. Replies and deliveries are written and read only when
they are one of the route's declared messages.

Each package's `src/main.ts` builds in the bindings of the table above
(the Hub includes every binding it serves). Given the path of a file of steps,
the installed program writes or reads each step's message through its
bindings and prints the results; without one it prints its report as
before. `bun tools/design/verify-hub-bindings.ts` builds every stand-in into
its own directory, installs each outside the checkout, and passes every
route's messages between the installed programs: each request from its
writer to its reader, each reply (the error envelope and alternate replies
included) back, and each delivery from the hub to its client, with valid
samples from the [fixtures](../design/hub-protocol/fixtures/), the traces or
the definition's schema. Requests are sent on every endpoint of a route, and
the check fails when a request route, reply or delivery was not exercised.
It asks each installed client to write every route whose name none of its
bindings holds, to write its own routes at an unsupported version, without a
required capability and in a direction it does not send, and each reader to
read a request at an unsupported version, without a capability, through a
binding that does not serve its endpoint and from a direction it does not
read, and expects each refusal. It fails when a client's artifact holds the
path or request kind of a route only other bindings hold, when another
artifact does not hold that string (so the scan could not see it), or when
an artifact imports anything but the allowed built-in modules.

## Private reporting

The [private reporting poller](integration/README.md) runs where the sources
are reachable. Its checkpoint can contain source data. Keep it private and
give one process at a time access to it.

On the Hub, `createSourceIntakeHandlers` supplies the tracker, forge and
continuous integration handlers for `startHub`. The caller supplies the
active grant lookup. The handlers check the whole batch and repeat the
permission check inside the storage transaction. Reports remain unverified
and cannot authorize work.

This package interface still needs production enrollment, program startup
wiring, shared reader coordination, inventory storage and replay of the
original keyed reply. The restart test uses a simulated Hub for that reply.

## The hub's portable core and adapters

`hub/src/core/` is the part of the hub that runs unchanged on every platform
([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
`scripts/check-portability.ts` reads it automatically: no `bun:` or `node:`
import, no package import (a type-only import from `@jig/protocol/contract`
is fine) and no runtime global. A handled failure is a value with a closed
code ([ADR-0012](../docs/adr/ADR-0012-failures-as-values.md)), never a thrown
error and never free text. What lives there today follows
[hub resilience](../design/hub-resilience.md) and
[hub observability](../design/hub-observability.md):

- `clock.ts`: the [clock source](../GLOSSARY.md#clock-source) port (wall time,
  elapsed time, a cancellable sleep and a random sample), the deadline that
  takes the smaller of the remaining elapsed and wall allowances so a clock
  correction cannot extend a live call, and the check that refuses probes on
  untrusted time.
- `bounded-wait.ts`: one awaited hub operation bounded by its deadline and
  cancellation, rechecking both clocks on bounded sleep slices so a wall-clock
  step ends a hanging wait.
- `breaker.ts`, `breaker-registry.ts`, `breaker-store.ts`, `backoff.ts`,
  `outbound-budget.ts` and `governed-call.ts`: the durable
  [circuit breaker](../GLOSSARY.md#circuit-breaker) per registered dependency
  key, its single-permit recovery probe, and the one outbound budget every
  attempt (probes and failed calls included) is charged against exactly once.
  `health-holds.ts` projects the holds into the Health contract without a
  destination, owner, fence or reason.
- `redact.ts`, `log-record.ts` and `logger.ts`: a logger that builds each
  record from validated fields (never free text), scrubs credentials, diffs
  and private paths as a last check, and bounds its queue so a failing or
  stalled writer never blocks a caller.

`hub/src/adapters/` holds what needs a platform: the system clock, the
in-memory breaker store and budget (the isolated storage until the database
adapters land), a plain JSON-lines writer on standard error and a writer that
routes the same records through [LogTape](../GLOSSARY.md#logtape), which stays
inside that one adapter. `hub/src/main.ts` is still the stand-in entry point.
Tests sit beside the code in `__tests__/` and use a scripted clock, so none
waits in real time.

## The boundary map

`boundaries.json` is the one checked data file for the boundaries:

- `lines`: which release line each package belongs to and the tag prefix of the
  line (`v`, `harness-v`, `hub-v`; the protocol is internal and has none). The
  check fails when a package is in no line or in two, a line names a package
  that does not exist, two lines share a prefix, or an internal package has a
  `build`, `sign` or `publish` script.
- `obligations`: each handler that owes a proof, with its `id`, the `handler`
  path, the `package` that owns it and the `evidence` task that proves it. An
  obligation may list the ids it takes over in `replaces`.
- `taskRetirements`: a task a package gives up on purpose (a handler moved to
  another package, so the old one no longer replays), with `package`, `task`
  and `reason`. The reason rule is the same as for `retirements`.
- `retirements`: an obligation given up on purpose, with the `id` and the
  `reason` a reviewer can judge. Without a replacement or a retirement, a
  removed obligation fails the check, and so does one left pointing at a path
  where the handler no longer is. Changing an obligation's `evidence` task
  under the same id fails: give the obligation a new id that `replaces` the old
  one, and retire the old id with a reason. An id that is both kept and
  retired fails.

Every script file in a package's `src/handlers/` (`.ts`, `.tsx`, `.mts`,
`.cts`, `.js`, `.jsx`, `.mjs`; tests excepted) needs an obligation proved by
`replay`, and the replay must import it. A package on a line with a tag prefix
owes `typecheck`, `build` and `install-test`, and an internal package owes
`typecheck`, whatever its scripts define; only a justified `taskRetirements`
entry lifts one. Each package may read only its own
directory and those of the workspace packages it declares: a build or
typecheck fails on any file it reads outside them (or on a git-ignored file
the key does not hold, except an output of a package's `generate` task), and a
replay fails on any file its tests import outside them (it runs under
`bun test`, so a path a test reads at run time is not checked). A registry
package under
`node_modules` is allowed when the package, or a workspace package it bundles,
lists it in `dependencies`, and so is any package `bun.lock` records beneath
one that is listed; an import of a registry package nobody lists fails. No package has its own
`turbo.json`, and the root `workspaces` stays `["packages/*"]`.

## Changing the packages

Run `bun run packages` before pushing (it is part of `bun run gates`). It
selects what the change reaches from the base and the working tree, runs only
that, and compares the evidence with what the change owes. See
[tools/packages](../tools/packages/README.md) for the rules.

`bunfig.toml` sets `linker = "hoisted"`: without it, adding a workspace makes
Bun nest every dependency under an isolated layout, which the tools and the
website build do not expect.

The Turborepo configuration is `packages/turbo.json`, not a `turbo.json` at the
root, and the check names it with `--root-turbo-json`. A root `turbo.json` makes
Biome's undeclared-environment-variable rule report every `process.env` read in
the repository, which only these packages' cached tasks should answer for. To
run turbo by hand: `bunx turbo run build --root-turbo-json=packages/turbo.json`.
