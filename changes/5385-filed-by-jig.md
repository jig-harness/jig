---
release:
  harness: patch
  hub: patch
---

### Security

- An issue counts as already filed by a follow-up only if the publisher's own
  account wrote it, on GitHub and on Linear. Until now the merge's hidden mark
  was enough, and anybody who had read it could copy it into an issue of their
  own: its title then reached the agent as Jig's word, and Jig filed nothing.
  Issues that Jig filed before this release still count. **Consumer action:**
  none.

### Fixed

- A dispatcher that is older than its Hub again reads `[text clipped]` at the
  end of a review comment that the Hub cut.
- A repair round with a review summary no longer goes stale when the harness
  says late whether it takes the levels of trust.
