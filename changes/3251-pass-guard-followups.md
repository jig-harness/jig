---
release: patch
---

### Fixed

- The drive-pass guard now checks `alias.*` only in Git configuration key positions (`-c`, `--config-env`, and `git config` keys) rather than every argument, so ordinary commands such as commit messages or branch names starting with `alias.` are no longer refused.
- The drive-pass GraphQL guard now inspects root fields of `mutation` operations (including inline and named fragments) rather than matching mutation names anywhere in the document or command arguments, allowing read-only queries, operation names, aliases, and variable values that mention those names.
- The pass-guard `PATH` shim now checks the effective working tree on scratch `git push` commands (not only `merge` and `pull`), reports signal-killed forwarded commands with the host operating system's native signal numbers (`os.constants.signals`) instead of Linux-only constants, and executes resolved Windows `.cmd`/`.bat` Git launchers through `windowsCommand` instead of passing them directly to `spawnSync`.
- When pass-guard shim installation fails before a review or repair pass spawns, the driver now writes the refusal reason to standard error, avoids charging a review attempt or returning `dispatched: true` for a repair pass, and stops cleanly.
- `base-sync.ts` now runs `start-merge.ts`'s read-only authorization and worktree preflight checks before converting and committing unconverted changelog edits, so a forge or pass-guard refusal leaves the branch untouched.
