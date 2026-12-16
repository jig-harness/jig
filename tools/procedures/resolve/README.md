# Procedure resolution and offline Jig Exchange preview

Teams need to reuse a [procedure](../../../GLOSSARY.md#jig-procedure) at an
exact revision while keeping authority local, and to inspect what a shared
package asks for before any code is trusted or run. This library resolves one
inline definition or a pinned catalog entry from a verified local Git bundle,
validates typed parameters and explicitly overridable leaves, keeps requested
settings, effective capabilities and provenance separate, and builds an
offline [Jig Exchange](../../../GLOSSARY.md#jig-exchange) preview without
invoking any check, model, network call or publication.

It serves the manual pilot governed by
[ADR-0032](../../../docs/adr/ADR-0032-procedure-permissions.md), the
[frozen pilot protocol](../../../docs/procedure-pilot.md),
[Jig Procedures](../../../design/procedures.md) and
[Jig Exchange](../../../design/exchange.md). It is **experimental**, lives
outside the released plugin and fetches no remote assets.

## Usage

```sh
bun tools/procedures/resolve/cli.ts resolve \
  --study study.yaml \
  --repository example/app \
  --catalog example/maintenance=/path/to/local/catalog.git

bun tools/procedures/resolve/cli.ts preview \
  --catalog-dir /path/to/local/catalog.git \
  --repository example/maintenance \
  --revision 0123456789abcdef0123456789abcdef01234567 \
  --name ci/efficiency \
  --format markdown
```

Exit codes match the rest of `tools/procedures/`: `0` prints structured JSON
(or Markdown for `preview --format markdown`), `1` prints one refusal object
with its stable `code`, `reason`, `field` and `location` on standard error,
and `2` reports a usage error in plain text.

## Guarantees

- **Verified local bundles only.** Pinned catalog lookups require a full
  immutable lowercase commit identifier (40-character SHA-1 or 64-character
  SHA-256). Git runs in an isolated empty bare temporary repository with lazy
  fetching and object replacement disabled. The commit object, every traversed
  tree object and every read blob are hashed again against their Git object
  identifiers, rejecting object-store tampering, symbolic links, submodules,
  path escapes and nested catalogs.
- **Strict schema and override boundary.** Duplicate mapping keys, unknown
  fields, YAML aliases, deeply nested or oversized documents, invalid types,
  undeclared overrides, `null` constraint removals, limit ceiling relaxations
  and attempts to grant access or use unapproved output destinations are
  refused before execution.
- **Distinct settings, capabilities and provenance.** Canonical executable
  settings and executable input digests (`settingsDigest`,
  `executableInputsDigest`) exclude provenance and optional `discovery`
  metadata, so equivalent inline and pinned definitions match across origins
  and a topic edit changes provenance alone. Every consumed asset — catalog
  manifest, definition, check program, statically imported local files, prompt
  and discovery documentation — is recorded by relative path and SHA-256
  digest.
- **Offline Exchange preview.** An optional `discovery` block carries a
  version, plain-text title and summary, distinct topic slugs and
  package-confined relative `docs` and optional `example` paths. Missing
  discovery metadata is valid. Unsafe text, private fields, escaping or
  missing paths and executable metadata are refused with their field and
  location. Capabilities come strictly from the verified definition even when
  the summary is misleading, local grants are shown separately, and evaluation
  evidence is marked verified only when revision, effective configuration and
  profile all match.

## Layout

| File | Responsibility |
| --- | --- |
| `types.ts` | Closed failure codes and data contracts for resolution, upgrades and previews |
| `yaml.ts` | Bounded YAML parsing with duplicate-key, depth, node and alias refusal |
| `paths.ts` | Relative-path confinement, Git object hash verification, local file reads without symlinks and static check import scanning |
| `bundle.ts` | Verified local Git catalog bundle reader (`catalog.yaml` version 1) and trusted inline directory reader |
| `schema-params.ts` | Duration, closed-key, allowlist and typed parameter-spec validators |
| `schema.ts` | Procedure definition and `study.yaml` validation, including overridable allowlists |
| `discovery.ts` | Optional Jig Exchange `discovery` validation and package-confined asset verification |
| `parameters.ts` | Typed `with` parameter binding and explicitly overridable leaf application with full revalidation |
| `capabilities.ts` | Host source authorization, capability intersection against `grants.ts`, ceiling enforcement and `ProcedureInstance` handoff |
| `resolve.ts` | End-to-end inline and pinned resolution, distinct digests, instance isolation and upgrade diffing |
| `preview.ts` | Offline Jig Exchange preview assembly, strict evidence matching and Markdown rendering |
| `cli.ts` | Offline command-line entry point for `resolve` and `preview` |
