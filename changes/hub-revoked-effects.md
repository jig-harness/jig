---
release:
  hub: patch
breaks_older_readers: true
---

### Fixed

- Revoking a host on the Hub now hands its open effects to the owner, who decides each one with `resolve-effect`, also a launch. Until then their targets stay held. A host that never returns no longer keeps a restored Hub closed for good.
- The Hub's `restore` command upgrades a backup that an earlier version of the Hub wrote.
