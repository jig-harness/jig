---
release:
  harness: patch
  hub: patch
---

### Fixed

- Fleet Health now shows an OpenCode Go account's short, weekly and monthly
  windows with their reset times. Before, the dispatcher kept no
  reading for any OpenCode runner and said the provider publishes no
  limit. An OpenCode Go account whose usage could not be read now says so,
  and its reading shows its age like other accounts. A Hub that does not
  know the monthly window still gets the others.
