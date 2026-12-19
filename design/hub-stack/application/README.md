# Application trials

These disposable [Hub application](../../hub-application.md) experiments
use fixture data only. Run from the repository root. The browser trial
needs the local Chrome channel. The recovery trial uses Docker on Linux.

## Can the server see the original request target?

On Bun 1.4.4, a bundled [Elysia](../../../GLOSSARY.md#elysia-and-eden-treaty)
2.0.0-rc.9 route with `setupTypebox()`, `normalize: false` and
`parse: "none"` received a socket request for `/x/../v1/test` at
`/v1/test`. The request URL had already lost the original path. Separate
`Host` or `X-Jig-Test` fields appeared as a single comma-joined value.
A plain `Bun.serve` fetch handler saw the same changes.

Bun's `node:http` adapter preserved the target in `url` and the individual
fields in `rawHeaders`. The Hub uses that interface so it can reject
duplicates and compare the target with the signed components before
dispatch. A proxy must preserve the target and authority and reject
duplicates before combining fields. The Hub cannot recover information
that an upstream proxy has discarded.

## Can a viewer reconnect without seeing half an update?

The [trial manifest](templates/trial.json) pins direct dependencies.
Install only in a new directory outside the checkout. The command keeps
the repository's Bun version and install cooldown, skips lifecycle
scripts and prints the generated lock digest. Transitive versions can
change. Compare the digest before attributing the result to the same
dependency set. Freeze the full lock in the eventual package trial.

```sh
(
  set -eu
  bin=$(bun -e 'console.log(process.execPath)')
  work=$(mktemp -d)
  trap 'rm -r "$work"' EXIT
  mkdir "$work/src" "$work/out"
  cp bunfig.toml design/hub-stack/application/templates/* "$work/src/"
  cd "$work/src"
  mv trial.json package.json
  "$bin" install --ignore-scripts
  sha256sum bun.lock
  "$bin" node_modules/typescript/bin/tsc --ignoreConfig --strict --skipLibCheck \
    --module preserve --target esnext --declaration --emitDeclarationOnly --outDir types viewer.ts
  "$bin" node_modules/typescript/bin/tsc
  printf '%s\n' '@import "tailwindcss" source(none); @source "./client.tsx";' | \
    "$bin" node_modules/@tailwindcss/cli/dist/index.mjs -i - -o style.css --minify
  "$bin" build --target=bun host.ts viewer.ts --outdir "$work/out"
  "$bin" --no-install probe.ts "$work/out"
)
```

On Linux x64 on 2026-12-17, Bun 1.4.4, TypeScript 7.0.2 and Chrome
159.0.8154.107 passed with lock digest
`12e272968b9eb70914bb3e4294e6d63bcb0e67ed9e20934c0342654dc61ad21d`.
The [probe](templates/probe.ts) loads built routes from a sibling
directory with no dependencies and serves two loopback sockets.

| Check | Observation |
| --- | --- |
| [Viewer declaration](templates/viewer.ts) | Elysia 2.0.0-rc.9 and `@elysia/eden` 2.0.0-rc.2 rejected a host call and a numeric cursor at compile time. The type assertions fail compilation if either becomes valid. Both sockets returned 404 for the other route. The browser graph included the [contract](templates/contract.ts) and excluded both route modules and Elysia server code. |
| Strict input | With `new Elysia()` and only `body: Poll, response: Part`, adding `extra: true` or passing `partIndex: "2"` returned 200. With `normalize: false` alone these returned 422 and 200 respectively. The explicit TypeBox 1.4.9 parser rejected both with 400. Removing `setupTypebox()` broke route compilation in the built artifact. |
| [Host bytes](templates/host.ts) | A signed body succeeded. Changing only spacing or sending truncated JSON with the wrong signature returned 401. Correctly signed truncated JSON, invalid UTF-8 or extra keys returned 400. Ed25519 verification covered each status and raw reply digest. Changing the signed frame failed verification. |
| [Browser](templates/client.tsx) | [Playwright](../../../GLOSSARY.md#playwright) reset the second request. The expected connection reset appears on the console. The trial verifies that only this request failed. The page stayed at `a/old/ok`. Reconnecting repeated both requests from cursor `a`. Query subscribers saw only the initial and final states, with the old row removed, new row and Inbox message present, Health ready and cursor `b`. The built style applied. Minified browser script size was 512,901 bytes before compression. |

The probe uses a reduced payload, fixed snapshot, manual reconnect and
immediate replies. It exercises no session lifecycle, revocation, actual
30-second hold, automatic resume, multi-page snapshot, capacity, phone
layout or accessibility. It signs raw requests with disposable keys
and uses a fixed reply nonce. It omits full request framing, header
checks, nonce retention, proxy behavior, byte limits and signing of
framework-generated errors. Strict application checks skip library
declarations as in the repository. Checking dependencies too exposed
type errors in Elysia and Eden. Full installation and release checks
remain open.

## Can a replacement hub recover without trusting its own backup?

Use the local image from the [storage trial](../../hub-storage/trial/README.md).
The [anchor experiment](anchor.ts) uses its isolated container helper
with networking disabled and no host mounts. It creates a separate
PostgreSQL store with the [anchor schema](../../hub-storage/anchor.sql),
destroys a disposable hub container and starts a fresh hub container.
The helper removes containers and volumes on exit. Interruption can
leave a `jig-trial-*` container.

```sh
docker image inspect postgres:18-alpine --format '{{.Id}}'
bun tools/design/verify-hub-stack.ts --anchor
```

On the same date with image
`sha256:4239b4eefbca93fc6c8acc998198c6fdccfdf74d1c05f4aebf882998bdc01411`,
the trial discarded a committed append's answer before local apply.
The replacement advanced the token and recovery epoch. Both a delayed
writer with the right head and a current writer with the wrong head
failed. Removing the token predicate allowed the old writer to advance
to sequence 2 and failed the assertion. Corrupting the transition left
the local reservation unchanged. With the original evidence restored,
the replacement applied `possibly-sent` exactly once. Deleting the
entry while retaining its head paused recovery.

This single-entry trial hashes a fixed subset of fields and restores
a known empty baseline. It tests logical separation on one machine.
It does not exercise production payload encoding, replicated durability,
network partitions, a real lost connection, disk loss, a signing service
or a provider's failover procedure.
