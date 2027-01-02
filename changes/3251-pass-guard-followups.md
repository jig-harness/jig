---
release:
  plugin: patch
  harness: patch
---

### Fixed

- The drive-pass guard checks Git alias keys and both section names in a `git config` rename. Commit messages and branch names can start with `alias.`. Where the guard cannot tell what an argument means, such as an abbreviated `git config` option or a shell expansion, `alias.` stays refused.
- The drive-pass GraphQL guard now inspects root fields of `mutation` operations (including inline and named fragments) rather than matching mutation names anywhere in the document or command arguments, allowing read-only queries, operation names, aliases, and variable values that mention those names.
- The pass-guard `PATH` shim now checks the effective working tree on scratch `git push` commands (not only `merge` and `pull`), reports signal-killed forwarded commands with the host operating system's native signal numbers (`os.constants.signals`) instead of Linux-only constants, and executes resolved Windows `.cmd`/`.bat` Git launchers through `windowsCommand` instead of passing them directly to `spawnSync`.
- When pass-guard shim installation fails before a review or repair pass spawns, the driver now writes the refusal reason to standard error, avoids charging a review attempt or returning `dispatched: true` for a repair pass, and stops cleanly.
- In a guarded pass, `base-sync.ts` checks merge authorization before converting changelog edits and reads the forge again after the conversion. If a read-only preflight fails before base sync changes the tree, it reports the failure and preserves local edits.
