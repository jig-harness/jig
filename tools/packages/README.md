# Package boundary checks

The hosted hub is designed to be built from packages that release on their
own lines: the plugin, the standalone harness and the hub with its app,
dispatcher and integration runtime. A change to a shared contract can quietly
miss a package that depends on it, a display edit can needlessly rebuild a
package it does not touch, and a handler can lose its proof when it moves.
This directory holds the check that finds those mistakes: selecting and
running each package's tasks, reconciling their evidence, and running each
built artifact's install test in an isolated directory outside the checkout.
Today it checks the stand-in packages in [packages/](../../packages/README.md).

Run it with `bun run packages` (`bun tools/packages/check.ts [--base <ref>]
[--all]`). Without `--base` it diffs against the first of: `DRIVE_PR_BASE_BRANCH`,
`repository.base_branch`, and the branch the clone's `<remote>/HEAD` points at,
read as the remote-tracking ref `refs/remotes/<remote>/<branch>` for the
`repository.remote` (`origin` when unset), and `refs/remotes/origin/main` when none answers.
Pull request CI passes `--base HEAD^1`, the first parent of the merge it checks
out (the base the area resolver diffs against), so neither the configuration
nor a branch that moved since the run began can change the base. Locally and in
the nightly workflow it runs as a heavy stage of
`bun run gates`; in pull-request, `main` and `hub-1.0` CI (`.github/workflows/gates.yml`)
it runs in its own `packages` job with a cached `node_modules/.cache/turbo`
directory, selected by the `packages` change area and on every push to `main` or `hub-1.0`.
A push checks everything (`--all`) and compares with the tip the branch had
before it; a pull request compares with the first parent of its merge
(`--base HEAD^1`), which is the tip of its own base branch.
It exits 0 when it passes, 1 on a violation and 2 when it could not check (the
pinned [Turborepo](../../GLOSSARY.md#turborepo) missing, an unreadable
configuration), as the gates do.

## What the command does

1. Checks `packages/turbo.json` and the package scripts against the cache policy
   (`cache-policy.ts`), that no package carries a `turbo.json` or
   `turbo.jsonc` of its own, and that the root `workspaces` is exactly
   `["packages/*"]`.
2. Reads the boundary map, the packages and the change-area catalog at the
   merge base with the selected comparison ref (`--base`, or the base above)
   and in the working tree, and the changed
   files with both old and new paths. When the base cannot be read it still
   runs everything, then says the removed obligations were not compared: it
   passes when the base only predates `packages/boundaries.json`, prints a
   "not compared" line locally when there is no merge base or the base is
   unreadable (a file listed in the base tree that git cannot show counts as
   unreadable, never as absent), and exits 2 for those two cases when `CI` is
   `1` or `true`. An unreadable candidate stops with exit 2 before selecting
   or running anything. Only exit status 1 of `git merge-base` means no common
   ancestor; any other failure carries git's message. When HEAD is the merge
   base (a push to the default branch, the nightly) there is nothing to
   compare, and under `CI` the check runs everything.
3. Selects the evidence the change owes (`select.ts`), clears every package's
   old evidence, and runs the pinned Turborepo for the selected packages.
4. Reconciles required, selected and completed evidence (`reconcile.ts`). The
   run passes `--continue` to Turborepo, so one failing task does not report
   unrelated packages as missing; a failure still exits 1.

## Selection

The selection is the union of what the base and the candidate say, for the
required tasks as well. A package owes at least what its release line demands:
`typecheck`, `build` and `install-test` on a line with a tag prefix, `typecheck`
for an internal package. A package that still exists also owes every task either
revision defines (a deleted `install-test`, `replay` or `build` script is
reported as missing evidence). A package is
selected when it owns a changed path (old or new), when the catalog reaches it
(an area a changed path seeds, the areas that area implies, and the `workspace`
directories of each), or when it depends on a selected package at either
revision. A protocol edit therefore selects every consumer, and an app edit
selects the app alone.

When the scope cannot be known, it selects everything and says why: no merge
base, an unreadable base, a base from before `packages/`, the change-area
catalog changed, a file the checks themselves depend on changed (the root
toolchain files and shared helpers listed in `ROOT_TOOLCHAIN` in `select.ts`,
which is the authoritative list; it includes the base resolver,
`lib/base-ref.ts`), this tool changed, or a path under `packages/` that no
package owns (the boundary map and the shared configuration included).

## Reconciliation

A passing task is not enough. Each task writes a record under the package's
`.evidence/<task>.record` (JSON, with a name the formatter does not
scan) with its status, how many cases it ran, how many it skipped and the
digest of the inputs it ran on. The reconciliation fails on:

- required evidence the runner did not select, or that was never written;
- evidence whose input digest is not the current one;
- a failed status, a skipped case or zero cases;
- a replay that did not run every obligation of its package;
- an obligation removed without a replacement (`replaces`) or a justified
  retirement, or left pointing at a handler path that no longer exists. One
  rule decides what a justified retirement is, wherever it is used: a reason
  of at least ten characters. An id that is both kept and retired fails;
- an obligation whose `evidence` task differs from the base under the same id,
  unless it is replaced under another id; an obligation that replaces itself,
  or replaces one proved by another task unless the old id is retired with a
  reason;
- a package task retired (`taskRetirements`: package, task, reason) without a
  reason, and, in selection, a task the base package owed that the candidate
  dropped without such a retirement (the base package is found by name or by
  directory, so a rename in place keeps what it owed);
- a script file in a package's `src/handlers/` (any of `.ts`, `.tsx`, `.mts`,
  `.cts`, `.js`, `.jsx`, `.mjs`, tests excepted) that no obligation names, or
  that an obligation proves by anything but `replay`, and an obligation whose
  handler is not among the files the test file of its replay suite imports
  (read from the bundler's list of inputs, not from the test's text). A replay
  suite counts by its outermost `describe`, so nested suites do not hide it;
