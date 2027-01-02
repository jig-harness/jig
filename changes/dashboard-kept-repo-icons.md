---
release:
  hub: patch
---

### Fixed

- After a reload the dashboard shows each repository's icon at once, from the
  list the device kept, instead of a coloured stand-in until the hub answers.
  An answer that names fewer icons (a hub that has just started) leaves the
  known ones in place; an icon the hub sends replaces the kept one at once, and
  one the hub stopped sending goes within a day. Kept icons are removed with
  the rest of the kept list at sign-out.
- A repository whose icon is not known yet shows one neutral outline, the same
  for every repository, rather than a coloured sign drawn from its name that
  looked like an icon.
