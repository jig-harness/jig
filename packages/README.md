# Workspace packages

This directory holds the packages of Jig's hosted hub work: the
[standalone harness](#the-standalone-harness), and stand-ins for the programs that are
not built yet. None of them is published. The stand-ins exist so the build
checks (see [tools/packages](../tools/packages/README.md)) have real
boundaries to exercise: a shared contract, the packages that consume it,
handlers with proofs, and a map of who releases what.

A stand-in's entry point reports which protocol it was built against. The
workspace also contains the hosted hub contract in `protocol` (below), the
[independent recovery log](hub/README.md), and the hub's first real core
module, [source bindings](hub/src/core/source-bindings/README.md), in `hub`.
When the other real entry points land (the hub server, the app, the
dispatcher and the integration runtime,
as [the hosted hub design](../design/hosted-hub.md#what-each-installation-includes)
describes them), they replace these directories one at a time and keep the
names, the boundary map and the tasks, so the checks carry over.

| Package | What it is, or stands in for | Release line |
| --- | --- | --- |
| `protocol` | The shared message contract: the hosted hub contract's declarations, and the stand-in messages the other packages print. Internal to the build; installs and releases nothing. | none |
| `harness` | The [standalone harness](#the-standalone-harness), the real program. | `harness-v` |
| `hub` | Stand-in: the hub server. | `hub-v` |
| `app` | Stand-in: the dashboard the hub serves. | `hub-v` |
| `dispatcher` | Stand-in: the dispatcher on each execution host. | `hub-v` |
| `integration` | Stand-in: the private integration runtime. | `hub-v` |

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
  no scripts and no dependencies. The install test copies it to a fresh
  directory outside the checkout and runs it with no inherited environment and
  with the network, name lookups, shells, workers and child processes denied.
  The harness is the one package whose bundle may import `node:child_process`
  at all, because it starts the agent tools
  ([how the check allows it](../tools/packages/README.md#the-install-test)).
- The dispatcher's `src/handlers/route-work-order.ts` is a pure handler. Its
  proof mapping is the obligation `dispatcher.route-work-order` in
  `boundaries.json`, and its replay is `replay/route-work-order.test.ts`.

Outputs (`dist/`, `generated/`, `.evidence/`, Turborepo's `.turbo/`) are
ignored by git. They must stay ignored: an output that is tracked becomes an
input of the task that made it, and the cache stops matching.

## The standalone harness

`harness` is the [standalone harness](../GLOSSARY.md#standalone-harness), the
one program behind Jig's local work: `jig`, a single executable that a person
installs once, apart from any agent plugin. It does two things. For a dispatcher it carries out one *work order*: it checks the
order and its evidence, starts the agent tool, checks what the tool left and
returns a proposal. For a person without a hub it starts one of the plugin's
workflows with that person's own credentials, once the repository is proven
not to be managed by a hub. It publishes nothing itself, needs no dispatcher
or hub to run, and reads the network only for that proof. No release of it is
published yet, and no skill starts it yet.

| Command | What it does |
| --- | --- |
| `jig stdio` | One session of the worker protocol on standard input and output. |
| `jig run [--tool <id>] do-item\|drive-pr\|followup <arguments...>` | One workflow in the current checkout, without a hub. |
| `jig run --request` | The same for a program: one JSON request in, one JSON answer out. |
| `jig install ...` | Installs a release after checking its signature. |
| `jig verify [--managed]` | Checks the installed set again; `--managed` checks the agent plugins as managed work does. |
| `jig version` | Its version and protocol. |

Every command ends with one of these codes, and says why on standard error as
`jig: <code>: <reason>`:

| Code | Meaning |
| --- | --- |
| 0 | Done. |
| 1 | Refused, with a reason from the protocol's list. |
| 2 | The input was malformed. |
| 4 | The installed set is not the tested one; the message says how to reinstall it. |
| 10 | Cancelled, superseded or asked to end; [what it started has been ended](#a-work-order). |
| 11 | A defect in the harness. |

### What it trusts

A release is a directory with the executable for each platform and
`manifest.json`, the [release manifest](../GLOSSARY.md#release-manifest): the
digest of every executable and the lockfile of the agent plugins tested with
it, signed with an Ed25519 key. The plugin's launcher checks the signature and
the program's digest before it starts a release's own installer
([how](../plugin/RECORDS.md#the-standalone-harness-installation)), so a
program swapped into a downloaded folder never runs. `jig install` checks the
signature against the public key it is given again, copies the release into
`~/.jig/harness/<manifest digest>/` and writes the
[installation record](../GLOSSARY.md#installation-record) last. Its rename
activates the new set. A failure before that rename leaves the previous record
in force. A directory sync or cleanup failure after it can leave the new
record active. A release with a lower sequence number
than the installed one is refused, and so is another release with the same
number, or one signed with another key; installing the same release again
stages repairs in a separate directory before switching the record. A record that cannot be read is never
replaced: a person removes it to start over. The last two releases stay on
disk. [plugin/RECORDS.md](../plugin/RECORDS.md#the-standalone-harness-installation)
has the form of both files.

Every start checks the set again, offline: the record and the manifest are
the user's own regular files (or root's) that nobody else can write to,
outside every repository checkout and the current directory; the manifest is
the one the record names and its signature holds; and the running program has
the digest the manifest gives for this platform. So the harness does not
start from the home directory itself, because the record is below it. Managed
work also needs every installed agent plugin to have the digest in the
lockfile; a local run only warns about a plugin that differs. The harness
never looks a program up on `PATH`: the record names each agent tool, git and
gh by absolute path. It refuses to start with `NODE_OPTIONS` or any variable
whose name begins with `BUN_` set to something, because these change the
program that runs or make it print what it sends, the credential included.
`BUN_INSTALL` and the names that begin with `BUN_INSTALL_` are a shell's
ordinary settings and are accepted.

### A work order

One session carries one order:

1. The first frame is the handshake. It names the manifest and harness digests
   the dispatcher expects; another set ends the session with exit code 4.
2. The session's working directory is the attempt's own directory. The order
   names the checkout, the output directory and the frozen snapshot below it.
   They must be apart, go through no link, and the output directory must be
   empty. The snapshot must be read-only and have the order's digest,
   revision, generation and commits. Last, right before the agent starts, the
   agent plugins are compared with the lockfile once more; one that changed
   since the handshake refuses the order and ends the session with exit
   code 4.
3. The agent tool that runs the order's model gets the instructions on its
   standard input, with the snapshot named as untrusted data and the verified
   plugin's directory as the only place to read the procedure from. It runs
   without the settings, rules and MCP (Model Context Protocol) servers of
   the person and of the checkout. Its output never reaches the session.
4. The agent lists its files in `jig-result.json`. The harness measures each
   file itself, reads the structured ones against their schemas, and takes
   every identity from the order, so an agent cannot claim a digest, a commit
   or a thread. A review must answer exactly the assigned threads and findings
   at their revisions, whether the order lists them or the snapshot of a
   review page does.
5. Before it proposes, it asks the dispatcher whether the evidence still
   stands. A superseded revision ends the session without a proposal, and
   evidence that says anything else than before is refused.

A cancel for this attempt, the end of the input, a signal or the deadline ends
the agent, first by asking and then by force; so does a dispatcher that is
killed, and a defect of the harness itself. Whenever the agent ends, by itself
included, what it left running is ended by force as well. What the harness can
find depends on the system:

- On Linux and macOS, the agent's process group; on Windows, the agent's
  program alone.
- On Linux, also every process that left the group but still has the
  attempt's mark in the environment it was started with. A process started
  with an emptied environment, or as another user, is not found.
- On other systems, a process that left the group lives on.

A dispatcher that must rule out every such process, on any system, runs the
harness in a container or another boundary it can end as a whole.

When the harness is killed by force (`SIGKILL`), it ends nothing: the
dispatcher owns that case too. The harness itself exits even when a process
it could not end still holds the agent's output.

Two variables are internal to the harness and nobody else's to set:
`JIG_WORKER_ATTEMPT` is the attempt's mark, and `JIG_MANAGED_WORKER` tells a
harness started inside a managed worker to take no order, start no local run
and install nothing.

The agent's environment is a short list of names: the paths and locale a
program needs, a proxy, and the model account's own variables. Tokens for a
forge or a tracker, an SSH agent and variables that load code are not on it,
and git and gh are pointed away from the person's configuration. Git may use
no transport but local files (`GIT_ALLOW_PROTOCOL=file`), so a key file in the
home folder cannot carry a push: the change leaves only as the proposal the
harness reads. **Other credentials kept in files are the dispatcher's to withhold:** the harness
does not isolate the file system, so a dispatcher runs it as a user, or in a
container, whose home holds none.

### Without a hub

`jig run` starts only when every repository it can name beforehand is proven
unmanaged:

- every remote of the checkout, for fetching and for publishing, as git
  rewrites its address, and every remote a branch names by address;
- the repository gh was told to use instead (`gh repo set-default`);
- every repository the arguments name: an address with any page behind it
  (`https://github.com/acme/app/pull/3`), `acme/app#3` anywhere, and
  `acme/app` as an argument of its own. The short forms are read on the
  checkout's forge hosts. An address that names no repository on an installed
  forge refuses the run. Text in which `and/or` should stay a word goes in
  one argument with the rest of the sentence.

`GH_REPO` and `GH_HOST` would send gh somewhere else, so they are left out of
the environment of git, gh and the agent. There are exactly three proofs:

- the owner's mode registry (`.jig-hub-authority`) has a record for this
  repository that says `unmanaged`;
- the registry's files can be listed and it holds neither a record for the
  repository nor a default for the organization (an empty registry cannot be
  told from one the credential may not read, so it proves nothing);
- no registry is found, and the credential would have shown it: it is an
  organization owner's token with the full `repo` scope, or an App
  installation on all of the owner's repositories.

Everything else is refused as `authority-unverified`: a record that says
`managed`, a corrupt record, a default without a record, an answer that did
not come, a redirect, a remote on a host the record does not name. The proof
is read again at every start and never kept.

Some things are **not** checked, the last two because no operation to read
them exists yet:

- **A target nobody named.** A repository the arguments describe only in
  words (`acme/app` inside a longer sentence included), or that the agent
  finds by itself while it works, is not proven. The
  agent has the person's own credentials and can reach whatever they can.
- **The tracker.** The registry is looked up by the repository's owner. A
  tracker project that a hub manages for other repositories is not noticed, so
  a workflow that writes to a shared tracker can still meet a hub there.
- **The registry's own protection.** The current content of the registry is
  believed; its history and its branch rules are not read.

The person's token comes from `GH_TOKEN` or `GITHUB_TOKEN`
(`GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN` for another host), else
from the recorded gh, and goes only to the address the record names for that
host, past any proxy when that address is on this machine.

These reads do not go through the [shared outbound library](../docs/adr/ADR-0021-outbound-calls-are-governed.md),
and the machine's shared budget does not count them. The harness is a program
of its own and cannot import the plugin, which holds the library, and a kept
answer is no proof: it has to be read again at every start. The harness bounds
them itself instead: a handful of requests for each repository, one more try
only when no answer came, and five seconds for all of them together.

A skill uses `jig run --request`. The request is one line:

```json
{"schema":"jig-local-request/v1","id":"r1","workflow":"do-item","args":["#12"],"cwd":"/home/a/app"}
```

`tool` may name the agent tool; without it the first installed one runs. The
answer is one line, and everything the tool prints goes to standard error:

```json
{"schema":"jig-local-result/v1","id":"r1","ok":true,"tool":"claude-code","exitCode":0}
{"schema":"jig-local-result/v1","id":"r1","ok":false,"code":"authority-unverified","reason":"..."}
```

### Making a release

```sh
bun tools/plugin/artifact.ts <artifact>
bun tools/packages/harness/release.ts --key <private key file> --sequence <n> \
  --out <directory> --tool claude-code=<artifact>/plugin
```

The first command writes the plugin as a machine installs it. The repository's
own `plugin/` directory is refused, because it also holds the tests, which no
installed plugin has. The sequence is a whole number from 1, higher than that
of every release before it. The second command writes into a new or empty
folder only, and refuses any other, so it never replaces or removes a file; it
bundles the harness in a temporary folder of its own. It generates the
protocol's code first, so it also works in a fresh checkout. It compiles the
harness for this platform, reads no `.env` or `bunfig.toml`
at run time, writes the signed manifest and the public key, and publishes
nothing. Where the release key is kept and how a release is published are not
decided here.

### Its tests

They live in `tools/packages/harness/`. `end-to-end.test.ts` and
`order-kinds.test.ts` compile the real program, install it in a clean home
outside the checkout and talk to it as a dispatcher or a person does, against
a stand-in agent and forge, with a `PATH` whose programs only record that they
were run. `end-to-end.test.ts` also starts the program through the launcher of
the built plugin, outside the checkout. The rest test one module each. The end-to-end suite takes about
25 seconds, cold or warm: 1.5 to 3 seconds build and compile the program, and
17 wait on purpose, for the protocol's own time limits and for a pipe that
stays open. `order-kinds.test.ts` takes about 3 seconds.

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
(the hub stand-in all the hub answers). Given the path of a file of steps,
the installed program writes or reads each step's message through its
bindings and prints the results (the harness takes the path after the command
`protocol-steps`, which exists for this check); without any argument it prints
which protocol it was built against.
`bun tools/design/verify-hub-bindings.ts` builds every package into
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