- a build whose recorded output digest is not the digest of `dist/` now;
- release lines (`lines.ts`) that do not add up: a package in no line or in
  two, a line naming a package that does not exist, two lines sharing a tag
  prefix, or an internal package (no tag prefix) with a `build`, `sign` or
  `publish` script.

This holds even when every task that ran passed: a handler moved with its proof
mapping dropped passes every build and fails here.

## Inputs

A bundle, a typecheck and a replay may read their own package's files and
those of the workspace packages it declares as dependencies (and theirs)
and the repository folders its `package.json` names in `bundledSources`,
because the cache key and the input digest hold exactly those. A file inside
those directories must be one git lists (tracked or untracked, not ignored)
or one a package's declared `generate` task lists in its `generated/outputs.json`
(the generator writes that JSON list of the files it made, each inside
`generated/`). A tracked file in an output directory (`dist/`, `generated/`,
`.evidence/`) is in neither, and a listed output that git lists (tracked, or
not ignored) is refused. The build takes the
real list of inputs from the bundler's metafile and fails on any input
outside that. A registry package under `node_modules` is not outside when the
package, or a workspace package it bundles, declares its name (or a workspace
dependency does, transitively), or when `bun.lock` records that package
instance beneath one that is listed; `bun.lock` is part of the cache key. An
import of a registry package that nobody lists fails, including a nested
instance not resolved from its importer. Digests list a package's files as git
does (tracked and untracked, not ignored), as Turborepo's key does. The
typecheck reads `bun check`'s file listing: its own standard libraries and the
ambient type packages of `packages/tsconfig.base.json` are exempt, and every
other `node_modules` file must be a declared registry dependency or its
closure. The replay reads the metafile of each test entry point, binding
each replay suite to the file its test file imports. The replay's tests also
run under `bun test`, which can read any file at run time; only the imports
are checked, not what a test reads by path.

`bundledSources` is the one declared exception to "only its own directory": a
list of repository folders (the harness lists `plugin/shared`, whose code the
skills load too, and the folders of the plugin's manifest, the audit's criteria
and the review personas)
that the package bundles from their single source. A listed folder must exist, lie outside
`packages/`, and have a glob in `packages/turbo.json`'s `globalDependencies`,
which the cache policy check requires. The input digest, the typecheck and the
replay hold those folders, and a change under one selects the package's
evidence. A package that does not list a folder may not read it. Nothing in
`plugin/` may import `packages/` or name it as a path; a link to a file on
GitHub is no path.

## What the check does not cover

