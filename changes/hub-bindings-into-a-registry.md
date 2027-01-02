---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- An owner whose bindings a Hub keeps itself can move them into a registry
  later, with their history: name the registry in `hub.json`, restart the Hub and run
  `main.js bind-source hub.json to-registry <owner> --registry-token <file>`. The
  registry then decides alone, and the Hub does not fall back to its own store,
  also when the entry is removed. A command that was stopped is completed by
  running it again. `from-registry <owner> --without-outside-check` goes
  back ([steps](../packages/hub/README.md#tighten-security-later)).
- `bind-source hub.json check <team>` also works for a Linear team that is bound
  without a registry. It asks the running Hub for the binding.
- A Hub that keeps its bindings itself notices another Hub in the same repository.
  A Hub that reads another one's name stops that repository and shows
  `another-hub` in `bind-source … list`, until you run `confirm <owner>`.
  This is a detection, not a guarantee
  ([limits](../packages/hub/README.md#binding-a-source)).
