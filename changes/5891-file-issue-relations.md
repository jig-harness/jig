---
release:
  plugin: minor
  harness: minor
---

### Added

- `do-item tracker create` takes the issues that block the new one (`blockedBy`) and the ones it is related to (`related`), looks them up before it files, and records them right after. When one cannot be recorded, it exits `13` and names the filed issue and the missing relation, so nothing is filed twice ([file-issue](../plugin/skills/file-issue/SKILL.md)).
- `issue_tracker.by_hand_labels` lists the labels that only a person sets, such as one that lets a hub pick work up. Where a hub manages the repository, an issue filed by an agent takes no label until this list is on the default branch. Each label has to be in the label taxonomy, those for a priority or a size too. Set it to `[]` when no label starts work ([configuration](../plugin/CONFIGURATION.md)).
