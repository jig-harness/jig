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
on a violation and 2 when it could not check (the pinned Turborepo missing, an
unreadable configuration), as the gates do.

## What the command does

1. Checks `packages/turbo.json` and the package scripts against the cache policy
   (`cache-policy.ts`).
2. Reads the boundary map, the packages and the change-area catalog at the
   merge base with `origin/main` and in the working tree, and the changed
   files with both old and new paths. When the base cannot be read it still
   runs everything, then says the removed obligations were not compared: it
   passes when the base only predates `packages/boundaries.json`, prints a
   "not compared" line locally when there is no merge base or the base is
   unreadable, and exits 2 for those two cases when `CI` is `1` or `true`.
3. Selects the evidence the change owes (`select.ts`), clears every package's
   old evidence, and runs the pinned Turborepo for the selected packages.
4. Reconciles required, selected and completed evidence (`reconcile.ts`).

## Selection

The selection is the union of what the base and the candidate say, for the
required tasks as well: a package that still exists owes every task either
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
  retirement, or left pointing at a handler path that no longer exists;
- an obligation whose `evidence` task differs from the base under the same id,
  unless it is replaced or retired with a reason;
- release lines (`lines.ts`) that do not add up: a package in no line or in
  two, a line naming a package that does not exist, two lines sharing a tag
  prefix, or an internal package (no tag prefix) with a `build`, `sign` or
  `publish` script.

This holds even when every task that ran passed: a handler moved with its proof
mapping dropped passes every build and fails here.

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
task that names a credential-like variable. A cache hit never authorizes a
release.

## The install test

`artifact-check.ts` holds a built artifact to an explicit file list (`main.js`,
`package.json`), rejects a manifest with scripts or dependencies, a build or
proof tool, a `node_modules` directory, a run-time import other than a built-in
and the checkout's own path in the bytes. The install test then copies it to a
fresh directory outside the checkout and runs it with temporary home and XDG
directories and no inherited variable. A preload (`deny-network.ts`) replaces
`fetch`, `WebSocket`, `EventSource`, the Bun and node socket, server and
datagram functions, DNS lookups and resolvers (including `dns.promises`),
`Bun.redis`, `Bun.sql`, `Bun.s3` and their client classes, `Bun.$`,
`Bun.spawn`, `node:child_process` and `Worker` with functions that throw and
record each attempt, so a program that catches the error is still rejected.
`Bun.fetch` is read-only and a named import of `node:worker_threads` cannot be
replaced, so the static check rejects both in the artifact's bytes. This is a
check on our own artifacts, not a sandbox: a program that reaches past these
names, or writes a file by absolute path, is not stopped. The run must leave
the installed files as they were.

## Files

| File | Role |
| --- | --- |
| `check.ts` | The command. |
| `boundaries.ts` | The boundary map and snapshots of a revision. |
| `select.ts` | Selection (pure). |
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
