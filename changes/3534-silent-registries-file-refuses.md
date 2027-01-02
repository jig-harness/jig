---
release:
  harness: minor
---

### Security

- **Breaking:** The
  [standalone harness](../GLOSSARY.md#standalone-harness) no longer takes
  a `~/.jig/harness/registries.json` that names no registry as a sign that an
  owner has none. A hub may keep the registry under another name or on another
  branch, so a local run, and a script that publishes, is refused with
  `authority-unverified` until the file names the registry of the
  repository's owner, or says of that owner in `ownersWithoutRegistry` that
  there is none. The refusal prints the entry to add
  ([how it works](../packages/README.md#without-a-hub)). No release of the
  harness is published yet.
  **Consumer action:** required at machine. In
  `~/.jig/harness/registries.json`, name the registry of each owner whose
  repositories you work on under `registries`, the conventional one included,
  or list an owner that has none under `ownersWithoutRegistry` with its
  `forgeId`, `owner` and `ownerId`.
