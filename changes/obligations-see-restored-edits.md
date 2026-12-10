---
release: patch
---

### Fixed

- `check-resolution.ts` compares the working tree with the staged tree through
  a throwaway copy of the index. That copy now keeps the index's own
  timestamps, so git still re-checks by content an entry whose file was
  changed with the same size in the same second as its recorded mtime, as it
  does in the repository's own index. Before, the fresh copy made git trust
  that entry, so an obligation command that edited a file and a later command
  that restored it both reported as passing instead of stopping the later
  command. **Consumer action:** none.
