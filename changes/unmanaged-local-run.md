---
release: patch
---

### Added

- The [standalone harness](../GLOSSARY.md#standalone-harness) runs a skill on
  work no hub manages: `jig run do-item '#12'` for a person, and
  `jig run --request` with one JSON request and one JSON answer for another
  skill. It needs no hub, dispatcher or marketplace. Before it starts
  anything, it proves on GitHub that every repository the checkout, the
  configuration and the arguments name is unmanaged, from the owner's registry
  and its whole history, and refuses with `authority-unverified` when it
  cannot: a fresh clone of a managed repository is refused even when its own
  files no longer say so. A run stops on a stop signal or at its deadline
  (four hours for a request unless it names one), and takes what it started
  with it. The machine's operator first states in
  `~/.jig/harness/registries.json` where each owner's registry is, or that
  the owner has none, which is enough only for their own account. It works
  with repositories and issues on public GitHub, and with Claude Code; Codex skill runs are refused until a run can be held to the installed
  plugin
  ([how it works](../packages/README.md#without-a-hub)). No release of the
  harness is published yet.
  **Consumer action:** none.
