# Hosted hub convention rules

The hosted hub's design states its naming, import and route conventions in
prose ([design/hub-interfaces.md](../../../design/hub-interfaces.md),
[design/hub-application.md](../../../design/hub-application.md)). Without a
check a breach is found by a reviewer, often several review rounds into a pull
request. These rules put each convention that a single file can show into
`bun run gates`, so the author sees the failure in seconds, with the sentence it
enforces. They are [GritQL](../../../GLOSSARY.md#gritql) patterns run by
Biome's lint pass (`biome.json` lists them under `plugins`), so they add no
runner of their own.

Each rule's message quotes the design sentence and names the design file.
Each rule has a `bad.ts` that must report exactly the findings its first line
counts and a `good.ts` that must report none
([hub-grit.test.ts](hub-grit.test.ts)).

## The rules

| Rule | Reads | Convention |
| --- | --- | --- |
| `hub-field-case` | property names in `Type.Object({ … })` | lower camel case, acronyms as words (`workId`, `runUrl`) |
| `hub-message-kind` | the string literal passed to `RequestEnvelope` or `ReplyEnvelope` | lowercase words separated by dots (`pr.changed`) |
| `hub-error-code` | a string literal that is a `code` property's value | lowercase words joined by hyphens (`rate-limited`) |
| `hub-cli-flag` | a string literal that opens with `--` and a letter | lowercase words joined by hyphens (`--expected-revision`) |

They read `packages/*/src/`, outside tests. A rule reads what is written in
the file: a name held in a variable, a computed property name, a map key or an
object that mirrors an external API is not followed. The names of the objects
built from a schema need types, so the type checker keeps them.

## Framework rules

The design calls the framework choice provisional. Two rules depend on it and
live together in [framework/](framework/) (listed together at the end of the
plugin list in `biome.json`), so dropping the framework switches them off
without touching the rest: delete the directory and the two entries.

| Rule | Reads | Convention |
| --- | --- | --- |
| `hub-route-import-type` | imports in `packages/app/src` and `packages/harness/src` of a module under a `types/` directory (the route declarations emitted from the actual routes) | `import type` only |
| `hub-viewer-no-server` | imports in `packages/app/src` of `elysia`, its plugins, the server-side packages or a sibling package's source | none; the viewer pulls in no server code |

Only a file's own imports are read. What an imported file imports in turn stays
with the bundle inspection the design requires.

## Left out, and where each rule's neighbours live

- **Signed routes use `parse: "none"`** waits on the decision of how a route is
  marked signed in code. Add its rule to `framework/` then.
- **No framework imports in the core** is
  [scripts/check-portability.ts](../../../scripts/check-portability.ts), which
  follows imports across files and rejects every non-relative import under its
  roots. The core of the hub package, `packages/hub/src/core/`, is one of its
  planned roots, read once the directory exists.
- **The transitive part of "a viewer build pulls in no server code"** stays
  with the bundle inspection.
- **Throws only in the forms ADR-0012 allows** is
  [scripts/check-throws.ts](../../../scripts/check-throws.ts).

## Ratchet

`tools/quality/ratchet.jsonc` lists this directory as a support path, so a base
is measured with the head's rules. The rules report as errors: no file in their
scope breaches them today, so `bun run lint` fails on a new breach in the
fast gates. A rule that would report a count to start from belongs at
`severity = "warn"`, where the ratchet's `biome` counter holds it.
