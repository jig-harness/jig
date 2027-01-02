---
release:
  harness: patch
---

### Fixed

- A Claude Code run that ends because its account asks for a new sign-in
  (`Please run /login`) or has reached its limit (a session, weekly or older
  usage-limit notice), told only in the text of its result, now ends as the
  runner's sign-in or limit problem instead of a failed proposal: the
  dispatcher passes that runner over, until the reset the notice names where
  it names one, and the work keeps its attempt. Only the whole notice is
  read, so an agent's own final words that quote such a phrase change
  nothing, and none of the vendor's text is kept.
