---
release: patch
---

### Fixed

- When a hub manages a target, `do-item tracker create` hands filing to a person and names the configured GitHub issue repository. The handoff validates the full draft with `validate-labels --check-tracker --input`, searches for duplicate candidates, shows where to set the applicable facets and explains how to check the filed issue without writing. `/jig:file-issue` hands over the remaining drafts, already-filed keys and outstanding relations ([file-issue](../plugin/skills/file-issue/SKILL.md)).
