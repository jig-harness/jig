# Package boundary checks

The hosted hub is built from packages that release on their own lines: the
plugin, the standalone harness and the hub with its app, dispatcher and
integration runtime. A change to a shared contract can quietly miss a package
that depends on it, a display edit can needlessly rebuild a package it does not
touch, and a handler can lose its proof when it moves. This directory holds the
check that finds those mistakes in isolated builds, before anything real runs
on them. It works on the stand-in packages in [packages/](../../packages/README.md).

Run it with `bun run packages` (`bun tools/packages/check.ts [--base <ref>]
[--all]`). It is a heavy stage of `bun run gates`. It exits 0 when it passes, 1
on a violation and 2 when it could not check (the pinned [Turborepo](../../GLOSSARY.md#turborepo) missing, an
unreadable configuration), as the gates do.

## What the command does

1. Checks `packages/turbo.json` and the package scripts against the cache policy
   (`cache-policy.ts`), that no package carries a `turbo.json` or
   `turbo.jsonc` of its own, and that the root `workspaces` is exactly
   `["packages/*"]`.
2. Reads the boundary map, the packages and the change-area catalog at the
   merge base with `origin/main` and in the working tree, and the changed
   files with both old and new paths. When the base cannot be read it still
   runs everything, then says the removed obligations were not compared: it
   passes when the base only predates `packages/boundaries.json`, prints a
   "not compared" line locally when there is no merge base or the base is
   unreadable (a file listed in the base tree that git cannot show counts as
   unreadable, never as absent), and exits 2 for those two cases when `CI` is
   `1` or `true`. Only exit status 1 of `git merge-base` means no common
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
base, an unreadable base or candidate, a base from before `packages/`, a root
toolchain file (`package.json`, `bun.lock`, `bunfig.toml`, `mise.toml`,
`tsconfig.json`, `.gitignore`) changed, this tool changed, or a
path under `packages/` that no package owns (the boundary map, the Turborepo
configuration and the shared configuration included).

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
  handler is not among the files the replay's tests import (read from the
  bundler's list of inputs, not from the test's text). A replay suite counts
  by its outermost `describe`, so nested suites do not hide it;
- a build whose recorded output digest is not the digest of `dist/` now;
- release lines (`lines.ts`) that do not add up: a package in no line or in
  two, a line naming a package that does not exist, two lines sharing a tag
  prefix, or an internal package (no tag prefix) with a `build`, `sign` or
  `publish` script.

This holds even when every task that ran passed: a handler moved with its proof
mapping dropped passes every build and fails here.

## Inputs

A bundle, a typecheck and a replay may read their own package's files and
those of the workspace packages it declares as dependencies (and theirs),
because the cache key and the input digest hold exactly those. The build
takes the real list of inputs from the bundler's metafile and fails on any
input outside. A registry package under `node_modules` is not outside when the
package, or a workspace package it bundles, lists its name in `dependencies`,
or when `bun.lock` records it as a dependency, at any depth, of a listed one;
`bun.lock` is part of the cache key. An import of a registry package that
nobody lists fails. Digests list a package's files as git does (tracked and
untracked, not ignored), as Turborepo's key does; the typecheck does the same with tsc's file listing, and the
replay with the metafile of its tests. The replay's tests also run under
`bun test`, which can read any file at run time; only the imports are
checked, not what a test reads by path.

## What the check does not cover

A package that is deleted needs no explanation: the files go, its evidence is
no longer required, and the check asks nothing more. Review covers what no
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
`linux-x64-bun1.4.4`). The cache is local, in `node_modules/.cache/turbo`
(a worktree never shares the main checkout's), with no remote cache, no
telemetry, no update notice and no daemon. `cache-policy.ts` fails a never-cached
task that is cacheable, a package script with no declared task, and a cached
task that names a credential-like variable. It also requires `envMode:
"strict"`, an allow-list (only `JIG_PACKAGES_PLATFORM`, no wildcard) for `env`,
`passThroughEnv`, `globalEnv` and `globalPassThroughEnv` on cached tasks, and
the key's parts: the named `globalDependencies`, the platform variable, and
`dependsOn` for `build` and `typecheck`. A cache hit never authorizes a
release.

## The install test

`artifact-check.ts` holds a built artifact to an explicit file list (`main.js`,
`package.json`), rejects a manifest with scripts or dependencies, a build or
proof tool, a `node_modules` directory, an import of any module not on a short
allow-list of built-ins (`node:fs`, `node:path`, `node:crypto` and a few more;
`bun`, `node:net`, `node:dgram`, `undici`, `ws` and the rest are refused), a
load by a computed name (`import()` or `require()` of a variable, `createRequire`,
`getBuiltinModule`), a literal `require` (the bundler writes it `__require`) of a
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
bytes. This is a
check on our own artifacts, not a sandbox: a program that reaches past these
names, or writes a file by absolute path, is not stopped. The run must leave
the installed files as they were.

## Files

| File | Role |
| --- | --- |
| `check.ts` | The command. |
| `boundaries.ts` | The boundary map and snapshots of a revision. |
| `select.ts` | Selection (pure). |
| `inputs.ts` | The directories a package's results may read (pure). |
| `exit-status.ts` | How a child process ended: exit code, signal, timeout (pure). |
| `reconcile.ts` | Reconciliation and the obligation checks (pure). |
| `lines.ts` | The release-line checks of the boundary map (pure). |
| `cache-policy.ts` | The cache policy (pure). |
| `evidence.ts` | Evidence records and input digests. |
| `task.ts`, `build-package.ts` | What the package scripts run. |
| `artifact-check.ts`, `deny-network.ts` | The artifact check and install test. |
| `turbo.ts`, `git-source.ts` | The pinned Turborepo and git as sources. |
| `scratch-workspace.ts`, `workspace-run.ts`, `snapshot-fixture.ts` | Test support: scratch copies, runs, fixtures. |

The tests that build copy the workspace to a temporary directory and never
write to the checkout.
