---
release:
  hub: patch
---

### Changed

- The installer with `--oidc-file`, and without an option for a repository, its
  tokens or an agent, ends once company sign-in is on, with exit code 0, and says
  what is left. Until now it asked for a repository, or ended with code 2 without
  a terminal. To connect a repository, run it again without `--oidc-file`.

### Fixed

- `doctor` warns when company sign-in is on and lets nobody in, because no group
  opens anything and nobody is allowed by name, and says what to do. Until now
  every line said `ok`.
- `owner-chores.ts` in a clone that has only its dependencies says to run
  `bun run generate`. Until now it stopped with "Cannot find module".
