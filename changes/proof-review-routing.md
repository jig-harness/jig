---
unreleased: "repository documentation and internal tooling (.config, GLOSSARY.md)"
---

### Changed

- A change that may retire a test now reaches the `proof-obligations` area,
  and so the `proof-review` specialist, in every form the test runner
  discovers (`.test` and `.spec`, the `_test` and `_spec` separators, and the
  `.js`, `.cjs`, `.mjs`, `.ts`, `.cts`, `.mts`, `.jsx` and `.tsx`
  extensions), not only in `*.test.ts` and `*.test.tsx`. Edits to the rules
  the reviewer follows and the build the compiled check runs
  (`formal/AGENTS.md`, `formal/README.md`, `formal/lakefile.toml`,
  `design/hub-verification.md`) reach it too.
- The `proof-obligations` area now implies `formal-proofs`, so every such
  change runs the `formal proofs (linux)` job, where Lean is installed and the
  compiled check is required, instead of passing CI without it.
- The [proof obligation](../GLOSSARY.md#proof-obligation) glossary entry now
  covers both kinds: a handler's entry in the boundary map, and a theorem's
  entry in the [obligation register](../GLOSSARY.md#obligation-register) with
  the retirement records of the tests it replaces.
