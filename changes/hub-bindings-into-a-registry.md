### Added

- An owner whose bindings a Hub keeps itself can move them into a registry
  later, with their history: name the registry in `hub.json`, restart the Hub and run
  `main.js bind-source hub.json to-registry <owner> --token-file <file>`. The
  registry then decides alone, and the Hub does not fall back to its own store,
  also when the entry is removed. A command that was stopped is completed by
  running it again. `from-registry <owner> --without-outside-check` goes
  back ([steps](../packages/hub/README.md#tighten-security-later)).
