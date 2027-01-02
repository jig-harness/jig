---
unreleased: "repository documentation and internal tooling (.claude, .coderabbit.yaml, .config, AGENTS.md, CONTRIBUTING.md, GLOSSARY.md, GOVERNANCE.md, SECURITY.md, docs)"
---

### Changed

- **Agents merge Jig's own routine changes.** Under the maintainer's
  grant, an agent may merge after an independent check. A checker may
  repair tests or wording and merge after checking the resulting head.
  A reserved change needs the maintainer's own approval at the checked
  head before an agent may merge it
  ([ADR-0003](../docs/adr/ADR-0003-a-person-merges.md#decision)).
  In a repository that uses Jig a person still merges by default.
