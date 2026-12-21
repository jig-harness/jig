# Agent instructions: formal proofs (`formal/`)

These add to the [repository's AGENTS.md](../AGENTS.md) for anything under
`formal/`. Its conformance tests and verifier live in the sibling
`tools/formal/`, which has no instruction file of its own. This directory holds machine-checked Lean 4
specifications and executable conformance oracles for Jig's highest-stakes
state machines; nothing here ships in the `jig` plugin
([ADR-0001](../docs/adr/ADR-0001-bun-typescript-toolchain.md)).

## When to write a formal model

Reach for Lean 4 only when a subsystem has all three of:

1. **Multi-step state** across ticks, crashes, restarts, or hosts.
2. **An irreversible or mutual-exclusion safety boundary** (merging to the
   default branch, fencing concurrent drivers, settling or revoking authority).
3. **A pure core** whose transitions can emit deterministic JSON vectors for
   conformance replay against the TypeScript implementation.

Skip Lean 4 for straight-line boolean config parsers, Markdown or doc gates,
CLI argument parsing, forge/tracker HTTP adapters, and UI rendering: Bun unit
tests, honest doubles ([M14](../modules/M14-testing-strategy/README.md)), and
integration tests cover those better.

## Rules

- **Zero external Lean packages.** Models import Lean 4's built-in `Init`
  library only (never Mathlib or external Lake dependencies), so CI compiles
  everything in seconds from the single pinned toolchain in
  [lean-toolchain](lean-toolchain).
- **Keep Lake build output out of `formal/`.** [lakefile.toml](lakefile.toml)
  routes `buildDir` into a `formal-lake` directory under `.context`, which `.gitignore`, Biome,
  TypeScript, and Fallow already ignore. Never commit Lake build directories or
  loosen repository linter configs for Lean artifacts.
- **Zero unproved obligations.** Every theorem must compile cleanly with no
  `sorry`, `admit`, `sorryAx`, or custom `axiom`. `tools/formal/check-formal.ts`
  scans lexically for those tokens, and its compiled `CollectAxioms` check over
  every discovered `.lean` module (including `Main.lean`) rejects `sorryAx`
  across the project. [Registered properties](JigFormal/Obligations.lean)
  also pin the statement, permitted axioms and direct project dependencies.
  Follow the [retirement rules](README.md#replacing-a-test-with-a-proof)
  before deleting an assertion.
- **Pin the toolchain with its digest.** Changing [lean-toolchain](lean-toolchain)
  requires updating [lean-toolchain.sha256](lean-toolchain.sha256) to the
  published SHA-256 of the Linux release archive; CI verifies the download
  against that digest over HTTPS before running Lake.
- **Close the spec-to-code gap with conformance vectors.** Whenever a modeled
  protocol has a TypeScript implementation, emit deterministic JSON vectors
  from [Main.lean](Main.lean) into `formal/vectors/` and replay them against
  the real TypeScript modules in a Bun test under `tools/formal/`. Commit the
  formatted vectors as generated artifacts (declared in
  [`.config/change-areas.yaml`](../.config/change-areas.yaml)) so contributors
  without `elan` still run each replayed suite in under a second.
- **Place TypeScript tests under `tools/formal/`.** `tsconfig.json` already
  type-checks `tools/**/*.ts`, and `tools/formal/check-formal.ts` must keep its
  functions small and clean for Fallow's complexity audit.
- **Record surfaced preconditions.** When a proof refuses to close without an
  extra assumption (such as a single-writer lock, monotonic clock, or extra
  terminal-state fence), either harden the TypeScript code with a regression
  test or record the precondition in [README.md](README.md) and the protocol's
  design doc.

## Hosted Hub models

Models under `quint/hub/` are registered in [hub/index.json](hub/index.json) and
checked by `tools/formal/check-hub-models.ts`. Keep each model independent of
production code, give every action an index entry, keep a safe driver named
`step` plus one faulty driver per seeded fault, and declare bounds that reach
both the fault and a witness run. Never edit digests by hand: run
`bun tools/formal/check-hub-models.ts --write`. Run `--index` before pushing;
the Apalache checks need Java 21 (`JIG_REQUIRE_APALACHE=1` makes a missing
runtime fail).

## Commands

Run conformance tests without Lean installed:

```sh
bun test ./tools/formal/
```

Compile every proof, inspect compiled proof dependencies, and verify vector
freshness (fails closed when `lake` is absent):

```sh
JIG_REQUIRE_LEAN=1 bun tools/formal/check-formal.ts --check
```

Replay the recorded Lean and Quint cases through the
[contract subject](../GLOSSARY.md#contract-subject) and the real storage, and
prove each seeded fault is caught. The replay does not call the server's
request handlers, so a pass is no evidence for them:

```sh
bun tools/formal/check-hub-replay.ts
bun tools/formal/check-hub-replay.ts --write   # after the cases or a guard change
```

The Quint side of those cases is [quint/replay/](quint/replay/hubAdmission.qnt),
which restates the Lean transition: change both together. Its recorded answers
are checked without Quint, and compared with a fresh Quint run on request:

```sh
bun tools/formal/generate-hub-replay.ts --check
bun tools/formal/generate-hub-replay.ts --verify
```

After a case changes, regenerate the vectors, then the Quint recording, then the
archive:

```sh
bun tools/formal/check-formal.ts --write
bun tools/formal/generate-hub-replay.ts --write
bun tools/formal/check-hub-replay.ts --write
```

Regenerate committed vectors after changing a Lean model or [Main.lean](Main.lean):

```sh
bun tools/formal/check-formal.ts --write
```
