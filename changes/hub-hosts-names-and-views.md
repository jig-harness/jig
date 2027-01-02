---
release:
  harness: minor
  hub: minor
---

### Changed

- The Hub settles each host's display name at enrollment approval: taken, empty,
  or meaningless names (such as `localhost`, container IDs, or address-derived
  names) become a random `host-xxxx` name; pool names (`builders-#`) receive the
  next unused number; and `rename-host` refuses names already in use.
- Users without fleet access no longer see host names, host filters, or
  host-centric reasons in Work, Queue, Merge, or Inbox. Work detail shows
  "Ran on *name*" for a shared host and "Ran on a personal host" for a personal
  host without exposing host IDs or personal host names, while administrators
  keep all fleet views and links to Health.
