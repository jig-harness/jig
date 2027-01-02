---
release:
  harness: minor
---

### Changed

- `jig` also works in an organization without a hub and in another person's
  repository. Where GitHub shows no registry for the owner, your entry for that
  owner under `ownersWithoutRegistry` in `~/.jig/harness/registries.json` now
  decides, as it already did for your own account. Working on your fork of
  somebody else's repository needs an entry for both owners. Without a registry, a
  GitHub App's token is still refused.

### Security

- An entry under `ownersWithoutRegistry` states that **nobody runs a hub for this
  owner**, so ask the owner first. `jig` cannot check it: GitHub also answers "not
  found" for a private registry that your token may not see, and `jig` does not
  search for one under another name. If a hub does work there, your run and the
  hub can work the same issue and push over each other. Whatever the entry says,
  `jig` still refuses when it finds a registry under the usual name, one that the
  organization's property names, or a hub's own branch among the newest 100 open
  pull requests
  ([how it works](../packages/README.md#without-a-hub)). **Consumer action:**
  none.
