---
id: LENS-001
version: 1
rules:
  - https://github.com/jig-harness/jig/blob/main/modules/M7-pr-lifecycle-review/README.md#help-the-next-person-take-responsibility-for-the-change
lever: ~
trigger:
  paths: ["**/*.{ts,tsx,js,jsx,mjs,cjs,py,go,rb,rs,java,kt,sh}"]
  exclude: ["**/__tests__/**", "**/*.test.*", "**/*_test.*", "**/test_*", "**/fixtures/**"]
  added_lines:
    - '\b(class|interface|abstract|Factory|Strategy|Adapter|Manager|Registry|Wrapper|Proxy)\b'
    - '\b(writeFile(?:Sync)?|setItem|put|save|persist|insert|upsert|append|indexPath|cache)\b'
    - '\bnew\s+[A-Z][A-Za-z0-9_]*\('
    - '\bexport\s+(class|interface|function|type)\b'
  removed_lines: []
evidence: burden-alternative-and-guarantees
---

# Pre-PR simplification challenge (experimental study lens)

During self-review before opening a pull request, challenge one concrete source
of avoidable complexity: duplicated state that creates an extra write or drift
window, or an abstraction or indirection layer with no second use.

This lens is advisory and comment-only. A shorter diff alone earns no credit.
Every finding must name a concrete maintenance or failure burden, propose a
concrete smaller alternative, and check whether behaviour, failure recovery,
observability and relevant performance constraints stay intact. Never recommend
a shortcut that discards a guarantee.

## Look for

Each of these, where the change introduces or expands it:

1. **Redundant state.** A separate index, flag, cache or tracking file that
   duplicates state already stored durably elsewhere, adding a second write,
   a partial-failure window between writes, or state that can drift out of sync.
2. **An avoidable abstraction.** A factory, strategy interface, registry,
   adapter or wrapper class introduced for a single caller with no second
   implementation or extension requirement, forcing a future maintainer to
   trace extra layers to understand one mechanism.
3. **Unnecessary indirection.** Multiple pass-through layers or state handoffs
   that obscure ownership or the critical state transition without protecting
   a boundary or guarantee.

## Not a finding

Do not report these:

- **Necessary complexity.** An idempotency marker, lease fence, retry guard,
  durability write, boundary validation or observability record that protects
  behaviour, failure recovery, diagnosis or a relevant performance constraint.
- **Style-only alternatives.** Renaming variables, replacing a clear loop with
  chained combinators, compressing expressions into a ternary or shortening
  lines without removing a concrete state, failure or indirection burden.
- **A shorter diff alone.** Fewer lines with no named burden and no proof that
  guarantees are preserved.
- **Pull request description accuracy.** Comparing the diff against the
  author's description is outside this lens.
- **Code untouched by the change**, unless the change newly duplicates its
  state or wraps it in single-use indirection.

## Evidence

Fill `burden-alternative-and-guarantees` for every finding with:

1. The concrete burden (what extra state, write window or indirection layer is
   created) and grounded `path:line` anchors in the diff or bounded context.
2. The concrete smaller alternative (what existing mechanism or direct form
   replaces it).
3. Explicit checks of all four guarantee dimensions: behaviour, recovery (what
   happens on crash or interruption mid-operation), observability (logs,
   errors, state inspection) and relevant performance constraints (or why no
   performance constraint applies).