A package that is deleted needs no task retirement: its files go and its tasks
are no longer required. An obligation it owned is still checked: the handler
it named is gone, so the base obligation needs a replacement or a justified
retirement. Review covers what no
automatic check can judge: which release line a package
belongs to, the quality of a replay's assertions, and the number of cases it
runs (a replay that imports its handler and passes with a case or two is
accepted). A passing run says the proofs exist, ran, are current and reach the
handlers; it does not say they are good.

## The cache

`packages/turbo.json` caches `generate`, `typecheck` and `build` only. The install test,
the replay, live checks, release verification, signing and publication are
`cache: false`. The key holds the lockfile, the tool versions (`mise.toml`),
the shared configuration, the build scripts and the platform with the Bun version
that runs the tasks (`JIG_PACKAGES_PLATFORM`, for example
`linux-x64-bun<version>`). The cache is local, in `node_modules/.cache/turbo`
(a worktree never shares the main checkout's), with no remote cache, no
telemetry, no update notice and no daemon. `cache-policy.ts` fails a never-cached
task that is cacheable, a package script with no declared task, and a cached
task that names a credential-like variable. It also rejects a package-specific
task override (`package#task`) and a cached task's own `inputs`, requires
`envMode: "strict"`, an allow-list (only `JIG_PACKAGES_PLATFORM`, no wildcard)
for `env`, `passThroughEnv`, `globalEnv` and `globalPassThroughEnv` on cached
tasks, a normalized `cacheDir` under `node_modules/.cache` with no symbolic
link on its path, and the key's parts: the named `globalDependencies`
(including the shared helpers the tasks import), the platform variable, and
`dependsOn` for `build` and `typecheck`. A cache hit never authorizes a
release.

## The install test

The plugin gate uses `pluginArtifactImportProblems` to check imports in the
written marketplace artifact. The plugin may load its own shipped files and
runtime built-ins. The harness bundle's artifact check allows only its
declared runtime built-ins, so an import from a plugin installation fails its
package check. Build inputs may include shared source that ends up inside
the bundle.

`artifact-check.ts` holds a built artifact to an explicit file list of regular files
and no directories. The app adds `apple-touch-icon.png`, `favicon.svg`, `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `license.third-party.txt`, `manifest.webmanifest`, `manrope.ttf`, `relay.html`, `relay.js`, `styles.css` and `sw.js` to
the usual `main.js` and `package.json`. The check rejects a manifest with
scripts or dependencies, a build or proof tool, a `node_modules` directory, an
import of any module not on a short
allow-list of built-ins (`node:fs`, `node:path`, `node:crypto` and a few more;
`bun`, `node:net`, `node:dgram`, `undici`, `ws` and the rest are refused, as is
`node:process`, whose import would hand out a loader under another name; code
reads the `process` global; `EXTRA_MODULES` names the exceptions with their
reasons: `@jig/harness` may import `node:child_process`, because it starts the
agent tools, `node:async_hooks` and `bun:sqlite`, because its governed GitHub
transport records each call's caller, budget and cost, and `node:net`, because
it passes an isolated agent's connections on to its model, with `node:http` and
`node:https`, because it adds Codex's sign-in to them; `@jig/dispatcher`
may import `node:child_process`, because it starts the harness, git, gh and the
package manager of an attempt's repository, `bun:sqlite`, because a locked
database file keeps a second dispatcher out, and `node:net`, because it passes
that package manager's connections on to the public registry; and `@jig/hub` may import `node:net`, because it holds its listening sockets from before the
recovery fence moves, and `node:async_hooks`, because it keeps the operation name across awaits for stall attribution), a
load by a computed name (`import()` or `require()` of a variable, `createRequire`,
`getBuiltinModule`; a member of those names counts when read from the global
object, `process`, `Bun`, `import.meta`, `require` or a module object
(`module`, `require.main`, `process.mainModule`, a module's `parent`), and on
any other object is an ordinary property), a module object used as a value
(bound, passed, returned or stored; a member read and a `===` or `!==`
comparison and `!` pass; a `module`, `process`, `Bun`, `self`, `global` or
`globalThis` that the code declares itself is its own variable, not the
runtime's, for its members either, except a script's top-level `var`),
a loader, `Bun`, `process`, `import.meta` or the global
object taken as a value (only a member read by its literal name, `typeof` and
the bundler's `var __require = import.meta.require` pass), a literal `require` (the bundler writes it `__require`) of a
module off the list, destructuring from `Bun` (`const { fetch } = Bun`) and the checkout's own path in the bytes. The program runs
under `bun --no-install`, so a missing module is an error, never a download. The install test then copies it to a
fresh directory outside the checkout and runs it with temporary home and XDG
directories and no inherited variable. A preload (`deny-network.ts`) replaces
`fetch`, `WebSocket`, `EventSource`, the Bun and node socket, server and
datagram functions, DNS lookups and resolvers (including `dns.promises`),
`Bun.redis`, `Bun.sql`, `Bun.s3` and their client classes, `Bun.$`,
`Bun.spawn`, `node:child_process` and `Worker` with functions that throw and
record each attempt, so a program that catches the error is still rejected.
`Bun.fetch` is read-only, so the static check rejects it in the artifact's
code (syntax, not text: a comment or a string holding a require-like example
is not a load, and an alias of `Bun` or `Bun.fetch` is rejected). This is a
check on our own artifacts, not a sandbox: a program that reaches past these
names, or writes a file by absolute path, is not stopped. The run must leave
the installed files as they were: their names, kinds and bytes are compared
with a snapshot taken before it starts.

The Hub artifact may import the named `createServer` from `node:http` to
serve its listeners when a supervisor starts it. The offline install test
still denies and records calls to bind a socket.

## Files

| File                                                              | Role                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------- |
| `check.ts`                                                        | The command.                                                  |
| `boundaries.ts`                                                   | The boundary map and snapshots of a revision.                 |
| `select.ts`                                                       | Selection (pure).                                             |
| `inputs.ts`                                                       | The directories a package's results may read (pure).          |
| `exit-status.ts`                                                  | How a child process ended: exit code, signal, timeout (pure). |
| `reconcile.ts`                                                    | Reconciliation and the obligation checks (pure).              |
| `lines.ts`                                                        | The release-line checks of the boundary map (pure).           |
| `cache-policy.ts`                                                 | The cache policy (pure).                                      |
| `evidence.ts`                                                     | Evidence records and input digests.                           |
| `task.ts`, `build-package.ts`                                     | What the package scripts run.                                 |
| `artifact-check.ts`, `deny-network.ts`                            | The artifact check and install test.                          |
| `turbo.ts`, `git-source.ts`                                       | The pinned Turborepo and git as sources.                      |
| `harness/release.ts`                                              | Compiles and signs a release of the standalone harness.       |
| `release/build.ts`                                                | Builds every part of a release for every platform, unsigned.  |
| `harness/suite.ts`, `session.ts`, `agent-program.ts`              | Test support: an installed harness, its dispatcher and agent. |
| `harness/github-estate.ts`, `harness/public-github.ts`                 | Test support: what public GitHub shows a local run.           |
| `harness/host-commands.test.ts`, `harness/gc/`, `harness/budget/` | The harness's `jig gc` and `jig budget`: parity with the last captured release, and the moved modules' tests. |
| `harness/skill-commands.test.ts`, `harness/<skill>/` | The moved skills' scripts: parity with the last captured release, and their own suites. |
| `harness/skill-program.ts`, `harness/guarded-skill-program.ts` | Test support: the `jig skill` command from source, the second with a target that turns managed. |
| `scratch-workspace.ts`, `workspace-run.ts`, `snapshot-fixture.ts` | Test support: scratch copies, runs, fixtures.                 |
| `start-hub-postgres.sh`                                           | Starts a disposable PostgreSQL primary and synchronous standby. |
| `hub-postgres-logs.ts`, `check-hub-postgres-standby.sh` | What a failed PostgreSQL shard prints about its servers; a check on real containers that the standby catches up after it lost its connection. |
| `hub-server-data.ts`, `hub-server-fixture.ts`, `hub-server-inbox.ts`, `hub-server-install.ts`, `hub-server-wire.ts` | Test support: installed Hub process, its messages, wire requests and fixtures. |
| `hub-intake-fixture.ts`, `hub-read-fixture.ts` | Test support: a running Hub that takes webhooks over real storage, and a scripted source for its readers. |
| `hub-enrollment-fixture.ts`, `hub-enrollment-programs.ts` | Test support: whole Hubs with the real host client, and the installed programs that enroll a host. |
| `hub-source-intake-fixture.ts`, `hub-connector-fixture.ts` | Test support: a Hub with signed source intake and a scripted grant; a connector enrolled on a whole Hub. |
| `integration-restart-fixture.ts`, `integration-hub-fixture.ts` | Test support: a poller process to interrupt and restart, against a simulated and a running Hub. |
| `hub-merge-fixture.ts` | Test support: a kept pull, the viewer's merge controls, and a publisher enrolled for dashboard merges. |
| `hub-recovery-gate.ts`, `hub-recovery-gate/` | The [recovery gate](#recovery-gate) of the hosted Hub, and its suites and fixtures. |
| `hub-team-load.ts`, `hub-team-load/` | The [Team load run](#team-load-run) of the hosted Hub: its profile, players and verdict. |

The tests that build copy the workspace to a temporary directory and never
write to the checkout.

## Recovery log PostgreSQL integration test

Use a disposable local PostgreSQL primary with a running synchronous replica
and a fresh database named `jig_recovery_test`. The test applies the production
schema and documented grants, creates the writer and operator roles, and
temporarily changes the primary's required standby to simulate a loss of
synchronous replication. It then runs the Hub's
[partition cases](../design/hub-storage-partition-cases.ts) on that log. Use a disposable cluster because those roles and
the database fixtures stay in place after the test.

Run the suite with a local database owner URL for a login that can create roles
and change the standby setting. Provide a separate URL for the standby so the
test can verify that the acknowledged entries and payloads replayed there.

```sh
JIG_RECOVERY_POSTGRES_TEST_URL=postgres://postgres@127.0.0.1:5432/jig_recovery_test \
JIG_RECOVERY_POSTGRES_STANDBY_TEST_URL=postgres://postgres@127.0.0.1:5433/jig_recovery_test \
  bun test tools/packages/recovery-log/postgres-integration.test.ts
```

`recovery-log/multi-evidence.test.ts` runs its standby case only with the same
two variables. Without the second one it prints `NOT CHECKED` and names the case.
The hosted check sets no standby address, so it prints that line.

## The recovery log in a file

`recovery-log/sqlite-log.test.ts` runs the SQLite log in processes of their own.
It freezes, wakes and kills them, replaces their files and fills a small file
system. The full disk needs `bwrap` (bubblewrap) and is skipped without it. Set
`JIG_LOG_ROUNDS` to repeat the tests that depend on the moment, and
`JIG_LOG_ENTRIES` to verify a longer log:

```sh
JIG_LOG_ROUNDS=60 JIG_LOG_ENTRIES=400000 \
  bun test tools/packages/recovery-log/sqlite-log.test.ts --timeout 600000
```

`hub-log-file-program.test.ts` runs the installed Hub on such a log, with no
database server: it provisions, decides, is killed, starts again, backs up and
restores, and meets each refusal that an operator can cause.
`hub-pause-program.test.ts` fails one write of a decision under the installed
Hub on local files, as a full disk does, and follows it to the start that
settles it; `hub-pause-program-postgres.test.ts` runs its PostgreSQL cases and
needs `JIG_HUB_POSTGRES_TEST_URL`.
`hub-start-wait.test.ts` starts the installed Hub while its PostgreSQL server is
away or answers late, and `hub-start-wait-fence.test.ts` starts it while a
cut-off session holds the lock on the decisions or another Hub already serves.
Both need the same variable.

## Installed Hub walkthrough on PostgreSQL

`hub-program.test.ts` provisions and restarts the installed Hub on PostgreSQL.
`hub-sources-program.test.ts` sends it signed and forged deliveries, then reads
the items with the installed harness's `jig hub`, and a
module loaded before the program (`hub-sources-preload.ts`) answers for GitHub
and Linear on loopback. `hub-sources-burst-program.test.ts` sends it a burst,
stops it and interrupts its repair. `hub-dispatch-program.test.ts` enrolls a host and offers
it one issue with the command and one by its label. `hub-connector-program.test.ts`
enrolls a private connector, sends its reports beside such deliveries and narrows
its grant while one commits. `hub-shipped-routes.test.ts` reads
the route tables and the handlers of the installed Hub while it runs, and
compares each route, with its method, tool and handler, with the operation
registry. It then asks all four listeners for those paths, for the retired ones
and for the plain paths written in the program, and expects an answer from the
mounted routes and `/ready` alone. What only one side has fails, unless the
test's own lists name it: what is served ahead of its scope or beside the
registry, and what is mounted without a
handler. The Hub's adapter refuses to start without a connected
synchronous standby, so the tests need a primary and a standby (a second server that confirms each
write before it counts as committed), not one server. They skip when
`JIG_HUB_POSTGRES_TEST_URL` is unset. The `packages` job in CI starts the pair
and runs them, and fails if the URL is empty.

`start-hub-postgres.sh` starts the pair in Docker with fresh in-memory data and
prints the owner URL on stdout. It exits 1, with the container logs on stderr,
unless the standby shows as synchronous within the deadline. The cluster asks
for no password and is reachable from this machine only. Locally:

```sh
JIG_HUB_POSTGRES_TEST_URL=$(tools/packages/start-hub-postgres.sh) &&
  export JIG_HUB_POSTGRES_TEST_URL &&
  bun run test --parallel=1 ./tools/packages/hub-program.test.ts \
    ./tools/packages/hub-sources-program.test.ts \
    ./tools/packages/hub-sources-burst-program.test.ts \
    ./tools/packages/hub-dispatch-program.test.ts \
    ./tools/packages/hub-connector-program.test.ts \
    ./tools/packages/hub-shipped-routes.test.ts
```

Each walkthrough provisions and drops its own database. Walkthroughs can
share the disposable PostgreSQL pair.

`recovery-log/hub-start.test.ts` runs the Hub's start against the same server,
and `recovery-log/postgres-checkpoint.test.ts` the log reads beneath it, each
in databases that it creates and removes. They damage the log below the Hub's
checkpoint, trigger each pause and start on a log of 400,000 entries, which
takes about 30 seconds and a gigabyte of memory. Run them after the
walkthroughs: all of them at once can use up the server's 100 connections.

Reuse the URL to run another walkthrough on the same pair. The setup script
refuses an existing pair. Remove the containers to tear down the pair or before
running setup again:

```sh
docker rm -f jig-hub-postgres-primary jig-hub-postgres-standby
docker network rm jig-hub-postgres
```

Docker assigns a loopback host port, which the script includes in the URL.
Set a distinct `HUB_POSTGRES_NAME` prefix for each concurrent pair and use that
prefix in its cleanup commands. `HUB_POSTGRES_PORT` requests a specific host
port. `HUB_POSTGRES_VERSION` sets the image tag and
`HUB_POSTGRES_DEADLINE_SECONDS` sets the timeout for each wait. The cluster
owner is `hub_owner`.

A registry refuses a pull now and then. When Docker does not have the image,
the script pulls it first: at most 3 tries, 10 and then 20 seconds apart, each
stopped after `HUB_POSTGRES_PULL_SECONDS` (whole seconds from 1 to 300,
default 30) by `timeout`, or by a `perl` stand-in that sends the same signals
where `timeout` is missing. Each failed
try is logged with its exit status, and the script exits 1 without starting
anything when the last one fails. The containers start with `--pull=never`.
`HUB_POSTGRES_VERSION` must be a tag, optionally pinned with
`@sha256:<digest>`, and a pinned image is pulled by that digest.

## Recovery gate

A Hub that lost its database must come back without repeating work it already
gave out and without losing a decision it already made. Suites elsewhere check
each rule of that promise alone. The recovery gate checks that the rules hold
together: one command runs every recovery scenario and keeps the evidence.

```sh
bun tools/packages/hub-recovery-gate.ts [--archive <dir>] [--within <seconds>] [--json]
```

Each scenario runs in processes of its own, and all of them run even after one
failed. The command exits 0 when all passed, 1 when one failed, is missing, ran
no test or skipped a case it needed, and 2 when it could not run. The whole run
ends within `--within` seconds, 1800 unless given. What still runs then is
stopped and fails, and the evidence is written all the same.

| Scenario | What it proves | What it does not prove |
| --- | --- | --- |
| `bootstrap` | A new, empty installed Hub admits nothing before its first quarantine (the wait before a new or restored Hub admits work) ends, then enrolls a host and grants its first work once. | Anything about a restore. |
| `restore` (`drill.test.ts`) | A killed Hub that lost its database comes back from an older backup and the recovery log. A retry, a stop, an uncertain push and a narrowed viewer grant, all missing from the backup, each take effect once. The old coordinator can no longer append, commit or sign. Requests and cursors from before the restore are refused or start over. The Hub admits work again only after the deadline and once the uncertain push is settled. | A restore on another machine, a lost recovery log, or a real source: GitHub and Linear are stand-ins. |
| `restore` (`log-damage.test.ts`) | With an entry missing, a payload missing or changed, or the log unreachable, a start and a restore open no listener, and a Hub that already serves answers `503 recovery-paused` to a claim. A restore over a sound decision of a later release, which this one cannot represent, is refused and changes nothing. | Damage by someone who also rewrites the log's digests. While the Hub serves, only damage to the newest decision about work is tried. |
| `restore` (`old-backup.test.ts`) | A token, a sign-in, a viewer, a host, a host's key and a wider host grant that ended after the backup stay ended when that backup is restored, also for a second time. What was not withdrawn goes on. | The installed program: this runs the Hub's own listeners and storage in one process, with the log in a file. |
| `probe-owner` | Which process may send the one request that tests a failing dependency, and what a replaced owner may still settle. | The limits of a real provider. |
| `fresh-clone` | What a new clone of a repository that a Hub manages may still do without that Hub. | That a person's `registries.json` is true. A file that says nothing of the owner refuses the work, but one that says of the owner by its ID that it has no registry is believed for a personal account when no registry is found and no open pull request carries a hub's mark. |
| `model-replay` | The storage code follows the formal models' recovery traces, and each seeded fault is caught. | States outside the recorded traces, and the rest of a case that stops at a step another issue still owes. The check's report names each. |

The `bootstrap` suite, the drill and the log damage suite run the installed Hub on
both of its logs, the one in a file and the one in PostgreSQL. Without a PostgreSQL server they
leave out its cases, and the report names them. With `JIG_HUB_POSTGRES_TEST_URL`
set, a skipped case fails the gate. The log in a file is damaged as a disk does
that returns wrong bytes, and made unreachable by a process that keeps its
write lock. Start the server as for the
[walkthrough](#installed-hub-walkthrough-on-postgresql); each case creates and
removes a database of its own.

The evidence goes to `.context/hub-recovery-gate/<time>/`, which git ignores, or
to the empty directory that `--archive` names:

- `report.json` has the result and wall time of each scenario, the total, the
  time to the first failure and the slowest chain (the longest scenario, its
  longest run and that run's longest case).
- `<scenario>/evidence.json` has the source commit and whether the tree had
  other changes, the tool versions, the digests of the inputs, and each run's
  results, durations and facts, such as the recovery epoch and the length of
  the quarantine.
- `<scenario>/output-<n>.log` has what each run printed.

On every push to `main` or `hub-1.0`, CI's `recovery gate (linux)` job runs the
command with a PostgreSQL server and keeps the evidence for 30 days as the
artifact `hub-recovery-gate`. A pull request runs the same suites with the log
in a file, among its other tests.

The command replaces the checkout, home and temporary directories, database
addresses, private keys and bearer tokens with placeholders before it writes.

### Wave 3 baseline

Measured on 2026-12-20 on a 32-thread Linux machine that also ran other work,
with the PostgreSQL log included. Cold is the first run of the tree as
it stands here, warm the run right after it.

| Scenario | Cold | Warm |
| --- | --- | --- |
| `bootstrap` | 10.4 s | 8.6 s |
| `restore` | 82.6 s | 80.3 s |
| `probe-owner` | 0.7 s | 0.7 s |
| `fresh-clone` | 49.7 s | 46.4 s |
| `model-replay` | 13.7 s | 9.3 s |
| Total | 157.0 s | 145.3 s |

In this baseline, the slowest chain was `restore`, where the log damage suite took most of the
time. Its slowest case took 5.2 s. A run on a log that accepted a decision over
a lost entry named its first failure after 87.8 s, because a suite is reported
when it ends. Run one suite with `bun test` to see a failure sooner.

## Team load run

One Hub is [sized for a Team](../../design/control-plane.md#the-size-it-is-built-for).
Suites elsewhere measure single requests. This run puts the whole load on one
installed Hub at once and checks that nothing is lost, doubled or disclosed, and
that the Hub still answers in time.

```sh
bun tools/packages/hub-team-load.ts [--small] [--out <file>]
```

It enrolls 50 hosts on 30 repositories with 510 open issues. For a minute the
source then sends 20 signed deliveries a second, while ten Work pages stay open,
every host holds its feed and renews its lease, all of them report usage, and
the Hub prunes reports whose time is over. The run takes about four minutes, most
of which it waits for the Hub's own copy to catch up with the source. Run it on a
machine that has little else to do.

| A passing run proves | It does not prove |
| --- | --- |
| Webhook answers stay within 1 s at the 99th percentile, snapshots within 300 ms and host reads within 500 ms at the 95th. | The times of a real network, or of a machine that other work slows down. |
| Every delivery is recorded, and the last change of every issue reaches Work. | The limits of the real GitHub, which is a stand-in here. |
| Of two hosts that claim one offer, one gets it. Every lease is renewed, and a late `deadline-passed` answer is told apart from a refused or lost lease. | What a host does with the work. |
| A usage report sent again on a new connection leaves the first row as it was, with its source and time. | A report that the Hub has from before a restore: the [recovery gate](#recovery-gate) restores backups. |
| When a person loses a repository during the load, no later answer names it, and their Health totals count only the other repositories' attempts. | The dashboard's drawing in a browser. |

The JSON it prints, and writes to `--out`, names the commit, the package digests
and the machine, and has each target and count beside what was found. It also
records what has no limit: the delay at the source apart from the time between a
change and the first page that shows it, the calls to the source, the growth
of the database, the size of what the program logged, and how many renewals
were answered after the Hub's own deadline.

The command exits 0 when every target and count holds, 1 when one does not, and
2 when the run did not reach its end. `--small` runs 4 hosts for 4 seconds and
answers for the counts alone. The tests run that size.

## Source bindings on GitHub

The hub's [GitHub registry adapter](../../packages/hub/src/core/source-bindings/README.md#the-github-registry)
sends through the [governed transport](../../GLOSSARY.md#governed-transport) in
`plugin/`, which a package may not import. So the code that joins the two lives
here, in `source-bindings/`:

| File | Role |
| --- | --- |
| `fake-github.ts`, `fake-repository.ts`, `graphql-document.ts` | A fake `fetch` that answers as api.github.com does, for the routes and fields the adapter uses. Any other request is a defect that fails the test. |
| `github-registry.ts` | Test support: a registry on the fake, and adapters over it as each kind of caller. |
| `*.test.ts` | The adapter's tests over the real transport and the fake, and the recorder's. |
| `record-registry-trace.ts`, `registry-trace.ts`, `trace-requests.ts` | The trace recorder. |

The recorder shows on a live repository what the adapter relies on. It creates
the ruleset when none applies, activates a subject through the real service,
lets two contenders race for another, updates the branch from a commit it no
longer holds, tries as an administrator to force the branch back and to delete
it, and lets administrators bypass the ruleset for a moment. It prints these
steps before it changes anything, and stops at the first that does not go as
expected.

It starts as soon as it has printed the steps, without asking, and changes the
repository on github.com for good, so it refuses a name that does not start with
`jig-disposable-`. The repository needs a first commit, and GitHub must offer
rulesets for it: its free plans do so for public repositories only.
`--branch` names the branch to use, `registry`
when left out. It may not be the default branch, which GitHub keeps from
deletion without any ruleset. Should the last step fail to restore the ruleset,
the command says so, and a person sets it back by hand.

Have your secret store inject `GITHUB_TOKEN` into the recorder's environment.
Use a token with administration rights limited to the disposable repository.
Replace the example repository with yours and choose a new output file.
The recorder overwrites an existing file at the given path.

```sh
bun tools/packages/source-bindings/record-registry-trace.ts \
  "example/jig-disposable-registry" --out "live-registry-trace.json"
```

The trace is a JSON file with each request, its answer's status
and the fields that matter. The token, the owner's name and ID and the
repository's IDs are left out, and a trace that still held one would not be
written. The command exits 0 when every step went as expected, 1 when one did
not, and 2 when it wrote no trace: the last case can follow changes, and the
command then says why.

The [live trace](source-bindings/registry-trace.json) shows a first activation
and a race for another subject. One contender won and the other received
`409 stale-generation` with the winning binding. GitHub refused an update
based on a stale commit and an administrator's attempts to force the branch
back and delete it. The adapter reported no protection while administrators
could bypass the ruleset and confirmed protection again after restoration.
