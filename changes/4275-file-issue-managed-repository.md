---
release:
  plugin: patch
  harness: patch
---

### Changed

- Agents can file issues and epics in a repository that a hub manages: `do-item tracker create` and `/jig:file-issue` no longer hand the drafts to a person. There, an issue takes only labels of the label taxonomy on the default branch, none that only a person sets, and a parent in the same repository. Every other tracker write stays refused, and a person starts the work with the Hub's Dispatch ([filing where a hub manages the repository](../packages/README.md#filing-where-a-hub-manages-the-repository)).
