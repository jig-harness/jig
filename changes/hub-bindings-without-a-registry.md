---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- A Hub works a repository or a Linear team without a separate registry
  repository. Name the source in `hub.json`, start the Hub and run
  `main.js bind-source hub.json bind <owner/repository>`. The binding is kept in
  the Hub's own store, so no extra repository, ruleset, token or permission is
  needed; `registries` and `registryTokenFile` are optional
  ([setup](../packages/hub/README.md#binding-a-source)). `list` shows who serves
  what, and `remove` ends a binding once its work has ended.

### Changed

- After `restore`, a Hub pauses every owner whose bindings it keeps itself,
  until you run `bind-source hub.json confirm <owner>`. Without a registry
  nothing outside the Hub excludes a second one, so check first that no other
  Hub works for that owner. A registry stays the way to have this enforced, and
  a Hub whose configuration names one behaves as before
  ([tighten security later](../packages/hub/README.md#tighten-security-later)).
